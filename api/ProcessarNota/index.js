const axios = require('axios');
const https = require('https');
const crypto = require('crypto');
const cheerio = require('cheerio');
const { MongoClient } = require('mongodb');

// Cliente criado sob demanda: se faltar MONGODB_URI, o erro aparece na resposta
// em vez de derrubar a Function no carregamento
let client;
function obterCliente() {
    if (!client) {
        const uri = process.env["MONGODB_URI"];
        if (!uri) throw new Error("Variável MONGODB_URI não configurada.");
        // Opções resilientes para evitar sockets zumbis em ambientes Serverless
        client = new MongoClient(uri, {
            maxPoolSize: 5,
            serverSelectionTimeoutMS: 5000,
            socketTimeoutMS: 15000
        });
    }
    return client;
}

// Agente HTTPS sem Keep-Alive para evitar ECONNRESET de firewalls governamentais (SEFAZ)
const httpsAgent = new https.Agent({
    keepAlive: false,
    rejectUnauthorized: false // Evita falha caso a cadeia de certificado da SEFAZ esteja desatualizada
});

function limparTexto(texto) {
    if (!texto) return "";
    return texto
        .toUpperCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();
}

// Converte número no formato brasileiro: "R$ 1.234,56" -> 1234.56
function parseNumeroBR(valor) {
    if (!valor) return 0;
    let s = String(valor).replace(/[^\d,.-]/g, '');
    if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    return parseFloat(s) || 0;
}

// Só permite buscar URLs de órgãos públicos
function urlPermitida(url) {
    try {
        const { protocol, hostname } = new URL(url);
        return ['http:', 'https:'].includes(protocol) && hostname.endsWith('.gov.br');
    } catch {
        return false;
    }
}

// Chave de acesso (44 dígitos): identifica a nota, venha ela por URL ou por HTML
function extrairChave($, url) {
    const doHtml = $('.chave').first().text().replace(/\D/g, '');
    if (doHtml.length === 44) return doHtml;

    let urlTexto = String(url || '');
    try { urlTexto = decodeURIComponent(urlTexto); } catch { /* mantém a original */ }
    const daUrl = urlTexto.match(/(?:[?&](?:p|chNFe)=)(\d{44})/i);
    return daUrl ? daUrl[1] : null;
}

// Função auxiliar com retry automático para baixar o HTML da SEFAZ
async function baixarHtmlNota(url, tentativas = 3) {
    const headersNavegador = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'pt-BR,pt;q=0.9,en-US;q=0.8,en;q=0.7',
        'Cache-Control': 'no-cache',
        'Pragma': 'no-cache',
        'Connection': 'close'
    };

    for (let i = 1; i <= tentativas; i++) {
        try {
            const response = await axios.get(url, {
                headers: headersNavegador,
                httpsAgent: httpsAgent,
                timeout: 15000
            });
            return response.data;
        } catch (err) {
            const isErroRede = err.code === 'ECONNRESET' || err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED';
            if (isErroRede && i < tentativas) {
                await new Promise(resolve => setTimeout(resolve, 1000 * i)); // Aguarda 1s, 2s...
                continue;
            }
            throw new Error(`Falha ao acessar SEFAZ (tentativa ${i}): ${err.message}`);
        }
    }
}

