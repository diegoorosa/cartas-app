-- Migração: controle de envio único do e-mail pós-venda de seguro viagem
-- Execute este SQL no Supabase SQL Editor (projeto do CartasApp)

create table if not exists public.pos_venda_seguro_enviado (
  order_id text primary key,
  email text not null,
  sent_at timestamptz default now()
);

create index if not exists idx_pos_venda_seguro_enviado_sent_at
  on public.pos_venda_seguro_enviado (sent_at);

alter table public.pos_venda_seguro_enviado enable row level security;

create policy "pos_venda_seguro_enviado_service_role_all"
  on public.pos_venda_seguro_enviado
  for all using (auth.role() = 'service_role');
