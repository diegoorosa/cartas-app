# Voo Divertido — produção (R$ 19,90 / 1 ano / 2 aparelhos)

PWA em `public/voo-divertido/` (grátis jogável sem conta; completo com login).
Não toca `viagem.html`, checkout nem páginas existentes — só arquivos novos:
`public/voo-divertido/{index.html,admin.html,sw.js,manifest.webmanifest,icon.svg}`,
`api/voo-divertido.js` e este documento.

> **Limite de functions (28/12/2026):** o plano Hobby da Vercel aceita no
> máximo **12 Serverless Functions por deployment** e o CartasApp já tinha 12
> — o primeiro deploy deste PR falhou com
> `exceeded_serverless_functions_per_deployment` (a `api/voo-divertido.js`
> era a 13ª). Correção sem custo (sem Pro): `api/submit-review.js` foi
> consolidado em `api/reviews.js` (GET lista, POST envia avaliação, código em
> `api/_submit-review.js`) e o rewrite no `vercel.json` mantém a URL pública
> `/api/submit-review` igual. **Não criar nova `api/*.js` sem consolidar
> outra antes** — helpers com prefixo `_` não contam como function.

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

## Painel admin — roteiro para o Diego definir a senha (Vercel)

Painel somente leitura em
`https://www.cartasapp.com.br/voo-divertido/admin.html` (contas, aparelhos,
pedidos, progresso agregado, avisos de vencimento e de configuração
pendente). Login pela ação `admin` de `api/voo-divertido.js`; a senha fica
**só** numa env da Vercel — nunca em código, GitHub ou chat — e a sessão é
um token curto de 60 minutos guardado no `sessionStorage` do navegador
(some ao fechar a aba; botão **Sair** encerra na hora). Tentativas de login
erradas são limitadas por IP. Enquanto a env não existir, o painel avisa
"senha ainda não definida" e ninguém entra.

Passo a passo (uma vez, ~2 min):

1. Escolha uma senha forte e exclusiva do painel (não reutilize a de outro
   serviço). Não mande essa senha para ninguém, nem no chat com o Muse.
2. **Opção preferencial (hash):** num terminal com Node (PC do escritório ou
   VM), rode o comando abaixo, digite a senha quando pedir e copie a saída
   (`salt:hash` — a saída pode ir para a Vercel, a senha não sai do terminal):

   ```bash
   node -e "const c=require('crypto'),r=require('readline').createInterface({input:process.stdin,output:process.stdout});r.question('Senha do painel: ',s=>{const salt=c.randomBytes(16).toString('hex');console.log(salt+':'+c.scryptSync(s,salt,64).toString('hex'));r.close();});"
   ```

   Na Vercel: projeto do CartasApp → **Settings → Environment Variables** →
   criar `VOO_ADMIN_SENHA_HASH` com a saída do comando, ambientes
   **Production** (e **Preview** se quiser testar no PR), marcar **Sensitive**
   se a opção aparecer.
3. **Opção simples (alternativa):** criar `VOO_ADMIN_SENHA` com a senha em si,
   mesmos ambientes, marcada **Sensitive**. Funciona igual, mas o hash é
   melhor: nem quem lê as envs descobre a senha. Se as duas existirem, o
   hash manda.
4. Env nova só vale em deploy novo: faça **Redeploy** do último deploy (ou
   aguarde o merge deste PR, que já deploya com a env presente).
5. Abra `https://www.cartasapp.com.br/voo-divertido/admin.html`, digite a
   senha e confira os avisos no topo — eles dizem o que ainda falta
   (SQL, `VOO_WEBHOOK_SECRET`, contas vencendo/vencidas).

Trocar a senha depois: gerar hash novo (passo 2), substituir a env e
redeployar — sessões já abertas caem na hora, porque o segredo da sessão
deriva da credencial configurada. O painel não edita nada: desvincular
aparelho, renovar ou reembolsar continua pelos fluxos existentes.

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
instalação no Android. Para acompanhar as vendas: (5) definir
`VOO_ADMIN_SENHA_HASH` (ou `VOO_ADMIN_SENHA`) na Vercel pelo roteiro do
painel admin acima.

## Correções finais pré-merge (28/12/2026, revisão Gemini)

