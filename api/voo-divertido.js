// Voo Divertido — backend de produção (login, limite de 2 aparelhos, sync).
// Reaproveita o Supabase JÁ existente do CartasApp (mesmas envs das outras
// funções: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, só no servidor/Vercel).
// Tabelas novas e isoladas: voo_contas, voo_aparelhos, voo_progresso,
// voo_pedidos — SQL em docs/voo-divertido-producao.md (rodar 1x no Supabase).
// NENHUMA chave vai para o cliente: o PWA só fala com esta função.
// Acesso: R$ 19,90 = 1 ano, até 2 aparelhos, renovação estende +1 ano.
// Painel admin (public/voo-divertido/admin.html): ação "admin" nesta mesma
// função, senha SOMENTE via env na Vercel (VOO_ADMIN_SENHA_HASH, preferencial,
// ou VOO_ADMIN_SENHA) — nunca em código, chat ou GitHub. Sessão: token HMAC
// curto (60 min), somente leitura. Roteiro em docs/voo-divertido-producao.md.
'use strict';
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const toVercel = require('./_adapter');

const LIMITE = 2;
const ANO_MS = 365 * 24 * 3600 * 1000;
const PRECO = 19.90;
const PRECO_CLIENTE = 14.90; // cliente que comprou autorização (link do sucesso/e-mail)
const ADMIN_SESSAO_MS = 60 * 60 * 1000; // sessão do painel: 60 minutos
const ADMIN_MAX_TENTATIVAS = 10; // por IP, janela de 15 min (best-effort serverless)
const ADMIN_JANELA_MS = 15 * 60 * 1000;
const tentativasAdmin = new Map();

function sb() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}
function resp(statusCode, obj) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) };
}
function hashSenha(senha, salt) {
  // Assíncrono: scryptSync travaria o event loop da função serverless
  // (e facilitaria DoS com logins em rajada).
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(senha), salt, 64, (err, chave) =>
      err ? reject(err) : resolve(chave.toString('hex')));
  });
}
async function novaSenhaHash(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + await hashSenha(senha, salt);
}
async function confereSenha(senha, guardado) {
  const [salt, hash] = String(guardado || '').split(':');
  if (!salt || !hash) return false;
  const calc = Buffer.from(await hashSenha(senha, salt), 'hex');
  const ref = Buffer.from(hash, 'hex');
  return calc.length === ref.length && crypto.timingSafeEqual(calc, ref);
}
// Rate limit best-effort em memória (por instância serverless): freia força
// bruta em login/desvincular sem travar a família — só conta FALHAS.
const tentativas = new Map();
const TENT_MAX = 10, TENT_JANELA_MS = 15 * 60 * 1000;
function ipDe(event) {
  return String(cabecalho(event, 'x-forwarded-for') || 'desconhecido').split(',')[0].trim();
}
function chaveTentativa(event, acao, email) { return acao + '|' + ipDe(event) + '|' + email; }
function tentativasBloqueadas(chave) {
  const reg = tentativas.get(chave);
  return !!(reg && reg.ate > Date.now() && reg.n >= TENT_MAX);
}
function registrarFalha(chave) {
  if (tentativas.size > 1000) { // poda simples p/ não crescer sem fim
    const agora = Date.now();
    for (const [k, v] of tentativas) if (v.ate <= agora) tentativas.delete(k);
  }
  const reg = tentativas.get(chave);
  const base = (reg && reg.ate > Date.now()) ? reg : { n: 0, ate: Date.now() + TENT_JANELA_MS };
  base.n += 1;
  tentativas.set(chave, base);
}
const espera = ms => new Promise(r => setTimeout(r, ms));
function segredoToken() {
  return process.env.VOO_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}
