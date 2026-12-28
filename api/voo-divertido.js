// Voo Divertido — backend de produção (login, limite de 2 aparelhos, sync).
// Reaproveita o Supabase JÁ existente do CartasApp (mesmas envs das outras
// funções: SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, só no servidor/Vercel).
// Tabelas novas e isoladas: voo_contas, voo_aparelhos, voo_progresso,
// voo_pedidos — SQL em docs/voo-divertido-producao.md (rodar 1x no Supabase).
// NENHUMA chave vai para o cliente: o PWA só fala com esta função.
// Acesso: R$ 19,90 = 1 ano, até 2 aparelhos, renovação estende +1 ano.
'use strict';
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const toVercel = require('./_adapter');

const LIMITE = 2;
const ANO_MS = 365 * 24 * 3600 * 1000;

function sb() {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return null;
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
}
function resp(statusCode, obj) {
  return { statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(obj) };
}
function hashSenha(senha, salt) {
  return crypto.scryptSync(String(senha), salt, 64).toString('hex');
}
function novaSenhaHash(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + hashSenha(senha, salt);
}
function confereSenha(senha, guardado) {
  const [salt, hash] = String(guardado || '').split(':');
  if (!salt || !hash) return false;
  const calc = Buffer.from(hashSenha(senha, salt), 'hex');
  const ref = Buffer.from(hash, 'hex');
  return calc.length === ref.length && crypto.timingSafeEqual(calc, ref);
}
function segredoToken() {
  return process.env.VOO_TOKEN_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
}
function emitirToken(contaId, deviceId, acessoAte) {
  const payload = Buffer.from(JSON.stringify({ c: contaId, d: deviceId, exp: new Date(acessoAte).getTime() })).toString('base64url');
  const sig = crypto.createHmac('sha256', segredoToken()).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function lerToken(token) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return null;
  const esperado = crypto.createHmac('sha256', segredoToken()).update(payload).digest('base64url');
  if (sig.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(esperado))) return null;
  try { return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { return null; }
}
async function aparelhosAtivos(db, contaId) {
  const { data } = await db.from('voo_aparelhos').select('device_id,nome,vinculado_em')
    .eq('conta_id', contaId).is('revogado_em', null).order('vinculado_em');
  return (data || []).map(a => ({ id: a.device_id, nome: a.nome, desde: a.vinculado_em }));
}
function mesclarProgresso(a, b) {
  const out = { v: 2, xp: Math.max(a.xp || 0, b.xp || 0), concluidos: {}, nivelAtual: {} };
  [a, b].forEach(p => {
    Object.entries(p.concluidos || {}).forEach(([k, v]) => { out.concluidos[k] = Math.max(out.concluidos[k] || 0, v || 1); });
    Object.entries(p.nivelAtual || {}).forEach(([k, v]) => { out.nivelAtual[k] = Math.max(out.nivelAtual[k] || 0, v || 0); });
  });
  out.estrelas = Object.values(out.concluidos).reduce((s, v) => s + v, 0);
  const hist = {};
  [a, b].forEach(p => (p.historico || []).forEach(h => { if (h && h.id) hist[h.id] = h; }));
  out.historico = Object.values(hist).sort((x, y) => String(x.em).localeCompare(String(y.em))).slice(-500);
  return out;
}

