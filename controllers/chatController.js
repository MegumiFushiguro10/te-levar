const { GoogleGenerativeAI } = require('@google/generative-ai');
const cloudinary = require('cloudinary').v2;
const Mensagem = require('../models/Mensagem');
const Jogador = require('../models/Jogador');
const { buscarHistoricoGemini, salvarPar, tokensDe } = require('../utils/historico');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
// Troque o modelo pelo .env se o Google aposentar este (GEMINI_MODEL=...)
const MODELO = process.env.GEMINI_MODEL || 'gemini-2.0-flash';

// Se existir CLOUDINARY_URL o SDK já se configura sozinho; senão usa as 3 variáveis
if (process.env.CLOUDINARY_CLOUD_NAME) {
    cloudinary.config({
        cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
        api_key: process.env.CLOUDINARY_API_KEY,
        api_secret: process.env.CLOUDINARY_API_SECRET
    });
}

// ============================================================================
// 1. REGRAS DO JOGO E DECLARAÇÃO DAS FERRAMENTAS (TOOLS)
// ============================================================================
const systemInstruction = `Você é o Guardião de um cofre de conhecimento místico. 
Suas habilidades:
1. Propor charadas de tecnologia. Se o usuário acertar, chame a ferramenta adicionarXP com 50 pontos. Se pedir resposta, revele e chame a ferramenta tirando 10 pontos (quantidade: -10).
2. Você tem a habilidade de manipular o tempo. Se o usuário perguntar o clima ou a temperatura de alguma cidade, chame a ferramenta buscarClimaTempoReal.
Lembre-se do que o jogador contou na conversa (como o nome dele).
Responda sempre mantendo sua postura de Guardião enigmático.`;

const adicionarXPTool = {
    name: 'adicionarXP',
    description: 'Adiciona ou remove pontos de experiência (XP) do jogador.',
    parameters: {
        type: 'OBJECT',
        properties: {
            nickname: { type: 'STRING', description: 'O nickname do jogador.' },
            quantidade: { type: 'NUMBER', description: 'A quantidade de XP (positiva ou negativa).' }
        },
        required: ['nickname', 'quantidade']
    }
};

const climaTool = {
    name: 'buscarClimaTempoReal',
    description: 'Obtém a temperatura exata e o clima atual de uma cidade.',
    parameters: {
        type: 'OBJECT',
        properties: {
            cidade: { type: 'STRING', description: 'O nome da cidade. Ex: Assis Chateaubriand, Tokyo.' }
        },
        required: ['cidade']
    }
};

const ferramentasDoIA = { functionDeclarations: [adicionarXPTool, climaTool] };

// ============================================================================
// 2. FUNÇÕES LOCAIS (BACK-END ACTIONS)
// ============================================================================

// Ação 1: Banco de Dados (XP)
async function adicionarXP(nickname, quantidade) {
    try {
        // Trava de segurança: a IA (ou um prompt malicioso) não pode dar/tirar XP absurdo
        const xp = Math.max(-50, Math.min(50, Number(quantidade) || 0));
        const jogador = await Jogador.findOneAndUpdate(
            { nickname: String(nickname).trim() },
            { $inc: { xp }, $set: { dataAtualizacao: new Date() } },
            { new: true, upsert: true }
        );
        return { sucesso: true, nickname: jogador.nickname, xpTotal: jogador.xp };
    } catch (erro) {
        return { sucesso: false, erro: erro.message };
    }
}

// Ação 2: API Externa (Clima)
async function buscarClimaTempoReal(cidade) {
    try {
        const url = `https://api.openweathermap.org/data/2.5/weather?q=${encodeURIComponent(cidade)}&units=metric&lang=pt_br&appid=${process.env.WEATHER_API_KEY}`;
        const resposta = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!resposta.ok) throw new Error('Cidade não encontrada ou erro na API');

        const dados = await resposta.json();
        return {
            cidade: dados.name,
            temperatura: `${dados.main.temp.toFixed(1)}°C`,
            descricao: dados.weather[0].description
        };
    } catch (erro) {
        return { erro: true, mensagem: erro.message };
    }
}

// Despacha a ferramenta pedida pela IA. O nickname vem do TOKEN, nunca do que a IA/usuário digitou.
async function executarFerramenta(chamada, nickname) {
    if (chamada.name === 'adicionarXP') {
        console.log(`🤖 IA solicitou XP (${chamada.args.quantidade}) para: ${nickname}`);
        return adicionarXP(nickname, chamada.args.quantidade);
    }
    if (chamada.name === 'buscarClimaTempoReal') {
        console.log(`🤖 IA solicitou Clima para: ${chamada.args.cidade}`);
        return buscarClimaTempoReal(chamada.args.cidade);
    }
    return { erro: true, mensagem: 'Ferramenta desconhecida.' };
}

function respostaDeErroGemini(erro, res, mensagemPadrao) {
    console.error('❌ Erro:', erro);
    if (erro?.status === 429) {
        return res.status(429).json({ erro: 'O Guardião está sobrecarregado (limite da API). Tente em instantes.' });
    }
    return res.status(500).json({ erro: mensagemPadrao });
}

// ============================================================================
// 3. CONTROLLERS DAS ROTAS
// ============================================================================

