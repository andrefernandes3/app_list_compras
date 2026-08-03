const { MongoClient } = require('mongodb');
const nodemailer = require('nodemailer');

module.exports = async function (context, req) {
    let client = new MongoClient(process.env["MONGODB_URI"]);
    
    context.log("DEBUG CONFIGURAÇÃO:", {
        user: process.env.EMAIL_USER ? "DEFINIDO" : "VAZIO",
        pass: process.env.EMAIL_PASS ? "DEFINIDO" : "VAZIO"
    });

    const transporter = nodemailer.createTransport({
        host: process.env.EMAIL_HOST,
        port: process.env.EMAIL_PORT,
        secure: true, // true para porta 465, false para 587 com TLS
        auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS
        }
    });

    try {
        await client.connect();
        const db = client.db('app_compras');
        const alertasCol = db.collection('alertas_preco');

        const pendentes = await alertasCol.find({ status_notificacao: "pendente" }).toArray();

        if (pendentes.length === 0) {
            context.res = { body: "Nenhum alerta pendente para enviar." };
            return;
        }

        // Caso deseje enviar para mais de um Gmail padrão, passe um array ou lista separada por vírgula:
        const emailsPadrao = [
            "andre.fernandes.us.br@gmail.com",
            "adrianofernandes2@gmail.com" // Adicione outros e-mails aqui se quiser
        ];

        for (const alerta of pendentes) {
            const mailOptions = {
                from: process.env.EMAIL_USER, 
                
                // Se o alerta no banco não tiver destinatário, envia para a lista padrão
                to: alerta.email_destinatario || process.env.DESTINATARIOS_GMAIL || emailsPadrao,
                
                // Envia uma cópia para o seu e-mail do remetente
                cc: process.env.EMAIL_USER, 

                subject: `🚨 Oferta encontrada: ${alerta.produto_nome}`,
                html: `
                    <h2>O produto está barato!</h2>
                    <p><b>Produto:</b> ${alerta.produto_nome}</p>
                    <p><b>Loja:</b> ${alerta.loja}</p>
                    <p><b>Preço Atual:</b> R$ ${alerta.preco_atual}</p>
                    <p><b>Preço Histórico:</b> R$ ${alerta.preco_historico}</p>
                    <br>
                    <a href="${alerta.link_compra}">Clique aqui para comprar</a>
                `
            };

            await transporter.sendMail(mailOptions);
            
            await alertasCol.updateOne(
                { _id: alerta._id },
                { $set: { status_notificacao: "enviado" } }
            );
        }

        context.res = { body: `Sucesso! ${pendentes.length} e-mails enviados.` };
    } catch (error) {
        context.log.error("Erro no disparo:", error);
        context.res = { status: 500, body: error.message };
    } finally {
        await client.close();
    }
};