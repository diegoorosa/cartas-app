// ARQUIVO: netlify/functions/mp-webhook.js

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

exports.handler = async (event) => {
  console.log(`[mp-webhook] INVOCADO - Method: ${event.httpMethod} | Time: ${new Date().toISOString()}`);
  // CronÃ´metro global para monitorar timeout do Netlify
  const startTime = Date.now();

  try {
    // 1. Apenas aceita POST
    if (event.httpMethod !== 'POST') return { statusCode: 200, body: 'ok' };

    // VerificaÃ§Ã£o de assinatura do Mercado Pago (HMAC-SHA256)
    const mpSignature = event.headers['x-signature'] || event.headers['X-Signature'];
    const webhookSecret = process.env.MP_WEBHOOK_SECRET;
    if (webhookSecret && mpSignature) {
      const expectedSig = crypto.createHmac('sha256', webhookSecret).update(event.body || '').digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(mpSignature), Buffer.from(expectedSig))) {
        console.warn('MP Webhook: assinatura invÃ¡lida');
        return { statusCode: 401, body: 'Invalid signature' };
      }
    }

    const MP_TOKEN = process.env.MP_ACCESS_TOKEN;
    // Usa o host de onde o webhook chegou (será o mesmo domínio onde a compra
    // foi feita, pois o mp-checkout grava notification_url nesse host). Assim as
    // chamadas internas (generate-doc / send-email) vão para um domínio ativo,
    // não para um domínio que ainda aponta para o Netlify pausado.
    const _h = event.headers || {};
    const _host = _h['x-forwarded-host'] || _h['host'] || '';
    const _proto = _h['x-forwarded-proto'] || 'https';
    const _reqOrigin = _host ? `${_proto}://${_host}` : '';
    const BASE_URL = _reqOrigin || process.env.SITE_URL || 'https://www.cartasapp.com.br';
    const body = JSON.parse(event.body || '{}');
    console.log(`[mp-webhook] Body recebido:`, JSON.stringify(body).substring(0, 500));

    // --- FUNÃÃO AUXILIAR PARA BUSCAR PAGAMENTO NO MERCADO PAGO ---
    async function getPayment(paymentId) {
      const r = await fetch(`https://api.mercadopago.com/v1/payments/${paymentId}`, {
        headers: { Authorization: `Bearer ${MP_TOKEN}` }
      });
      return r.ok ? r.json() : null;
    }

    // 2. Identifica o pagamento no webhook
    let payment = null;

    // Formato payment: {"data":{"id":123}}
    if (body?.data?.id) {
      payment = await getPayment(body.data.id);

    // Formato merchant_order: {"resource":"https://api.mercadolibre.com/merchant_orders/XXX","topic":"merchant_order"}
    } else if (body?.topic === 'merchant_order' && body?.resource) {
      const moMatch = body.resource.match(/\/(\d+)$/);
      if (moMatch) {
        const moId = moMatch[1];
        console.log(`[mp-webhook] Merchant Order recebido: ${moId}`);

        // Busca o merchant_order â tenta mercadopago.com primeiro (onde o token funciona)
        let mo = null;
        try {
          const moR = await fetch(`https://api.mercadopago.com/v1/merchant_orders/${moId}`, {
            headers: { Authorization: `Bearer ${MP_TOKEN}` }
          });
          console.log(`[mp-webhook] merchant_order fetch status: ${moR.status}`);
          if (moR.ok) {
            mo = await moR.json();
          } else {
            const errBody = await moR.text();
            console.log(`[mp-webhook] merchant_order erro body: ${errBody.substring(0, 300)}`);
          }
        } catch (e) { console.log(`[mp-webhook] merchant_order fetch erro: ${e.message}`); }

        if (mo) {
          // Extrai pagamento DIRETO do merchant_order (sem segunda chamada)
          const payments = mo.payments || [];
          console.log(`[mp-webhook] merchant_order id=${mo.id}, status=${mo.status}, payments=${payments.length}, external_reference=${mo.external_reference}`);

          if (payments.length > 0) {
            // Pega pagamento aprovado ou o primeiro
            const approved = payments.find(p => p.status === 'approved');
            const pay = approved || payments[0];
            // Monta objeto payment SEM precisar de segunda chamada Ã  API
            payment = {
              id: pay.id,
              status: pay.status,
              transaction_amount: pay.transaction_amount,
              external_reference: mo.external_reference || pay.external_reference,
              metadata: pay.metadata || {}
            };
            console.log(`[mp-webhook] Payment extraÃ­do: id=${payment.id}, status=${payment.status}, ext_ref=${payment.external_reference}`);
          } else {
            // Sem payments no merchant_order â tenta getPayment direto
            console.log(`[mp-webhook] merchant_order sem payments. Tentando getPayment...`);
            if (mo.external_reference) {
              // Ãltimo recurso: busca por external_reference no Supabase
              console.log(`[mp-webhook] Tentando buscar pagamento via external_reference: ${mo.external_reference}`);
            }
          }
        }
      }
    } else if (body?.id) {
      payment = await getPayment(body.id);
    }

    if (!payment) { console.log('[mp-webhook] Nenhum pagamento encontrado. Body:', JSON.stringify(body).substring(0, 300)); return { statusCode: 200, body: 'no payment found' }; }

    const status = payment.status;
    const orderId = payment.external_reference || (payment.metadata && payment.metadata.order_id);
    const paymentId = payment.id; // MP payment ID para consultas diretas

    if (!orderId) { console.log(`[mp-webhook] Pagamento ${paymentId} sem order_id. Status: ${status}`); return { statusCode: 200, body: 'no order_id' }; }

    console.log(`[mp-webhook] Pagamento ${paymentId} | Status: ${status} | OrderID: ${orderId}`);

    // INICIALIZA SUPABASE (Movido para cima para usar tanto no Rejected quanto no Approved)
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

    // IdempotÃªncia: armazena payment_id no payload JSONB (jÃ¡ que nÃ£o hÃ¡ coluna prÃ³pria)
    try {
      const { data: current } = await supabase
        .from('checkout_intents')
        .select('payload')
        .eq('order_id', orderId)
        .maybeSingle();
      if (current?.payload) {
        current.payload._payment_id = paymentId;
        current.payload._payment_status = status;
        await supabase
          .from('checkout_intents')
          .update({ payload: current.payload })
          .eq('order_id', orderId);
      }
    } catch (e) { console.warn('Falha ao salvar payment_id no payload:', e); }


    // =================================================================
    // TRATAMENTO DE PAGAMENTO RECUSADO (ALERTA PARA O DIEGO)
    // =================================================================
    if (status === 'rejected' || status === 'cancelled') {
      console.log(`Pagamento RECUSADO/CANCELADO para Order ID: ${orderId}. Iniciando alerta...`);
      
      
// Busca dados do cliente no checkout_intents para compor o alerta
      const ciRejected = await supabase.from('checkout_intents').select('payload').eq('order_id', orderId).maybeSingle();
      const payloadRejected = ciRejected.data?.payload || {};
      
      const nomeCliente = payloadRejected.nome || 'Cliente Desconhecido';
      const foneCliente = payloadRejected.telefone || 'Sem telefone';
      const emailCliente = payloadRejected.email || 'Sem e-mail';

      // Tenta enviar o e-mail de alerta para vocÃª
      try {
        await fetch(`${BASE_URL}/api/send-email`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            // ParÃ¢metros especiais para o seu alerta
            email_to: 'diegosch.rosa@gmail.com',
            subject: `ð¨ Venda RECUSADA: ${nomeCliente}`,
            // Se o seu send-email.js suportar 'message' ou 'text', ele vai usar isso.
            // Caso ele espere apenas 'order_id', ele pode enviar um e-mail padrÃ£o, 
            // mas o Assunto acima ajudarÃ¡ vocÃª a identificar.
            message: `ATENÃÃO: Pagamento recusado.\n\nCliente: ${nomeCliente}\nTelefone: ${foneCliente}\nEmail: ${emailCliente}\n\nEntre em contato via WhatsApp para recuperar a venda com Pix Manual.`
          })
        });
        console.log('Alerta de recusa enviado com sucesso para diegosch.rosa@gmail.com');
      } catch (errAlert) {
        console.error('Erro ao enviar alerta de recusa:', errAlert);
      }

      // Retorna 200 para o Mercado Pago nÃ£o ficar reenviando o webhook de recusa
      return { statusCode: 200, body: 'rejected alert sent' };
    }
    // =================================================================
    // FIM DO NOVO BLOCO
    // =================================================================


    // Se nÃ£o for aprovado (e nÃ£o for rejected que jÃ¡ tratamos acima), ignora.
    if (status !== 'approved') return { statusCode: 200, body: 'not approved' };


    // =================================================================
    // BLOCO OTIMIZADO: PAGAMENTO APROVADO (GERAÃÃO DE DOCUMENTO)
    // =================================================================

    // Recupera payload para geraÃ§Ã£o
    console.log('[mp-webhook] Buscando checkout_intents para order_id:', orderId);
    const ci = await supabase.from('checkout_intents').select('payload, slug').eq('order_id', orderId).maybeSingle();
    console.log('[mp-webhook] checkout_intents encontrado:', !!ci.data, 'slug:', (ci.data?.slug) || 'null');
    const payload = ci.data?.payload || null;

    if (!payload) {
      console.log('[mp-webhook] PAYLOAD NAO ENCONTRADO para order_id:', orderId);
      return { statusCode: 200, body: 'no payload found' };
    }
    console.log('[mp-webhook] Payload carregado, menor_nome:', payload.menor_nome || 'AUSENTE');

    payload.order_id = orderId;

    // --- TENTATIVA DE GERAÃÃO (LOOP INTELIGENTE) ---
    // IdempotÃªncia Ã© tratada DENTRO do generate-doc (cache hit retorna cached: true)
    let gerouSucesso = false;
    let docOutput = null;

    for (let i = 1; i <= 3; i++) {
      const elapsed = Date.now() - startTime;
      // Timeout 9s total (deixa 1s de margem pro retorno 10s Netlify)
      if (elapsed > 9000) break;

      try {
        console.log(`Tentativa ${i} de gerar documento...`);
        const ehUltimaDoWebhook = i === 3;
        const rGen = await fetch(`${BASE_URL}/api/generate-doc`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-internal-secret': process.env.INTERNAL_FUNCTION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
          },
          // ultima_tentativa so na 3a do webhook -- antes disso, se a IA nao respondeu,
          // generate-doc NAO cacheia o texto cru, e o polling do success.html tenta de novo.
          body: JSON.stringify({ payload: Object.assign({}, payload, { ultima_tentativa: ehUltimaDoWebhook }), preview: false })
        });

        if (rGen.ok) {
          const result = await rGen.json();
          if (result.output && (!result.ai_pendente || ehUltimaDoWebhook)) {
            gerouSucesso = true;
            docOutput = result.output;
            break;
          }
          console.log(`Tentativa ${i}: IA ainda nao respondeu a tempo, tentando de novo...`);
        } else {
          await new Promise(res => setTimeout(res, 1000));
        }
      } catch (e) {
        console.error(`Erro tentativa ${i}:`, e);
      }
    }

    if (!gerouSucesso) {
      console.error(`FALHA CRÃTICA: NÃ£o foi possÃ­vel gerar o doc para ${orderId}.`);
      return { statusCode: 500, body: 'Failed to generate doc. Retry later.' };
    }

    // --- ENVIO DE E-MAIL PARA O CLIENTE (com timeout wrapper) ---
    // Aguarda ate 4s pelo send-email; se falhar/timeout, loga e segue.
    // Fire-and-forget anterior podia perder o e-mail silenciosamente.
    if (payload.email && payload.email.includes('@')) {
      try {
        const emailPromise = fetch(`${BASE_URL}/api/send-email`, {
          method: 'POST',
          headers: { 
            'Content-Type': 'application/json',
            'X-Internal-Secret': process.env.INTERNAL_FUNCTION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY
          },
          body: JSON.stringify({ order_id: orderId, email_to: payload.email, slug: payload.slug || ci.data?.slug })
        });
        const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('send-email timeout')), 4000));
        const r = await Promise.race([emailPromise, timeout]);
        if (r.ok) {
          console.log('[mp-webhook] Email enviado para:', payload.email);
        } else {
          console.error('[mp-webhook] send-email retornou erro:', r.status);
        }
      } catch (e) {
        console.error('[mp-webhook] Erro ao enviar e-mail (nao bloqueante):', e.message);
      }
    }

    return { statusCode: 200, body: JSON.stringify({ ok: true, cached: false }) };

  } catch (e) {
    console.error('Webhook Fatal:', e.message, e.stack);
    return { statusCode: 500, body: 'Internal Error' };
  }
};


// --- Vercel compatibility wrapper ---
{
  const _netlifyHandler = module.exports && module.exports.handler;
  if (typeof _netlifyHandler === 'function') {
    const _wrapped = require('./_adapter')(_netlifyHandler);
    _wrapped.handler = _netlifyHandler;
    module.exports = _wrapped;
  }
}
