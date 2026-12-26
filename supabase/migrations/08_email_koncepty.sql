-- =====================================================================
-- Trewis: koncepty e-mailu
--  * kazdy spravce vidi a upravuje jen sve koncepty
--  * prilohy konceptu lezi v ulozisti "prilohy" pod koncept/... (uklid je maze,
--    az je zadny koncept nepouziva a jsou starsi nez 7 dni)
-- =====================================================================
create table if not exists public.email_koncepty (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  autor text default public.moje_username(),
  predmet text,
  html text,
  prijemci_filtr text,
  vybrani_ids jsonb not null default '[]'::jsonb,
  prilohy jsonb not null default '[]'::jsonb,   -- [{name, path, size}]
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.email_koncepty enable row level security;
revoke all on public.email_koncepty from anon;
grant select, insert, update, delete on public.email_koncepty to authenticated;
create policy vlastni on public.email_koncepty for all to authenticated
  using (user_id = auth.uid() and public.je_spravce())
  with check (user_id = auth.uid() and public.je_spravce());