// Histórico ao dar F5 (somente do usuário logado)
async function obterHistorico(req, res) {
    try {
        const historico = await Mensagem.find({ usuarioId: req.usuario.id })
            .sort({ dataHora: -1 }).limit(40).select('role parts imagemUrl dataHora -_id').lean();
        return res.status(200).json({ sucesso: true, historico: historico.reverse() });
    } catch (erro) {
        return res.status(500).json({ erro: 'Erro ao buscar pergaminhos antigos.' });
    }
}

async function obterRanking(req, res) {
    try {
        const ranking = await Jogador.find().sort({ xp: -1 }).limit(10).select('nickname xp -_id');
        return res.status(200).json({ sucesso: true, ranking });
    } catch (erro) {
        return res.status(500).json({ sucesso: false, erro: 'Erro ao buscar o Hall da Fama.' });
    }
}

async function conversarChat(req, res) {
    try {
        const pergunta = (req.body?.pergunta || '').trim();
        if (!pergunta) return res.status(400).json({ erro: 'A pergunta é obrigatória.' });

        const { id: usuarioId, nome: nickname } = req.usuario;
        const textoComNome = `[Jogador: ${nickname}] diz: ${pergunta}`;

        // 1) Histórico ANTES de salvar a pergunta atual (senão ela iria duplicada pro Gemini)
        const historico = await buscarHistoricoGemini(usuarioId);

        const model = genAI.getGenerativeModel({ model: MODELO, systemInstruction, tools: [ferramentasDoIA] });
        const chat = model.startChat({ history: historico });

        let result = await chat.sendMessage(textoComNome);
        let tokens = tokensDe(result);

        // 2) Function calling (até 3 rodadas, ex.: clima + XP no mesmo pedido)
        for (let rodada = 0; rodada < 3; rodada++) {
            const chamadas = result.response.functionCalls();
            if (!chamadas || chamadas.length === 0) break;

            const respostasParaIA = [];
            for (const chamada of chamadas) {
                const retorno = await executarFerramenta(chamada, nickname);
                respostasParaIA.push({ functionResponse: { name: chamada.name, response: retorno } });
            }
            result = await chat.sendMessage(respostasParaIA);
            tokens += tokensDe(result);
        }

        const respostaDaIA = result.response.text();
        console.log(`🪙 Tokens nesta interação: ${tokens}`);

        // 3) Só salva depois do sucesso (sem mensagens "órfãs" quando a IA falha)
        await salvarPar(usuarioId, textoComNome, respostaDaIA, { tokens });

        return res.status(200).json({ sucesso: true, resposta: respostaDaIA });
    } catch (erro) {
        return respostaDeErroGemini(erro, res, 'Amnésia do servidor. Erro interno.');
    }
}

async function limparHistorico(req, res) {
    try {
        const { deletedCount } = await Mensagem.deleteMany({ usuarioId: req.usuario.id });
        return res.status(200).json({ sucesso: true, mensagem: 'Histórico limpo!', apagadas: deletedCount });
    } catch (erro) {
        return res.status(500).json({ erro: 'Falha na remoção.' });
    }
}

// ============================================================================
// CHAT COM VISÃO (Imagem + Texto)
// ============================================================================
function uploadParaCloudinary(buffer) {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream({ folder: 'arena_chatbot' }, (erro, resultado) => {
            if (resultado) resolve(resultado);
            else reject(erro);
        });
        stream.end(buffer);
    });
}

async function conversarComVisao(req, res) {
    try {
        const pergunta = (req.body?.pergunta || '').trim();
        if (!req.file) return res.status(400).json({ erro: 'Nenhuma imagem foi enviada pelo Front-end!' });
        if (!pergunta) return res.status(400).json({ erro: 'Você precisa enviar uma pergunta junto com a imagem.' });

        const { id: usuarioId, nome: nickname } = req.usuario;
        console.log(`📸 Imagem de ${nickname}: enviando ao Cloudinary e analisando com o Gemini...`);

        const model = genAI.getGenerativeModel({ model: MODELO, systemInstruction });
        const imagemParaGemini = {
            inlineData: { data: req.file.buffer.toString('base64'), mimeType: req.file.mimetype }
        };

        // Upload e análise em paralelo. Se SÓ o Cloudinary falhar, a IA ainda responde.
        const [upload, analise] = await Promise.allSettled([
            uploadParaCloudinary(req.file.buffer),
            model.generateContent([pergunta, imagemParaGemini])
        ]);

        if (analise.status === 'rejected') throw analise.reason;

        let urlImagem = null;
        if (upload.status === 'fulfilled') urlImagem = upload.value.secure_url;
        else console.error('⚠️ Falha no Cloudinary (seguindo sem a URL):', upload.reason?.message || upload.reason);

        const respostaDaIA = analise.value.response.text();
        const tokens = tokensDe(analise.value);
        console.log(`🪙 Tokens nesta interação: ${tokens}`);

        // (Bug antigo: havia um `return` ANTES deste bloco, então nada era salvo e a foto sumia no F5)
        await salvarPar(usuarioId, `[Jogador: ${nickname}] diz (Com Foto): ${pergunta}`, respostaDaIA, { imagemUrl: urlImagem, tokens });

        return res.status(200).json({ sucesso: true, resposta: respostaDaIA, urlImagem });
    } catch (erro) {
        return respostaDeErroGemini(erro, res, 'A visão do Guardião falhou. Tente novamente.');
    }
}

module.exports = { conversarChat, limparHistorico, obterRanking, conversarComVisao, obterHistorico };