async function handler(event) {
  if (event.httpMethod !== 'POST') return resp(405, { erro: 'METODO' });
  const db = sb();
  if (!db) return resp(503, { erro: 'CONFIGURACAO_PENDENTE' });
  let corpo = {};
  try { corpo = JSON.parse(event.body || '{}'); } catch { return resp(400, { erro: 'JSON' }); }
  const email = String(corpo.email || '').trim().toLowerCase();

  try {
    // ---- webhook da vitrine (Hotmart/Kiwify/Greenn via ponte com segredo) ----
    if (corpo.acao === 'webhook-compra') {
      const seg = process.env.VOO_WEBHOOK_SECRET || '';
      const recebido = (event.headers && (event.headers['x-voo-webhook-secret'] || event.headers['X-Voo-Webhook-Secret'])) || '';
      if (!seg || recebido !== seg) return resp(401, { erro: 'SEGREDO' });
      if (!email || !corpo.pedido_id) return resp(400, { erro: 'DADOS' });
      const { data: ja } = await db.from('voo_pedidos').select('pedido_id').eq('pedido_id', String(corpo.pedido_id)).maybeSingle();
      if (ja) return resp(200, { ok: true, duplicado: true });
      const { data: conta } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      const agora = Date.now();
      let senhaTemporaria = null;
      if (!conta) {
        senhaTemporaria = crypto.randomBytes(6).toString('base64url'); // 8 chars, enviada por e-mail pela ponte/vitrine
        const { error } = await db.from('voo_contas').insert({
          email, senha_hash: novaSenhaHash(senhaTemporaria),
          acesso_ate: new Date(agora + ANO_MS).toISOString(), ultimo_pagamento_em: new Date(agora).toISOString(),
        });
        if (error) throw error;
      } else {
        const base = Math.max(agora, new Date(conta.acesso_ate).getTime());
        const { error } = await db.from('voo_contas')
          .update({ acesso_ate: new Date(base + ANO_MS).toISOString(), ultimo_pagamento_em: new Date(agora).toISOString() })
          .eq('id', conta.id);
        if (error) throw error;
      }
      await db.from('voo_pedidos').insert({ pedido_id: String(corpo.pedido_id), email, origem: String(corpo.origem || 'vitrine') });
      // senhaTemporaria só volta para quem chamou com o segredo (ponte que envia o e-mail ao comprador)
      return resp(200, { ok: true, contaNova: !conta, senhaTemporaria });
    }

    // ---- login (vincula aparelho se houver vaga; 409 se for o 3º) ----
    if (corpo.acao === 'login') {
      if (!email || !corpo.senha || !corpo.device_id) return resp(400, { erro: 'DADOS' });
      const { data: conta } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (!conta || !confereSenha(corpo.senha, conta.senha_hash)) return resp(401, { erro: 'CREDENCIAIS' });
      if (new Date(conta.acesso_ate).getTime() < Date.now()) return resp(403, { erro: 'ACESSO_EXPIRADO', acessoAte: conta.acesso_ate });
      // RPC atômica: conta aparelhos ativos e insere na mesma transação (limite 2)
      const { data: vinculo, error } = await db.rpc('voo_vincular_aparelho', {
        p_conta: conta.id, p_device: String(corpo.device_id),
        p_nome: String(corpo.device_nome || 'Aparelho').slice(0, 60),
        p_plataforma: String(corpo.plataforma || '').slice(0, 40), p_limite: LIMITE,
      });
      if (error) throw error;
      const aparelhos = await aparelhosAtivos(db, conta.id);
      if (!vinculo) return resp(409, { erro: 'LIMITE_APARELHOS', aparelhos });
      return resp(200, { token: emitirToken(conta.id, String(corpo.device_id), conta.acesso_ate), acessoAte: conta.acesso_ate, aparelhos });
    }

    // ---- desvincular (outro aparelho exige senha) ----
    if (corpo.acao === 'desvincular') {
      const { data: conta } = await db.from('voo_contas').select('*').eq('email', email).maybeSingle();
      if (!conta) return resp(401, { erro: 'CREDENCIAIS' });
      const tok = lerToken(corpo.token);
      const ehEste = corpo.aparelhoId && corpo.aparelhoId === corpo.esteAparelhoId;
      if (!ehEste && !confereSenha(corpo.senha || '', conta.senha_hash)) return resp(401, { erro: 'SENHA' });
      if (ehEste && !(tok && tok.c === conta.id && tok.d === corpo.aparelhoId) && !confereSenha(corpo.senha || '', conta.senha_hash)) {
        return resp(401, { erro: 'SENHA' });
      }
      await db.from('voo_aparelhos').update({ revogado_em: new Date().toISOString() })
        .eq('conta_id', conta.id).eq('device_id', String(corpo.aparelhoId || '')).is('revogado_em', null);
      return resp(200, { ok: true, aparelhos: await aparelhosAtivos(db, conta.id) });
    }

    // ---- sync de progresso (token do aparelho; mescla nunca regride) ----
    if (corpo.acao === 'sync') {
      const tok = lerToken(corpo.token);
      if (!tok || tok.exp < Date.now()) return resp(401, { erro: 'TOKEN' });
      const { data: ap } = await db.from('voo_aparelhos').select('id')
        .eq('conta_id', tok.c).eq('device_id', tok.d).is('revogado_em', null).maybeSingle();
      if (!ap) return resp(401, { erro: 'APARELHO_REVOGADO' });
      const { data: atual } = await db.from('voo_progresso').select('progresso').eq('conta_id', tok.c).maybeSingle();
      const mesclado = mesclarProgresso(atual ? atual.progresso : {}, corpo.progresso || {});
      await db.from('voo_progresso').upsert({ conta_id: tok.c, progresso: mesclado, atualizado_em: new Date().toISOString() });
      await db.from('voo_aparelhos').update({ ultimo_acesso_em: new Date().toISOString() }).eq('id', ap.id);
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
