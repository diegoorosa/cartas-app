// Programa de afiliados do CartasApp (26/12/2026).
// Escopo desta leva: SOMENTE autorização de viagem de menor
// (slug 'autorizacao-viagem-menor', R$ 39,90). Comissão de 30% sobre o
// valor final pago, só em venda aprovada e sem reembolso.
// Arquitetura pronta para expandir: basta incluir novos slugs em
// SLUGS_COMISSIONAVEIS — o rastreio por ?ref= já é genérico (utm.js).
//
// Sem tabela nova (limite de funções/tabelas): afiliados e cliques vivem
// na tabela 'leads' com slugs próprios; vendas são lidas de
// 'checkout_intents' (utm.ref + payload._payment_status gravado pelo
// webhook do Mercado Pago). Chave Pix só aparece na listagem admin.
'use strict';

const crypto = require('crypto');

const COMISSAO = 0.30;
const SLUGS_COMISSIONAVEIS = ['autorizacao-viagem-menor'];
const SLUG_AFILIADO = 'afiliado-programa';
const SLUG_CLIQUE = 'afiliado-clique';

function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function round2(n) { return Math.round(Number(n) * 100) / 100; }

// --- CPF/CNPJ: valida dígitos verificadores; guarda só os dígitos ---
function validarCpf(d) {
    if (!/^\d{11}$/.test(d) || /^(\d)\1{10}$/.test(d)) return false;
    for (let t = 9; t < 11; t++) {
        let soma = 0;
        for (let i = 0; i < t; i++) soma += Number(d[i]) * (t + 1 - i);
        if ((soma * 10) % 11 % 10 !== Number(d[t])) return false;
    }
    return true;
}
function validarCnpj(d) {
    if (!/^\d{14}$/.test(d) || /^(\d)\1{13}$/.test(d)) return false;
    for (let t = 12; t < 14; t++) {
        let soma = 0, peso = t - 7;
        for (let i = 0; i < t; i++) { soma += Number(d[i]) * peso--; if (peso < 2) peso = 9; }
        const dig = soma % 11 < 2 ? 0 : 11 - (soma % 11);
        if (dig !== Number(d[t])) return false;
    }
    return true;
}
function validarDocumento(bruto) {
    const d = String(bruto || '').replace(/\D/g, '');
    if (d.length === 11 && validarCpf(d)) return { digitos: d, tipo: 'cpf' };
    if (d.length === 14 && validarCnpj(d)) return { digitos: d, tipo: 'cnpj' };
    return null;
}
function mascararDocumento(payload) {
    const d = String((payload && payload.documento) || '');
    if (!d) return null;
    return (payload.documento_tipo === 'cnpj' ? '**.***.***/****-' : '***.***.***-') + d.slice(-2);
}
function mascararPix(pix) {
    const v = String(pix || '');
    if (v.length <= 4) return '****';
    return v.slice(0, 2) + '***' + v.slice(-2);
}
function tokenConfere(token, hash) {
    if (!token || !hash) return false;
    const a = Buffer.from(sha256(token)), b = Buffer.from(String(hash));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// E-mail transacional pelo mesmo envio do site (Zoho via EMAIL_*).
// Nunca quebra o cadastro: retorna true/false.
async function enviarEmailAfiliado(para, nome, link, painel, boasVindas) {
    try {
        if (!process.env.EMAIL_HOST || !process.env.EMAIL_USER || !process.env.EMAIL_PASS) return false;
        const nodemailer = require('nodemailer');
        const transporter = nodemailer.createTransport({
            host: process.env.EMAIL_HOST, port: 465, secure: true,
            auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
        });
        const primeiro = String(nome || '').trim().split(/\s+/)[0] || '';
        const assunto = boasVindas
            ? 'Bem-vindo ao programa de afiliados do CartasApp — seu link chegou'
            : 'Seu acesso ao painel de afiliado do CartasApp';
        const texto = [
            'Olá' + (primeiro ? ', ' + primeiro : '') + '!',
            '',
            boasVindas ? 'Seu cadastro de afiliado do CartasApp está pronto.' : 'Aqui está o seu acesso ao programa de afiliados do CartasApp (o link anterior do painel deixou de valer).',
            '',
            'Seu link de divulgação (mande para seus clientes):',
            link,
            '',
            'Seu painel de afiliado (link pessoal, não compartilhe com ninguém):',
            painel,
            '',
            'Como você ganha: 30% de comissão por autorização de viagem para menor vendida pelo seu link — R$ 11,97 por venda de R$ 39,90, em venda confirmada e sem reembolso.',
            'Pagamento via Pix todo dia 15, a partir de R$ 30 acumulados (saldo menor acumula para o mês seguinte).',
            'O rastreio vale pela última indicação clicada nos 30 dias anteriores à compra.',
            '',
            'Precisa de ajuda? Responda este e-mail.',
            'CartasApp — www.cartasapp.com.br/afiliados.html'
        ].join('\n');
        await transporter.sendMail({
            from: '"CartasApp" <' + process.env.EMAIL_USER + '>',
            to: para, subject: assunto, text: texto,
            html: '<div style="font-family:system-ui,Arial,sans-serif;max-width:560px;margin:0 auto;color:#1c2434;line-height:1.6">' +
                '<h2 style="color:#14213D">' + (boasVindas ? 'Bem-vindo ao programa de afiliados!' : 'Seu acesso ao painel de afiliado') + '</h2>' +
                '<p>Olá' + (primeiro ? ', ' + primeiro.replace(/</g, '&lt;') : '') + '! ' +
                (boasVindas ? 'Seu cadastro está pronto.' : 'O link anterior do painel deixou de valer; use este.') + '</p>' +
                '<p><strong>Seu link de divulgação</strong> (mande para seus clientes):<br><a href="' + link + '">' + link + '</a></p>' +
                '<p><strong>Seu painel de afiliado</strong> (link pessoal, não compartilhe):<br><a href="' + painel + '">' + painel + '</a></p>' +
                '<p>Você ganha <strong>30% de comissão (R$ 11,97)</strong> por autorização de viagem para menor vendida pelo seu link, em venda confirmada e sem reembolso. Pagamos via <strong>Pix todo dia 15</strong>, a partir de <strong>R$ 30</strong> acumulados.</p>' +
                '<p style="color:#5a6478;font-size:13px">Precisa de ajuda? Responda este e-mail. CartasApp — www.cartasapp.com.br/afiliados.html</p></div>'
        });
        return true;
    } catch (e) { console.error('[afiliados] e-mail falhou:', e && e.message); return false; }
}

function codigoBase(nome) {
    const limpo = String(nome || '')
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .toUpperCase().replace(/[^A-Z0-9 ]/g, ' ')
        .split(/\s+/).filter(Boolean);
    let base = (limpo[0] || 'PARCEIRO').slice(0, 12);
    if (base.length < 3) base = (base + 'PARCEIRO').slice(0, 8);
    return base;
}

function sufixo() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let s = '';
    const bytes = crypto.randomBytes(4);
    for (let i = 0; i < 4; i++) s += chars[bytes[i] % chars.length];
    return s;
}

