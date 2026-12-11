// Helper de autenticação do acesso de teste (admin) do CartasApp.
// O token NUNCA é guardado aqui nem em nenhum arquivo: ele vive apenas na
// variável de ambiente CARTASAPP_ADMIN_TOKEN (Vercel/Netlify, Production).
// Sem a variável configurada, o bypass simplesmente não existe.
// A sessão admin é um cookie HttpOnly assinado com o próprio token (HMAC),
// válido por 8h. Sem estado no servidor e sem tabela no Supabase.
'use strict';

const crypto = require('crypto');

const ADMIN_COOKIE = 'cartasapp_admin';
const ADMIN_ORDER_PREFIX = 'admin-';
const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60; // 8h

function getSecret() {
    const s = process.env.CARTASAPP_ADMIN_TOKEN;
    return (typeof s === 'string' && s.length > 0) ? s : null;
}

// Comparação em tempo constante, via hash (não vaza o tamanho do token).
function safeEqual(a, b) {
    const ha = crypto.createHash('sha256').update(String(a)).digest();
    const hb = crypto.createHash('sha256').update(String(b)).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function verifyAdminToken(token) {
    const secret = getSecret();
    if (!secret || typeof token !== 'string' || !token) return false;
    return safeEqual(token, secret);
}

function signSession(exp) {
    return crypto.createHmac('sha256', getSecret()).update('cartasapp-admin:' + exp).digest('hex');
}

function createAdminSessionCookie() {
    const exp = Math.floor(Date.now() / 1000) + SESSION_MAX_AGE_SECONDS;
    const value = exp + '.' + signSession(exp);
    return ADMIN_COOKIE + '=' + value + '; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=' + SESSION_MAX_AGE_SECONDS;
}

function clearAdminSessionCookie() {
    return ADMIN_COOKIE + '=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0';
}

function parseCookies(event) {
    const raw = (event && event.headers && (event.headers.cookie || event.headers.Cookie)) || '';
    const out = {};
    raw.split(';').forEach(function (part) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    });
    return out;
}

// Retorna o expiry (unix) da sessão admin do request, ou null.
function getAdminExpiry(event) {
    const secret = getSecret();
    if (!secret) return null;
    const value = parseCookies(event)[ADMIN_COOKIE];
    if (!value) return null;
    const parts = value.split('.');
    if (parts.length !== 2) return null;
    const exp = parseInt(parts[0], 10);
    if (!exp || exp * 1000 < Date.now()) return null;
    const expected = signSession(exp);
    const a = Buffer.from(parts[1], 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length) return null;
    return crypto.timingSafeEqual(a, b) ? exp : null;
}

function isAdminRequest(event) {
    return getAdminExpiry(event) !== null;
}

module.exports = {
    ADMIN_COOKIE: ADMIN_COOKIE,
    ADMIN_ORDER_PREFIX: ADMIN_ORDER_PREFIX,
    SESSION_MAX_AGE_SECONDS: SESSION_MAX_AGE_SECONDS,
    verifyAdminToken: verifyAdminToken,
    createAdminSessionCookie: createAdminSessionCookie,
    clearAdminSessionCookie: clearAdminSessionCookie,
    getAdminExpiry: getAdminExpiry,
    isAdminRequest: isAdminRequest
};
