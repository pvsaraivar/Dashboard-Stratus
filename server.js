const express = require('express');
const path = require('path');
const fs = require('fs');
const { google } = require('googleapis');
const multer = require('multer');
const stream = require('stream');

const app = express();
const PORT = process.env.PORT || 3000;

const upload = multer({ storage: multer.memoryStorage() });

// ID DA PASTA RAIZ (Comprovantes Stratus Hub)
const DRIVE_FOLDER_ID = '1Au6kCfi27i0ETzUM8uXzQ8uEFE9MfS9N';

app.use(express.static(path.join(__dirname)));
app.use(express.json());

// Garante que a rota raiz "/" sempre entregue o index.html na Vercel
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Helper de autenticação Google (funciona com credentials.json local OU env GOOGLE_CREDENTIALS_JSON na Vercel)
function getGoogleAuth(scopes) {
    if (process.env.GOOGLE_CREDENTIALS_JSON) {
        const credentials = JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON);
        return new google.auth.GoogleAuth({ credentials, scopes });
    }
    const keyPath = path.join(__dirname, 'credentials.json');
    if (fs.existsSync(keyPath)) {
        return new google.auth.GoogleAuth({ keyFile: keyPath, scopes });
    }
    throw new Error('Credenciais do Google não encontradas (configure GOOGLE_CREDENTIALS_JSON ou credentials.json).');
}

// Helpers de conversão e formatação monetária BRL
function parseBRL(val) {
    if (typeof val === 'number') return val;
    if (!val) return 0;
    const cleaned = String(val)
        .replace(/R\$/gi, '')
        .replace(/\s+/g, '')
        .replace(/\./g, '')
        .replace(',', '.');
    const num = parseFloat(cleaned);
    return isNaN(num) ? 0 : num;
}

