// POST /api/admin-verify — ativa o acesso de teste (admin) do CartasApp.
// Body JSON: { "token": "<senha>" } -> compara com a variável de ambiente
// CARTASAPP_ADMIN_TOKEN (timing-safe). Se válido, devolve um cookie de sessão
// HttpOnly assinado (8h). O token nunca é guardado no navegador, nunca vai
// para a URL e nunca é registrado em log.
// GET -> { admin: true/false, expires_at } (status da sessão atual).
// POST { "logout": true } -> limpa o cookie.
'use strict';

const { verifyAdminToken, createAdminSessionCookie, clearAdminSessionCookie, getAdminExpiry, SESSION_MAX_AGE_SECONDS } = require('./_admin');

// Rate limit simples em memória (10 req/min/IP), igual ao mp-checkout.
const rateLimitStore = new Map();
const RATE_LIMIT_WINDOW = 60 * 1000;
const RATE_LIMIT_MAX = 10;

function checkRateLimit(ip) {
    const now = Date.now();
    const windowStart = now - RATE_LIMIT_WINDOW;
    const requests = (rateLimitStore.get(ip) || []).filter(function (t) { return t > windowStart; });
    if (requests.length >= RATE_LIMIT_MAX) return false;
    requests.push(now);
    rateLimitStore.set(ip, requests);
    return true;
}

exports.handler = async (event) => {
    try {
        if (event.httpMethod === 'GET') {
            const exp = getAdminExpiry(event);
            if (exp) return { statusCode: 200, body: JSON.stringify({ admin: true, expires_at: new Date(exp * 1000).toISOString() }) };
            return { statusCode: 200, body: JSON.stringify({ admin: false }) };
        }
        if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method not allowed' };

        const clientIp = (event.headers && event.headers['x-nf-client-connection-ip']) || 'unknown';
        if (!checkRateLimit(clientIp)) return { statusCode: 429, body: 'Too many requests' };

        const body = JSON.parse(event.body || '{}');

        if (body.logout) {
            return { statusCode: 200, headers: { 'Set-Cookie': clearAdminSessionCookie() }, body: JSON.stringify({ admin: false }) };
        }

        if (!body.token || typeof body.token !== 'string') {
            return { statusCode: 400, body: JSON.stringify({ error: 'Token não informado' }) };
        }

        if (!verifyAdminToken(body.token)) {
            console.log('[admin-verify] tentativa inválida');
            return { statusCode: 401, body: JSON.stringify({ error: 'Token inválido' }) };
        }

        console.log('[admin-verify] sessão de teste ativada');
        return {
            statusCode: 200,
            headers: { 'Set-Cookie': createAdminSessionCookie() },
            body: JSON.stringify({ admin: true, expires_in: SESSION_MAX_AGE_SECONDS })
        };
    } catch (e) {
        console.error('[admin-verify] erro:', e.message);
        return { statusCode: 500, body: JSON.stringify({ error: 'Erro interno' }) };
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
