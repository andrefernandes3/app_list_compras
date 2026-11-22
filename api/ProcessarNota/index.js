const axios = require('axios');
const https = require('https');
const cheerio = require('cheerio');
const { MongoClient } = require('mongodb');

const uri = process.env["MONGODB_URI"];
// Configura opções resilientes para evitar sockets zumbis em ambientes Serverless
const client = new MongoClient(uri, {
    maxPoolSize: 5,
    serverSelectionTimeoutMS: 5000,
    socketTimeoutMS: 15000
});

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
    const apelidoManual = req.body && req.body.apelido;

    if (!urlNota) {
        context.res = { status: 400, body: "URL da nota não fornecida." };
        return;
    }

    try {
        // 1. Baixa o HTML da SEFAZ com blindagem contra ECONNRESET
        const data = await baixarHtmlNota(urlNota);
        const $ = cheerio.load(data);

        // 2. Conecta ao MongoDB
        await client.connect();
        const db = client.db('app_compras');
        const colecao = db.collection('historico_precos');

        // --- IDENTIFICAÇÃO DO CNPJ ---
        const cnpjBruto = $('.text').text().match(/\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}/);
        const cnpj = cnpjBruto ? cnpjBruto[0] : "00.000.000/0000-00";

        // --- LÓGICA DE APELIDO INTELIGENTE ---
        let nomeFinal;
        if (apelidoManual) {
            nomeFinal = apelidoManual.toUpperCase();
        } else {
            const ultimaNotaComApelido = await colecao.findOne(
                {
                    cnpj: cnpj,
                    estabelecimento: { $not: /LTDA|S\.A|S\/A|DISTRIBUIDORA/i }
                },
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
        const infoGeral = $('.txtCenter').text();
        const dataMatch = infoGeral.match(/(\d{2})\/(\d{2})\/(\d{4})/);
        let dataCompra = dataMatch ? new Date(`${dataMatch[3]}-${dataMatch[2]}-${dataMatch[1]}T12:00:00Z`) : new Date();
        if (isNaN(dataCompra.getTime()) || dataCompra.getFullYear() === 1970) dataCompra = new Date();

        // --- PROCESSAMENTO DE ITENS ---
        const itens = [];
        const linhasItens = $('tr[id^="Item"]').get();

        for (const el of linhasItens) {
            const linha = $(el);
            const texto = linha.text().replace(/\s+/g, ' ');
            const descricaoBruta = linha.find('.txtTit').text().split('\n')[0].trim();
            const idInterno = (texto.match(/Código:\s*([A-Z0-9]+)/i) || [])[1] || "N/A";

            if (descricaoBruta) {
                const vinculo = await db.collection('dicionario_produtos').findOne({ ids_vinculados: idInterno });
                const descricaoFinal = vinculo ? vinculo.nome_comum : limparTexto(descricaoBruta);
                const vTotalItem = parseFloat(linha.find('.valor').text().replace(',', '.')) || 0;

                itens.push({
                    descricao: descricaoFinal,
                    descricao_original: descricaoBruta,
                    id_interno: idInterno,
                    quantidade: parseFloat((texto.match(/Qtde\.:\s*([\d,.]+)/i) || [])[1]?.replace(',', '.') || "0"),
                    unidade: (texto.match(/UN:\s*([A-Z]+)/i) || [])[1] || "UN",
                    preco_unitario: parseFloat((texto.match(/Vl\.\s*Unit\.:\s*([\d,.]+)/i) || [])[1]?.replace(',', '.') || "0"),
                    preco_total: vTotalItem
                });
            }
        }

        let valorTotalNota = parseFloat($('.totalNFe').text().replace(',', '.')) ||
                             parseFloat($('.txtMax').text().replace(',', '.')) || 0;
        if (valorTotalNota === 0) valorTotalNota = itens.reduce((acc, item) => acc + item.preco_total, 0);

        const documento = {
            estabelecimento: nomeFinal,
            cnpj: cnpj,
            data_compra: dataCompra,
            valor_total: parseFloat(valorTotalNota.toFixed(2)),
            itens: itens,
            url_original: urlNota,
            atualizado_em: new Date()
        };

        await colecao.updateOne(
            { url_original: urlNota },
            { $set: documento, $setOnInsert: { criado_em: new Date() } },
            { upsert: true }
        );

        context.res = {
            status: 200,
            body: {
                message: "Nota processada!",
                jaConhecido: !!apelidoManual || (await colecao.countDocuments({ cnpj: cnpj })) > 0,
                estabelecimento: nomeFinal,
                cnpj: cnpj,
                dados: documento
            }
        };

    } catch (error) {
        context.log.error("Erro em ProcessarNota:", error);
        context.res = { status: 500, body: "Erro interno: " + error.message };
    }
};