async function buscarAfiliado(supabase, codigo) {
    const { data } = await supabase.from('leads')
        .select('id, nome, email, payload, status')
        .eq('slug', SLUG_AFILIADO)
        .filter('payload->>codigo', 'eq', String(codigo || '').toUpperCase())
        .limit(1);
    return (data && data[0]) || null;
}

async function vendasDoAfiliado(supabase, codigo, emailAfiliado) {
    let q = supabase.from('checkout_intents')
        .select('order_id, slug, final_price, payload, utm, created_at')
        .filter('utm->>ref', 'eq', codigo);
    let { data, error } = await q;
    if (error) { // coluna created_at pode não existir em bases antigas
        const retry = await supabase.from('checkout_intents')
            .select('order_id, slug, final_price, payload, utm')
            .filter('utm->>ref', 'eq', codigo);
        data = retry.data || [];
    }
    const vendas = [];
    (data || []).forEach(function (row) {
        const status = row.payload && row.payload._payment_status;
        if (status !== 'approved') return; // reembolso/cancelado sai sozinho
        if (!SLUGS_COMISSIONAVEIS.includes(row.slug)) return;
        const emailComprador = row.payload && row.payload.email;
        if (emailComprador && emailAfiliado &&
            String(emailComprador).toLowerCase() === String(emailAfiliado).toLowerCase()) return; // auto-compra
        const valor = Number(row.final_price) || 0;
        vendas.push({
            slug: row.slug,
            valor: round2(valor),
            comissao: round2(valor * COMISSAO),
            data: row.created_at || null
        });
    });
    return vendas;
}

