-- =====================================================================
-- Trewis: vraceni importu vyrazenych
--  * kazdy import dostane davku (import_davky); zaznamy ve vyrazeni nesou jeji id
--  * zmeny: texty pripsane do poznamek clenu [{id, pridano}]
--  * vratit_import: v jedne transakci smaze zaznamy davky a odebere pripsane texty
-- =====================================================================
alter table public.vyrazeni add column if not exists import_davka text;
create index if not exists vyrazeni_import_davka_idx on public.vyrazeni (import_davka);

create table if not exists public.import_davky (
  id text primary key,
  created_at timestamptz not null default now(),
  typ text not null,
  popis text,
  autor text default public.moje_username(),
  zmeny jsonb not null default '[]'::jsonb
);
alter table public.import_davky enable row level security;
revoke all on public.import_davky from anon;
grant select, insert, delete on public.import_davky to authenticated;
create policy cteni on public.import_davky for select to authenticated using (public.je_spravce());
create policy pridani on public.import_davky for insert to authenticated with check (public.je_spravce());
create policy mazani on public.import_davky for delete to authenticated using (public.je_spravce());

create or replace function public.vratit_import(p_davka text)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare v_smazano integer; v_poznamky integer := 0; z record;
begin
  if not public.je_spravce() then raise exception 'Nemáte oprávnění vracet import.'; end if;
  if not exists (select 1 from public.import_davky where id = p_davka) then raise exception 'Import nenalezen.'; end if;

  delete from public.vyrazeni where import_davka = p_davka;
  get diagnostics v_smazano = row_count;

  for z in select * from jsonb_to_recordset((select zmeny from public.import_davky where id = p_davka)) as x(id bigint, pridano text) loop
    update public.clenove set poznamky = nullif(btrim(replace(coalesce(poznamky,''), z.pridano, ''), E'\n'), '')
    where id = z.id and position(z.pridano in coalesce(poznamky,'')) > 0;
    if found then v_poznamky := v_poznamky + 1; end if;
  end loop;

  delete from public.import_davky where id = p_davka;
  return jsonb_build_object('smazano', v_smazano, 'poznamky', v_poznamky);
end $$;
revoke execute on function public.vratit_import(text) from public, anon;
grant execute on function public.vratit_import(text) to authenticated;
