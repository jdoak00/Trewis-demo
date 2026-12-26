-- =====================================================================
-- Trewis: zabezpeceni databaze
--  * prihlasovani pres Supabase Auth + povinne 2FA (aal2)
--  * profily uzivatelu aplikace (spravce / uzivatel), aktivace kodem
--  * cist smi jen prihlaseny s 2FA, menit jen spravce
--  * klice k Brevu a SMS nejsou z prohlizece dostupne vubec
--  * historie uprav: osobni cislo clena + nepodvrhnutelne jmeno autora
--  * historie odeslanych zprav (e-mail / SMS)
-- =====================================================================

-- ---------- 1) Profily uzivatelu aplikace ----------
create table public.profily (
  id uuid primary key default gen_random_uuid(),
  user_id uuid unique references auth.users(id) on delete set null,
  jmeno text not null,
  prijmeni text not null,
  username text not null unique,
  role text not null default 'uzivatel' check (role in ('spravce','uzivatel')),
  stav text not null default 'ceka' check (stav in ('ceka','aktivni','blokovany')),
  aktivacni_hash text,
  aktivace_do timestamptz,
  created_at timestamptz not null default now(),
  created_by text
);
alter table public.profily enable row level security;

-- ---------- 2) Pomocne funkce pro pravidla ----------
create or replace function public.moje_role() returns text
language sql stable security definer set search_path = '' as $$
  select p.role from public.profily p
  where p.user_id = auth.uid() and p.stav = 'aktivni'
  limit 1
$$;

create or replace function public.je_prihlasen() returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((auth.jwt() ->> 'aal') = 'aal2', false) and public.moje_role() is not null
$$;

create or replace function public.je_spravce() returns boolean
language sql stable security definer set search_path = '' as $$
  select public.je_prihlasen() and public.moje_role() = 'spravce'
$$;

create or replace function public.moje_username() returns text
language sql stable security definer set search_path = '' as $$
  select p.username from public.profily p where p.user_id = auth.uid() limit 1
$$;

revoke execute on function public.moje_role(), public.je_prihlasen(), public.je_spravce(), public.moje_username() from public, anon;
grant execute on function public.moje_role(), public.je_prihlasen(), public.je_spravce(), public.moje_username() to authenticated;

-- Profil: kazdy vidi svuj, spravce vidi vsechny. Zapis jen pres serverove funkce.
-- Aktivacni kod (hash) neni z prohlizece citelny nikdy.
revoke all on public.profily from anon, authenticated;
grant select (id, user_id, jmeno, prijmeni, username, role, stav, aktivace_do, created_at, created_by)
  on public.profily to authenticated;
create policy profil_cteni on public.profily for select to authenticated
  using (user_id = auth.uid() or public.je_spravce());

-- ---------- 3) Datove tabulky: cist = prihlaseny s 2FA, menit = spravce ----------
do $$
declare t text;
begin
  foreach t in array array['clenove','prispevky','vyrazeni','statistiky_clenu'] loop
    execute format('drop policy if exists allow_all on public.%I', t);
    execute format('drop policy if exists "Allow all" on public.%I', t);
    execute format('revoke all on public.%I from anon', t);
    execute format('create policy cteni on public.%I for select to authenticated using (public.je_prihlasen())', t);
    execute format('create policy pridani on public.%I for insert to authenticated with check (public.je_spravce())', t);
    execute format('create policy uprava on public.%I for update to authenticated using (public.je_spravce()) with check (public.je_spravce())', t);
    execute format('create policy mazani on public.%I for delete to authenticated using (public.je_spravce())', t);
  end loop;
end $$;

-- ---------- 4) Historie uprav: jen pridavat, autora doplni databaze sama ----------
drop policy if exists allow_all on public.audit_log;
revoke all on public.audit_log from anon;
alter table public.audit_log add column if not exists osobni_cislo text;
create index if not exists audit_log_osobni_cislo_idx on public.audit_log (osobni_cislo);
-- historii zmen vidi jen spravce
create policy cteni on public.audit_log for select to authenticated using (public.je_spravce());
create policy pridani on public.audit_log for insert to authenticated with check (public.je_prihlasen());
-- uprava ani mazani historie neni povolena nikomu z aplikace

create or replace function public.audit_autor() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is not null then
    new.uzivatel := coalesce(public.moje_username(), new.uzivatel);
  end if;
  new.created_at := now();
  return new;
end $$;
create trigger audit_autor before insert on public.audit_log
  for each row execute function public.audit_autor();

-- ---------- 5) Nastaveni (klice Brevo/SMS): z prohlizece nepristupne ----------
drop policy if exists allow_all on public.nastaveni;
revoke all on public.nastaveni from anon, authenticated;

-- ---------- 6) Stara tabulka uzivatelu (hesla, 2FA tajemstvi) se rusi ----------
drop table if exists public.uzivatele;

-- ---------- 7) Historie odeslanych zprav ----------
create table public.zpravy (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  kanal text not null check (kanal in ('email','sms')),
  predmet text,
  text text,
  skupina text,
  pocet_prijemcu integer not null default 0,
  pocet_odeslano integer not null default 0,
  odeslal text,
  prijemci jsonb not null default '[]'::jsonb  -- komu zprava sla: [{j: jmeno, k: e-mail/telefon, ok: true}]
);
alter table public.zpravy enable row level security;
revoke all on public.zpravy from anon;
-- historii zprav vidi jen spravce
create policy cteni on public.zpravy for select to authenticated using (public.je_spravce());
-- zapis jen serverova funkce pri odesilani

-- triggerova funkce nema byt volatelna pres API
revoke execute on function public.audit_autor() from public, anon, authenticated;