function formatBRL(num) {
    const value = Number(num) || 0;
    return value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

// 1. Rota das Planilhas
app.get('/api/sheets', async (req, res) => {
    try {
        const auth = getGoogleAuth([
            'https://www.googleapis.com/auth/spreadsheets.readonly',
            'https://www.googleapis.com/auth/drive.readonly'
        ]);
        const drive = google.drive({ version: 'v3', auth: await auth.getClient() });
        const response = await drive.files.list({
            q: "mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false",
            pageSize: 100,
            fields: 'files(id, name, modifiedTime, mimeType)',
            orderBy: 'modifiedTime desc'
        });
        res.json(response.data.files || []);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 2. Resumo das Planilhas (LUCRO BAR GERAL, Bar - [Evento] e [Evento] - Stratus)
app.get('/api/sheet/:id/summary', async (req, res) => {
    try {
        const auth = getGoogleAuth([
            'https://www.googleapis.com/auth/spreadsheets.readonly',
            'https://www.googleapis.com/auth/drive.readonly'
        ]);
        const sheets = google.sheets({ version: 'v4', auth: await auth.getClient() });
        const meta = await sheets.spreadsheets.get({ spreadsheetId: req.params.id });
        const sheetTitle = meta.data.properties.title || '';
        const titleUpper = sheetTitle.toUpperCase();
        const sheetTabs = (meta.data.sheets || []).map(s => s.properties.title);

        // CASO A: Planilha Consolidada "LUCRO BAR GERAL"
        if (titleUpper.includes('LUCRO BAR GERAL')) {
            const firstTab = sheetTabs[0];
            const dataRes = await sheets.spreadsheets.values.get({
                spreadsheetId: req.params.id,
                range: `'${firstTab}'!A1:M200`
            });
            const rows = dataRes.data.values || [];
            const events = [];
            let currentMonth = 'GERAL';
            const monthsList = ['JANEIRO', 'FEVEREIRO', 'MARÇO', 'MARCO', 'ABRIL', 'MAIO', 'JUNHO', 'JULHO', 'AGOSTO', 'SETEMBRO', 'OUTUBRO', 'NOVEMBRO', 'DEZEMBRO'];

            for (const row of rows) {
                const col0 = (row[0] || '').trim();
                const col1 = (row[1] || '').trim();
                const upper0 = col0.toUpperCase();

                if (!col0 && !col1) continue;

                // Detecta cabeçalho de mês
                const foundMonth = monthsList.find(m => upper0 === m || upper0.startsWith(m + ' '));
                if (foundMonth && !col1) {
                    currentMonth = upper0;
                    continue;
                }

                // Ignora linhas de cabeçalho de tabela ou totais
                if (upper0 === 'EVENTO' || upper0.startsWith('TOTAL') || upper0.startsWith('MÉDIA') || upper0.startsWith('MEDIA')) {
                    continue;
                }

                // Linha válida de evento (tem nome e pelo menos data ou valores financeiros)
                if (col0 && (col1 || row[2] || row[6] || row[8])) {
                    events.push({
                        month: currentMonth,
                        evento: col0,
                        data: col1 || '-',
                        saidaBebidas: row[2] || 'R$ 0,00',
                        saidaVariados: row[3] || 'R$ 0,00',
                        retornoBebidas: row[4] || 'R$ 0,00',
                        retornoVariados: row[5] || 'R$ 0,00',
                        lucroBar: row[6] || 'R$ 0,00',
                        sistema: row[7] || 'R$ 0,00',
                        lucroFinal: row[8] || row[6] || 'R$ 0,00'
                    });
                }
            }

            return res.json({
                isLucroBarGeral: true,
                title: sheetTitle,
                events
            });
        }

        // CASO B: Planilha Interna Stratus ("[Evento] - Stratus" com aba "Estoque")
        const isInternalStratus = /\s*-\s*STRATUS$/i.test(sheetTitle.trim());
        const estoqueTab = sheetTabs.find(t => t.toUpperCase().includes('ESTOQUE'));

        if (isInternalStratus && estoqueTab) {
            const dataRes = await sheets.spreadsheets.values.get({
                spreadsheetId: req.params.id,
                range: `'${estoqueTab}'!A1:K150`
            });
            const rows = dataRes.data.values || [];
            let totalCusto = 0;
            let totalRetorno = 0;
            let totalLucro = 0;

            for (const row of rows) {
                const labelB = (row[1] || '').trim().toUpperCase();
                // Soma apenas as linhas "Total" de cada fornecedor para não duplicar itens
                if (labelB === 'TOTAL') {
                    totalCusto += parseBRL(row[7]);   // Coluna H: TOTAL CUSTO
                    totalRetorno += parseBRL(row[8]); // Coluna I: RETORNO
                    totalLucro += parseBRL(row[9]);   // Coluna J: LUCRO
                }
            }

            // Fallback caso não exista linha "Total" explícita
            if (totalRetorno === 0 && totalCusto === 0) {
                for (const row of rows) {
                    const qtd = parseBRL(row[6]); // Coluna G: QTD
                    const labelB = (row[1] || '').trim().toUpperCase();
                    if (qtd > 0 && labelB !== 'ITEM' && labelB !== 'TOTAL') {
                        totalCusto += parseBRL(row[7]);
                        totalRetorno += parseBRL(row[8]);
                        totalLucro += parseBRL(row[9]);
                    }
                }
            }

            return res.json({
                isLucroBarGeral: false,
                title: sheetTitle,
                isClientRepass: false,
                bruto: formatBRL(totalRetorno),
                insumos: formatBRL(totalCusto),
                maoDeObra: 'R$ 0,00',
                operacional: 'R$ 0,00',
                sistema: 'R$ 0,00',
                lucroLiquido: formatBRL(totalLucro || (totalRetorno - totalCusto)),
                repasseCliente: 'R$ 0,00'
            });
        }

        // CASO C: Planilha de Operação / Cliente ("Bar - [Evento]")
        const targetTab = sheetTabs.find(t => /FECHAMENTO|RESUMO|DRE|BAR/i.test(t)) || sheetTabs[0];
        const dataRes = await sheets.spreadsheets.values.get({
            spreadsheetId: req.params.id,
            range: `'${targetTab}'!A1:P150`
        });
        const rows = dataRes.data.values || [];

        let bruto = 0;
        let insumos = 0;
        let maoDeObra = 0;
        let operacional = 0;
        let sistema = 0;
        let lucroLiquido = 0;
        let repasseCliente = 0;

        for (const row of rows) {
            for (let c = 0; c < row.length; c++) {
                const cell = (row[c] || '').trim().toUpperCase();
                if (!cell) continue;

                // Procura o valor numérico na célula adjacente (direita ou 2 colunas à direita)
                const nextVal = parseBRL(row[c + 1]) || parseBRL(row[c + 2]);

                if ((cell.includes('BRUTO') || cell.includes('RETORNO TOTAL') || cell.includes('FATURAMENTO')) && nextVal > 0 && bruto === 0) {
                    bruto = nextVal;
                } else if ((cell.includes('INSUMO') || cell.includes('DESPESAS GERAL') || cell.includes('CUSTO PRODUTO')) && nextVal > 0 && insumos === 0) {
                    insumos = nextVal;
                } else if ((cell.includes('MÃO DE OBRA') || cell.includes('MAO DE OBRA') || cell.includes('EQUIPE') || cell.includes('STAFF')) && nextVal > 0 && maoDeObra === 0) {
                    maoDeObra = nextVal;
                } else if ((cell.includes('OPERACIONAL') || cell.includes('ESTRUTURA')) && nextVal > 0 && operacional === 0) {
                    operacional = nextVal;
                } else if ((cell.includes('SISTEMA') || cell.includes('MAQUINA') || cell.includes('MÁQUINA') || cell.includes('TAXA')) && nextVal > 0 && sistema === 0) {
                    sistema = nextVal;
                } else if ((cell.includes('LUCRO LÍQUIDO') || cell.includes('LUCRO LIQUIDO') || cell.includes('LUCRO BAR') || cell.includes('LUCRO FINAL')) && nextVal > 0 && lucroLiquido === 0) {
                    lucroLiquido = nextVal;
                } else if ((cell.includes('REPASSE') || cell.includes('PRODUÇÃO') || cell.includes('CLIENTE')) && nextVal > 0 && repasseCliente === 0) {
                    repasseCliente = nextVal;
                }
            }
        }

        const isClientRepass = repasseCliente > 0 || /^BAR\s*-\s*/i.test(sheetTitle.trim());

        res.json({
            isLucroBarGeral: false,
            title: sheetTitle,
            isClientRepass,
            bruto: formatBRL(bruto),
            insumos: formatBRL(insumos),
            maoDeObra: formatBRL(maoDeObra),
            operacional: formatBRL(operacional),
            sistema: formatBRL(sistema),
            lucroLiquido: formatBRL(lucroLiquido),
            repasseCliente: formatBRL(repasseCliente || lucroLiquido)
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 3. Rota para Listar Pastas e Comprovantes (Navegação)
app.get('/api/financial-docs', async (req, res) => {
    try {
        const folderId = req.query.folderId || DRIVE_FOLDER_ID;
        const auth = getGoogleAuth(['https://www.googleapis.com/auth/drive.readonly']);
        const drive = google.drive({ version: 'v3', auth: await auth.getClient() });
        const response = await drive.files.list({
            q: `'${folderId}' in parents and trashed = false`,
            fields: 'files(id, name, mimeType, createdTime, webViewLink)',
            orderBy: 'folder, createdTime desc'
        });
        res.json(response.data.files || []);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 4. Rota para Criar uma Nova Pasta
app.post('/api/create-folder', async (req, res) => {
    try {
        const { folderName, parentId } = req.body;
        const targetParent = parentId || DRIVE_FOLDER_ID;
        const auth = getGoogleAuth(['https://www.googleapis.com/auth/drive.file']);
        const drive = google.drive({ version: 'v3', auth: await auth.getClient() });

        const response = await drive.files.create({
            requestBody: {
                name: folderName,
                mimeType: 'application/vnd.google-apps.folder',
                parents: [targetParent]
            },
            fields: 'id, name, mimeType, createdTime'
        });
        res.json(response.data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// 5. Rota para Upload de Ficheiros na Pasta Atual
app.post('/api/upload-doc', upload.single('file'), async (req, res) => {
    try {
        const targetFolder = req.body.folderId || DRIVE_FOLDER_ID;
        const auth = getGoogleAuth(['https://www.googleapis.com/auth/drive.file']);
        const drive = google.drive({ version: 'v3', auth: await auth.getClient() });
        const bufferStream = new stream.PassThrough();
        bufferStream.end(req.file.buffer);

        const response = await drive.files.create({
            requestBody: { name: req.file.originalname, parents: [targetFolder] },
            media: { mimeType: req.file.mimetype, body: bufferStream },
            fields: 'id, name, mimeType, createdTime, webViewLink'
        });
        res.json(response.data);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Inicia o servidor localmente; na Vercel o module.exports assume o controle
if (process.env.NODE_ENV !== 'production') {
    app.listen(PORT, () => console.log(`Servidor a correr em http://localhost:${PORT}`));
}

module.exports = app;