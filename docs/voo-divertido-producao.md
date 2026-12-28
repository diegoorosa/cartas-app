# Voo Divertido — produção (R$ 19,90 / 1 ano / 2 aparelhos)

PWA em `public/voo-divertido/` (grátis jogável sem conta; completo com login).
Não toca `viagem.html`, checkout nem páginas existentes — só arquivos novos:
`public/voo-divertido/{index.html,sw.js,manifest.webmanifest,icon.svg}`,
`api/voo-divertido.js` e este documento.

## Backend — Supabase existente do CartasApp (viável, sem projeto novo)

A função `api/voo-divertido.js` reaproveita o mesmo projeto Supabase do
CartasApp pelas envs já existentes na Vercel (`SUPABASE_URL`,
`SUPABASE_SERVICE_ROLE_KEY` — só servidor, nunca no cliente; nenhuma chave
nova exposta). Não usa o projeto do ZapTurbo (licenças, isolado).
Falta rodar o SQL abaixo **uma vez** no SQL Editor desse projeto e criar a
env `VOO_WEBHOOK_SECRET` na Vercel (segredo da ponte da vitrine). Opcional:
`VOO_TOKEN_SECRET` (senão usa a service key como segredo HMAC, só servidor).
Enquanto o SQL não rodar, a API responde `503 CONFIGURACAO_PENDENTE` e o
app grátis continua funcionando; login pago só libera depois do SQL.

```sql
create table if not exists public.voo_contas (
  id uuid primary key default gen_random_uuid(),
  email text unique not null,
  senha_hash text not null,
  acesso_ate timestamptz not null,
  ultimo_pagamento_em timestamptz,
  criado_em timestamptz not null default now()
);
create table if not exists public.voo_aparelhos (
  id uuid primary key default gen_random_uuid(),
  conta_id uuid not null references public.voo_contas(id) on delete cascade,
  device_id text not null,
  nome text, plataforma text,
  vinculado_em timestamptz not null default now(),
  ultimo_acesso_em timestamptz,
  revogado_em timestamptz
);
create unique index if not exists voo_aparelhos_ativo_unico
  on public.voo_aparelhos(conta_id, device_id) where revogado_em is null;
create table if not exists public.voo_progresso (
  conta_id uuid primary key references public.voo_contas(id) on delete cascade,
  progresso jsonb not null default '{}'::jsonb,
  atualizado_em timestamptz not null default now()
);
create table if not exists public.voo_pedidos (
  pedido_id text primary key, email text not null, origem text,
  criado_em timestamptz not null default now()
);
alter table public.voo_contas enable row level security;
alter table public.voo_aparelhos enable row level security;
alter table public.voo_progresso enable row level security;
alter table public.voo_pedidos enable row level security;
-- Sem policies: acesso só pela service_role na função serverless.

-- Vínculo atômico com limite de 2 aparelhos (trava a linha da conta).
create or replace function public.voo_vincular_aparelho(
  p_conta uuid, p_device text, p_nome text, p_plataforma text, p_limite int
) returns boolean language plpgsql security definer set search_path = public as $$
declare ativos int;
begin
  perform 1 from public.voo_contas where id = p_conta for update;
  if exists (select 1 from public.voo_aparelhos
             where conta_id = p_conta and device_id = p_device and revogado_em is null) then
    update public.voo_aparelhos set nome = p_nome, ultimo_acesso_em = now()
     where conta_id = p_conta and device_id = p_device and revogado_em is null;
    return true;
  end if;
  select count(*) into ativos from public.voo_aparelhos
   where conta_id = p_conta and revogado_em is null;
  if ativos >= p_limite then return false; end if;
  insert into public.voo_aparelhos(conta_id, device_id, nome, plataforma, ultimo_acesso_em)
  values (p_conta, p_device, p_nome, p_plataforma, now());
  return true;
end $$;
revoke all on function public.voo_vincular_aparelho(uuid,text,text,text,int) from public, anon, authenticated;
```

Regras implementadas: login devolve token válido até `acesso_ate` (offline
libera até vencer, nunca pede login no modo avião); 3º aparelho recebe
`409 LIMITE_APARELHOS` com a lista para desvincular (desvincular outro
aparelho exige a senha); vencido devolve `403 ACESSO_EXPIRADO`, app volta
ao grátis sem apagar progresso; renovação soma +1 ano ao saldo vigente (ou
1 ano do pagamento, se já vencido), idempotente por `pedido_id`; sync de
progresso mescla por união/maior valor (nunca regride entre mãe e pai).
Pendente fase 2: "esqueci a senha" por e-mail e avisos 30/7 dias antes do
vencimento.

## Vitrine R$ 19,90 — preparo sem gasto (Hotmart/Kiwify/Greenn)

Contas existentes (kits já publicados): Hotmart e Kiwify configuradas,
Greenn recusou cadastro final por suspeita de fraude interna (suporte
acionado) — **não** usar Greenn para este produto até destravar.
Recomendação: **Hotmart** (já aprovada, afiliação 50% possível depois) ou
Kiwify (exige cadastro de identidade completo para vender — pendente).

Produto a cadastrar (rascunho pronto, sem publicar sem o link final):
- Nome: "Voo Divertido — Jogos Offline para o Avião (1 ano, 2 aparelhos)"
- Preço: R$ 19,90, pagamento único, sem recorrência; garantia 7 dias.
- Descrição: +100 horas de entretenimento offline para crianças e família,
  374 fases, ferramentas de viagem; funciona no modo avião depois de
  baixar; acesso por 1 ano em até 2 aparelhos (mãe e pai), jogos
  atualizados durante o ano; renovação opcional de R$ 19,90 no próximo voo.
- Entrega: página/arquivo com instruções + link do app
  (`https://www.cartasapp.com.br/voo-divertido/`) e aviso de que e-mail e
  senha de acesso chegam no e-mail da compra.
- Pós-compra: webhook da vitrine → ponte (n8n na VM ou função) chama
  `POST /api/voo-divertido` com header `x-voo-webhook-secret`,
  `{acao:"webhook-compra", email, pedido_id, origem}`; se `contaNova`,
  envia a `senhaTemporaria` retornada ao comprador. Renovação = mesmo
  fluxo, estende +1 ano.
- Depois de publicado: colar o link do checkout em `CONFIG.compraUrl` no
  `index.html` (hoje vazio = botão avisa "abre em breve", sem link falso).

Bloqueios para vender de verdade: (1) rodar o SQL acima; (2) criar
`VOO_WEBHOOK_SECRET` na Vercel e a ponte de webhook/e-mail; (3) cadastrar
o produto na Hotmart (ou completar identidade na Kiwify) e colar o link;
(4) ícones PNG 192/512 ficaram fora deste PR (push agrupado só aceita
UTF-8) — manifest usa `icon.svg`; subir os PNG depois melhora a
instalação no Android.
