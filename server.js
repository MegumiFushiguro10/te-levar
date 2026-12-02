// --- START OF FILE server.js ---
require('dotenv').config();
const path = require('path');
const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');

// 1. Importação das rotas
const chatRoutes = require('./routes/chatRoutes');
const authRoutes = require('./routes/authRoutes');
const documentRoutes = require('./routes/documentRoutes');
const analyticsRoutes = require('./routes/analyticsRoutes');

// 2. Configurações iniciais
const app = express();
app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Hospeda o front-end (pasta /public) automaticamente
app.use(express.static(path.join(__dirname, 'public')));

// 3. Conexão com o MongoDB Atlas (a promise nunca rejeita: o health check reporta o estado real)
const conexaoDb = mongoose.connect(process.env.MONGO_URI)
    .then(() => { console.log('📦 Conectado ao MongoDB Atlas!'); return true; })
    .catch((err) => { console.error('❌ Erro no banco:', err.message); return false; });

// =================================================================
// 🩺 HEALTH CHECK (rota PÚBLICA, sem JWT) — GET /api/health
// Faz um ping real no MongoDB (não só olha o readyState).
// 200 = tudo ok | 503 = API no ar, mas banco fora (a plataforma pode reiniciar)
// =================================================================
app.get('/api/health', async (req, res) => {
    const inicio = Date.now();
    let bancoDeDados = 'desconectado';

    try {
        // Em ambientes serverless (Vercel) a 1ª requisição pode chegar antes da conexão terminar
        if (mongoose.connection.readyState === 2) {
            await Promise.race([conexaoDb, new Promise((r) => setTimeout(r, 3000))]);
        }
        if (mongoose.connection.readyState === 1) {
            await Promise.race([
                mongoose.connection.db.command({ ping: 1 }),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout no ping')), 3000))
            ]);
            bancoDeDados = 'conectado';
        }
    } catch (erro) {
        console.error('🩺 Health check: falha no ping do MongoDB:', erro.message);
    }

    const ok = bancoDeDados === 'conectado';
    return res.status(ok ? 200 : 503).json({
        status: ok ? 'ok' : 'erro',
        bancoDeDados,
        latenciaMs: Date.now() - inicio,
        uptimeSegundos: Math.round(process.uptime()),
        timestamp: new Date().toISOString()
    });
});

// 4. Apontamento de rotas
app.use('/api/auth', authRoutes);
app.use('/api/chat', chatRoutes);
app.use('/api/chat', documentRoutes);   // POST /api/chat/documento
app.use('/api/analytics', analyticsRoutes);

// 404 para rotas de API inexistentes (em JSON, não HTML)
app.use('/api', (req, res) => res.status(404).json({ erro: 'Rota não encontrada.' }));

// 5. Tratamento de erros (Multer, JSON inválido etc.) — precisa ser o ÚLTIMO middleware
app.use((err, req, res, next) => {
    if (err.name === 'MulterError' && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ erro: 'O arquivo é muito pesado! Limite: 5MB para imagens e 10MB para documentos.' });
    }
    if (err) {
        return res.status(err.status || 400).json({ erro: err.message });
    }
    next();
});

// 6. Inicialização (na Vercel o app é apenas exportado; localmente sobe na porta)
const PORTA = process.env.PORT || 3000;
if (require.main === module) {
    app.listen(PORTA, () => {
        console.log(`🚀 Servidor rodando na porta ${PORTA}`);
        console.log(`🌐 Acesse seu site em: http://localhost:${PORTA}`);
    });
}

module.exports = app;