- **Webhook atômico/idempotente sem SQL novo:** `webhook-compra` insere
  `voo_pedidos` primeiro (PK `pedido_id` = trava; duplicado `23505` responde
  `duplicado:true` sem estender de novo e **sem reenviar senha**). Se criar/
  renovar a conta falhar depois do pedido, a função **compensa apagando o
  pedido** e devolve erro — a ponte reenvia o mesmo `pedido_id` e o fluxo
  recomeça limpo; comprador nunca fica pago sem conta. Todos os
  insert/update/upsert conferem `error`; sync usa `onConflict: conta_id`;
  segredo do webhook comparado com `timingSafeEqual` (`iguaisSeguro`).
- **Ponte deve guardar a 1ª resposta:** a `senhaTemporaria` só sai na
  primeira resposta de sucesso (reenvio duplicado nunca repete a senha, por
  segurança). A ponte (n8n/função da vitrine) precisa persistir
  `{pedido_id, email, contaNova, senhaTemporaria}` dessa 1ª resposta e
  reenviar o e-mail ao comprador a partir dela se o e-mail falhar — nunca
  depender de chamar o webhook de novo para recuperar a senha. Se a 1ª
  resposta se perder de verdade, o caminho é suporte/reset manual, não
  reemissão automática.
- **Login/desvincular:** rate limit em memória por IP+e-mail+ação (10 falhas
  em 15 min → `429 TENTATIVAS`, delay de 400 ms por falha; best-effort por
  instância serverless), `scrypt` assíncrono e erro único `CREDENCIAIS` no
  desvincular (não vaza conta inexistente × senha errada × token inválido).
- **Sync:** payload validado no servidor (objeto simples, `historico` array
  ≤500, sem chaves perigosas, limites de tamanho/valor; inválido →
  `400 PAYLOAD`). Cliente trata `401 APARELHO_REVOGADO` saindo da conta com
  aviso e `PRO=false` (progresso local preservado); sync manual puxa o
  remoto mesmo sem pendência local.
- **Cache offline anti-poisoning (SW v13):** baixar-tudo, precache e assets
  só gravam resposta `ok`, não-redirecionada, `type: basic` e com o
  content-type esperado do arquivo (captive portal não envenena o shell);
  navegação aceita `/voo-divertido` sem barra; `serviceWorker.ready` com
  timeout de 3 s no baixar-tudo.
- **Ícones PNG:** `icon-192.png`, `icon-512.png` e `icon-maskable-512.png`
  existem na pasta local, mas o push agrupado do GitHub só aceita UTF-8 —
  o repositório segue só com SVG (`icon.svg`, `icon-192.svg`, `icon-512.svg`,
  `icon-maskable-512.svg`) e o manifest aponta para os SVG. Subir os PNG
  depois (upload binário) e trocar o manifest melhora a instalação Android;
  não bloqueia o lançamento.

## Fase top — i18n + novos jogos/ferramenta (28/12/2026 noite)

- **i18n PT/EN/ES:** seletor segmentado acima do menu, persiste em
  `localStorage` (`voo_idioma`), funciona offline. Traduz UI principal
  (hero, menu, home 4 caminhos, Completo/comprar, Conta, Pronto pra voar,
  títulos de jogos/ferramentas e textos dinâmicos de status) por nó de
  texto exato com restauração do PT original; `html lang` e título mudam.
  Conteúdo longo dos jogos (perguntas, histórias, frases) segue em PT
  nesta fase — traduzir é leva futura, sem quebrar a lógica atual.
- **Layout:** avião flutuante no hero, transição suave entre telas,
  hover/focus nos 4 caminhos (respeita `prefers-reduced-motion`).
- **Novos (grátis, offline):** 🎯 Desafio dos Reflexos (recorde no
  aparelho), 🔢 Adivinhe o Número 1–100 (recorde de tentativas) e
  🧮 Gorjeta e Rateio nas ferramentas. Tiles gerados pelo menu existente.
- **Cache:** SW `voo-divertido-v16` (index + sw.js no mesmo nome).
- QA headless iPhone/tablet/desktop: i18n EN persiste após reload, ES nas
  telas principais, volta PT restaura, jogos novos jogáveis, gorjeta
  120+15%÷2=69, login mock (Completo ativo) e offline pelo SW — prints
  `qa-prints/top-*.png` no workspace local.
