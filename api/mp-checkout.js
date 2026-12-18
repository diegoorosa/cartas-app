// ARQUIVO: netlify/functions/mp-checkout.js

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');

// --- RATE LIMIT DO CHECKOUT (dez/2026) ---
// O contador fica no Supabase (tabela public.mp_checkout_rate_limit_hits,
// migração netlify/functions/migrations/003_create_mp_checkout_rate_limit_hits.sql)
// porque o contador em memória era por instância serverless e nunca
// acumulava. O IP é lido como no generate-doc (x-forwarded-for primeiro):
// na Vercel não existe x-nf-client-connection-ip — sem isso, todos os
// pedidos cairiam no mesmo balde 'unknown'.
// Se o Supabase falhar, falha ABERTO (log + permite): o limite é
// anti-abuso, e o checkout nunca pode quebrar por causa dele.
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 min
const RATE_LIMIT_MAX = 10; // 10 checkouts/min/IP
const RATE_LIMIT_TABLE = 'mp_checkout_rate_limit_hits';

function getClientIp(event) {
  const h = (event && event.headers) || {};
  const forwarded = (h['x-forwarded-for'] || '').split(',')[0].trim();
  if (forwarded) return forwarded;
  if (h['x-nf-client-connection-ip']) return h['x-nf-client-connection-ip'];
  if (h['x-real-ip']) return h['x-real-ip'];
  return 'unknown';
}

async function checkRateLimit(ip) {
  try {
    const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
    const windowStart = new Date(Date.now() - RATE_LIMIT_WINDOW_MS).toISOString();
    const { count, error } = await supabase
      .from(RATE_LIMIT_TABLE)
      .select('id', { count: 'exact', head: true })
      .eq('ip', ip)
      .gt('created_at', windowStart);
    if (error) throw error;
    if ((count || 0) >= RATE_LIMIT_MAX) return false;
    const { error: insertError } = await supabase
      .from(RATE_LIMIT_TABLE)
      .insert({ ip });
    if (insertError) throw insertError;
    // Limpeza oportunista (fire-and-forget): apaga registros com mais de 1h.
    supabase
      .from(RATE_LIMIT_TABLE)
      .delete()
      .lt('created_at', new Date(Date.now() - 60 * 60 * 1000).toISOString())
      .then(() => {})
      .catch(() => {});
    return true;
  } catch (e) {
    console.error('[mp-checkout] rate limit (Supabase) falhou — permitindo (fail-open):', e && e.message);
    return true;
  }
}

// Mapeamento de preços completo — extraído para price-map.js (fonte única,
// compartilhada com order-status.js pro valor real da conversão do Ads)
const { PRICE_MAP } = require('./price-map');

// Cupons válidos — % de desconto (0.10 = 10%)
const COUPONS = {
    'VOLTA10': 0.10,      // 10% OFF - recuperação de abandono
    'AGENCIA10': 0.10,    // 10% OFF - cliente de agência de viagem parceira (B2B, sem comissão)
    'BEMVINDO15': 0.15,   // 15% OFF - primeira compra (exemplo futuro)
    'INDICA20': 0.20,     // 20% OFF - indicação (exemplo futuro)
};

// Títulos amigáveis para o item exibido no checkout do Mercado Pago
const TITLE_MAP = {
    'autorizacao-viagem-menor': 'Autorização de Viagem para Menor',
    'notificacao-extrajudicial': 'Notificação Extrajudicial / Cobrança Formal',
    'recibo': 'Recibo de Pagamento / Aluguel / Prestação de Serviços',
    'procuracao-simples': 'Procuração Simples',
    'distrato': 'Distrato de Contrato',
    'contrato-locacao-residencial': 'Contrato de Locação Residencial',
    'declaracao-residencia': 'Declaração de Residência',
    'acordo-confissao-divida': 'Acordo e Confissão de Dívida',
    'autorizacao-passeio-escolar': 'Autorização para Passeio Escolar',
    'autorizacao-retirada-crianca-escola': 'Autorização para Retirada de Criança na Escola',
    'termo-vistoria-imovel': 'Termo de Vistoria de Imóvel',
    'pedido-demissao': 'Pedido de Demissão',
    'termo-entrega-chaves': 'Termo de Entrega de Chaves',
    'autorizacao-atendimento-medico-menor': 'Autorização para Atendimento Médico de Menor',
    'declaracao-renda-autonomo': 'Declaração de Renda — Autônomo',
    'declaracao-comparecimento': 'Declaração de Comparecimento',
    'declaracao-hipossuficiencia': 'Declaração de Hipossuficiência',
    'contrato-prestacao-servicos': 'Contrato de Prestação de Serviços',
};