function emitirToken(contaId, deviceId, acessoAte) {
  const payload = Buffer.from(JSON.stringify({ c: contaId, d: deviceId, exp: new Date(acessoAte).getTime() })).toString('base64url');
  const sig = crypto.createHmac('sha256', segredoToken()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function lerToken(token, segredo) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const esperado = crypto.createHmac('sha256', segredo || segredoToken()).update(payload).digest('base64url');
  if (sig.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
}

// ---- painel admin: senha só via env, sessão curta, somente leitura ----
function adminConfigurado() {
  return !!(process.env.VOO_ADMIN_SENHA_HASH || process.env.VOO_ADMIN_SENHA);
}
function iguaisSeguro(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
async function confereSenhaAdmin(senha) {
  const hash = String(process.env.VOO_ADMIN_SENHA_HASH || '').trim();
  if (hash) {
    if (hash.includes(':')) return await confereSenha(senha, hash); // scrypt "salt:hash" (preferencial)
    if (/^[a-f0-9]{64}$/i.test(hash)) { // sha256 hex da senha
      return iguaisSeguro(crypto.createHash('sha256').update(String(senha)).digest('hex'), hash.toLowerCase());
    }
    return false; // formato não reconhecido: não libera
  }
  const simples = process.env.VOO_ADMIN_SENHA || '';
  return !!simples && iguaisSeguro(senha, simples);
}
function segredoAdmin() {
  if (process.env.VOO_ADMIN_TOKEN_SECRET) return process.env.VOO_ADMIN_TOKEN_SECRET;
  // Deriva da credencial configurada: trocar a senha na Vercel invalida
  // sessões admin já emitidas, sem precisar de outra env.
  const material = process.env.VOO_ADMIN_SENHA_HASH || process.env.VOO_ADMIN_SENHA || '';
  if (material) return crypto.createHash('sha256').update('voo-admin:' + material).digest('hex');
  return segredoToken();
}
function emitirTokenAdmin() {
  const exp = Date.now() + ADMIN_SESSAO_MS;
  const payload = Buffer.from(JSON.stringify({ adm: 1, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', segredoAdmin()).update(payload).digest('base64url');
  return { token: payload + '.' + sig, expiraEm: new Date(exp).toISOString() };
}
function lerTokenAdmin(token) {
  const tok = lerToken(token, segredoAdmin());
  return (tok && tok.adm === 1 && tok.exp > Date.now()) ? tok : null;
}
function cabecalho(event, nome) {
  const h = event.headers || {};
  return h[nome] || h[nome.toLowerCase()] || h[nome.split('-').map(p => p[0].toUpperCase() + p.slice(1)).join('-')] || '';
}
function configAdmin() {
  // Só presença/ausência — valor de env nunca sai daqui.
  return {
    supabaseUrl: !!process.env.SUPABASE_URL,
    supabaseServiceKey: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
    webhookSecret: !!process.env.VOO_WEBHOOK_SECRET,
    tokenSecret: !!process.env.VOO_TOKEN_SECRET,
    adminSenhaHash: !!process.env.VOO_ADMIN_SENHA_HASH,
    adminSenha: !!process.env.VOO_ADMIN_SENHA,
  };
}
async function dadosAdmin(db) {
  const agora = Date.now();
  const config = configAdmin();
  const avisos = [];
  if (!config.supabaseUrl || !config.supabaseServiceKey) {
    avisos.push({ nivel: 'erro', titulo: 'Supabase não configurado', detalhe: 'Falta SUPABASE_URL e/ou SUPABASE_SERVICE_ROLE_KEY na Vercel — login pago e painel sem dados até configurar e redeployar.' });
  }
  if (!config.webhookSecret) {
    avisos.push({ nivel: 'aviso', titulo: 'VOO_WEBHOOK_SECRET pendente', detalhe: 'Sem essa env a ponte da vitrine não consegue liberar compras (webhook-compra recusado).' });
  }
  if (!config.tokenSecret) {
    avisos.push({ nivel: 'info', titulo: 'VOO_TOKEN_SECRET opcional ausente', detalhe: 'Os tokens dos aparelhos usam a service key como segredo HMAC (só servidor). Criar a env separa os segredos.' });
  }
  let contas = [], aparelhos = [], pedidos = [], progressos = [];
  let totalContas = 0, totalAparelhos = 0, totalPedidos = 0;
  if (db) {
    const [rc, ra, rp, rg] = await Promise.all([
      db.from('voo_contas').select('id,email,acesso_ate,ultimo_pagamento_em,criado_em', { count: 'exact' }).order('criado_em', { ascending: false }).limit(500),
      db.from('voo_aparelhos').select('conta_id,device_id,nome,plataforma,vinculado_em,ultimo_acesso_em,revogado_em', { count: 'exact' }).order('vinculado_em', { ascending: false }).limit(1000),
      db.from('voo_pedidos').select('pedido_id,email,origem,criado_em', { count: 'exact' }).order('criado_em', { ascending: false }).limit(500),
      db.from('voo_progresso').select('conta_id,progresso,atualizado_em').order('atualizado_em', { ascending: false }).limit(1000),
    ]);
    const erro = [rc, ra, rp, rg].find(r => r && r.error);
    if (erro) {
      avisos.push({ nivel: 'erro', titulo: 'Tabelas voo_* inacessíveis (SQL pendente?)', detalhe: 'Rode o SQL de docs/voo-divertido-producao.md no Supabase. Erro: ' + String(erro.error.message || erro.error.code || 'desconhecido').slice(0, 160) });
    }
    contas = rc.data || []; totalContas = rc.count != null ? rc.count : contas.length;
    aparelhos = ra.data || []; totalAparelhos = ra.count != null ? ra.count : aparelhos.length;
    pedidos = rp.data || []; totalPedidos = rp.count != null ? rp.count : pedidos.length;
    progressos = rg.data || [];
  }
  const emailPorConta = {};
  contas.forEach(c => { emailPorConta[c.id] = c.email; });
  const aparelhosPorConta = {};
  aparelhos.forEach(a => {
    if (!a.revogado_em) aparelhosPorConta[a.conta_id] = (aparelhosPorConta[a.conta_id] || 0) + 1;
  });
  const progressoPorConta = {};
  const prog = { contasComProgresso: 0, xpTotal: 0, xpMedio: 0, estrelasTotal: 0, fasesConcluidasTotal: 0, historicoTotal: 0, ultimoSync: null };
  progressos.forEach(p => {
    const v = p.progresso || {};
    const resumo = {
      xp: Number(v.xp) || 0,
      estrelas: Number(v.estrelas) || 0,
      fases: Object.keys(v.concluidos || {}).length,
      atualizadoEm: p.atualizado_em,
    };
    progressoPorConta[p.conta_id] = resumo;
    prog.contasComProgresso += 1;
    prog.xpTotal += resumo.xp;
    prog.estrelasTotal += resumo.estrelas;
    prog.fasesConcluidasTotal += resumo.fases;
    prog.historicoTotal += Array.isArray(v.historico) ? v.historico.length : 0;
    if (!prog.ultimoSync || String(p.atualizado_em) > String(prog.ultimoSync)) prog.ultimoSync = p.atualizado_em;
  });
  if (prog.contasComProgresso) prog.xpMedio = Math.round(prog.xpTotal / prog.contasComProgresso);
  const DIA = 24 * 3600 * 1000;
  let ativas = 0, vencidas = 0, vencendo7 = 0, vencendo30 = 0, noLimite = 0;
  const contasOut = contas.map(c => {
    const ate = new Date(c.acesso_ate).getTime();
    const dias = Math.ceil((ate - agora) / DIA);
    if (ate < agora) vencidas += 1;
    else { ativas += 1; if (dias <= 7) vencendo7 += 1; if (dias <= 30) vencendo30 += 1; }
    const nAp = aparelhosPorConta[c.id] || 0;
    if (nAp >= LIMITE) noLimite += 1;
    return {
      email: c.email, acessoAte: c.acesso_ate, diasRestantes: dias,
      ultimoPagamentoEm: c.ultimo_pagamento_em, criadoEm: c.criado_em,
      aparelhosAtivos: nAp, progresso: progressoPorConta[c.id] || null,
    };
  });
  if (vencidas) avisos.push({ nivel: 'aviso', titulo: vencidas + ' conta(s) vencida(s)', detalhe: 'Acesso expirado — app volta ao grátis, progresso preservado. Renovação estende +1 ano.' });
  if (vencendo7) avisos.push({ nivel: 'aviso', titulo: vencendo7 + ' conta(s) vencem em até 7 dias', detalhe: 'Janela boa para lembrar da renovação de R$ 19,90.' });
  else if (vencendo30) avisos.push({ nivel: 'info', titulo: vencendo30 + ' conta(s) vencem em até 30 dias', detalhe: 'Avisos automáticos 30/7 dias ainda são fase 2.' });
  const emailsContas = new Set(contas.map(c => String(c.email || '').toLowerCase()));
  const pedidosSemConta = pedidos.filter(p => !emailsContas.has(String(p.email || '').toLowerCase())).length;
  if (pedidosSemConta) avisos.push({ nivel: 'aviso', titulo: pedidosSemConta + ' pedido(s) sem conta correspondente', detalhe: 'Confira a ponte da vitrine: pedido registrado sem conta criada/renovada.' });
  if (db && !totalContas && !avisos.some(a => a.nivel === 'erro')) {
    avisos.push({ nivel: 'info', titulo: 'Nenhuma conta ainda', detalhe: 'Assim que a primeira compra entrar pelo webhook, ela aparece aqui.' });
  }
  return {
    ok: true,
    geradoEm: new Date(agora).toISOString(),
    config,
    avisos,
    resumo: {
      contas: totalContas, contasAtivas: ativas, contasVencidas: vencidas,
      vencendo7, vencendo30, contasNoLimiteAparelhos: noLimite,
      aparelhos: totalAparelhos,
      aparelhosAtivos: aparelhos.filter(a => !a.revogado_em).length,
      aparelhosRevogados: aparelhos.filter(a => a.revogado_em).length,
      pedidos: totalPedidos,
      receitaEstimada: Math.round(totalPedidos * PRECO * 100) / 100,
      progresso: prog,
    },
    contas: contasOut,
    // device_id mascarado: painel não precisa do identificador completo.
    aparelhos: aparelhos.map(a => ({
      email: emailPorConta[a.conta_id] || '(conta removida)',
      nome: a.nome, plataforma: a.plataforma,
      aparelho: '…' + String(a.device_id || '').slice(-4),
      vinculadoEm: a.vinculado_em, ultimoAcessoEm: a.ultimo_acesso_em,
      revogadoEm: a.revogado_em,
    })),
    pedidos: pedidos.map(p => ({ pedidoId: p.pedido_id, email: p.email, origem: p.origem, criadoEm: p.criado_em })),
  };
}
async function acaoAdmin(corpo, event, db) {
  if (corpo.op === 'login') {
    if (!adminConfigurado()) return resp(503, { erro: 'CONFIG_ADMIN_PENDENTE' });
    const ip = String(cabecalho(event, 'x-forwarded-for') || 'desconhecido').split(',')[0].trim();
    const reg = tentativasAdmin.get(ip);
    if (reg && reg.ate > Date.now() && reg.n >= ADMIN_MAX_TENTATIVAS) return resp(429, { erro: 'TENTATIVAS' });
    if (!corpo.senha || !(await confereSenhaAdmin(corpo.senha))) {
      const base = (reg && reg.ate > Date.now()) ? reg : { n: 0, ate: Date.now() + ADMIN_JANELA_MS };
      base.n += 1;
      tentativasAdmin.set(ip, base);
      await new Promise(r => setTimeout(r, 400)); // freia força bruta
      return resp(401, { erro: 'CREDENCIAIS' });
    }
    tentativasAdmin.delete(ip);
    const s = emitirTokenAdmin();
    return resp(200, { ok: true, token: s.token, expiraEm: s.expiraEm });
  }
  if (corpo.op === 'dados') {
    const tok = lerTokenAdmin(corpo.token);
    if (!tok) return resp(401, { erro: 'TOKEN' });
    const dados = await dadosAdmin(db);
    dados.sessaoExpiraEm = new Date(tok.exp).toISOString();
    return resp(200, dados);
  }
  return resp(400, { erro: 'ACAO' });
}
async function aparelhosAtivos(db, contaId) {
  const { data, error } = await db.from('voo_aparelhos').select('device_id,nome,vinculado_em')
    .eq('conta_id', contaId).is('revogado_em', null).order('vinculado_em');
  if (error) throw error;
  return (data || []).map(a => ({ id: a.device_id, nome: a.nome, desde: a.vinculado_em }));
}
// Validação do payload de sync: só o formato conhecido entra no banco —
// objeto simples, historico array, sem chaves perigosas, com limites.
function objetoSimples(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function sanitizarProgresso(p) {
  if (!objetoSimples(p)) return null;
  if (JSON.stringify(p).length > 200000) return null;
  const out = { v: 2, xp: 0, concluidos: {}, nivelAtual: {}, historico: [] };
  const xp = Number(p.xp);
  if (Number.isFinite(xp)) out.xp = Math.max(0, Math.min(1000000, Math.floor(xp)));
  if (p.concluidos != null) {
    if (!objetoSimples(p.concluidos)) return null;
    for (const [k, v] of Object.entries(p.concluidos)) {
      if (!/^[a-z]+:\d{1,3}$/.test(k)) continue; // fora __proto__/constructor etc.
      const n = Number(v);
      if (Number.isFinite(n)) out.concluidos[k] = Math.max(1, Math.min(3, Math.floor(n)));
      if (Object.keys(out.concluidos).length > 1000) return null;
    }
  }
  if (p.nivelAtual != null) {
    if (!objetoSimples(p.nivelAtual)) return null;
    for (const [k, v] of Object.entries(p.nivelAtual)) {
      if (!/^[a-z]+$/.test(k)) continue;
      const n = Number(v);
      if (Number.isFinite(n)) out.nivelAtual[k] = Math.max(0, Math.min(1000, Math.floor(n)));
    }
  }
  if (p.historico != null) {
    if (!Array.isArray(p.historico)) return null;
    out.historico = p.historico.slice(-500)
      .filter(h => objetoSimples(h) && h.id)
      .map(h => ({
        id: String(h.id).slice(0, 64),
        tipo: String(h.tipo || 'fase').slice(0, 20),
        detalhe: String(h.detalhe || '').slice(0, 200),
        em: String(h.em || '').slice(0, 40),
        aparelhoId: String(h.aparelhoId || '').slice(0, 64),
      }));
  }
  return out;
}
function mesclarProgresso(a, b) {
  const out = { v: 2, xp: Math.max(a.xp || 0, b.xp || 0), concluidos: {}, nivelAtual: {} };
  [a, b].forEach(p => {
    Object.entries(objetoSimples(p.concluidos) ? p.concluidos : {}).forEach(([k, v]) => {
      if (/^[a-z]+:\d{1,3}$/.test(k)) out.concluidos[k] = Math.max(out.concluidos[k] || 0, Math.min(3, v || 1));
    });
    Object.entries(objetoSimples(p.nivelAtual) ? p.nivelAtual : {}).forEach(([k, v]) => {
      if (/^[a-z]+$/.test(k)) out.nivelAtual[k] = Math.max(out.nivelAtual[k] || 0, v || 0);
    });
  });
  out.estrelas = Object.values(out.concluidos).reduce((s, v) => s + v, 0);
  const hist = {};
  [a, b].forEach(p => (Array.isArray(p.historico) ? p.historico : []).forEach(h => { if (h && h.id) hist[h.id] = h; }));
  out.historico = Object.values(hist).sort((x, y) => String(x.em).localeCompare(String(y.em))).slice(-500);
  return out;
}


// ---- compra interna (Pix e cartão Mercado Pago, sem sair do site) ----
// Mesmo estilo do checkout do viagem: Pix ou Cartão via Mercado Pago, com
// parcelamento escolhido pelo cliente no Card Payment Brick (public key via
// /api/get-mp-config, MP_PUBLIC_KEY — nunca o access token no front).
// Conta nasce pendente (acesso_ate = agora, sem pagamento) com a senha que a
// pessoa escolheu; pagamento aprovado estende +1 ano. Idempotência:
// voo_pedidos com pedido_id = mp-<payment_id> (PK) — webhook e polling podem
// chamar ativarCompraMP quantas vezes for, só a 1ª estende.
async function mpFetch(caminho, opcoes) {
  const token = process.env.MP_ACCESS_TOKEN || '';
  if (!token) return null;
  const r = await fetch('https://api.mercadopago.com' + caminho, {
    ...opcoes,
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, ...((opcoes && opcoes.headers) || {}) },
  });
  const dados = await r.json().catch(() => null);
  return { ok: r.ok, status: r.status, dados };
}
async function ativarCompraMP(db, pagamento) {
  const email = String((pagamento.metadata && pagamento.metadata.voo_email) || '').trim().toLowerCase();
  const valor = Number(pagamento.transaction_amount);
  const precoEsperado = Number(pagamento.metadata && pagamento.metadata.voo_preco);
  // Cartão parcelado: transaction_amount é o valor da compra (juros do
  // parcelamento vão no total pago pelo cliente). Aceita o preço exato ou
  // valor >= preço gravado por NÓS no metadata ao criar o pagamento.
  const valorArred = Math.round(valor * 100) / 100;
  const precoEspArred = Math.round(precoEsperado * 100) / 100;
  const valorOk = [PRECO, PRECO_CLIENTE].includes(precoEspArred)
    ? valorArred >= precoEspArred - 0.01
    : [PRECO, PRECO_CLIENTE].includes(valorArred);
  if (!email || !valorOk) return { ok: false, motivo: 'dados' };
  const ehCartao = pagamento.payment_type_id === 'credit_card' || pagamento.payment_type_id === 'debit_card';
  const origemBase = ehCartao ? 'cartao-interno' : 'pix-interno';
  if (pagamento.status === 'refunded' || pagamento.status === 'charged_back') {
    const { data: ped } = await db.from('voo_pedidos').select('pedido_id,origem').eq('pedido_id', 'mp-' + pagamento.id).maybeSingle();
    if (ped && !String(ped.origem || '').endsWith('-reembolsado')) {
      const { data: contaR } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      const pagoEm = new Date(pagamento.date_approved || pagamento.date_created || 0).getTime();
      const ultimo = contaR && contaR.ultimo_pagamento_em ? new Date(contaR.ultimo_pagamento_em).getTime() : 0;
      if (contaR && ultimo <= pagoEm + 60000) {
        await db.from('voo_contas').update({ acesso_ate: new Date().toISOString() }).eq('email', email);
      }
      await db.from('voo_pedidos').update({ origem: String(ped.origem || origemBase) + '-reembolsado' }).eq('pedido_id', ped.pedido_id);
      console.log('[voo-divertido] reembolso MP processado:', pagamento.id);
    }
    return { ok: true, reembolsado: true };
  }
  if (pagamento.status !== 'approved') return { ok: true, pendente: true, status: pagamento.status };
  const pedidoId = 'mp-' + pagamento.id;
  const descPedido = String((pagamento.metadata && pagamento.metadata.voo_pedido_autorizacao) || '');
  const { error: erroPedido } = await db.from('voo_pedidos')
    .insert({ pedido_id: pedidoId, email, origem: origemBase + '-' + valor.toFixed(2) + (ehCartao && pagamento.installments ? '|parc:' + pagamento.installments : '') + (descPedido ? '|desc:' + descPedido : '') });
  if (erroPedido) {
    if (erroPedido.code === '23505') {
      const { data: contaD } = await db.from('voo_contas').select('acesso_ate').eq('email', email).maybeSingle();
      if (contaD && new Date(contaD.acesso_ate).getTime() > Date.now()) return { ok: true, duplicado: true, acessoAte: contaD.acesso_ate };
      return { ok: true, pendente: true, status: 'approved' }; // outra chamada ainda ativando
    }
    throw erroPedido;
  }
  try {
    let { data: conta, error: erroBusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
    if (erroBusca) throw erroBusca;
    // Senha escolhida na compra fica na linha pendente (voo_pedidos pend-<ref>,
    // origem = hash) e só é promovida agora, com o pagamento aprovado.
    const ref = String(pagamento.external_reference || '');
    const { data: pend } = await db.from('voo_pedidos').select('origem').eq('pedido_id', 'pend-' + ref).maybeSingle();
    const hashPendente = pend && String(pend.origem || '').startsWith('hash:') ? String(pend.origem).slice(5) : null;
    const agora = Date.now();
    if (!conta) {
      if (!hashPendente) throw new Error('compra pendente não encontrada');
      const { error: erroIns } = await db.from('voo_contas').insert({
        email, senha_hash: hashPendente, acesso_ate: new Date(agora).toISOString(), ultimo_pagamento_em: null,
      });
      if (erroIns && erroIns.code !== '23505') throw erroIns;
      const re = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (re.error || !re.data) throw re.error || new Error('conta não criada');
      conta = re.data;
    }
    const protegida = !!conta.ultimo_pagamento_em || new Date(conta.acesso_ate).getTime() > agora;
    const campos = { acesso_ate: new Date(Math.max(agora, new Date(conta.acesso_ate).getTime()) + ANO_MS).toISOString(), ultimo_pagamento_em: new Date(agora).toISOString() };
    if (!protegida && hashPendente) campos.senha_hash = hashPendente;
    const { data: upd, error } = await db.from('voo_contas')
      .update(campos)
      .eq('id', conta.id).select('id,acesso_ate');
    if (error) throw error;
    if (!upd || !upd.length) throw new Error('conta não ativada');
    await db.from('voo_pedidos').delete().eq('pedido_id', 'pend-' + String(pagamento.external_reference || ''));
    return { ok: true, ativado: true, acessoAte: upd[0].acesso_ate };
  } catch (err) {
    await db.from('voo_pedidos').delete().eq('pedido_id', pedidoId);
    throw err;
  }
}
async function descontoClienteValido(db, corpo) {
  // Desconto só com o pedido da autorização (link do sucesso/e-mail traz o=).
  const pedido = String(corpo.pedido_autorizacao || '').trim();
  if (!/^[0-9a-f-]{36}$/i.test(pedido)) return false;
  const { data } = await db.from('generations').select('order_id').eq('order_id', pedido).maybeSingle();
  if (!data) return false;
  const { data: usados } = await db.from('voo_pedidos').select('pedido_id,origem').like('origem', '%|desc:' + pedido + '%');
  return !(usados || []).some(p => String(p.pedido_id).startsWith('mp-'));
}

// ---- Poeta da Família (cartão R$ 9,90, automático, sem atendimento manual) ----
// Piggyback nesta função: o plano tem teto de 12 Serverless Functions e já
// estamos nele — NÃO criar api/ nova. Sem tabela nova: os dados do cartão
// viajam no metadata do pagamento MP e o texto final SÓ é gerado depois do
// Pix aprovado (anti-spam: ninguém gera texto de graça; 1 pagamento = 1
// cartão). Página: public/poeta-da-familia.html (download na própria página).
const PRECO_POETA = 9.90;
const POETA_TIPOS = { aniversario: 'aniversário', carinho: 'carinho/saudade', bencao: 'bênção/oração', orgulho: 'orgulho/parabéns' };
function poetaLimpar(v, max) {
  return String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}
function poetaLimite(chave, max) {
  const reg = tentativas.get(chave);
  if (reg && reg.ate > Date.now() && reg.n >= max) return true;
  registrarFalha(chave);
  return false;
}
function poetaTextoModelo(d) {
  const modelos = {
    aniversario: { t: 'Feliz aniversário, ' + d.nome + '!', a: 'Que seu novo ano venha com saúde, alegria e muitos abraços apertados.', f: 'Você é um presente na nossa família.' },
    carinho: { t: 'Para você, ' + d.nome, a: 'Mesmo de longe, meu coração está sempre pertinho do seu.', f: 'Penso em você com muito carinho, todos os dias.' },
    bencao: { t: 'Uma bênção para você, ' + d.nome, a: 'Que Deus guarde seus passos, ilumine seus dias e encha sua casa de paz e saúde.', f: 'Você está sempre nas minhas orações.' },
    orgulho: { t: 'Tenho orgulho de você, ' + d.nome + '!', a: 'Ver você crescer e conquistar suas coisas enche meu coração de alegria.', f: 'Continue assim, você vai longe!' },
  };
  const m = modelos[d.tipo] || modelos.carinho;
  let meio = '';
  const lem = d.lembranca.replace(/[.\s]+$/, '');
  if (lem) {
    if (/^quando\b/i.test(lem)) meio = 'Nunca esqueço de ' + lem.charAt(0).toLowerCase() + lem.slice(1) + '.';
    else if (/^(de|do|da|dos|das)\b/i.test(lem)) meio = 'Nunca esqueço ' + lem + '.';
    else meio = 'Guardo com carinho esta lembrança: ' + lem.charAt(0).toLowerCase() + lem.slice(1) + '.';
  }
  return { titulo: m.t, texto: [m.a, meio, m.f].filter(Boolean).join(' ') };
}
async function poetaTextoFinal(d) {
  const chave = process.env.GEMINI_API_KEY || '';
  if (chave) {
    try {
      const modelo = String(process.env.GEMINI_MODELS || 'gemini-2.0-flash').split(',')[0].trim() || 'gemini-2.0-flash';
      const prompt = 'Escreva o texto de um cartão de família em português brasileiro, simples e emocionante, na voz de quem assina ("' + d.assinatura + '") para "' + d.nome + '". Ocasião: ' + POETA_TIPOS[d.tipo] + '.'
        + (d.lembranca ? ' A pessoa contou este momento especial: "' + d.lembranca + '". Teça essa lembrança NO MEIO do texto, com naturalidade, sem inventar detalhes novos.' : '')
        + ' Regras: no máximo 55 palavras no texto; linguagem simples, como uma avó ou um avô falando com carinho; não use a palavra "IA" nem fale de tecnologia; não inclua a assinatura no texto. Responda SOMENTE um JSON válido: {"titulo":"...","texto":"..."} — título curto com o nome da pessoa.';
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 12000);
      const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(modelo) + ':generateContent', {
        method: 'POST',
        signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': chave },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.7, maxOutputTokens: 300, responseMimeType: 'application/json' },
        }),
      });
      clearTimeout(timer);
      if (r.ok) {
        const dados = await r.json().catch(() => null);
        const bruto = dados && dados.candidates && dados.candidates[0] && dados.candidates[0].content
          && dados.candidates[0].content.parts && dados.candidates[0].content.parts.map(p => p.text || '').join('');
        const obj = JSON.parse(String(bruto || '').replace(/^```(?:json)?|```$/g, '').trim());
        const titulo = poetaLimpar(obj.titulo, 70);
        const texto = poetaLimpar(obj.texto, 420);
        if (titulo && texto && texto.length >= 30) return { titulo, texto };
      } else {
        console.error('[poeta] geração de texto falhou:', r.status);
      }
    } catch (err) {
      console.error('[poeta] geração de texto falhou:', err && err.message);
    }
  }
  return poetaTextoModelo(d); // reserva: cartão sai mesmo se a geração falhar
}
async function acaoPoeta(corpo, event, email) {
  // Webhook MP do Poeta cai no ack genérico do handler (ref poeta-); a página consulta o status.
  if (corpo.acao === 'poeta-pix') {
    // Anti-spam: campo-armadilha invisível + tempo mínimo de preenchimento +
    // limite de cobranças por IP/e-mail. Captcha visual espantaria o público.
    if (poetaLimpar(corpo.site, 50)) return resp(400, { erro: 'DADOS' });
    if (!(Number(corpo.tempo_ms) >= 2500)) return resp(400, { erro: 'DADOS' });
    const d = {
      nome: poetaLimpar(corpo.nome, 40),
      tipo: POETA_TIPOS[corpo.tipo] ? corpo.tipo : '',
      lembranca: poetaLimpar(corpo.lembranca, 180),
      assinatura: poetaLimpar(corpo.assinatura, 40),
    };
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || !d.nome || !d.tipo || !d.assinatura) return resp(400, { erro: 'DADOS' });
    if (poetaLimite(chaveTentativa(event, 'poeta-pix', email), 5)) return resp(429, { erro: 'TENTATIVAS' });
    if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    const ref = 'poeta-' + crypto.randomUUID();
    const r = await mpFetch('/v1/payments', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': ref },
      body: JSON.stringify({
        transaction_amount: PRECO_POETA,
        description: 'Poeta da Família — cartão de carinho',
        payment_method_id: 'pix',
        payer: { email },
        external_reference: ref,
        notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
        metadata: { poeta_email: email, poeta_nome: d.nome, poeta_tipo: d.tipo, poeta_lembranca: d.lembranca, poeta_assinatura: d.assinatura },
        date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('Z', '+00:00'),
      }),
    });
    const tx = r && r.dados && r.dados.point_of_interaction && r.dados.point_of_interaction.transaction_data;
    if (!r || !r.ok || !tx || !tx.qr_code) {
      console.error('[poeta] Pix MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
      return resp(502, { erro: 'PAGAMENTO' });
    }
    return resp(200, { ok: true, preco: PRECO_POETA, pagamentoId: r.dados.id, qrBase64: tx.qr_code_base64 || null, copiaCola: tx.qr_code, expiraEm: Date.now() + 30 * 60 * 1000 });
  }
  if (corpo.acao === 'poeta-status') {
    const id = String(corpo.pagamento_id || '');
    if (!/^\d+$/.test(id) || !email) return resp(400, { erro: 'DADOS' });
    if (poetaLimite(chaveTentativa(event, 'poeta-status', email), 60)) return resp(429, { erro: 'TENTATIVAS' });
    const r = await mpFetch('/v1/payments/' + id, { method: 'GET' });
    const md = (r && r.dados && r.dados.metadata) || {};
    if (!r || !r.ok || !r.dados || !String(r.dados.external_reference || '').startsWith('poeta-')
      || String(md.poeta_email || '').toLowerCase() !== email
      || Math.round(Number(r.dados.transaction_amount) * 100) !== Math.round(PRECO_POETA * 100)) {
      return resp(404, { erro: 'PAGAMENTO' });
    }
    if (r.dados.status !== 'approved') { const exp = r.dados.date_of_expiration ? Date.parse(r.dados.date_of_expiration) : 0; return resp(200, { ok: true, status: r.dados.status, expirado: !!(exp && exp < Date.now() && r.dados.status === 'pending'), expiraEm: exp || null }); }
    // Pago: gera o texto final (limite por pagamento p/ não virar gerador grátis).
    if (poetaLimite(chaveTentativa(event, 'poeta-texto', id), 6)) return resp(429, { erro: 'TENTATIVAS' });
    const d = {
      nome: poetaLimpar(md.poeta_nome, 40) || 'você',
      tipo: POETA_TIPOS[md.poeta_tipo] ? md.poeta_tipo : 'carinho',
      lembranca: poetaLimpar(md.poeta_lembranca, 180),
      assinatura: poetaLimpar(md.poeta_assinatura, 40),
    };
    const cartao = await poetaTextoFinal(d);
    return resp(200, { ok: true, status: 'approved', cartao: { titulo: cartao.titulo, texto: cartao.texto, assinatura: d.assinatura } });
  }
  return null;
}

// ---- Kit Mercosul (carro de terceiro: minuta p/ cartório + checklist) ----
// Piggyback nesta função (teto de 12 Serverless Functions, sem api/ nova).
// Sem tabela nova: dados viajam no metadata do pagamento MP e o kit final
// SÓ é gerado depois do pagamento aprovado (Pix ou cartão). Triagem
// no servidor barra venda errada (leasing/locadora/carro próprio/financiado):
// nesses casos o papel certo vem do banco/locadora, não de um modelo.
// Página: public/kit-mercosul.html · Guia: public/guias/carro-de-terceiro-mercosul.html
const PRECO_MERCOSUL = 39.90;
const MERCOSUL_PAISES = { AR: 'Argentina', UY: 'Uruguai', PY: 'Paraguai' };
const MERCOSUL_CASOS = { parente: 1, amigo: 1, empresa: 1 };
function mercData(v) {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T12:00:00Z');
  return isNaN(d) ? null : d;
}
function mercFmtData(d) {
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
}
function mercValidar(corpo) {
  const caso = String(corpo.caso || '');
  if (['leasing', 'locadora', 'eu', 'financiado'].includes(caso)) return { erro: 'TRIAGEM', caso };
  if (!MERCOSUL_CASOS[caso]) return { erro: 'DADOS' };
  if (corpo.reside_brasil !== true) return { erro: 'TRIAGEM', caso: 'residente-fora' };
  const paises = Array.isArray(corpo.paises) ? [...new Set(corpo.paises.map(p => String(p).toUpperCase()))] : [];
  if (!paises.length || paises.some(p => !MERCOSUL_PAISES[p])) return { erro: 'DADOS' };
  const ida = mercData(corpo.ida), volta = mercData(corpo.volta);
  if (!ida || !volta || volta < ida || (volta - ida) > 120 * 86400000) return { erro: 'DADOS' };
  const d = {
    caso, paises: paises.join(','),
    dono: poetaLimpar(corpo.dono, 70), donoDoc: poetaLimpar(corpo.dono_doc, 25),
    representante: poetaLimpar(corpo.representante, 70),
    condutor: poetaLimpar(corpo.condutor, 70), condutorDoc: poetaLimpar(corpo.condutor_doc, 25),
    condutor2: poetaLimpar(corpo.condutor2, 70),
    veiculo: poetaLimpar(corpo.veiculo, 70),
    placa: poetaLimpar(corpo.placa, 12).toUpperCase(), chassi: poetaLimpar(corpo.chassi, 25).toUpperCase(),
    ida: String(corpo.ida), volta: String(corpo.volta),
    relacao: poetaLimpar(corpo.relacao, 40),
  };
  if (!d.dono || !d.donoDoc || !d.condutor || !d.condutorDoc || !d.veiculo || !d.placa || !d.chassi) return { erro: 'DADOS' };
  if (caso === 'empresa' && !d.representante) return { erro: 'DADOS' };
  return { d };
}
function mercKitTexto(d) {
  const paises = d.paises.split(',').map(p => MERCOSUL_PAISES[p]).join(', ');
  const ida = mercData(d.ida), volta = mercData(d.volta);
  const folga = new Date(volta.getTime() + 15 * 86400000);
  const condutores = d.condutor2 ? d.condutor + ' (' + d.condutorDoc + ') e ' + d.condutor2 : d.condutor + ' (' + d.condutorDoc + ')';
  const outorgante = d.caso === 'empresa'
    ? d.dono + ', CNPJ ' + d.donoDoc + ', neste ato representada por ' + d.representante
    : d.dono + ', documento ' + d.donoDoc;
  const linhas = [
    'KIT MERCOSUL — CARRO DE TERCEIRO (' + paises + ')',
    'Gerado pelo CartasApp a partir dos dados informados. Confira cada dado com o CRLV e os documentos antes de ir ao cartório.',
    '',
    '============================================================',
    'PARTE 1 — MINUTA PARA O CARTÓRIO DE NOTAS',
    '(leve impressa ou no celular; quem lavra a procuração pública é o cartório)',
    '============================================================',
    '',
    'PROCURAÇÃO PÚBLICA — AUTORIZAÇÃO PARA CONDUZIR VEÍCULO NO EXTERIOR',
    '',
    'OUTORGANTE (dono do veículo, como consta no CRLV): ' + outorgante + '.',
    'OUTORGADO(S) (quem vai dirigir): ' + condutores + '.',
    'VEÍCULO: ' + d.veiculo + ', placa ' + d.placa + ', chassi ' + d.chassi + '.',
    '',
    'O outorgante autoriza o(s) outorgado(s) a conduzir o veículo acima, sair do Brasil com ele, circular e retornar, em viagem de turismo para: ' + paises + '.',
    'Período da viagem: de ' + mercFmtData(ida) + ' a ' + mercFmtData(volta) + ' (vigência sugerida da autorização até ' + mercFmtData(folga) + ' — retorno + 15 dias de margem para imprevistos; prazo maior amplia a exposição dos poderes até eventual revogação em cartório. O tabelião confirma a redação final e pode adaptar a minuta ao padrão do cartório).',
    'Esta autorização é só para conduzir e circular com o veículo na viagem indicada. Não autoriza vender, alienar, onerar, ceder, alugar, emprestar a terceiros nem substabelecer os poderes em favor de outra pessoa.',
    '',
    'No cartório, peça expressamente:',
    '1) procuração PÚBLICA lavrada pelo tabelião (não é carta particular com firma reconhecida);',
    '2) Apostila da Haia no documento, para uso no exterior;',
    '3) placa, chassi, países e datas conferidos na hora, antes de assinar.',
    d.caso === 'empresa' ? 'Empresa: leve também o contrato social/última alteração que comprove quem representa a empresa.' : 'Leve documento oficial do dono e do(s) condutor(es) e o CRLV do veículo.',
    '',
    '============================================================',
    'PARTE 2 — CHECKLIST DE FRONTEIRA',
    '============================================================',
    '[ ] RG físico em bom estado (emitido há menos de 10 anos) ou passaporte de todos os ocupantes — CNH não serve como documento de entrada',
    '[ ] CNH física e válida de quem dirige (a digital pode não ser aceita)',
    '[ ] CRLV impresso e em dia, placa e chassi conferidos',
    '[ ] Procuração pública apostilada (original, em papel)',
    d.caso === 'parente' ? '[ ] Certidão que comprove o parentesco (casamento ou nascimento; entre irmãos, a dos dois) — mesmo com a procuração' : '[ ] Cópia de documento do dono do veículo',
    '[ ] Carta Verde válida em TODOS os dias fora do Brasil, com a placa deste carro (seguro obrigatório de responsabilidade civil; cobre danos a terceiros não transportados — não cobre seu carro, você nem passageiros)',
    '[ ] Argentina: 2 triângulos, extintor carregado e acessível e gravação legível nos vidros (placa/chassi, padrão de fábrica no Brasil — confira antes de sair)',
    '[ ] Paraguai: extintor válido, kit de primeiros socorros, macaco, estepe e 2 triângulos; confira a exigência de certificado de vacina contra febre amarela para o seu estado',
    '[ ] Uruguai: guarde os comprovantes de entrada da migração/aduana até a saída',
    '[ ] Menor viajando com só um dos pais ou com terceiro: autorização de viagem do menor (outro documento, regra própria)',
    '',
    '============================================================',
    'PARTE 3 — PRAZOS (não deixe para a véspera)',
    '============================================================',
    '- Cartório + apostila: reserve pelo menos 10 a 15 dias úteis antes da viagem e ligue antes — nem todo cartório apostila, e em alta temporada/feriado o prazo pode ser maior. Custos de cartório e apostila não estão incluídos neste kit.',
    '- Tradução: a apostila autentica a assinatura do tabelião, não traduz o documento. Confirme se o país de destino exige tradução juramentada para o espanhol.',
    '- Carta Verde: contrate antes de sair, em seguradora brasileira autorizada, cobrindo todos os dias fora do Brasil com folga no retorno.',
    '- Confira placa/chassi em todos os papéis (procuração, Carta Verde, CRLV): um dígito trocado pode travar a travessia.',
    '- Regra de fronteira muda e consulado pode divergir da aduana: na semana da viagem, reconfirme nas fontes oficiais (SUSEP, aduana/consulado do país de destino).',
  ];
  if (d.caso === 'parente') {
    linhas.push('', 'OBSERVAÇÃO DO SEU CASO (parente dispensado): cônjuge e parentes de sangue do dono até o 2º grau (pais, filhos, irmãos, avós, netos), viajando como turistas e comprovando o parentesco com certidão, são dispensados da autorização pela regra do Mercosul (Resolução GMC 35/2002; na Argentina, Resolução Geral AFIP 1419/2003). Este kit é opcional para quem escolhe, por conta própria, preparar também a procuração pública como reforço documental — sem garantia de aceitação na fronteira. A dispensa depende do documento apresentado e de quem atende, e nem toda orientação oficial a menciona. Se for ao cartório, leve certidão + procuração apostilada.');
  }
  linhas.push('', 'AVISO: este kit é um modelo informativo preparado a partir dos seus dados, não é consultoria jurídica nem documento oficial. Quem lavra a procuração é o cartório de notas; quem decide a entrada é a autoridade de fronteira de cada país. O CartasApp não promete nem garante a travessia. Em caso concreto ou dúvida, procure o cartório, o consulado do país de destino ou um advogado.');
  return linhas.join('\n');
}

function dadosCartaoMP(corpo) {
  const token = String(corpo.token || '');
  const metodo = String(corpo.payment_method_id || '');
  const parcelas = Number(corpo.installments);
  if (!/^[A-Za-z0-9_-]{16,}$/.test(token) || !/^[a-z0-9_]{2,30}$/.test(metodo)
    || !Number.isInteger(parcelas) || parcelas < 1 || parcelas > 12) return null;
  const ident = (corpo.payer && corpo.payer.identification) || {};
  const identTipo = String(ident.type || '').slice(0, 10);
  const identNum = String(ident.number || '').replace(/\D/g, '').slice(0, 14);
  return {
    token, metodo, parcelas,
    emissor: /^\d{1,12}$/.test(String(corpo.issuer_id || '')) ? String(corpo.issuer_id) : null,
    deviceId: /^[A-Za-z0-9_-]{8,128}$/.test(String(corpo.device_id || '')) ? String(corpo.device_id) : null,
    identTipo, identNum,
  };
}
async function cobrarCartaoMP({ preco, descricao, ref, email, metadata, cartao }) {
  const corpoMP = {
    transaction_amount: preco, token: cartao.token, description: descricao,
    installments: cartao.parcelas, payment_method_id: cartao.metodo,
    payer: { email }, external_reference: ref,
    notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
    statement_descriptor: 'CARTASAPP', metadata,
  };
  if (cartao.emissor) corpoMP.issuer_id = cartao.emissor;
  if (cartao.identTipo && cartao.identNum) corpoMP.payer.identification = { type: cartao.identTipo, number: cartao.identNum };
  return mpFetch('/v1/payments', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': ref, ...(cartao.deviceId ? { 'X-meli-session-id': cartao.deviceId } : {}) },
    body: JSON.stringify(corpoMP),
  });
}
async function acaoMercosul(corpo, event, email) {
  if (corpo.acao === 'mercosul-pix' || corpo.acao === 'mercosul-cartao') {
    if (poetaLimpar(corpo.site, 50)) return resp(400, { erro: 'DADOS' });
    if (!(Number(corpo.tempo_ms) >= 2500)) return resp(400, { erro: 'DADOS' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return resp(400, { erro: 'DADOS' });
    const v = mercValidar(corpo);
    if (v.erro) return resp(v.erro === 'TRIAGEM' ? 422 : 400, { erro: v.erro, caso: v.caso || null });
    if (poetaLimite(chaveTentativa(event, corpo.acao, email), 5)) return resp(429, { erro: 'TENTATIVAS' });
    if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    const d = v.d;
    const ref = 'mercosul-' + crypto.randomUUID();
    const metadata = {
      merc_email: email, merc_caso: d.caso, merc_paises: d.paises, merc_dono: d.dono,
      merc_dono_doc: d.donoDoc, merc_representante: d.representante, merc_condutor: d.condutor,
      merc_condutor_doc: d.condutorDoc, merc_condutor2: d.condutor2, merc_veiculo: d.veiculo,
      merc_placa: d.placa, merc_chassi: d.chassi, merc_ida: d.ida, merc_volta: d.volta,
      merc_relacao: d.relacao,
    };
    if (corpo.acao === 'mercosul-cartao') {
      const cartao = dadosCartaoMP(corpo);
      if (!cartao) return resp(400, { erro: 'DADOS' });
      const r = await cobrarCartaoMP({ preco: PRECO_MERCOSUL, descricao: 'Kit Mercosul — carro de terceiro (minuta + checklist)', ref, email, metadata, cartao });
      if (!r || !r.dados || !r.dados.id) {
        console.error('[mercosul] Cartão MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
        return resp(502, { erro: 'PAGAMENTO' });
      }
      return resp(200, { ok: true, preco: PRECO_MERCOSUL, pagamentoId: r.dados.id, status: r.dados.status, statusDetail: r.dados.status_detail || null });
    }
    const r = await mpFetch('/v1/payments', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': ref },
      body: JSON.stringify({
        transaction_amount: PRECO_MERCOSUL,
        description: 'Kit Mercosul — carro de terceiro (minuta + checklist)',
        payment_method_id: 'pix',
        payer: { email },
        external_reference: ref,
        notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
        metadata,
        date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('Z', '+00:00'),
      }),
    });
    const tx = r && r.dados && r.dados.point_of_interaction && r.dados.point_of_interaction.transaction_data;
    if (!r || !r.ok || !tx || !tx.qr_code) {
      console.error('[mercosul] Pix MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
      return resp(502, { erro: 'PAGAMENTO' });
    }
    return resp(200, { ok: true, preco: PRECO_MERCOSUL, pagamentoId: r.dados.id, qrBase64: tx.qr_code_base64 || null, copiaCola: tx.qr_code, expiraEm: Date.now() + 30 * 60 * 1000 });
  }
  if (corpo.acao === 'mercosul-status') {
    const id = String(corpo.pagamento_id || '');
    if (!/^\d+$/.test(id) || !email) return resp(400, { erro: 'DADOS' });
    if (poetaLimite(chaveTentativa(event, 'mercosul-status', email), 60)) return resp(429, { erro: 'TENTATIVAS' });
    const r = await mpFetch('/v1/payments/' + id, { method: 'GET' });
    const md = (r && r.dados && r.dados.metadata) || {};
    if (!r || !r.ok || !r.dados || !String(r.dados.external_reference || '').startsWith('mercosul-')
      || String(md.merc_email || '').toLowerCase() !== email
      || Math.round(Number(r.dados.transaction_amount) * 100) !== Math.round(PRECO_MERCOSUL * 100)) {
      return resp(404, { erro: 'PAGAMENTO' });
    }
    if (r.dados.status !== 'approved') { const exp = r.dados.date_of_expiration ? Date.parse(r.dados.date_of_expiration) : 0; return resp(200, { ok: true, status: r.dados.status, expirado: !!(exp && exp < Date.now() && r.dados.status === 'pending'), expiraEm: exp || null }); }
    if (poetaLimite(chaveTentativa(event, 'mercosul-kit', id), 10)) return resp(429, { erro: 'TENTATIVAS' });
    const v = mercValidar({
      caso: md.merc_caso, reside_brasil: true,
      paises: String(md.merc_paises || '').split(','), dono: md.merc_dono, dono_doc: md.merc_dono_doc,
      representante: md.merc_representante, condutor: md.merc_condutor, condutor_doc: md.merc_condutor_doc,
      condutor2: md.merc_condutor2, veiculo: md.merc_veiculo, placa: md.merc_placa, chassi: md.merc_chassi,
      ida: md.merc_ida, volta: md.merc_volta, relacao: md.merc_relacao,
    });
    if (v.erro) return resp(500, { erro: 'DADOS' });
    return resp(200, { ok: true, status: 'approved', kit: mercKitTexto(v.d) });
  }
  return null;
}


// ---- Kit Arrependimento Multipropriedade/cota resort (7 dias) ----
// Piggyback nesta função (teto de 12 Serverless Functions, sem api/ nova).
// Sem tabela nova: dados viajam no metadata do pagamento MP e o kit final
// SÓ é gerado depois do pagamento aprovado (Pix ou cartão). Triagem no servidor barra venda
// errada: fora dos 7 dias, assinatura na sede/loja permanente, cota já
// usada, escritura registrada ou cancelamento já notificado — nesses
// casos o caminho é distrato/Procon/advogado, não este modelo.
// Fundamentos (revalidados nas fontes primárias em 31/12/2026):
// CDC art. 49 (fora do estabelecimento) e, quando aplicável à
// incorporação, Lei 4.591/1964 art. 67-A, §§ 10 e 11 (estande/fora da
// sede, carta registrada com AR). Multipropriedade: CC arts. 1.358-B a
// 1.358-U (Lei 13.777/2018), com aplicação supletiva da Lei 4.591/1964 e
// do CDC (art. 1.358-B). Sem promessa de cancelamento ou reembolso.
// Página: public/kit-arrependimento-multipropriedade.html
// Guia: public/guias/cancelar-multipropriedade-7-dias.html
const PRECO_MULTI = 59.90;
const MULTI_TIPOS = { multi: 'multipropriedade (fração imobiliária)', clube: 'clube de férias/timeshare sem escritura', naosei: 'cota de resort (tipo a confirmar no contrato)' };
const MULTI_ONDE = { stand: 'estande/sala de vendas fora da sede da empresa', fora: 'fora do estabelecimento (casa, online, telefone ou WhatsApp)' };
const MULTI_FORMAS = { cartao: 'cartão de crédito', pix: 'Pix', boleto: 'boleto', transferencia: 'transferência/TED', debito: 'débito em conta', nenhum: 'ainda não paguei nada', outro: 'outra forma' };
function multiHojeBR() {
  // Data de hoje em America/Sao_Paulo no formato AAAA-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function multiDias(assinatura, referencia) {
  const a = mercData(assinatura), b = mercData(referencia);
  if (!a || !b) return null;
  return Math.round((b - a) / 86400000);
}
function multiValor(v) {
  if (typeof v === 'number') return isFinite(v) ? v : null;
  let s = String(v || '').trim().replace(/[R$\s]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  const n = Number(s);
  return isFinite(n) ? n : null;
}
function multiFmtValor(n) {
  return n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }).replace(/\u00a0/g, ' ');
}
function multiValidar(corpo, referencia) {
  const onde = String(corpo.onde || '');
  if (onde === 'sede' || onde === 'outro') return { erro: 'TRIAGEM', caso: onde };
  if (!MULTI_ONDE[onde]) return { erro: 'DADOS' };
  const tipo = String(corpo.tipo || '');
  if (!MULTI_TIPOS[tipo]) return { erro: 'DADOS' };
  if (corpo.usou !== false) return { erro: 'TRIAGEM', caso: 'ja-usou' };
  if (corpo.escritura !== false) return { erro: 'TRIAGEM', caso: 'escritura' };
  if (corpo.ja_notificou !== false) return { erro: 'TRIAGEM', caso: 'ja-notificou' };
  const assinatura = String(corpo.assinatura || '');
  const dias = multiDias(assinatura, referencia || multiHojeBR());
  if (dias === null) return { erro: 'DADOS' };
  if (dias < 0) return { erro: 'TRIAGEM', caso: 'data-futura' };
  if (dias > 7) return { erro: 'TRIAGEM', caso: 'fora-prazo', dias };
  const forma = String(corpo.forma || '');
  if (!MULTI_FORMAS[forma]) return { erro: 'DADOS' };
  const valor = forma === 'nenhum' ? 0 : multiValor(corpo.valor_pago);
  if (valor === null || valor < 0 || valor > 500000) return { erro: 'DADOS' };
  const d = {
    tipo, onde, assinatura, dias, forma, valor,
    ondeTexto: poetaLimpar(corpo.onde_texto, 70),
    nome: poetaLimpar(corpo.nome, 70), cpf: poetaLimpar(corpo.cpf, 20),
    nome2: poetaLimpar(corpo.nome2, 70),
    endereco: poetaLimpar(corpo.endereco, 120), cidade: poetaLimpar(corpo.cidade, 50),
    empresa: poetaLimpar(corpo.empresa, 70), empresaDoc: poetaLimpar(corpo.empresa_doc, 25),
    empresaEndereco: poetaLimpar(corpo.empresa_endereco, 120),
    empresaEmail: poetaLimpar(corpo.empresa_email, 80),
    contrato: poetaLimpar(corpo.contrato, 40),
    empreendimento: poetaLimpar(corpo.empreendimento, 70),
    cota: poetaLimpar(corpo.cota, 40),
    reembolso: poetaLimpar(corpo.reembolso, 80),
  };
  if (!d.nome || !d.cpf || !d.endereco || !d.cidade || !d.empresa || !d.empresaEndereco || !d.empreendimento) return { erro: 'DADOS' };
  return { d };
}
function multiKitTexto(d) {
  const hoje = mercData(multiHojeBR());
  const ass = mercData(d.assinatura);
  const limite = new Date(ass.getTime() + 7 * 86400000);
  const compradores = d.nome2 ? d.nome + ' e ' + d.nome2 : d.nome;
  const fundamentoStand = d.onde === 'stand'
    ? 'A contratação ocorreu em estande/sala de vendas fora da sede da empresa' + (d.ondeTexto ? ' (' + d.ondeTexto + ')' : '') + ', após abordagem e apresentação comercial. Invoco o art. 49 do Código de Defesa do Consumidor e, quando aplicável à estrutura do empreendimento/incorporação, o art. 67-A, §§ 10 e 11, da Lei nº 4.591/1964, que assegura o arrependimento em 7 (sete) dias para contratos firmados em estandes de vendas e fora da sede do incorporador, com a devolução de todos os valores eventualmente antecipados, inclusive a comissão de corretagem.'
    : 'A contratação ocorreu fora do estabelecimento comercial' + (d.ondeTexto ? ' (' + d.ondeTexto + ')' : '') + '. Invoco o art. 49 do Código de Defesa do Consumidor, que permite desistir do contrato no prazo de 7 (sete) dias a contar da assinatura, sempre que a contratação ocorrer fora do estabelecimento comercial, especialmente por telefone ou a domicílio.';
  const valorTexto = d.forma === 'nenhum' || d.valor === 0
    ? 'Até o momento, não houve pagamento de entrada/sinal. Requeiro, ainda assim, o cancelamento integral do contrato e a abstenção de qualquer cobrança futura dele decorrente.'
    : 'Já paguei ' + multiFmtValor(d.valor) + ' por meio de ' + MULTI_FORMAS[d.forma] + ' (valor total antecipado, incluindo corretagem, taxa de adesão e demais encargos eventualmente cobrados). Requeiro a devolução integral e imediata desse valor, monetariamente atualizado, nos termos do parágrafo único do art. 49 do CDC' + (d.onde === 'stand' ? ' e do art. 67-A, § 10, da Lei nº 4.591/1964, quando aplicável' : '') + (d.reembolso ? ', mediante crédito em: ' + d.reembolso : ', pelos mesmos meios de pagamento ou em conta a ser indicada por mim') + '.';
  const linhas = [
    'KIT ARREPENDIMENTO — MULTIPROPRIEDADE / COTA DE RESORT (7 DIAS)',
    'Gerado pelo CartasApp a partir dos dados informados. Confira cada dado com o contrato antes de assinar e enviar. Envie HOJE: o prazo é curto e a prova da data é o que protege você.',
    'Assinatura do contrato: ' + mercFmtData(ass) + ' · 7º dia (limite calculado): ' + mercFmtData(limite) + ' · Hoje: ' + mercFmtData(hoje) + '.',
    '',
    '============================================================',
    'PARTE 1 — NOTIFICAÇÃO EXTRAJUDICIAL / CARTA DE ARREPENDIMENTO',
    '(imprima, assine e envie pelos canais da Parte 2; guarde cópia)',
    '============================================================',
    '',
    d.cidade + ', ' + mercFmtData(hoje) + '.',
    '',
    'À ' + d.empresa + (d.empresaDoc ? ', CNPJ/CPF ' + d.empresaDoc : ''),
    d.empresaEndereco,
    d.empresaEmail ? 'E-mail: ' + d.empresaEmail : '',
    '',
    'Assunto: Exercício do direito de arrependimento em 7 dias — cancelamento do contrato' + (d.contrato ? ' nº ' + d.contrato : '') + ' (' + d.empreendimento + (d.cota ? ', ' + d.cota : '') + ')',
    '',
    'Prezados senhores,',
    '',
    'Eu, ' + d.nome + ', CPF ' + d.cpf + ', residente em ' + d.endereco + (d.nome2 ? ', em conjunto com ' + d.nome2 + ', coadquirente no mesmo contrato,' : '') + ' venho, por esta notificação, exercer tempestivamente o meu direito de arrependimento e desistir do contrato acima identificado, assinado em ' + mercFmtData(ass) + ', referente a ' + MULTI_TIPOS[d.tipo] + ' no empreendimento ' + d.empreendimento + (d.cota ? ' (' + d.cota + ')' : '') + '.',
    '',
    fundamentoStand,
    '',
    'O arrependimento não depende de justificativa. Não utilizei a cota, o clube ou qualquer benefício do contrato após a assinatura.',
    '',
    valorTexto,
    '',
    'Requeiro, ainda:',
    '1) o cancelamento integral do contrato e de todos os contratos acessórios a ele vinculados (financiamento, corretagem, clube de férias, administração ou assemelhados), sem multa, retenção ou penalidade;',
    '2) o cancelamento de boletos, débitos automáticos, cobranças em cartão e quaisquer valores futuros decorrentes do contrato, com a abstenção de negativação do meu nome por valores dele oriundos;',
    '3) a confirmação do cancelamento por escrito, com número de protocolo e o prazo da devolução dos valores pagos;',
    '4) caso entendam de forma diversa, a resposta fundamentada por escrito, indicando a cláusula e o dispositivo legal que sustentariam a negativa.',
    '',
    'Esta notificação é enviada dentro do prazo de 7 (sete) dias, por e-mail e por carta registrada com aviso de recebimento, para fins de comprovação da tempestividade.',
    '',
    'Atenciosamente,',
    '',
    '________________________________________',
    compradores,
    'CPF: ' + d.cpf,
    '',
    'Anexos sugeridos (cópias, nunca os originais): contrato e quadro-resumo; proposta/termo de adesão; comprovantes de pagamento; documentos pessoais.',
    '',
    '============================================================',
    'PARTE 2 — ROTEIRO DE ENVIO E PROVA (faça tudo hoje)',
    '============================================================',
    '1) E-MAIL IMEDIATO: envie o texto da Parte 1 para o e-mail da empresa que consta no contrato' + (d.empresaEmail ? ' (' + d.empresaEmail + ')' : '') + ' e para o SAC/central de relacionamento, com o assunto "Arrependimento em 7 dias — contrato' + (d.contrato ? ' ' + d.contrato : '') + ' — ' + d.nome + '". Anexe a carta assinada em PDF/foto legível e os comprovantes. Peça número de protocolo. Guarde o e-mail enviado, a confirmação de leitura (se houver) e prints com data e hora.',
    '2) CARTA REGISTRADA COM AR (a prova mais forte): imprima e assine a Parte 1, leve aos Correios e poste como carta registrada com aviso de recebimento (AR) para o endereço da empresa no contrato: ' + d.empresaEndereco + '. Guarde o comprovante de postagem com a data — na hipótese do art. 67-A, § 11, da Lei 4.591/1964, é o adquirente quem demonstra o exercício tempestivo por carta registrada com AR, considerada a data da postagem. Não deixe para o último dia: se o 7º dia cair em fim de semana/feriado, poste antes.',
    '3) CANAIS DA EMPRESA (complemento, nunca substituto): registre também no portal/área do cliente, WhatsApp oficial ou central telefônica, anotando protocolo, data, hora e nome do atendente. Print de conversa sozinho é prova frágil — ele reforça o e-mail e o AR, não os troca.',
    '4) CONSUMIDOR.GOV.BR: se a empresa estiver cadastrada na plataforma oficial (www.consumidor.gov.br), abra a reclamação anexando a carta e as provas de envio. A empresa tem até 10 dias para responder e você tem até 20 dias para avaliar. Atenção: abrir reclamação NÃO prorroga o prazo de 7 dias do arrependimento — envie a carta antes, reclame depois. A plataforma não substitui o Procon.',
    '5) PROCON: se a empresa negar, enrolar ou não devolver, leve contrato, carta, comprovante de postagem/AR e protocolos ao Procon da sua cidade ou do seu estado (atendimento gratuito). Guarde o número da reclamação.',
    d.forma === 'cartao'
      ? '6) CARTÃO DE CRÉDITO (chargeback/contestação): ligue para o emissor do cartão, informe o exercício do arrependimento dentro dos 7 dias e peça a contestação/estorno da cobrança, enviando a carta e a prova de envio tempestivo. Anote o protocolo e o prazo do emissor. A contestação não é automática nem garantida: quem decide é o emissor/bandeira, e a empresa pode apresentar defesa. Peça também o bloqueio de cobranças recorrentes futuras e fique atento à fatura durante a disputa, para não gerar juros/negativação. Não cancele o cartão sem orientação do emissor.'
      : '6) PAGAMENTO JÁ FEITO: guarde todos os comprovantes (' + MULTI_FORMAS[d.forma] + '). Para Pix, transferência ou boleto, a devolução depende da empresa (o banco não estorna Pix comum a pedido do pagador, e o MED — Mecanismo Especial de Devolução do Pix — é para fraude/golpe, não para arrependimento comercial); por isso a carta com AR e o protocolo são essenciais. Se houver débito automático autorizado, revogue a autorização no seu banco e guarde o comprovante.',
    '7) TODOS OS ASSINANTES: se outra pessoa assinou o contrato junto com você, todos devem assinar a carta — manifestação de um só pode ser recusada pela empresa.',
    '8) NÃO ASSINE distrato, termo de cancelamento com retenção de valores ou "acordo" na pressa, sem ler tudo e comparar com o que a carta pede. Se a empresa apresentar um documento para assinar, peça cópia, leve para casa e, havendo retenção, procure o Procon ou um advogado antes de assinar.',
    '',
    '============================================================',
    'PARTE 3 — CHECKLIST DE DOCUMENTOS E PRAZOS',
    '============================================================',
    '[ ] Contrato completo + quadro-resumo (se houver) + proposta/termo de adesão',
    '[ ] Comprovantes de tudo que foi pago (entrada, corretagem, taxa de adesão, parcelas)',
    '[ ] Convite, brinde, mensagens e prints da abordagem/apresentação (ajudam a mostrar onde e como a venda aconteceu)',
    '[ ] Nome dos vendedores/atendentes e local exato da assinatura',
    '[ ] Carta de arrependimento assinada (Parte 1) + cópia guardada',
    '[ ] E-mail enviado com protocolo + carta registrada com AR postada (comprovante com data)',
    '[ ] Reclamação no Consumidor.gov.br (se a empresa for cadastrada) e/ou Procon, se negarem',
    '[ ] Prazo limite calculado: ' + mercFmtData(limite) + ' (7 dias da assinatura em ' + mercFmtData(ass) + '). Envie antes; não espere o último dia.',
    '[ ] Anote aqui: protocolo e-mail ______ · código de rastreio AR ______ · protocolo Consumidor.gov/Procon ______',
    '',
    '============================================================',
    'PARTE 4 — SE A EMPRESA NEGAR OU O PRAZO JÁ PASSOU',
    '============================================================',
    '- Arrependimento (7 dias) é diferente de distrato (depois dos 7 dias). No distrato de incorporação imobiliária, quando aplicável o art. 67-A da Lei 4.591/1964, a empresa pode deduzir a comissão de corretagem integral e pena convencional de até 25% da quantia paga (até 50% se o empreendimento tiver patrimônio de afetação), além de impostos, condomínio e fruição do período em que a unidade esteve disponível, com prazos próprios de devolução. Em clube de férias/timeshare sem escritura, as retenções dependem do contrato e do CDC, e cláusula de perda total do que foi pago é nula (CDC, art. 53). Percentual e prazo variam conforme o contrato e a estrutura do empreendimento — não aceite número de boca.',
    '- Se você recebeu o contrato completo só depois da assinatura, ou se houve promessa diferente do que está no papel, atraso de obra ou outra falha da empresa, o caso pode ter outro fundamento (em promessa submetida ao CDC, restituição imediata: integral se a culpa for só do vendedor, parcial se o comprador deu causa — Súmula 543 do STJ): junte as provas e procure o Procon, a Defensoria Pública ou um advogado. Sem acordo, causas de até 20 salários mínimos podem ir ao Juizado Especial Cível sem advogado na primeira instância, em regra.',
    '- Enquanto houver disputa, cobranças podem continuar sendo emitidas e há risco de negativação: guarde protocolos, conteste por escrito e busque orientação antes de simplesmente parar de pagar.',
    '',
    'AVISO: este kit é um modelo informativo preparado a partir dos seus dados, não é consultoria jurídica nem documento oficial, e não promete cancelamento nem reembolso — quem decide é a empresa, o Procon ou o Judiciário, conforme o caso concreto. O CartasApp não é escritório de advocacia. Em caso de negativa, valor alto ou qualquer dúvida, procure o Procon da sua cidade ou um advogado.',
  ];
  return linhas.join('\n');
}
async function acaoMulti(corpo, event, email) {
  if (corpo.acao === 'multi-pix' || corpo.acao === 'multi-cartao') {
    if (poetaLimpar(corpo.site, 50)) return resp(400, { erro: 'DADOS' });
    if (!(Number(corpo.tempo_ms) >= 2500)) return resp(400, { erro: 'DADOS' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return resp(400, { erro: 'DADOS' });
    const v = multiValidar(corpo);
    if (v.erro) return resp(v.erro === 'TRIAGEM' ? 422 : 400, { erro: v.erro, caso: v.caso || null });
    if (poetaLimite(chaveTentativa(event, corpo.acao, email), 5)) return resp(429, { erro: 'TENTATIVAS' });
    if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    const d = v.d;
    const ref = 'multi-' + crypto.randomUUID();
    const metadata = {
          multi_email: email, multi_tipo: d.tipo, multi_onde: d.onde, multi_onde_texto: d.ondeTexto,
          multi_assinatura: d.assinatura, multi_criado: multiHojeBR(),
          multi_forma: d.forma, multi_valor: String(d.valor),
          multi_nome: d.nome, multi_cpf: d.cpf, multi_nome2: d.nome2,
          multi_endereco: d.endereco, multi_cidade: d.cidade,
          multi_empresa: d.empresa, multi_empresa_doc: d.empresaDoc,
          multi_empresa_endereco: d.empresaEndereco, multi_empresa_email: d.empresaEmail,
          multi_contrato: d.contrato, multi_empreendimento: d.empreendimento,
          multi_cota: d.cota, multi_reembolso: d.reembolso,
        };
    if (corpo.acao === 'multi-cartao') {
      const cartao = dadosCartaoMP(corpo);
      if (!cartao) return resp(400, { erro: 'DADOS' });
      const r = await cobrarCartaoMP({ preco: PRECO_MULTI, descricao: 'Kit Arrependimento Multipropriedade — carta + roteiro de envio', ref, email, metadata, cartao });
      if (!r || !r.dados || !r.dados.id) {
        console.error('[multi] Cartão MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
        return resp(502, { erro: 'PAGAMENTO' });
      }
      return resp(200, { ok: true, preco: PRECO_MULTI, pagamentoId: r.dados.id, status: r.dados.status, statusDetail: r.dados.status_detail || null });
    }
    const r = await mpFetch('/v1/payments', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': ref },
      body: JSON.stringify({
        transaction_amount: PRECO_MULTI,
        description: 'Kit Arrependimento Multipropriedade — carta + roteiro de envio',
        payment_method_id: 'pix',
        payer: { email },
        external_reference: ref,
        notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
        metadata,
        date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('Z', '+00:00'),
      }),
    });
    const tx = r && r.dados && r.dados.point_of_interaction && r.dados.point_of_interaction.transaction_data;
    if (!r || !r.ok || !tx || !tx.qr_code) {
      console.error('[multi] Pix MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
      return resp(502, { erro: 'PAGAMENTO' });
    }
    return resp(200, { ok: true, preco: PRECO_MULTI, pagamentoId: r.dados.id, qrBase64: tx.qr_code_base64 || null, copiaCola: tx.qr_code, expiraEm: Date.now() + 30 * 60 * 1000 });
  }
  if (corpo.acao === 'multi-status') {
    const id = String(corpo.pagamento_id || '');
    if (!/^\d+$/.test(id) || !email) return resp(400, { erro: 'DADOS' });
    if (poetaLimite(chaveTentativa(event, 'multi-status', email), 60)) return resp(429, { erro: 'TENTATIVAS' });
    const r = await mpFetch('/v1/payments/' + id, { method: 'GET' });
    const md = (r && r.dados && r.dados.metadata) || {};
    if (!r || !r.ok || !r.dados || !String(r.dados.external_reference || '').startsWith('multi-')
      || String(md.multi_email || '').toLowerCase() !== email
      || Math.round(Number(r.dados.transaction_amount) * 100) !== Math.round(PRECO_MULTI * 100)) {
      return resp(404, { erro: 'PAGAMENTO' });
    }
    if (r.dados.status !== 'approved') { const exp = r.dados.date_of_expiration ? Date.parse(r.dados.date_of_expiration) : 0; return resp(200, { ok: true, status: r.dados.status, expirado: !!(exp && exp < Date.now() && r.dados.status === 'pending'), expiraEm: exp || null }); }
    if (poetaLimite(chaveTentativa(event, 'multi-kit', id), 10)) return resp(429, { erro: 'TENTATIVAS' });
    // Prazo conferido contra a data de CRIAÇÃO do Pix (validada na compra),
    // não contra hoje: quem comprou no 7º dia recebe o kit mesmo se o Pix
    // aprovar depois da meia-noite.
    const v = multiValidar({
      tipo: md.multi_tipo, onde: md.multi_onde, onde_texto: md.multi_onde_texto,
      assinatura: md.multi_assinatura, forma: md.multi_forma, valor_pago: md.multi_valor,
      nome: md.multi_nome, cpf: md.multi_cpf, nome2: md.multi_nome2,
      endereco: md.multi_endereco, cidade: md.multi_cidade,
      empresa: md.multi_empresa, empresa_doc: md.multi_empresa_doc,
      empresa_endereco: md.multi_empresa_endereco, empresa_email: md.multi_empresa_email,
      contrato: md.multi_contrato, empreendimento: md.multi_empreendimento,
      cota: md.multi_cota, reembolso: md.multi_reembolso,
      usou: false, escritura: false, ja_notificou: false,
    }, String(md.multi_criado || multiHojeBR()));
    if (v.erro) return resp(500, { erro: 'DADOS' });
    return resp(200, { ok: true, status: 'approved', kit: multiKitTexto(v.d) });
  }
  return null;
}

// ---- Kit Pet Internacional e-CVI (cronograma + checklist, R$ 49,90) ----
// SNIPPET para colar em api/voo-divertido.js (piggyback: teto de 12
// Serverless Functions, NÃO criar api/ nova), logo após acaoMercosul e
// antes do bloco do Kit Multipropriedade. Reutiliza os helpers que JÁ
// existem lá: resp, poetaLimpar, poetaLimite, chaveTentativa, mpFetch,
// dadosCartaoMP e cobrarCartaoMP (não existe "chamarMP" na api atual).
// No handler, junto das outras ações sem banco, acrescentar:
//   if (corpo.acao === 'pet-pix' || corpo.acao === 'pet-cartao' || corpo.acao === 'pet-status') return await acaoPet(corpo, event, email);
// Sem tabela nova: dados viajam no metadata do pagamento MP e o kit final
// SÓ é gerado depois do pagamento aprovado (Pix ou cartão).
// Fonte primária: MAPA — Sair do Brasil (janelas de solicitação do e-CVI
// por destino, vet habilitado no gov.br, chancela):
// https://www.gov.br/agricultura/pt-br/assuntos/vigilancia-agropecuaria/animais-estimacao/sair-do-brasil/sair-do-brasil
// O CVI oficial é GRATUITO e quem emite é o MAPA/VIGIAGRO (com o vet
// habilitado solicitando, nos destinos que exigem). Este kit é só
// organização (cronograma/checklist/roteiro): não emite, não aprova e
// não promete embarque. A triagem no servidor barra a venda quando o
// prazo sanitário já não fecha — nesses casos o caminho é remarcar a
// viagem ou resolver a pendência, não comprar cronograma.
// Página: public/kit-pet-internacional.html
// Guia:   public/guias/pet-internacional-ecvi.html
const PRECO_PET = 49.90;
const PET_ESPECIES = { cao: 'cão', gato: 'gato' };
const PET_DESTINOS = {
  'mercosul-america': 'Mercosul / América Latina',
  eua: 'Estados Unidos',
  ue: 'União Europeia / Reino Unido / Japão',
  outro: 'Outro destino',
};
// Prazo crítico mínimo (dias de hoje até a viagem) por grupo de destino.
// Base: janelas de solicitação do e-CVI do MAPA (Mercosul/América, UE,
// GB e Japão: 9 a 3 dias antes; EUA cão 5 a 2, gato 10 a 3) e, para
// destino fora do e-CVI, a recomendação do MAPA de contatar a unidade
// VIGIAGRO com no mínimo 60 dias para emissão presencial.
function petPrazoMinimo(destino, especie) {
  if (destino === 'eua') return especie === 'gato' ? 3 : 2;
  if (destino === 'ue') return 4; // janela 9–3 + eventual chancela física
  if (destino === 'outro') return 60;
  return 3; // mercosul-america
}
function petData(v) {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T12:00:00Z');
  return isNaN(d) ? null : d;
}
function petFmtData(d) {
  return d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
}
function petHojeBR() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function petDias(de, ate) { return Math.round((ate - de) / 86400000); }
function petMaisMeses(d, meses) {
  const r = new Date(d.getTime());
  r.setUTCMonth(r.getUTCMonth() + meses);
  return r;
}
// referencia: data "de hoje" para o prazo crítico. Na criação do pagamento
// é hoje; na entrega (status) é a data gravada no metadata (pet_criado),
// para o kit não ser barrado só porque a viagem se aproximou depois da compra.
function petValidar(corpo, referencia) {
  const especie = String(corpo.especie || '');
  if (especie === 'outra') return { erro: 'TRIAGEM', caso: 'outra-especie' };
  if (!PET_ESPECIES[especie]) return { erro: 'DADOS' };
  const destino = String(corpo.destino_grupo || '');
  if (!PET_DESTINOS[destino]) return { erro: 'DADOS' };
  const viagem = petData(corpo.viagem);
  const hoje = petData(referencia) || petData(petHojeBR());
  if (!viagem || !hoje) return { erro: 'DADOS' };
  const faltam = petDias(hoje, viagem);
  if (faltam < petPrazoMinimo(destino, especie)) return { erro: 'TRIAGEM', caso: 'prazo-critico' };

  const vacina = String(corpo.vacina || '');
  if (!['primeira', 'valida', 'vencida'].includes(vacina)) return { erro: 'DADOS' };
  if (vacina === 'vencida') return { erro: 'TRIAGEM', caso: 'vacina-vencida' };
  const vacinaData = petData(corpo.vacina_data); // aplicação (primeira) ou validade (válida)
  if (!vacinaData) return { erro: 'DADOS' };
  if (vacina === 'primeira' && petDias(vacinaData, viagem) < 21) return { erro: 'TRIAGEM', caso: 'vacina-21-dias' };
  if (vacina === 'valida' && vacinaData < viagem) return { erro: 'TRIAGEM', caso: 'vacina-vence-antes' };

  const microchip = String(corpo.microchip || '');
  if (!['sim', 'nao'].includes(microchip)) return { erro: 'DADOS' };
  const sorologia = String(corpo.sorologia || '');
  const sorologiaData = petData(corpo.sorologia_data);
  if (destino === 'ue') {
    if (microchip !== 'sim') return { erro: 'TRIAGEM', caso: 'ue-sem-microchip' };
    if (sorologia !== 'feita') return { erro: 'TRIAGEM', caso: 'ue-sem-sorologia' };
    if (!sorologiaData) return { erro: 'DADOS' };
    if (petMaisMeses(sorologiaData, 3) > viagem) return { erro: 'TRIAGEM', caso: 'ue-sorologia-3-meses' };
  }

  const atestado = String(corpo.atestado || '');
  if (!['tenho', 'vou-fazer', 'nao-sei'].includes(atestado)) return { erro: 'DADOS' };

  const d = {
    especie, destino, viagem: String(corpo.viagem),
    vacina, vacinaData: String(corpo.vacina_data),
    microchip, sorologia: destino === 'ue' ? sorologia : '',
    sorologiaData: destino === 'ue' ? String(corpo.sorologia_data) : '',
    atestado,
    tutor: poetaLimpar(corpo.tutor, 70),
    petNome: poetaLimpar(corpo.pet_nome, 40),
    raca: poetaLimpar(corpo.raca, 40),
    pais: poetaLimpar(corpo.pais, 40),
    chipNumero: poetaLimpar(corpo.chip_numero, 25),
    volta: petData(corpo.volta) ? String(corpo.volta) : '',
  };
  if (!d.tutor || !d.petNome || !d.pais) return { erro: 'DADOS' };
  if (d.volta && petData(d.volta) < viagem) return { erro: 'DADOS' };
  return { d };
}
function petJanelaSolicitacao(d) {
  // Janela de solicitação do e-CVI (dias antes do embarque), MAPA.
  if (d.destino === 'eua') return d.especie === 'gato' ? [10, 3] : [5, 2];
  if (d.destino === 'outro') return null; // pode ser presencial: confirmar
  return [9, 3];
}
function petKitTexto(d) {
  const viagem = petData(d.viagem);
  const volta = d.volta ? petData(d.volta) : null;
  const especie = PET_ESPECIES[d.especie];
  const janela = petJanelaSolicitacao(d);
  const menos = dias => petFmtData(new Date(viagem.getTime() - dias * 86400000));
  const linhas = [
    'KIT PET INTERNACIONAL — e-CVI (' + d.pais + ')',
    'Gerado pelo CartasApp a partir dos dados informados. Confira cada dado com a carteira de vacinação e os documentos do animal.',
    '',
    'Animal: ' + d.petNome + ' (' + especie + (d.raca ? ', ' + d.raca : '') + ')',
    'Tutor(a): ' + d.tutor,
    'Destino: ' + d.pais + ' (' + PET_DESTINOS[d.destino] + ')',
    'Viagem: ' + petFmtData(viagem) + (volta ? ' · Retorno previsto: ' + petFmtData(volta) : ''),
    d.chipNumero ? 'Microchip informado: ' + d.chipNumero + ' (confira o número no leitor do veterinário)' : 'Microchip: ' + (d.microchip === 'sim' ? 'sim (anote o número e confira no leitor)' : 'não informado como implantado'),
    '',
    'IMPORTANTE: o CVI (Certificado Veterinário Internacional) oficial é GRATUITO e quem emite é o MAPA/VIGIAGRO. Este kit é só organização — cronograma, checklist e roteiro. Ele não emite o CVI, não aprova nada e não promete embarque. A regra que vale é a do Manual do Cidadão do país de destino na página do MAPA:',
    'https://www.gov.br/agricultura/pt-br/assuntos/vigilancia-agropecuaria/animais-estimacao/sair-do-brasil/sair-do-brasil',
    '',
    '============================================================',
    'PARTE 1 — CRONOGRAMA REGRESSIVO (conte a partir da viagem)',
    '============================================================',
  ];
  if (d.destino === 'ue') {
    linhas.push('- Sorologia antirrábica: coleta em ' + petFmtData(petData(d.sorologiaData)) + ' — os 3 meses de espera terminam em ' + petFmtData(petMaisMeses(petData(d.sorologiaData), 3)) + ', antes da viagem. Guarde o laudo original do laboratório credenciado e confira se o microchip foi implantado antes (ou no mesmo dia) da vacina que gerou a sorologia.');
    linhas.push('- Japão: espera de 180 dias após a coleta da sorologia e aviso prévio de 40 dias — confirme no Manual do Cidadão do Japão antes de fechar passagem. Sorologia: resultado ≥ 0,5 UI/mL em laboratório aprovado; cães p/ GB/Irlanda do Norte/Noruega têm tratamento contra tênia 24h–120h antes da entrada; cão p/ EUA em geral precisa ter 6 meses (CDC).');
  }
  if (d.destino === 'outro') {
    linhas.push('- Até ' + menos(60) + ' (60 dias antes): confirme na página do MAPA se o seu destino já está no e-CVI ou se a emissão é presencial; sendo presencial, contate a unidade VIGIAGRO com no mínimo 60 dias de antecedência para agendar.');
    linhas.push('- Até ' + menos(30) + ' (30 dias antes): feche os requisitos específicos do país (vacinas, tratamentos, microchip, sorologia, quarentena) com o órgão oficial/embaixada do destino — sem requisito oficial confirmado, o MAPA não emite o CVI.');
  } else {
    linhas.push('- Até ' + menos(30) + ' (30 dias antes): leia o Manual do Cidadão do destino na página do MAPA e confirme com a companhia aérea as regras de transporte (cabine/porão, caixa, peso, reserva do pet). Documento certo sem reserva do pet na companhia não embarca.');
  }
  linhas.push('- Vacina antirrábica: ' + (d.vacina === 'primeira'
    ? 'primeira dose em ' + petFmtData(petData(d.vacinaData)) + ' — o embarque (' + petFmtData(viagem) + ') está depois dos 21 dias mínimos. Não deixe vencer antes do retorno.'
    : 'válida até ' + petFmtData(petData(d.vacinaData)) + '. Confira se a validade cobre a viagem inteira e o retorno; se vencer no meio, revacine com antecedência e guarde o comprovante.'));
  if (janela) {
    linhas.push('- De ' + menos(janela[0]) + ' a ' + menos(janela[1]) + ' (' + janela[0] + ' a ' + janela[1] + ' dias antes do embarque): janela de solicitação do e-CVI para o seu destino. Não adianta pedir antes da janela, e pedir depois dela pode não dar tempo de corrigir exigência.');
    linhas.push('- No início da janela: consulta com o veterinário para o exame clínico e o Atestado de Saúde (o modelo do e-CVI é gerado dentro da própria solicitação, na etapa de informações sanitárias — não use modelo antigo).');
  } else {
    linhas.push('- Atestado de Saúde: emita perto da viagem, dentro da validade que o destino aceita (em muitos países, 10 dias). Atestado velho é exigência certa.');
  }
  if (d.atestado === 'tenho') linhas.push('- Você disse que já tem atestado: confira a data dele. Se foi emitido fora da janela/validade do destino, ele terá que ser refeito — atestado de saúde tem validade curta.');
  linhas.push('- Assim que o e-CVI sair: confira nome do tutor, nome/raça/sexo do animal, número do microchip, vacina e datas. Erro de um dígito no chip pode barrar o embarque.');
  if (d.destino === 'ue') linhas.push('- Chancela: Grã-Bretanha e alguns destinos da UE/Noruega/Suíça/Irlanda do Norte ainda exigem chancela física do MAPA no e-CVI impresso. Confirme na página do MAPA e, se exigir, providencie logo que o CVI sair — não deixe para a unidade de saída nem para o dia do embarque.');
  if (d.destino === 'mercosul-america') linhas.push('- Chancela: Argentina, Chile, Paraguai e Uruguai não exigem mais chancela; Bolívia, Canadá, Colômbia, México e Venezuela ainda exigem chancela física em unidade VIGIAGRO. Confirme o seu país na página do MAPA.');
  if (d.destino === 'eua') linhas.push('- EUA: para cão, além do e-CVI, confira as exigências do CDC (idade mínima, microchip, vacina e formulário de entrada) — elas mudam e são conferidas na chegada. Gato tem janela própria de solicitação (10 a 3 dias).');
  linhas.push('- Dia da viagem: chegue cedo, com originais em papel (e-CVI impresso, atestado, carteira/comprovante de vacina, laudo de sorologia se houver) + cópias no celular.');
  linhas.push(
    '',
    '============================================================',
    'PARTE 2 — CHECKLIST DE DOCUMENTOS',
    '============================================================',
    '[ ] Carteira/comprovante de vacinação antirrábica válido, com identificação do animal (e do microchip, se houver)',
    d.microchip === 'sim' ? '[ ] Comprovante do microchip + leitura conferida no veterinário (número igual em todos os papéis)' : '[ ] Microchip: confirme se o destino/companhia exige; se implantar, guarde o comprovante com o número',
  );
  if (d.destino === 'ue') linhas.push('[ ] Laudo original da sorologia antirrábica de laboratório credenciado, com coleta há pelo menos 3 meses do embarque');
  linhas.push(
    '[ ] Atestado de Saúde emitido na janela do destino, assinado pelo veterinário após exame clínico',
    '[ ] e-CVI emitido pelo MAPA (impresso) — e chancela física, se o destino exigir',
    '[ ] Documento do tutor igual ao nome nos papéis do animal (se o animal não estiver no seu nome, leve a autorização do MAPA para viajar com animal de outra pessoa)',
    '[ ] Reserva do pet confirmada com a companhia aérea + caixa de transporte no padrão exigido',
    '[ ] Requisitos específicos do país conferidos no Manual do Cidadão (tratamentos antiparasitários, outras vacinas, quarentena)',
    '',
    '============================================================',
    'PARTE 3 — ROTEIRO gov.br / e-CVI E VETERINÁRIO HABILITADO',
    '============================================================',
    '1) Entre na página do MAPA "Sair do Brasil" e abra o Manual do Cidadão do país de destino:',
    '   https://www.gov.br/agricultura/pt-br/assuntos/vigilancia-agropecuaria/animais-estimacao/sair-do-brasil/sair-do-brasil',
    '2) Para Japão, EUA, União Europeia, Grã-Bretanha, Mercosul, Bolívia, Venezuela (e Canadá), a solicitação do e-CVI é EXCLUSIVA do médico veterinário habilitado no gov.br: quem pede é o seu veterinário, não você. Confirme com a clínica se o profissional já é habilitado para o destino — se não for, troque de clínica a tempo, não na véspera.',
    '3) Na janela de solicitação, o veterinário habilitado envia eletronicamente o Atestado de Saúde, o comprovante de vacina e os demais requisitos assinados eletronicamente.',
    '4) Acompanhe a solicitação no Portal gov.br e o e-mail de notificação; se cair em exigência (correção), responda pelo link "Solicitação já feita" — não abra solicitação nova.',
    '5) Com o e-CVI emitido e assinado digitalmente pelo veterinário oficial, imprima, confira todos os dados e providencie a chancela física se o destino exigir.',
    'Dúvida pontual fora do Manual: cvi.vigiagro@agro.gov.br (não envie documentação por e-mail; a análise é só pela plataforma).',
    '',
    '============================================================',
    'PARTE 4 — ERROS FATAIS',
    '============================================================',
    '1) Comprar a passagem antes de fechar o prazo sanitário (sorologia, 21 dias da primeira vacina, janela do e-CVI).',
    '2) Microchip implantado DEPOIS da vacina/sorologia que o destino exige vinculada a ele — a sequência importa.',
    '3) Atestado de saúde fora da validade, ou modelo antigo fora do sistema do e-CVI.',
    '4) Veterinário não habilitado no gov.br para destino que exige solicitação exclusiva dele.',
    '5) Número do microchip divergente entre carteira, laudo, atestado e e-CVI.',
    '6) Esquecer a chancela física quando o destino ainda exige, ou deixar para o aeroporto.',
    '7) Não reservar o pet na companhia aérea (documento não garante lugar no voo).',
    '8) Achar que o CVI do Brasil serve para voltar: o retorno tem regra própria (Parte 5).',
    '',
    '============================================================',
    'PARTE 5 — RETORNO AO BRASIL',
    '============================================================',
    '- O e-CVI da ida não é documento de volta. Para reingressar, o animal precisa atender aos requisitos brasileiros de entrada (página "Entrar no Brasil" do MAPA): em geral, certificado/atestado sanitário emitido no país de origem dentro da validade, vacina antirrábica válida e identificação conferida.',
    '- Antes de sair do Brasil, já deixe mapeado onde você emitirá o documento de retorno no destino (autoridade veterinária local) e quanto tempo leva — em viagem curta, isso se resolve na primeira semana, não no último dia.',
    volta ? '- Seu retorno previsto é ' + petFmtData(volta) + ': conte a validade do atestado de retorno a partir dessa data e confirme se a vacina antirrábica continua válida na volta (validade informada: ' + (d.vacina === 'valida' ? petFmtData(petData(d.vacinaData)) : 'confira na carteira') + ').' : '- Informe a data de volta na próxima viagem: a validade do atestado de retorno se conta a partir dela.',
    '- Guarde todos os papéis da ida (e-CVI, laudo, carteira): eles provam o histórico sanitário e facilitam o retorno.',
    '',
    'AVISO: este kit é organização informativa a partir dos seus dados, não é consultoria veterinária nem documento oficial. O CVI oficial é gratuito, quem emite é o MAPA/VIGIAGRO, e quem decide o embarque é a companhia aérea e a autoridade do destino. Regra sanitária muda: reconfirme no Manual do Cidadão do destino na página do MAPA antes de comprar passagem e de novo na semana da viagem. O CartasApp não promete emissão, aprovação nem embarque.',
  );
  return linhas.join('\n');
}
async function acaoPet(corpo, event, email) {
  if (corpo.acao === 'pet-pix' || corpo.acao === 'pet-cartao') {
    if (poetaLimpar(corpo.site, 50)) return resp(400, { erro: 'DADOS' });
    if (!(Number(corpo.tempo_ms) >= 2500)) return resp(400, { erro: 'DADOS' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return resp(400, { erro: 'DADOS' });
    const hoje = petHojeBR();
    const v = petValidar(corpo, hoje);
    if (v.erro) return resp(v.erro === 'TRIAGEM' ? 422 : 400, { erro: v.erro, caso: v.caso || null });
    if (poetaLimite(chaveTentativa(event, corpo.acao, email), 5)) return resp(429, { erro: 'TENTATIVAS' });
    if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    const d = v.d;
    const ref = 'pet-' + crypto.randomUUID();
    const metadata = {
      pet_email: email, pet_criado: hoje, pet_especie: d.especie, pet_destino: d.destino,
      pet_viagem: d.viagem, pet_volta: d.volta, pet_vacina: d.vacina, pet_vacina_data: d.vacinaData,
      pet_microchip: d.microchip, pet_sorologia: d.sorologia, pet_sorologia_data: d.sorologiaData,
      pet_atestado: d.atestado, pet_tutor: d.tutor, pet_nome: d.petNome, pet_raca: d.raca,
      pet_pais: d.pais, pet_chip_numero: d.chipNumero,
    };
    if (corpo.acao === 'pet-cartao') {
      const cartao = dadosCartaoMP(corpo);
      if (!cartao) return resp(400, { erro: 'DADOS' });
      const r = await cobrarCartaoMP({ preco: PRECO_PET, descricao: 'Kit Pet Internacional e-CVI — cronograma + checklist', ref, email, metadata, cartao });
      if (!r || !r.dados || !r.dados.id) {
        console.error('[pet] Cartão MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
        return resp(502, { erro: 'PAGAMENTO' });
      }
      return resp(200, { ok: true, preco: PRECO_PET, pagamentoId: r.dados.id, status: r.dados.status, statusDetail: r.dados.status_detail || null });
    }
    const r = await mpFetch('/v1/payments', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': ref },
      body: JSON.stringify({
        transaction_amount: PRECO_PET,
        description: 'Kit Pet Internacional e-CVI — cronograma + checklist',
        payment_method_id: 'pix',
        payer: { email },
        external_reference: ref,
        notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
        metadata,
        date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('Z', '+00:00'),
      }),
    });
    const tx = r && r.dados && r.dados.point_of_interaction && r.dados.point_of_interaction.transaction_data;
    if (!r || !r.ok || !tx || !tx.qr_code) {
      console.error('[pet] Pix MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
      return resp(502, { erro: 'PAGAMENTO' });
    }
    return resp(200, { ok: true, preco: PRECO_PET, pagamentoId: r.dados.id, qrBase64: tx.qr_code_base64 || null, copiaCola: tx.qr_code, expiraEm: Date.now() + 30 * 60 * 1000 });
  }
  if (corpo.acao === 'pet-status') {
    const id = String(corpo.pagamento_id || '');
    if (!/^\d+$/.test(id) || !email) return resp(400, { erro: 'DADOS' });
    if (poetaLimite(chaveTentativa(event, 'pet-status', email), 60)) return resp(429, { erro: 'TENTATIVAS' });
    const r = await mpFetch('/v1/payments/' + id, { method: 'GET' });
    const md = (r && r.dados && r.dados.metadata) || {};
    if (!r || !r.ok || !r.dados || !String(r.dados.external_reference || '').startsWith('pet-')
      || String(md.pet_email || '').toLowerCase() !== email
      || Math.round(Number(r.dados.transaction_amount) * 100) !== Math.round(PRECO_PET * 100)) {
      return resp(404, { erro: 'PAGAMENTO' });
    }
    if (r.dados.status !== 'approved') { const exp = r.dados.date_of_expiration ? Date.parse(r.dados.date_of_expiration) : 0; return resp(200, { ok: true, status: r.dados.status, expirado: !!(exp && exp < Date.now() && r.dados.status === 'pending'), expiraEm: exp || null }); }
    if (poetaLimite(chaveTentativa(event, 'pet-kit', id), 10)) return resp(429, { erro: 'TENTATIVAS' });
    const v = petValidar({
      especie: md.pet_especie, destino_grupo: md.pet_destino, viagem: md.pet_viagem, volta: md.pet_volta,
      vacina: md.pet_vacina, vacina_data: md.pet_vacina_data, microchip: md.pet_microchip,
      sorologia: md.pet_sorologia, sorologia_data: md.pet_sorologia_data, atestado: md.pet_atestado,
      tutor: md.pet_tutor, pet_nome: md.pet_nome, raca: md.pet_raca, pais: md.pet_pais,
      chip_numero: md.pet_chip_numero,
    }, md.pet_criado);
    if (v.erro) return resp(500, { erro: 'DADOS' });
    return resp(200, { ok: true, status: 'approved', kit: petKitTexto(v.d) });
  }
  return null;
}

// ---- Kit Drone RBAC100 (plano de regularização ANAC/SISANT/ANATEL/SARPAS) ----
// Piggyback em api/voo-divertido.js (teto de 12 Serverless Functions, sem
// api/ nova). Colar este bloco no arquivo, junto dos demais kits, e somar
// ao handler (antes do bloqueio de config, como mercosul/multi):
//   if (corpo.acao === 'drone-pix' || corpo.acao === 'drone-cartao' || corpo.acao === 'drone-status') return await acaoDrone(corpo, event, email);
// Sem tabela nova: dados viajam no metadata do pagamento MP e o kit final
// SÓ é gerado depois do pagamento aprovado (Pix ou cartão). Triagem no
// servidor barra venda errada: BVLOS, acima de 120 m, acima de 25 kg,
// perto de aeroporto, multidão (categoria Específica/Certificada, exige
// autorização prévia) e quem já está regularizado completo.
// Regras (fontes primárias conferidas em 31/12/2026):
// - RBAC nº 100 aprovado pela Resolução ANAC nº 805/2026: categorias
//   Aberta/Específica/Certificada; exame teórico dispensado só até
//   31/12/2026 e exigido desde 01/01/2027 p/ piloto sob o RBAC 100;
//   Aberta: até 25 kg, VLOS/EVLOS, até 120 m, área distante de terceiros,
//   cadastro/registro + avaliação de risco + seguro danos a terceiros.
// - Resolução ANAC nº 806/2026: até 250 g e aeromodelo recreativo em
//   VLOS/EVLOS até 120 m fora do RBAC 100 (sem exame; até 250 g sem
//   SISANT/seguro por essa regra; aeromodelo >250 g com SISANT, 30 m).
// - DECEA ICA 100-40: SARPAS em todo voo, inclusive <=250 g (exceção:
//   recreativo em espaço condicionado destinado à recreação); recreativo
//   até 60 m/300 m VLOS; BVLOS Específica, SARPAS com 8 dias corridos.
// Página: public/kit-drone-rbac100.html · Guia: public/guias/drone-rbac-100.html
// Sem promessa de autorização: quem cadastra é a ANAC, quem autoriza o
// acesso ao espaço aéreo é o DECEA (SARPAS).
const PRECO_DRONE = 49.90;
const DRONE_ENUMS = {
  peso: { ate250: 1, '250a25kg': 1, acima25kg: 1 },
  uso: { recreativo: 1, trabalho: 1 },
  visao: { vlos: 1, bvlos: 1 },
  altura: { ate60: 1, '61a120': 1, acima120: 1 },
  pessoas: { longe: 1, perto: 1, multidao: 1 },
  aeroporto: { longe: 1, perto: 1, naosei: 1 },
  sisant: { sim: 1, nao: 1 },
  seguro: { sim: 1, nao: 1 },
  exame: { sim: 1, nao: 1 },
  anatel: { sim: 1, nao: 1 },
  sarpas: { sim: 1, nao: 1 },
};
function droneRbac100(d) { return d.peso === '250a25kg' && d.uso === 'trabalho'; }
function droneCompleto(d) {
  if (d.anatel !== 'sim' || d.sarpas !== 'sim') return false;
  if (d.peso === 'ate250') return true;
  if (d.uso === 'recreativo') return d.sisant === 'sim';
  return d.sisant === 'sim' && d.seguro === 'sim' && d.exame === 'sim';
}
function droneValidar(corpo) {
  const d = {};
  for (const campo of Object.keys(DRONE_ENUMS)) {
    const v = String(corpo[campo] || '');
    if (!DRONE_ENUMS[campo][v]) return { erro: 'DADOS' };
    d[campo] = v;
  }
  if (d.visao === 'bvlos') return { erro: 'TRIAGEM', caso: 'bvlos' };
  if (d.altura === 'acima120') return { erro: 'TRIAGEM', caso: 'acima120' };
  if (d.peso === 'acima25kg') return { erro: 'TRIAGEM', caso: 'acima25kg' };
  if (d.aeroporto === 'perto') return { erro: 'TRIAGEM', caso: 'aeroporto' };
  if (d.pessoas === 'multidao') return { erro: 'TRIAGEM', caso: 'multidao' };
  if (droneCompleto(d)) return { erro: 'TRIAGEM', caso: 'regularizado' };
  d.nome = poetaLimpar(corpo.nome, 70);
  d.modelo = poetaLimpar(corpo.modelo, 70);
  d.pesoExato = poetaLimpar(corpo.peso_exato, 20);
  d.cidade = poetaLimpar(corpo.cidade, 60);
  d.finalidade = poetaLimpar(corpo.finalidade, 80);
  if (!d.nome || !d.modelo) return { erro: 'DADOS' };
  return { d };
}
function droneKitTexto(d) {
  const rbac = droneRbac100(d);
  const lazer = d.uso === 'recreativo';
  const perfil = rbac
    ? 'RBAC nº 100, categoria Aberta (trabalho, acima de 250 g até 25 kg, VLOS/EVLOS, até 120 m, área distante de terceiros)'
    : (d.peso === 'ate250'
      ? 'Resolução ANAC nº 806/2026 (até 250 g em voo, VLOS/EVLOS até 120 m, fora do RBAC 100)'
      : 'Resolução ANAC nº 806/2026 (aeromodelo recreativo acima de 250 g, VLOS/EVLOS, fora do RBAC 100)');
  const teto = lazer ? '60 m acima do solo e 300 m de distância horizontal, sempre VLOS (limite recreativo da ICA 100-40 do DECEA)' : '120 m acima do solo, VLOS/EVLOS (teto da categoria Aberta)';
  const passos = [];
  let n = 0;
  const passo = (titulo, linhas) => { n += 1; passos.push(n + ') ' + titulo); linhas.forEach(l => passos.push('   ' + l)); passos.push(''); };
  passo('CONFIRME O ENQUADRAMENTO (antes de gastar qualquer real)', [
    'Seu perfil pelas respostas: ' + perfil + '.',
    'Teto operacional do seu perfil: ' + teto + '.',
    'Peso que vale é o peso REAL em voo (drone + bateria + acessórios). Pese na balança: se cruzar 250 g ou 25 kg, o enquadramento muda.',
    'Se mudar uso (lazer -> trabalho), altura, local ou peso, refaça o enquadramento. BVLOS, acima de 120 m, acima de 25 kg, multidão e perto de aeroporto saem da regularização simples e exigem autorização específica.',
  ]);
  if (d.anatel !== 'sim') passo('ANATEL — HOMOLOGAÇÃO DO RÁDIO (drone + controle)', [
    'Procure o selo/identificação de homologação ANATEL no drone e no controle e confira o número nos canais oficiais da ANATEL.',
    'Comprado no Brasil de loja regular, normalmente já vem homologado: guarde nota e foto do selo.',
    'Importado sem homologação: regularize pelos canais oficiais da ANATEL antes de operar; equipamento de radiofrequência sem homologação é problema separado do cadastro ANAC.',
  ]);
  else passo('ANATEL — JÁ HOMOLOGADO', ['Guarde nota/foto do selo de homologação junto dos documentos do voo. Trocou de drone ou de controle, confira de novo.']);
  if (d.peso === 'ate250') passo('ANAC/SISANT — CADASTRO DISPENSADO ATÉ 250 g', [
    'Pela Resolução nº 806/2026, até 250 g em VLOS/EVLOS até 120 m não exige cadastro no SISANT, seguro por essa regra nem exame teórico.',
    'Isso NÃO dispensa o SARPAS (passo do DECEA abaixo) nem a homologação ANATEL.',
    'Se um acessório empurrar o peso em voo para acima de 250 g, cadastre no SISANT antes de voar nessa configuração.',
  ]);
  else if (d.sisant !== 'sim') passo('ANAC/SISANT — CADASTRE O DRONE (gratuito, sistema oficial)', [
    'Entre na página oficial de drones da ANAC (gov.br/anac) e acesse o SISANT com sua conta gov.br.',
    'Cadastre a aeronave vinculada ao seu CPF' + (rbac ? ' ou ao CNPJ do operador' : '') + ', com os dados do equipamento (fabricante, modelo, número de série).',
    'Aplique a identificação do cadastro de forma legível na aeronave e guarde a certidão (porte obrigatório; aceite em formato digital conforme orientação da ANAC).',
    'Confira a validade da certidão e agende a revalidação antes do vencimento. Não pague intermediário por "cadastro ANAC": o sistema oficial é gratuito.',
  ]);
  else passo('ANAC/SISANT — CADASTRO EM DIA', ['Confira validade da certidão e se a identificação continua legível na aeronave. Vendeu/trocou o drone, atualize o cadastro.']);
  if (rbac && d.seguro !== 'sim') passo('SEGURO CONTRA DANOS A TERCEIROS (RETA)', [
    'Contrate seguro de responsabilidade civil por danos a terceiros válido para a operação, com vigência cobrindo todos os dias de voo.',
    'Confira na apólice: aeronave/operador identificados, cobertura de danos a terceiros e período. Seguro de casco (do próprio drone) é opcional e não substitui o de terceiros.',
    'Guarde a apólice/comprovante junto dos documentos de voo e agende a renovação antes do vencimento.',
  ]);
  else if (rbac) passo('SEGURO — JÁ CONTRATADO', ['Confira vigência, aeronave e operador na apólice antes de cada trabalho e agende a renovação.']);
  else passo('SEGURO — NÃO EXIGIDO NO SEU PERFIL', ['Pela Resolução nº 806/2026, ' + (d.peso === 'ate250' ? 'até 250 g' : 'aeromodelo recreativo') + ' não tem seguro obrigatório por essa regra. Isso não elimina sua responsabilidade por danos: voe longe de pessoas e bens, e considere seguro voluntário se voar com frequência.']);
  if (rbac) passo('AVALIAÇÃO DE RISCO OPERACIONAL (categoria Aberta)', [
    'Monte e mantenha atualizada a avaliação de risco do cenário (referência: IS E94-003 da ANAC): local, obstáculos, pessoas, aeródromos próximos, clima, rotas de fuga e ponto de pouso alternativo.',
    'Área distante de terceiros: se o local tiver pessoas não envolvidas, mude o ponto de decolagem/horário ou trate como outro enquadramento — não sobrevoe quem não participa nem consentiu.',
    'Guarde a avaliação com os documentos do voo e revise quando mudar o cenário.',
  ]);
  if (rbac && d.exame !== 'sim') passo('EXAME TEÓRICO DA ANAC — EXIGIDO DESDE 01/01/2027', [
    'A dispensa transitória da Resolução nº 805/2026 terminou em 31/12/2026. Sem aprovação, não opere sob o RBAC 100.',
    'Inscreva-se pelos canais oficiais da ANAC (página de drones / portal de capacitação) e siga as instruções vigentes lá: formato, critérios e prazos são os do portal no dia.',
    'Use o roteiro de estudo da Parte 4 deste kit. Curso de pilotagem ajuda, mas não substitui o exame.',
    'Aprovado, guarde o comprovante junto dos documentos de voo.',
  ]);
  else if (rbac) passo('EXAME TEÓRICO — JÁ APROVADO', ['Guarde o comprovante de aprovação junto dos documentos de voo e confira se há revalidação exigida na regra vigente.']);
  else passo('EXAME TEÓRICO — NÃO EXIGIDO NO SEU PERFIL', ['Até 250 g e aeromodelo recreativo, dentro da Resolução nº 806/2026, não fazem o exame do RBAC 100. Se passar a trabalhar com drone acima de 250 g, o exame passa a ser exigido (roteiro na Parte 4).']);
  passo('DECEA/SARPAS — PEDIDO DE ACESSO AO ESPAÇO AÉREO EM TODO VOO', [
    'Antes de CADA voo, solicite o acesso pelo SARPAS (portal Drone/UAS do DECEA: decea.mil.br/drone), inclusive com drone até 250 g. Exceção: voo recreativo em espaço aéreo condicionado destinado exclusivamente à recreação.',
    'Informe local/área, altura máxima do seu perfil (' + (lazer ? 'até 60 m no lazer' : 'até 120 m na Aberta') + '), janela de horário e dados da aeronave/operador. Só decole com o pedido aprovado e dentro das condições aprovadas.',
    d.aeroporto === 'naosei' ? 'Você não sabia se há aeródromo/heliponto perto: confira o ponto no SARPAS antes do primeiro voo. Se cair em zona de restrição (FRZ), a altura permitida cai e pode exigir coordenação com o administrador do aeródromo/autorização específica — não voe no chute.' : 'Confira no SARPAS se o ponto intersecta zona de restrição de aeródromo/heliponto, área restrita ou proibida; intersectou, siga a condição que o sistema/DECEA indicar.',
    'Mudou local, altura ou horário de forma relevante: novo pedido. Guarde o protocolo/aprovação de cada voo no log (Parte 3).',
  ]);
  passo('DOCUMENTOS À MÃO EM TODO VOO', [
    (d.peso === 'ate250' ? '[ ] Identificação do operador e dados do equipamento (modelo/série)' : '[ ] Certidão SISANT válida + identificação legível na aeronave'),
    '[ ] Homologação ANATEL (selo/foto) do drone e do controle',
    rbac ? '[ ] Seguro contra danos a terceiros vigente + avaliação de risco atualizada' : '[ ] (Seu perfil: sem seguro/exame obrigatórios pela Res. 806 — responsabilidade por danos continua sua)',
    rbac ? '[ ] Comprovante de aprovação no exame teórico da ANAC' : '[ ] Conhecimento dos limites do perfil: ' + teto,
    '[ ] Aprovação/protocolo SARPAS do voo do dia',
  ]);
  const linhas = [
    'KIT DRONE RBAC100 — PLANO DE REGULARIZAÇÃO PERSONALIZADO',
    'Piloto/operador: ' + d.nome + ' · Drone: ' + d.modelo + (d.pesoExato ? ' · Peso em voo informado: ' + d.pesoExato : '') + (d.cidade ? ' · Base: ' + d.cidade : ''),
    d.finalidade ? 'Finalidade informada: ' + d.finalidade : '',
    'Gerado pelo CartasApp a partir das suas respostas na triagem. Confira cada dado e reconfirme as regras nas fontes oficiais (ANAC/DECEA) antes de voar.',
    '',
    '============================================================',
    'PARTE 1 — PLANO PASSO A PASSO (ANAC/SISANT · ANATEL · DECEA/SARPAS)',
    '============================================================',
    '',
    ...passos,
    '============================================================',
    'PARTE 2 — CHECKLIST PRÉ-VOO (toda decolagem)',
    '============================================================',
    '[ ] SARPAS aprovado para este local, altura e janela de horário',
    '[ ] Clima: vento, chuva e visibilidade dentro do limite do manual do drone',
    '[ ] Área livre: ' + (lazer && d.peso !== 'ate250' ? '30 m horizontais de pessoas não envolvidas/não anuentes' : rbac ? 'área distante de terceiros, sem sobrevoo de quem não participa' : 'longe de pessoas, animais e bens de terceiros'),
    '[ ] Teto do perfil respeitado: ' + teto,
    '[ ] Baterias carregadas e íntegras (sem inchaço/dano), hélices e travas conferidas',
    '[ ] GPS/compass/IMU calibrados quando o manual pedir; home point registrado',
    '[ ] Altura máxima e distância máxima configuradas no app dentro do perfil',
    '[ ] Documentos à mão (Parte 1, último passo) e celular com bateria',
    '[ ] Plano de emergência: ponto de pouso alternativo e o que fazer em perda de sinal',
    '[ ] Depois do pouso: registrar o voo no log (Parte 3) e guardar o protocolo SARPAS',
    '',
    '============================================================',
    'PARTE 3 — LOG DE VOOS (copie a linha a cada voo)',
    '============================================================',
    'Data | Hora início/fim | Local (cidade/coordenada) | Altura máx. (m) | Distância máx. (m) | Finalidade | Protocolo SARPAS | Bateria(s) | Incidente/observação',
    '____/____/____ | ____:____-____:____ | ______________________ | ______ | ______ | ______________________ | ______________________ | __________ | ______________________',
    '____/____/____ | ____:____-____:____ | ______________________ | ______ | ______ | ______________________ | ______________________ | __________ | ______________________',
    '____/____/____ | ____:____-____:____ | ______________________ | ______ | ______ | ______________________ | ______________________ | __________ | ______________________',
    '____/____/____ | ____:____-____:____ | ______________________ | ______ | ______ | ______________________ | ______________________ | __________ | ______________________',
    '____/____/____ | ____:____-____:____ | ______________________ | ______ | ______ | ______________________ | ______________________ | __________ | ______________________',
    'Guarde o log com os protocolos: ele prova rotina regular em fiscalização, cliente e seguradora.',
    '',
    '============================================================',
    'PARTE 4 — ROTEIRO DO EXAME TEÓRICO DA ANAC',
    '============================================================',
    rbac && d.exame !== 'sim'
      ? 'Você precisa da aprovação para operar sob o RBAC 100 desde 01/01/2027. Roteiro enxuto de estudo (confira edital/formato vigentes no portal oficial da ANAC):'
      : rbac
        ? 'Você já declarou aprovação. Use como revisão periódica (confira se há revalidação na regra vigente):'
        : 'Seu perfil atual não exige o exame. Guarde o roteiro para quando migrar para trabalho acima de 250 g (RBAC 100):',
    '1) RBAC nº 100: categorias Aberta/Específica/Certificada, limites da Aberta (25 kg, VLOS/EVLOS, 120 m, área distante de terceiros) e o que tira a operação dela.',
    '2) Resolução nº 806/2026: até 250 g e aeromodelo, cadastro, 30 m e limites do recreativo.',
    '3) Espaço aéreo e DECEA/ICA 100-40: SARPAS em todo voo, zonas de restrição perto de aeródromos, recreativo 60 m/300 m VLOS, BVLOS na Específica com 8 dias.',
    '4) Responsabilidades: cadastro SISANT, seguro contra danos a terceiros, avaliação de risco, documentos de porte obrigatório e papel de ANAC x DECEA x ANATEL.',
    '5) Segurança operacional: meteorologia básica, bateria, perda de enlace, emergência, privacidade e não sobrevoo de pessoas não envolvidas.',
    'Método: leia a página oficial de drones da ANAC e o portal Drone/UAS do DECEA, faça um resumo de 1 página por tema e só se inscreva quando conseguir explicar, sem consultar, os limites do seu perfil e quando a operação vira Específica.',
    '',
    'FONTES OFICIAIS (reconfirme antes de voar):',
    '- ANAC — Drones: https://www.gov.br/anac/pt-br/assuntos/regulados/aviacao-geral/drones',
    '- ANAC — Categorias sob o RBAC nº 100: https://www.gov.br/anac/pt-br/assuntos/regulados/aviacao-geral/drones/categorias-de-operacoes',
    '- DECEA — Portal Drone/UAS (ICA 100-40 e SARPAS): http://www.decea.mil.br/drone/',
    '',
    'AVISO: este kit é um modelo informativo preparado a partir das suas respostas, não é consultoria jurídica nem técnica e não promete autorização. Quem cadastra é a ANAC, quem autoriza o acesso ao espaço aéreo é o DECEA pelo SARPAS, e operação Específica/Certificada depende de análise prévia. Norma muda e o enquadramento depende da operação concreta: em dúvida, procure ANAC, DECEA ou profissional habilitado antes de voar.',
  ];
  return linhas.filter((l, i) => l !== '' || linhas[i - 1] !== '').join('\n');
}
async function acaoDrone(corpo, event, email) {
  if (corpo.acao === 'drone-pix' || corpo.acao === 'drone-cartao') {
    if (poetaLimpar(corpo.site, 50)) return resp(400, { erro: 'DADOS' });
    if (!(Number(corpo.tempo_ms) >= 2500)) return resp(400, { erro: 'DADOS' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return resp(400, { erro: 'DADOS' });
    const v = droneValidar(corpo);
    if (v.erro) return resp(v.erro === 'TRIAGEM' ? 422 : 400, { erro: v.erro, caso: v.caso || null });
    if (poetaLimite(chaveTentativa(event, corpo.acao, email), 5)) return resp(429, { erro: 'TENTATIVAS' });
    if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    const d = v.d;
    const ref = 'drone-' + crypto.randomUUID();
    const metadata = {
      drone_email: email, drone_peso: d.peso, drone_uso: d.uso, drone_visao: d.visao,
      drone_altura: d.altura, drone_pessoas: d.pessoas, drone_aeroporto: d.aeroporto,
      drone_sisant: d.sisant, drone_seguro: d.seguro, drone_exame: d.exame,
      drone_anatel: d.anatel, drone_sarpas: d.sarpas, drone_nome: d.nome,
      drone_modelo: d.modelo, drone_peso_exato: d.pesoExato, drone_cidade: d.cidade,
      drone_finalidade: d.finalidade,
    };
    if (corpo.acao === 'drone-cartao') {
      const cartao = dadosCartaoMP(corpo);
      if (!cartao) return resp(400, { erro: 'DADOS' });
      const r = await cobrarCartaoMP({ preco: PRECO_DRONE, descricao: 'Kit Drone RBAC100 — plano de regularização + checklist + log + roteiro do exame', ref, email, metadata, cartao });
      if (!r || !r.dados || !r.dados.id) {
        console.error('[drone] Cartão MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
        return resp(502, { erro: 'PAGAMENTO' });
      }
      return resp(200, { ok: true, preco: PRECO_DRONE, pagamentoId: r.dados.id, status: r.dados.status, statusDetail: r.dados.status_detail || null });
    }
    const r = await mpFetch('/v1/payments', {
      method: 'POST',
      headers: { 'X-Idempotency-Key': ref },
      body: JSON.stringify({
        transaction_amount: PRECO_DRONE,
        description: 'Kit Drone RBAC100 — plano de regularização + checklist + log + roteiro do exame',
        payment_method_id: 'pix',
        payer: { email },
        external_reference: ref,
        notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
        metadata,
        date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('Z', '+00:00'),
      }),
    });
    const tx = r && r.dados && r.dados.point_of_interaction && r.dados.point_of_interaction.transaction_data;
    if (!r || !r.ok || !tx || !tx.qr_code) {
      console.error('[drone] Pix MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
      return resp(502, { erro: 'PAGAMENTO' });
    }
    return resp(200, { ok: true, preco: PRECO_DRONE, pagamentoId: r.dados.id, qrBase64: tx.qr_code_base64 || null, copiaCola: tx.qr_code, expiraEm: Date.now() + 30 * 60 * 1000 });
  }
  if (corpo.acao === 'drone-status') {
    const id = String(corpo.pagamento_id || '');
    if (!/^\d+$/.test(id) || !email) return resp(400, { erro: 'DADOS' });
    if (poetaLimite(chaveTentativa(event, 'drone-status', email), 60)) return resp(429, { erro: 'TENTATIVAS' });
    const r = await mpFetch('/v1/payments/' + id, { method: 'GET' });
    const md = (r && r.dados && r.dados.metadata) || {};
    if (!r || !r.ok || !r.dados || !String(r.dados.external_reference || '').startsWith('drone-')
      || String(md.drone_email || '').toLowerCase() !== email
      || Math.round(Number(r.dados.transaction_amount) * 100) !== Math.round(PRECO_DRONE * 100)) {
      return resp(404, { erro: 'PAGAMENTO' });
    }
    if (r.dados.status !== 'approved') { const exp = r.dados.date_of_expiration ? Date.parse(r.dados.date_of_expiration) : 0; return resp(200, { ok: true, status: r.dados.status, expirado: !!(exp && exp < Date.now() && r.dados.status === 'pending'), expiraEm: exp || null }); }
    if (poetaLimite(chaveTentativa(event, 'drone-kit', id), 10)) return resp(429, { erro: 'TENTATIVAS' });
    const v = droneValidar({
      peso: md.drone_peso, uso: md.drone_uso, visao: md.drone_visao, altura: md.drone_altura,
      pessoas: md.drone_pessoas, aeroporto: md.drone_aeroporto, sisant: md.drone_sisant,
      seguro: md.drone_seguro, exame: md.drone_exame, anatel: md.drone_anatel, sarpas: md.drone_sarpas,
      nome: md.drone_nome, modelo: md.drone_modelo, peso_exato: md.drone_peso_exato,
      cidade: md.drone_cidade, finalidade: md.drone_finalidade,
    });
    if (v.erro) return resp(500, { erro: 'DADOS' });
    return resp(200, { ok: true, status: 'approved', kit: droneKitTexto(v.d) });
  }
  return null;
}

async function handler(event) {
  if (event.httpMethod !== 'POST') return resp(405, { erro: 'METODO' });
  let corpo = {};
  try { corpo = JSON.parse(event.body || '{}'); } catch { return resp(400, { erro: 'JSON' }); }
  const email = String(corpo.email || '').trim().toLowerCase();
  const db = sb();

  try {
    // ---- painel admin (antes do bloqueio de config: ele mostra o que falta) ----
    if (corpo.acao === 'admin') return await acaoAdmin(corpo, event, db);
    // Poeta da Família: automático e sem banco (antes do bloqueio de config).
    if (corpo.acao === 'poeta-pix' || corpo.acao === 'poeta-status') return await acaoPoeta(corpo, event, email);
    // Kit Mercosul: automático e sem banco (antes do bloqueio de config).
    if (corpo.acao === 'mercosul-pix' || corpo.acao === 'mercosul-cartao' || corpo.acao === 'mercosul-status') return await acaoMercosul(corpo, event, email);
    // Kit Arrependimento Multipropriedade: automático e sem banco (antes do bloqueio de config).
    if (corpo.acao === 'multi-pix' || corpo.acao === 'multi-cartao' || corpo.acao === 'multi-status') return await acaoMulti(corpo, event, email);
    if (corpo.acao === 'pet-pix' || corpo.acao === 'pet-cartao' || corpo.acao === 'pet-status') return await acaoPet(corpo, event, email);
    if (corpo.acao === 'drone-pix' || corpo.acao === 'drone-cartao' || corpo.acao === 'drone-status') return await acaoDrone(corpo, event, email);
    if (!db) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    // ---- webhook da vitrine (Hotmart/Kiwify/Greenn via ponte com segredo) ----
    // Idempotente e sem travar o comprador, SEM SQL novo:
    // 1) insere voo_pedidos PRIMEIRO — a PK pedido_id é a trava atômica:
    //    duplicado (23505) = já processado, responde duplicado SEM reenviar
    //    senha (segurança: senha temporária só sai na 1ª resposta; a PONTE
    //    deve guardar essa 1ª resposta e reenviar o e-mail a partir dela —
    //    ver docs/voo-divertido-producao.md) e sem estender de novo.
    // 2) se criar/renovar a conta falhar depois do pedido, COMPENSA apagando
    //    o pedido e devolve erro: a ponte reenvia o mesmo pedido_id e o
    //    fluxo recomeça limpo (comprador nunca fica "pago sem conta").
    if (corpo.acao === 'webhook-compra') {
      const seg = process.env.VOO_WEBHOOK_SECRET || '';
      const recebido = cabecalho(event, 'x-voo-webhook-secret');
      if (!seg || !iguaisSeguro(recebido, seg)) return resp(401, { erro: 'SEGREDO' });
      const pedidoId = String(corpo.pedido_id || '').slice(0, 200);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !pedidoId) return resp(400, { erro: 'DADOS' });
      const { error: erroPedido } = await db.from('voo_pedidos')
        .insert({ pedido_id: pedidoId, email, origem: String(corpo.origem || 'vitrine').slice(0, 60) });
      if (erroPedido) {
        if (erroPedido.code === '23505') {
          console.log('[voo-divertido] webhook duplicado, pedido já processado:', pedidoId);
          return resp(200, { ok: true, duplicado: true, contaNova: false, senhaTemporaria: null });
        }
        throw erroPedido;
      }
      try {
        const { data: conta, error: erroBusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
        if (erroBusca) throw erroBusca;
        const agora = Date.now();
        let senhaTemporaria = null, contaNova = false;
        if (!conta) {
          senhaTemporaria = crypto.randomBytes(6).toString('base64url'); // 8 chars, enviada por e-mail pela ponte/vitrine
          const { error } = await db.from('voo_contas').insert({
            email, senha_hash: await novaSenhaHash(senhaTemporaria),
            acesso_ate: new Date(agora + ANO_MS).toISOString(), ultimo_pagamento_em: new Date(agora).toISOString(),
          });
          if (error && error.code === '23505') {
            // Corrida: outra compra do mesmo e-mail criou a conta agora há
            // pouco (a senha sai na resposta daquela). Aqui só estende.
            senhaTemporaria = null;
            const { data: existente, error: erroRebusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
            if (erroRebusca || !existente) throw erroRebusca || error;
            const base = Math.max(agora, new Date(existente.acesso_ate).getTime());
            const { data: upd, error: erroUpd } = await db.from('voo_contas')
              .update({ acesso_ate: new Date(base + ANO_MS).toISOString(), ultimo_pagamento_em: new Date(agora).toISOString() })
              .eq('id', existente.id).select('id');
            if (erroUpd) throw erroUpd;
            if (!upd || !upd.length) throw new Error('conta não atualizada');
          } else if (error) throw error;
          else contaNova = true;
        } else {
          const base = Math.max(agora, new Date(conta.acesso_ate).getTime());
          const { data: upd, error } = await db.from('voo_contas')
            .update({ acesso_ate: new Date(base + ANO_MS).toISOString(), ultimo_pagamento_em: new Date(agora).toISOString() })
            .eq('id', conta.id).select('id');
          if (error) throw error;
          if (!upd || !upd.length) throw new Error('conta não atualizada');
        }
        // senhaTemporaria só volta para quem chamou com o segredo (ponte que envia o e-mail ao comprador)
        return resp(200, { ok: true, contaNova, senhaTemporaria });
      } catch (err) {
        // Compensação/rollback: sem apagar o pedido, o reenvio da ponte
        // cairia em "duplicado" e o comprador ficaria sem conta/senha.
        const { error: erroRollback } = await db.from('voo_pedidos').delete().eq('pedido_id', pedidoId);
        if (erroRollback) console.error('[voo-divertido] rollback do pedido falhou:', pedidoId, erroRollback.message);
        throw err;
      }
    }


    // ---- webhook Mercado Pago (Pix/cartão interno): sem "acao", com data.id ----
    if (!corpo.acao && corpo.data && corpo.data.id) {
      const r = await mpFetch('/v1/payments/' + encodeURIComponent(corpo.data.id), { method: 'GET' });
      if (!r || !r.ok || !r.dados) {
        if (r && (r.status === 400 || r.status === 404)) return resp(200, { ok: true });
        return resp(502, { ok: false }); // MP reintenta
      }
      const ref = String(r.dados.external_reference || '');
      if (!ref.startsWith('voo-')) return resp(200, { ok: true }); // pagamento de outro fluxo
      await ativarCompraMP(db, r.dados);
      return resp(200, { ok: true });
    }

    // ---- compra interna Pix: cria cobrança sem sair do site ----

    if (corpo.acao === 'comprar-pix') {
      const senha = String(corpo.senha || '');
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || senha.length < 6 || senha.length > 72) return resp(400, { erro: 'DADOS' });
      const chave = chaveTentativa(event, 'comprar', email);
      if (tentativasBloqueadas(chave)) return resp(429, { erro: 'TENTATIVAS' });
      registrarFalha(chave); // conta toda tentativa: freia spam de cobranças
      if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
      const preco = (await descontoClienteValido(db, corpo)) ? PRECO_CLIENTE : PRECO;
      const { data: conta, error: erroBusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (erroBusca) throw erroBusca;
      const protegida = !!conta && (!!conta.ultimo_pagamento_em || new Date(conta.acesso_ate).getTime() > Date.now());
      if (protegida && !(await confereSenha(senha, conta.senha_hash))) return resp(409, { erro: 'CONTA_EXISTE' });
      const ref = 'voo-' + crypto.randomUUID();
      const { error: erroPend } = await db.from('voo_pedidos')
        .insert({ pedido_id: 'pend-' + ref, email, origem: 'hash:' + await novaSenhaHash(senha) });
      if (erroPend) throw erroPend;
      const r = await mpFetch('/v1/payments', {
        method: 'POST',
        headers: { 'X-Idempotency-Key': ref },
        body: JSON.stringify({
          transaction_amount: preco,
          description: 'Voo Divertido Completo — 1 ano, 2 aparelhos',
          payment_method_id: 'pix',
          payer: { email },
          external_reference: ref,
          notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
          metadata: { voo_email: email, voo_preco: preco, voo_pedido_autorizacao: preco === PRECO_CLIENTE ? String(corpo.pedido_autorizacao || '') : '' },
          date_of_expiration: new Date(Date.now() + 30 * 60 * 1000).toISOString().replace('Z', '+00:00'),
        }),
      });
      const tx = r && r.dados && r.dados.point_of_interaction && r.dados.point_of_interaction.transaction_data;
      if (!r || !r.ok || !tx || !tx.qr_code) {
        console.error('[voo-divertido] Pix MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
        return resp(502, { erro: 'PAGAMENTO' });
      }
      return resp(200, { ok: true, preco, pagamentoId: r.dados.id, qrBase64: tx.qr_code_base64 || null, copiaCola: tx.qr_code });
    }
    // ---- preço validado p/ montar o Brick de cartão com o valor certo ----
    if (corpo.acao === 'preco-compra') {
      const chavePreco = chaveTentativa(event, 'preco', '');
      if (tentativasBloqueadas(chavePreco)) return resp(429, { erro: 'TENTATIVAS' });
      registrarFalha(chavePreco);
      const preco = (await descontoClienteValido(db, corpo)) ? PRECO_CLIENTE : PRECO;
      return resp(200, { ok: true, preco });
    }

    // ---- compra interna cartão: token do Brick, parcelamento do cliente ----
    if (corpo.acao === 'comprar-cartao') {
      const senha = String(corpo.senha || '');
      const token = String(corpo.token || '');
      const metodo = String(corpo.payment_method_id || '');
      const parcelas = Number(corpo.installments);
      const emissor = /^\d{1,12}$/.test(String(corpo.issuer_id || '')) ? String(corpo.issuer_id) : null;
      const deviceId = /^[A-Za-z0-9_-]{8,128}$/.test(String(corpo.device_id || '')) ? String(corpo.device_id) : null;
      const ident = (corpo.payer && corpo.payer.identification) || {};
      const identTipo = String(ident.type || '').slice(0, 10);
      const identNum = String(ident.number || '').replace(/\D/g, '').slice(0, 14);
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || senha.length < 6 || senha.length > 72
        || !/^[A-Za-z0-9_-]{16,}$/.test(token) || !/^[a-z0-9_]{2,30}$/.test(metodo)
        || !Number.isInteger(parcelas) || parcelas < 1 || parcelas > 12) return resp(400, { erro: 'DADOS' });
      const chave = chaveTentativa(event, 'comprar', email);
      if (tentativasBloqueadas(chave)) return resp(429, { erro: 'TENTATIVAS' });
      registrarFalha(chave); // conta toda tentativa: freia spam de cobranças/teste de cartão
      if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
      const preco = (await descontoClienteValido(db, corpo)) ? PRECO_CLIENTE : PRECO;
      // Nunca cobrar diferente do exibido no Brick (desconto pode ter sido
      // consumido entre preco-compra e o clique em Pagar).
      if (corpo.valor_exibido != null && Math.abs(Number(corpo.valor_exibido) - preco) > 0.005) {
        return resp(409, { erro: 'PRECO_MUDOU', preco });
      }
      const { data: conta, error: erroBusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (erroBusca) throw erroBusca;
      const protegida = !!conta && (!!conta.ultimo_pagamento_em || new Date(conta.acesso_ate).getTime() > Date.now());
      if (protegida && !(await confereSenha(senha, conta.senha_hash))) return resp(409, { erro: 'CONTA_EXISTE' });
      const ref = 'voo-' + crypto.randomUUID();
      const { error: erroPend } = await db.from('voo_pedidos')
        .insert({ pedido_id: 'pend-' + ref, email, origem: 'hash:' + await novaSenhaHash(senha) });
      if (erroPend) throw erroPend;
      const corpoMP = {
        transaction_amount: preco,
        token,
        description: 'Voo Divertido Completo — 1 ano, 2 aparelhos',
        installments: parcelas,
        payment_method_id: metodo,
        payer: { email },
        external_reference: ref,
        notification_url: 'https://www.cartasapp.com.br/api/voo-divertido',
        statement_descriptor: 'CARTASAPP',
        metadata: { voo_email: email, voo_preco: preco, voo_pedido_autorizacao: preco === PRECO_CLIENTE ? String(corpo.pedido_autorizacao || '') : '' },
      };
      if (emissor) corpoMP.issuer_id = emissor;
      if (identTipo && identNum) corpoMP.payer.identification = { type: identTipo, number: identNum };
      const r = await mpFetch('/v1/payments', {
        method: 'POST',
        headers: { 'X-Idempotency-Key': ref, ...(deviceId ? { 'X-meli-session-id': deviceId } : {}) },
        body: JSON.stringify(corpoMP),
      });
      if (!r || !r.dados || !r.dados.id) {
        console.error('[voo-divertido] Cartão MP falhou:', r && r.status, r && r.dados && (r.dados.message || r.dados.error));
        await db.from('voo_pedidos').delete().eq('pedido_id', 'pend-' + ref);
        return resp(502, { erro: 'PAGAMENTO' });
      }
      const ativ = await ativarCompraMP(db, r.dados);
      if (r.dados.status === 'rejected' || r.dados.status === 'cancelled') {
        await db.from('voo_pedidos').delete().eq('pedido_id', 'pend-' + ref);
      }
      return resp(200, {
        ok: true, preco, pagamentoId: r.dados.id, status: r.dados.status,
        statusDetail: r.dados.status_detail || null,
        ativado: !!(ativ.ativado || ativ.duplicado), acessoAte: ativ.acessoAte || null,
      });
    }
    if (corpo.acao === 'comprar-status') {
      const id = String(corpo.pagamento_id || '');
      if (!/^\d+$/.test(id)) return resp(400, { erro: 'DADOS' });
      const chaveStatus = chaveTentativa(event, 'status', email);
      if (tentativasBloqueadas(chaveStatus)) return resp(429, { erro: 'TENTATIVAS' });
      registrarFalha(chaveStatus);
      const r = await mpFetch('/v1/payments/' + id, { method: 'GET' });
      const emailPag = String((r && r.dados && r.dados.metadata && r.dados.metadata.voo_email) || '').toLowerCase();
      if (!r || !r.ok || !r.dados || !String(r.dados.external_reference || '').startsWith('voo-')
        || !email || email !== emailPag) return resp(404, { erro: 'PAGAMENTO' });
      const ativ = await ativarCompraMP(db, r.dados);
      return resp(200, { ok: true, status: r.dados.status, statusDetail: r.dados.status_detail || null, ativado: !!(ativ.ativado || ativ.duplicado), acessoAte: ativ.acessoAte || null });
    }

    // ---- login (vincula aparelho se houver vaga; 409 se for o 3º) ----
    if (corpo.acao === 'login') {
      if (!email || !corpo.senha || !corpo.device_id) return resp(400, { erro: 'DADOS' });
      const chave = chaveTentativa(event, 'login', email);
      if (tentativasBloqueadas(chave)) return resp(429, { erro: 'TENTATIVAS' });
      const { data: conta, error: erroBusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (erroBusca) throw erroBusca;
      if (!conta || !(await confereSenha(corpo.senha, conta.senha_hash))) {
        registrarFalha(chave);
        await espera(400); // freia força bruta
        return resp(401, { erro: 'CREDENCIAIS' });
      }
      tentativas.delete(chave);
      if (new Date(conta.acesso_ate).getTime() < Date.now()) return resp(403, { erro: 'ACESSO_EXPIRADO', acessoAte: conta.acesso_ate });
      // RPC atômica: conta aparelhos ativos e insere na mesma transação (limite 2)
      const { data: vinculo, error } = await db.rpc('voo_vincular_aparelho', {
        p_conta: conta.id, p_device: String(corpo.device_id).slice(0, 128),
        p_nome: String(corpo.device_nome || 'Aparelho').slice(0, 60),
        p_plataforma: String(corpo.plataforma || '').slice(0, 40), p_limite: LIMITE,
      });
      if (error) throw error;
      const aparelhos = await aparelhosAtivos(db, conta.id);
      if (!vinculo) return resp(409, { erro: 'LIMITE_APARELHOS', aparelhos });
      return resp(200, { token: emitirToken(conta.id, String(corpo.device_id).slice(0, 128), conta.acesso_ate), acessoAte: conta.acesso_ate, aparelhos });
    }

    // ---- desvincular (outro aparelho exige senha) ----
    // Erro ÚNICO (CREDENCIAIS) p/ conta inexistente, senha errada e token
    // inválido: não vaza qual parte falhou nem se o e-mail tem conta.
    if (corpo.acao === 'desvincular') {
      const chave = chaveTentativa(event, 'desvincular', email);
      if (tentativasBloqueadas(chave)) return resp(429, { erro: 'TENTATIVAS' });
      const { data: conta, error: erroBusca } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (erroBusca) throw erroBusca;
      const tok = lerToken(corpo.token);
      const ehEste = !!corpo.aparelhoId && corpo.aparelhoId === corpo.esteAparelhoId;
      const tokenOk = !!(conta && ehEste && tok && tok.c === conta.id && tok.d === corpo.aparelhoId);
      const senhaOk = !!(conta && corpo.senha && await confereSenha(corpo.senha, conta.senha_hash));
      if (!conta || !(tokenOk || senhaOk)) {
        registrarFalha(chave);
        await espera(400);
        return resp(401, { erro: 'CREDENCIAIS' });
      }
      tentativas.delete(chave);
      const { error } = await db.from('voo_aparelhos').update({ revogado_em: new Date().toISOString() })
        .eq('conta_id', conta.id).eq('device_id', String(corpo.aparelhoId || '')).is('revogado_em', null);
      if (error) throw error;
      return resp(200, { ok: true, aparelhos: await aparelhosAtivos(db, conta.id) });
    }

    // ---- sync de progresso (token do aparelho; mescla nunca regride) ----
    if (corpo.acao === 'sync') {
      const tok = lerToken(corpo.token);
      if (!tok || tok.exp < Date.now()) return resp(401, { erro: 'TOKEN' });
      const limpo = sanitizarProgresso(corpo.progresso);
      if (!limpo) return resp(400, { erro: 'PAYLOAD' });
      const { data: ap, error: erroAp } = await db.from('voo_aparelhos').select('id')
        .eq('conta_id', tok.c).eq('device_id', tok.d).is('revogado_em', null).maybeSingle();
      if (erroAp) throw erroAp;
      if (!ap) return resp(401, { erro: 'APARELHO_REVOGADO' });
      const { data: atual, error: erroAtual } = await db.from('voo_progresso').select('progresso').eq('conta_id', tok.c).maybeSingle();
      if (erroAtual) throw erroAtual;
      const mesclado = mesclarProgresso(atual ? atual.progresso : {}, limpo);
      const { error: erroUpsert } = await db.from('voo_progresso')
        .upsert({ conta_id: tok.c, progresso: mesclado, atualizado_em: new Date().toISOString() },
          { onConflict: 'conta_id' });
      if (erroUpsert) throw erroUpsert;
      const { error: erroAcesso } = await db.from('voo_aparelhos')
        .update({ ultimo_acesso_em: new Date().toISOString() }).eq('id', ap.id);
      if (erroAcesso) throw erroAcesso;
      return resp(200, { progresso: mesclado });
    }

    return resp(400, { erro: 'ACAO' });
  } catch (err) {
    // tabelas ainda não criadas / RPC ausente: erro honesto, sem quebrar o grátis
    console.error('[voo-divertido]', err && err.message);
    return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
  }
}

module.exports = toVercel(handler);
module.exports.handler = handler;