module.exports = async function (context, req) {
    const urlNota = req.body && req.body.url;
    const htmlManual = req.body && req.body.html; // HTML enviado pelo frontend
    const apelidoManual = req.body && req.body.apelido;

    if (!urlNota && !htmlManual) {
        context.res = { status: 400, body: "URL ou HTML da nota não fornecido." };
        return;
    }
    if (htmlManual && typeof htmlManual !== 'string') {
        context.res = { status: 400, body: "O campo 'html' deve ser um texto." };
        return;
    }
    if (!htmlManual && !urlPermitida(urlNota)) {
        context.res = { status: 400, body: "URL inválida. Use o link da SEFAZ (.gov.br)." };
        return;
    }

    try {
        // 1. Usa o HTML manual ou baixa da SEFAZ
        const data = htmlManual ? htmlManual : await baixarHtmlNota(urlNota);
        const $ = cheerio.load(data);
        const textoPagina = $('body').text().replace(/\s+/g, ' ');

        // --- PROCESSAMENTO DE ITENS (antes do banco, para barrar página inválida) ---
        const itens = [];
        for (const el of $('tr[id^="Item"]').get()) {
            const linha = $(el);
            const texto = linha.text().replace(/\s+/g, ' ');
            const descricaoBruta = linha.find('.txtTit').first().text().split('\n')[0].trim();
            if (!descricaoBruta) continue;

            itens.push({
                descricao: limparTexto(descricaoBruta),
                descricao_original: descricaoBruta,
                id_interno: (texto.match(/Código:\s*([A-Z0-9]+)/i) || [])[1] || "N/A",
                quantidade: parseNumeroBR((texto.match(/Qtde\.:\s*([\d,.]+)/i) || [])[1]),
                unidade: (texto.match(/UN:\s*([A-Z0-9]+)/i) || [])[1] || "UN",
                preco_unitario: parseNumeroBR((texto.match(/Vl\.\s*Unit\.:\s*([\d,.]+)/i) || [])[1]),
                preco_total: parseNumeroBR(linha.find('.valor').first().text())
            });
        }

        // Captcha, página de erro ou HTML errado: não grava nada
        if (itens.length === 0) {
            context.res = {
                status: 422,
                body: "Nenhum item encontrado. A página pode ser um captcha, um erro da SEFAZ ou um HTML incompleto."
            };
            return;
        }

        // 2. Conecta ao MongoDB
        const mongo = obterCliente();
        await mongo.connect();
        const db = mongo.db('app_compras');
        const colecao = db.collection('historico_precos');

        // Aplica o dicionário de produtos
        for (const item of itens) {
            if (item.id_interno === "N/A") continue;
            const vinculo = await db.collection('dicionario_produtos').findOne({ ids_vinculados: item.id_interno });
            if (vinculo) item.descricao = vinculo.nome_comum;
        }

        // --- IDENTIFICAÇÃO DA NOTA E DO CNPJ ---
        const chave = extrairChave($, urlNota);

        const formatoCnpj = /\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/;
        let cnpj = ($('.text').text().match(formatoCnpj) || textoPagina.match(formatoCnpj) || [])[0];
        if (!cnpj && chave) {
            // O CNPJ do emitente ocupa as posições 7 a 20 da chave
            cnpj = chave.slice(6, 20).replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
        }
        cnpj = cnpj || "00.000.000/0000-00";

        // --- LÓGICA DE APELIDO INTELIGENTE ---
        const cnpjValido = cnpj !== "00.000.000/0000-00";
        // Verifica ANTES de gravar se o estabelecimento já existia
        const cnpjJaExistia = cnpjValido && !!(await colecao.findOne({ cnpj }, { projection: { _id: 1 } }));

        let nomeFinal;
        if (apelidoManual) {
            nomeFinal = String(apelidoManual).trim().toUpperCase();
        } else {
            const ultimaNotaComApelido = cnpjValido && await colecao.findOne(
                { cnpj, estabelecimento: { $not: /LTDA|S\.A|S\/A|DISTRIBUIDORA/i } },
                { sort: { criado_em: -1 } }
            );

            if (ultimaNotaComApelido) {
                nomeFinal = ultimaNotaComApelido.estabelecimento;
                context.log(`Apelido encontrado para CNPJ ${cnpj}: ${nomeFinal}`);
            } else {
                nomeFinal = $('.txtTopo').first().text().trim() || "Estabelecimento Desconhecido";
            }
        }

        // --- TRATAMENTO DE DATA ---
        const dataMatch = textoPagina.match(/Emissão:\s*(\d{2})\/(\d{2})\/(\d{4})/i)
            || $('.txtCenter').text().match(/(\d{2})\/(\d{2})\/(\d{4})/);
        let dataCompra = dataMatch ? new Date(`${dataMatch[3]}-${dataMatch[2]}-${dataMatch[1]}T12:00:00Z`) : new Date();
        if (isNaN(dataCompra.getTime()) || dataCompra.getFullYear() === 1970) dataCompra = new Date();

        // --- TOTAL ---
        let valorTotalNota = parseNumeroBR($('.totalNFe').first().text())
            || parseNumeroBR($('.txtMax').first().text());
        if (valorTotalNota === 0) valorTotalNota = itens.reduce((acc, item) => acc + item.preco_total, 0);

        const documento = {
            estabelecimento: nomeFinal,
            cnpj,
            data_compra: dataCompra,
            valor_total: parseFloat(valorTotalNota.toFixed(2)),
            itens,
            atualizado_em: new Date()
        };
        // Só grava estes campos quando existem, para não apagar os anteriores
        if (urlNota) documento.url_original = urlNota;
        if (chave) documento.chave_acesso = chave;

        // --- CHAVE ANTI-DUPLICIDADE ---
        // Sem chave de acesso, usa uma "impressão digital" do conteúdo da nota
        if (!chave) {
            documento.hash_nota = crypto.createHash('sha256')
                .update(JSON.stringify([
                    cnpj,
                    dataMatch ? dataMatch[0] : null,
                    documento.valor_total,
                    itens.map(i => [i.id_interno, i.quantidade, i.preco_total])
                ]))
                .digest('hex');
        }

        const criterios = [chave ? { chave_acesso: chave } : { hash_nota: documento.hash_nota }];
        if (urlNota) criterios.push({ url_original: urlNota }); // encontra notas já salvas pelo código antigo

        const existente = await colecao.findOne({ $or: criterios }, { projection: { _id: 1 } });
        if (existente) {
            await colecao.updateOne({ _id: existente._id }, { $set: documento });
        } else {
            await colecao.insertOne({ ...documento, criado_em: new Date() });
        }

        context.res = {
            status: 200,
            body: {
                message: "Nota processada!",
                jaConhecido: !!apelidoManual || cnpjJaExistia,
                estabelecimento: nomeFinal,
                cnpj,
                dados: documento
            }
        };

    } catch (error) {
        context.log.error("Erro em ProcessarNota:", error);
        context.res = { status: 500, body: "Erro interno: " + error.message };
    }
};