function tituloAmigavel(slug) {
    if (TITLE_MAP[slug]) return TITLE_MAP[slug];
    return slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/**
 * Grava log de aceite de termos/aviso no Supabase.
 * Não bloqueia o fluxo de pagamento em caso de erro.
 */
async function logConsent(supabase, orderId, payload, event, slug) {
    try {
        if (!payload || !payload.accepted_terms) {
            // Se o front não enviou aceite, não grava nada
            return;
        }

        const headers = event.headers || {};

        const ip =
            headers['x-nf-client-connection-ip'] ||
            (headers['x-forwarded-for'] || '').split(',')[0] ||
            null;

        const userAgent = headers['user-agent'] || null;

        const { error } = await supabase.from('consent_logs').insert({
            order_id: orderId,
            slug: slug || (payload.slug || 'documento'),
            accepted_terms: true,
            terms_version: payload.terms_version || null,
            accepted_at: payload.accepted_at || new Date().toISOString(),
            ip,
            user_agent: userAgent,
            email: payload.email || null,
            telefone: payload.telefone || null
        });

        if (error) {
            console.error('Erro ao salvar consentimento:', error);
        }
    } catch (err) {
        console.error('Exceção ao salvar consentimento:', err);
    }
}

exports.handler = async (event) => {
  console.log("[mp-checkout] INVOCADO - Method: " + event.httpMethod + " | Time: " + new Date().toISOString());
    try {
        if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

        // Rate limiting: 10 req/min/IP (contador compartilhado no Supabase)
        const clientIp = getClientIp(event);
        if (!(await checkRateLimit(clientIp))) {
          return { statusCode: 429, body: 'Too many requests' };
        }

        // CORREÇÃO: Removido captchaToken da extração e da validação
        const { slug, payload, utm, coupon, lead_created_at } = JSON.parse(event.body || '{}');

        // --- ACESSO DE TESTE (ADMIN) ---
        // Se o navegador tem uma sessão admin válida (cookie assinado, ativado
        // em /admin.html com o token da variável CARTASAPP_ADMIN_TOKEN), pula
        // o Mercado Pago e vai direto para o success, com um pedido admin.
        // Não cria checkout_intents (registro de venda) nem preferência no MP.
        // O aceite de termos continua obrigatório no modal — o fluxo normal não muda.
        // O log de consentimento é mantido: o admin marcou o checkbox de termos.
        let _admin = null;
        try { _admin = require('./_admin'); } catch (e) { _admin = null; }
        if (_admin && _admin.isAdminRequest(event)) {
            const _h = event.headers || {};
            const _host = _h['x-forwarded-host'] || _h['host'] || '';
            const _proto = _h['x-forwarded-proto'] || 'https';
            const _reqOrigin = _host ? `${_proto}://${_host}` : '';
            const _baseUrl = _reqOrigin || process.env.SITE_URL || 'https://www.cartasapp.com.br';
            const adminOrderId = _admin.ADMIN_ORDER_PREFIX + crypto.randomUUID();
            console.log('[mp-checkout] pedido admin (teste, sem pagamento):', adminOrderId);
            try {
                const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
                await logConsent(supabaseAdmin, adminOrderId, payload || {}, event, slug);
            } catch (e) { /* não bloqueia o fluxo */ }
            return { statusCode: 200, body: JSON.stringify({ init_point: `${_baseUrl}/success.html?o=${encodeURIComponent(adminOrderId)}&slug=${encodeURIComponent(slug || 'documento')}&s=success&admin=1`, order_id: adminOrderId, admin: true, final_price: 0 }) };
        }

        // Recupera o preço base ou usa o default
        let price = PRICE_MAP[slug] || PRICE_MAP[slug.split('?')[0]] || PRICE_MAP['default'];

        // Aplica cupom se válido
        let appliedCoupon = null;
        let discount = 0;
        if (coupon && COUPONS[coupon]) {
            // Expiração real de 24h para cupom VOLTA10 (recuperação abandono)
            if (coupon === 'VOLTA10' && lead_created_at) {
                const leadCreated = new Date(lead_created_at);
                const hoursDiff = (Date.now() - leadCreated.getTime()) / (1000 * 60 * 60);
                if (hoursDiff > 24) {
                    console.log(`[mp-checkout] Cupom VOLTA10 expirado (${hoursDiff.toFixed(1)}h > 24h), ignorando desconto`);
                    // Ignora cupom, preço normal
                } else {
                    discount = COUPONS[coupon];
                    price = Math.round(price * (1 - discount) * 100) / 100;
                    appliedCoupon = coupon;
                }
            } else {
                discount = COUPONS[coupon];
                price = Math.round(price * (1 - discount) * 100) / 100;
                appliedCoupon = coupon;
            }
        }

        if (!slug) return { statusCode: 400, body: 'Missing slug' };

        const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
        const MP_TOKEN = process.env.MP_ACCESS_TOKEN;
        // Usa o domínio de onde a compra foi feita (host da requisição) para montar
        // back_urls e a URL do webhook. Isso evita mandar o cliente/webhook para um
        // domínio que ainda não aponta para o Vercel (ex.: Netlify pausado). Se não
        // houver host, cai no SITE_URL configurado.
        const _h = event.headers || {};
        const _host = _h['x-forwarded-host'] || _h['host'] || '';
        const _proto = _h['x-forwarded-proto'] || 'https';
        const _reqOrigin = _host ? `${_proto}://${_host}` : '';
        const BASE_URL = _reqOrigin || process.env.SITE_URL || 'https://www.cartasapp.com.br';
        const orderId = crypto.randomUUID();
        console.log('[mp-checkout] order_id gerado:', orderId);

        // Salva a intenção de compra + payload no Supabase para uso posterior no webhook
        try {
            await supabase.from('checkout_intents').insert({
                order_id: orderId,
                slug,
                payload: payload || null,
                utm: utm || null,
                coupon: appliedCoupon,
                discount: discount,
                final_price: price
            });
            console.log('[mp-checkout] checkout_intents salvo com sucesso para order_id:', orderId);
        } catch (e) {
            console.error('[mp-checkout] ERRO ao salvar intent no Supabase:', e);
            // Não bloqueia o fluxo se o log falhar, mas é ideal que funcione
        }

        // NOVO: grava log de consentimento (se houver) – não bloqueia fluxo
        await logConsent(supabase, orderId, payload || {}, event, slug);

        const pref = {
            items: [
                {
                    title: `Documento: ${tituloAmigavel(slug)}`,
                    quantity: 1,
                    currency_id: 'BRL',
                    unit_price: Number(price)
                }
            ],
            // --- BLOQUEIO DE BOLETO COMEÇA AQUI ---
            payment_methods: {
                excluded_payment_types: [
                    { id: "ticket" } // Isso remove Boleto, Lotérica e PEC (pagamentos demorados)
                ],
                installments: 1 // (Opcional) Como é R$ 39,90, força à vista para não parcelarem
            },
            back_urls: {
                success: `${BASE_URL}/success.html?o=${encodeURIComponent(orderId)}&slug=${encodeURIComponent(slug)}&s=success`,
                pending: `${BASE_URL}/success.html?o=${encodeURIComponent(orderId)}&slug=${encodeURIComponent(slug)}&s=pending`,
                failure: `${BASE_URL}/success.html?o=${encodeURIComponent(orderId)}&slug=${encodeURIComponent(slug)}&s=failure`
            },
            auto_return: 'approved',
            external_reference: orderId,
            notification_url: `${BASE_URL}/api/mp-webhook`,
            metadata: { order_id: orderId, slug, utm: utm || {} }
        };

        const r = await fetch('https://api.mercadopago.com/checkout/preferences', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MP_TOKEN}` },
            body: JSON.stringify(pref)
        });

        const data = await r.json();

        if (!r.ok || !data.init_point) {
            console.error('Erro ao criar preferência MP:', data);
            return { statusCode: 400, body: JSON.stringify({ error: 'Falha ao criar pagamento no Mercado Pago', details: data }) };
        }

        return { statusCode: 200, body: JSON.stringify({ init_point: data.init_point, order_id: orderId, applied_coupon: appliedCoupon, final_price: price, discount: discount }) };

    } catch (e) {
        console.error('Erro fatal no checkout:', e);
        return { statusCode: 500, body: JSON.stringify({ error: 'Erro interno no processamento do checkout' }) };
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