async function resumoAfiliado(supabase, afiliado) {
    const codigo = afiliado.payload.codigo;
    const { count } = await supabase.from('leads')
        .select('id', { count: 'exact', head: true })
        .eq('slug', SLUG_CLIQUE)
        .filter('payload->>ref', 'eq', codigo);
    const vendas = await vendasDoAfiliado(supabase, codigo, afiliado.email);
    const totalComissao = round2(vendas.reduce((a, v) => a + v.comissao, 0));
    const pagos = (afiliado.payload.pagos || []);
    const totalPago = round2(pagos.reduce((a, p) => a + (Number(p.valor) || 0), 0));
    return {
        codigo,
        cliques: count || 0,
        vendas: vendas.length,
        total_comissao: totalComissao,
        total_pago: totalPago,
        pendente: round2(totalComissao - totalPago),
        vendas_detalhe: vendas,
        pagos
    };
}

// Rate limit simples em memória por instância (cadastro/clique).
const hits = new Map();
function rateOk(chave, max, janelaMs) {
    const now = Date.now();
    const arr = (hits.get(chave) || []).filter(t => now - t < janelaMs);
    if (arr.length >= max) return false;
    arr.push(now);
    hits.set(chave, arr);
    return true;
}

async function handleAfiliados(supabase, body, event) {
    const acao = body.acao;
    const ip = (event.headers && (event.headers['x-forwarded-for'] || event.headers['x-nf-client-connection-ip'])) || 'unknown';

    if (acao === 'afiliado-cadastro') {
        if (!rateOk('cad:' + ip, 5, 60 * 60 * 1000)) return { statusCode: 429, body: JSON.stringify({ error: 'Muitas tentativas. Tente de novo mais tarde.' }) };
        const nome = String(body.nome || '').trim().slice(0, 120);
        const email = String(body.email || '').trim().toLowerCase().slice(0, 160);
        const pix = String(body.pix || '').trim().slice(0, 160);
        const documento = validarDocumento(body.documento);
        if (nome.length < 2) return { statusCode: 400, body: JSON.stringify({ error: 'Informe seu nome ou o nome da empresa.' }) };
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { statusCode: 400, body: JSON.stringify({ error: 'E-mail inválido.' }) };
        if (!documento) return { statusCode: 400, body: JSON.stringify({ error: 'CPF ou CNPJ inválido. Confira os números digitados e tente de novo.' }) };
        if (pix.length < 3) return { statusCode: 400, body: JSON.stringify({ error: 'Informe a chave Pix para receber a comissão.' }) };
        const { data: existente } = await supabase.from('leads')
            .select('id').eq('slug', SLUG_AFILIADO).eq('email', email).limit(1);
        if (existente && existente.length) {
            return { statusCode: 409, body: JSON.stringify({ error: 'Este e-mail já tem cadastro de afiliado. Quer receber o link do painel de novo?', codigo_erro: 'email_existente' }) };
        }
        let codigo = null;
        for (let i = 0; i < 8 && !codigo; i++) {
            const candidato = codigoBase(nome) + sufixo();
            if (!(await buscarAfiliado(supabase, candidato))) codigo = candidato;
        }
        if (!codigo) return { statusCode: 500, body: JSON.stringify({ error: 'Não foi possível gerar seu código. Tente de novo.' }) };
        const token = crypto.randomBytes(32).toString('hex'); // 64 caracteres
        const { error } = await supabase.from('leads').insert({
            email, nome, slug: SLUG_AFILIADO, status: 'ativo',
            payload: { codigo, pix, documento: documento.digitos, documento_tipo: documento.tipo, token_hash: sha256(token), ativo: true, pagos: [], criado_em: new Date().toISOString() }
        });
        if (error) return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao cadastrar. Tente de novo.' }) };
        const link = 'https://www.cartasapp.com.br/viagem.html?ref=' + codigo;
        const painel = 'https://www.cartasapp.com.br/afiliados.html?c=' + codigo + '&t=' + token;
        const emailEnviado = await enviarEmailAfiliado(email, nome, link, painel, true);
        return { statusCode: 200, body: JSON.stringify({ ok: true, codigo, link, painel, email_enviado: emailEnviado }) };
    }

    if (acao === 'afiliado-clique') {
        const ref = String(body.ref || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
        if (!ref || !rateOk('clk:' + ip, 30, 60 * 1000)) return { statusCode: 200, body: JSON.stringify({ ok: true }) };
        await supabase.from('leads').insert({
            slug: SLUG_CLIQUE, status: 'clique',
            payload: { ref, pagina: String(body.pagina || '').slice(0, 200) }
        });
        return { statusCode: 200, body: JSON.stringify({ ok: true }) };
    }

    if (acao === 'afiliado-painel') {
        const codigo = String(body.codigo || '').toUpperCase();
        const afiliado = await buscarAfiliado(supabase, codigo);
        if (!afiliado || !tokenConfere(body.token, afiliado.payload.token_hash)) {
            return { statusCode: 401, body: JSON.stringify({ error: 'Link do painel inválido.' }) };
        }
        const resumo = await resumoAfiliado(supabase, afiliado);
        return { statusCode: 200, body: JSON.stringify(Object.assign({
            ok: true, nome: afiliado.nome, ativo: afiliado.payload.ativo !== false,
            pix_mascarado: mascararPix(afiliado.payload.pix),
            documento_mascarado: mascararDocumento(afiliado.payload),
            link: 'https://www.cartasapp.com.br/viagem.html?ref=' + codigo
        }, resumo)) };
    }

    if (acao === 'afiliado-excluir-proprio') {
        const codigo = String(body.codigo || '').toUpperCase();
        const afiliado = await buscarAfiliado(supabase, codigo);
        if (!afiliado || !tokenConfere(body.token, afiliado.payload.token_hash)) {
            return { statusCode: 401, body: JSON.stringify({ error: 'Link do painel inválido.' }) };
        }
        const { error } = await supabase.from('leads').delete().eq('id', afiliado.id);
        if (error) return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao excluir.' }) };
        return { statusCode: 200, body: JSON.stringify({ ok: true, excluido: true }) };
    }

    if (acao === 'afiliado-reenviar') {
        // Resposta sempre genérica: não revela se o e-mail tem cadastro.
        const generica = { statusCode: 200, body: JSON.stringify({ ok: true, mensagem: 'Se este e-mail tiver cadastro de afiliado, enviamos o link do painel para ele. Confira também a caixa de spam.' }) };
        if (!rateOk('reenvio:' + ip, 5, 60 * 60 * 1000)) return generica;
        const email = String(body.email || '').trim().toLowerCase().slice(0, 160);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return generica;
        const { data } = await supabase.from('leads')
            .select('id, nome, email, payload, status')
            .eq('slug', SLUG_AFILIADO).eq('email', email).limit(1);
        const afiliado = data && data[0];
        if (!afiliado) return generica;
        // Novo token (o antigo deixa de valer) — só grava se o e-mail sair.
        const token = crypto.randomBytes(32).toString('hex');
        const codigo = afiliado.payload.codigo;
        const link = 'https://www.cartasapp.com.br/viagem.html?ref=' + codigo;
        const painel = 'https://www.cartasapp.com.br/afiliados.html?c=' + codigo + '&t=' + token;
        const enviado = await enviarEmailAfiliado(email, afiliado.nome, link, painel, false);
        if (enviado) {
            afiliado.payload.token_hash = sha256(token);
            await supabase.from('leads').update({ payload: afiliado.payload }).eq('id', afiliado.id);
        }
        return generica;
    }

    // --- Admin (cookie de sessão do /admin.html) ---
    let admin = null;
    try { admin = require('./_admin'); } catch (e) { admin = null; }
    if (acao === 'afiliado-admin' || acao === 'afiliado-admin-pagar' || acao === 'afiliado-admin-toggle' || acao === 'afiliado-admin-excluir') {
        if (!admin || !admin.isAdminRequest(event)) return { statusCode: 401, body: JSON.stringify({ error: 'Sessão admin necessária.' }) };

        if (acao === 'afiliado-admin') {
            const { data } = await supabase.from('leads')
                .select('id, nome, email, payload, status')
                .eq('slug', SLUG_AFILIADO).order('id', { ascending: false }).limit(500);
            const lista = [];
            for (const af of (data || [])) {
                const r = await resumoAfiliado(supabase, af);
                lista.push({
                    nome: af.nome, email: af.email, codigo: r.codigo,
                    pix: af.payload.pix, documento_mascarado: mascararDocumento(af.payload),
                    ativo: af.payload.ativo !== false,
                    cliques: r.cliques, vendas: r.vendas,
                    total_comissao: r.total_comissao, total_pago: r.total_pago, pendente: r.pendente
                });
            }
            return { statusCode: 200, body: JSON.stringify({ ok: true, afiliados: lista }) };
        }

        const afiliado = await buscarAfiliado(supabase, String(body.codigo || '').toUpperCase());
        if (!afiliado) return { statusCode: 404, body: JSON.stringify({ error: 'Afiliado não encontrado.' }) };

        if (acao === 'afiliado-admin-pagar') {
            const valor = round2(body.valor);
            if (!(valor > 0)) return { statusCode: 400, body: JSON.stringify({ error: 'Valor inválido.' }) };
            afiliado.payload.pagos = (afiliado.payload.pagos || []).concat([{ valor, data: new Date().toISOString() }]);
            await supabase.from('leads').update({ payload: afiliado.payload }).eq('id', afiliado.id);
            return { statusCode: 200, body: JSON.stringify({ ok: true }) };
        }
        if (acao === 'afiliado-admin-excluir') {
            const { error } = await supabase.from('leads').delete().eq('id', afiliado.id);
            if (error) return { statusCode: 500, body: JSON.stringify({ error: 'Erro ao excluir.' }) };
            return { statusCode: 200, body: JSON.stringify({ ok: true, excluido: true }) };
        }
        // toggle ativo
        afiliado.payload.ativo = afiliado.payload.ativo === false ? true : false;
        await supabase.from('leads').update({ payload: afiliado.payload, status: afiliado.payload.ativo ? 'ativo' : 'inativo' }).eq('id', afiliado.id);
        return { statusCode: 200, body: JSON.stringify({ ok: true, ativo: afiliado.payload.ativo }) };
    }

    return null; // não é ação de afiliados
}

module.exports = { handleAfiliados, COMISSAO, SLUGS_COMISSIONAVEIS, validarDocumento, mascararDocumento, mascararPix };
