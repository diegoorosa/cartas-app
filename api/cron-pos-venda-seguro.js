// ARQUIVO: api/cron-pos-venda-seguro.js (cópia espelhada em netlify/functions/cron-pos-venda-seguro.js)
// Executa a cada 15 min via Vercel Cron (e Netlify Scheduled Functions)
// E-mail pós-venda de seguro viagem: 1h após a compra de um documento de
// viagem aprovado, agradece e oferece o seguro viagem (Real, afiliado).
// Envia UMA vez por pedido — controle na tabela pos_venda_seguro_enviado.

const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const SITE_URL = process.env.SITE_URL || 'https://www.cartasapp.com.br';
const INTERNAL_SECRET = process.env.INTERNAL_FUNCTION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;

const MAX_SENDS = 50; // limite de segurança por execução
const WINDOW_MIN_HOURS = 1; // só pedidos pagos há mais de 1h
const WINDOW_MAX_HOURS = 4; // ...e há menos de 4h (não dispara para compras antigas)

exports.handler = async (event) => {
  // Permite execução agendada (Vercel Cron) OU manual com secret.
  // Se CRON_SECRET estiver configurado, a Vercel envia "Authorization: Bearer <CRON_SECRET>"
  // automaticamente e chamadas anônimas passam a ser recusadas.
  const authHeader = event.headers['x-internal-secret'] || event.headers['authorization'];
  const CRON_SECRET = process.env.CRON_SECRET;
  const isManualCall = authHeader === INTERNAL_SECRET || authHeader === `Bearer ${INTERNAL_SECRET}`;
  const isVercelCron = !!CRON_SECRET && authHeader === `Bearer ${CRON_SECRET}`;
  const isScheduledRun = !CRON_SECRET && !event.headers['x-internal-secret'] && !event.headers['authorization'];

  if (!isManualCall && !isVercelCron && !isScheduledRun) {
    console.warn('Tentativa de acesso não autorizado ao cron-pos-venda-seguro');
    return { statusCode: 401, body: 'Unauthorized' };
  }

  console.log('[cron-pos-venda-seguro] Iniciando verificação de pós-venda...');

  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

  try {
    const now = Date.now();
    const windowStart = new Date(now - WINDOW_MAX_HOURS * 60 * 60 * 1000).toISOString();
    const windowEnd = new Date(now - WINDOW_MIN_HOURS * 60 * 60 * 1000).toISOString();

    // 1. Pedidos de viagem gerados (doc gerado = pagamento aprovado, convenção
    // usada também pelo cron-abandoned-cart) dentro da janela de 1–4h.
    const { data: generations, error: genError } = await supabase
      .from('generations')
      .select('order_id, slug, input_json, created_at')
      .ilike('slug', '%viagem%')
      .gte('created_at', windowStart)
      .lte('created_at', windowEnd)
      .order('created_at', { ascending: true })
      .limit(MAX_SENDS);

    if (genError) {
      console.error('[cron-pos-venda-seguro] Erro ao buscar generations:', genError);
      return { statusCode: 500, body: 'Erro ao buscar pedidos' };
    }

    if (!generations || generations.length === 0) {
      console.log('[cron-pos-venda-seguro] Nenhum pedido de viagem na janela 1–4h');
      return { statusCode: 200, body: JSON.stringify({ sent: 0, skipped: 0, errors: 0, message: 'Nada na janela' }) };
    }

    // Deduplica por order_id (mantém a geração mais antiga) e exclui testes admin.
    const byOrder = new Map();
    for (const g of generations) {
      if (!g.order_id || String(g.order_id).startsWith('admin-')) continue;
      if (!byOrder.has(g.order_id)) byOrder.set(g.order_id, g);
    }
    const orderIds = [...byOrder.keys()];
    if (orderIds.length === 0) {
      return { statusCode: 200, body: JSON.stringify({ sent: 0, skipped: 0, errors: 0, message: 'Só pedidos admin na janela' }) };
    }

    // 2. Quem já recebeu o e-mail (garantia de envio único).
    const { data: alreadySent, error: sentError } = await supabase
      .from('pos_venda_seguro_enviado')
      .select('order_id')
      .in('order_id', orderIds);
    if (sentError) {
      console.error('[cron-pos-venda-seguro] Erro ao consultar pos_venda_seguro_enviado:', sentError);
      return { statusCode: 500, body: 'Erro ao consultar controle de envio' };
    }
    const sentSet = new Set((alreadySent || []).map((r) => r.order_id));

    // 3. Checagem de pagamento aprovado no checkout_intents (cinto e suspensório:
    // generations já só existe após pagamento aprovado, mas confirma o status).
    const { data: intents } = await supabase
      .from('checkout_intents')
      .select('order_id, payload')
      .in('order_id', orderIds);
    const intentByOrder = new Map((intents || []).map((i) => [i.order_id, i.payload || {}]));

    let sent = 0;
    let skipped = 0;
    let errors = 0;

    for (const orderId of orderIds) {
      if (sentSet.has(orderId)) { skipped++; continue; }
      const gen = byOrder.get(orderId);

      const payload = intentByOrder.get(orderId);
      if (payload && payload._payment_status && payload._payment_status !== 'approved') {
        console.log(`[cron-pos-venda-seguro] Pedido ${orderId} com status ${payload._payment_status}, pulando`);
        skipped++;
        continue;
      }

      const email = (gen.input_json?.email || gen.input_json?.email_cliente || '').trim().toLowerCase();
      if (!email || !email.includes('@')) {
        console.warn(`[cron-pos-venda-seguro] Pedido ${orderId} sem e-mail válido, pulando`);
        skipped++;
        continue;
      }

      // Link de download: SÓ se já existir no payload do pedido. Nunca inventar URL.
      let downloadLink = null;
      if (payload) {
        for (const key of ['download_url', 'recovery_link', 'document_url', 'link']) {
          const v = payload[key];
          if (typeof v === 'string' && v.startsWith('https://www.cartasapp.com.br/')) { downloadLink = v; break; }
        }
      }

      try {
        // 4. Envia o e-mail (com retry).
        let emailSent = false;
        let attempts = 0;
        while (attempts < 3 && !emailSent) {
          attempts++;
          try {
            const resp = await fetch(`${SITE_URL}/api/send-email`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Internal-Secret': INTERNAL_SECRET },
              body: JSON.stringify({
                order_id: orderId,
                email_to: email,
                slug: gen.slug,
                pos_venda_seguro_mode: true,
                ...(downloadLink ? { download_link: downloadLink } : {}),
              }),
              signal: AbortSignal.timeout(8000),
            });
            if (resp.ok) emailSent = true;
            else throw new Error(`send-email HTTP ${resp.status}`);
          } catch (e) {
            if (attempts >= 3) throw e;
            await new Promise((r) => setTimeout(r, 2000 * attempts));
          }
        }
        if (!emailSent) throw new Error('Falha ao enviar e-mail após tentativas');

        // 5. Registra o envio SÓ DEPOIS do envio confirmado (falha aqui = tenta
        // de novo na próxima execução; duplicado só se o registro falhar).
        const { error: insertError } = await supabase
          .from('pos_venda_seguro_enviado')
          .insert({ order_id: orderId, email, sent_at: new Date().toISOString() });
        if (insertError) {
          // 409 = outra execução já registrou (corrida) — considera enviado.
          if (insertError.code === '23505' || String(insertError.message || '').includes('duplicate')) {
            console.log(`[cron-pos-venda-seguro] Pedido ${orderId} já registrado por outra execução`);
          } else {
            console.error(`[cron-pos-venda-seguro] ERRO ao registrar envio do pedido ${orderId}:`, insertError);
            throw new Error(`Falha ao registrar envio: ${insertError.message}`);
          }
        }

        sent++;
        sentSet.add(orderId);
        console.log(`[cron-pos-venda-seguro] ✅ E-mail pós-venda enviado para pedido ${orderId} (${email})`);
      } catch (e) {
        console.error(`[cron-pos-venda-seguro] Erro processando pedido ${orderId}:`, e);
        errors++;
      }

      await new Promise((r) => setTimeout(r, 500));
    }

    return {
      statusCode: 200,
      body: JSON.stringify({ sent, skipped, errors, total_found: orderIds.length, timestamp: new Date().toISOString() }),
    };
  } catch (e) {
    console.error('[cron-pos-venda-seguro] Erro fatal:', e);
    return { statusCode: 500, body: JSON.stringify({ error: e.message }) };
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
