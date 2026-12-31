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
// SÓ é gerado depois do Pix aprovado. Triagem no servidor barra venda
// errada (leasing/locadora/carro próprio/financiado no próprio nome):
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
async function acaoMercosul(corpo, event, email) {
  if (corpo.acao === 'mercosul-pix') {
    if (poetaLimpar(corpo.site, 50)) return resp(400, { erro: 'DADOS' });
    if (!(Number(corpo.tempo_ms) >= 2500)) return resp(400, { erro: 'DADOS' });
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return resp(400, { erro: 'DADOS' });
    const v = mercValidar(corpo);
    if (v.erro) return resp(v.erro === 'TRIAGEM' ? 422 : 400, { erro: v.erro, caso: v.caso || null });
    if (poetaLimite(chaveTentativa(event, 'mercosul-pix', email), 5)) return resp(429, { erro: 'TENTATIVAS' });
    if (!process.env.MP_ACCESS_TOKEN) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
    const d = v.d;
    const ref = 'mercosul-' + crypto.randomUUID();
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
        metadata: {
          merc_email: email, merc_caso: d.caso, merc_paises: d.paises, merc_dono: d.dono,
          merc_dono_doc: d.donoDoc, merc_representante: d.representante, merc_condutor: d.condutor,
          merc_condutor_doc: d.condutorDoc, merc_condutor2: d.condutor2, merc_veiculo: d.veiculo,
          merc_placa: d.placa, merc_chassi: d.chassi, merc_ida: d.ida, merc_volta: d.volta,
          merc_relacao: d.relacao,
        },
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
    if (corpo.acao === 'mercosul-pix' || corpo.acao === 'mercosul-status') return await acaoMercosul(corpo, event, email);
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
