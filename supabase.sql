-- Agro-Pingas: correr uma vez no Supabase (SQL Editor → New query → Run)
create table if not exists public.agro_docs (
  user_id    uuid not null default auth.uid() references auth.users(id) on delete cascade,
  key        text not null,
  data       jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (user_id, key)
);
alter table public.agro_docs enable row level security;
drop policy if exists "agro ler" on public.agro_docs;
drop policy if exists "agro inserir" on public.agro_docs;
drop policy if exists "agro alterar" on public.agro_docs;
drop policy if exists "agro apagar" on public.agro_docs;
create policy "agro ler"     on public.agro_docs for select using (auth.uid() = user_id);
create policy "agro inserir" on public.agro_docs for insert with check (auth.uid() = user_id);
create policy "agro alterar" on public.agro_docs for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
create policy "agro apagar"  on public.agro_docs for delete using (auth.uid() = user_id);
