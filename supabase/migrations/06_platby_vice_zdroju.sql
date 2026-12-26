-- =====================================================================
-- Trewis: v jednom mesici muze mit clen platbu z vice zdroju
-- (prechod ofiko <-> tajni, rucni oprava). Kazdy zdroj ma vlastni radek,
-- aplikace je scita. Import jednoho zdroje tak nikdy neprepise druhy.
-- =====================================================================
update public.prispevky set zdroj = 'rucne' where zdroj is null;
alter table public.prispevky alter column zdroj set default 'rucne';
alter table public.prispevky alter column zdroj set not null;

alter table public.prispevky drop constraint if exists prispevky_osobni_cislo_rok_mesic_key;
alter table public.prispevky add constraint prispevky_os_rok_mesic_zdroj_key unique (osobni_cislo, rok, mesic, zdroj);

-- soucty za rok: {osobni_cislo: {mesic: soucet}}
create or replace function public.prispevky_rok(p_rok integer) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_object_agg(s.osobni_cislo, s.mesice), '{}'::jsonb)
  from (
    select m.osobni_cislo, jsonb_object_agg(m.mesic::text, m.castka) as mesice
    from (
      select p.osobni_cislo, p.mesic, sum(p.castka) as castka
      from public.prispevky p
      where p.rok = p_rok
      group by p.osobni_cislo, p.mesic
    ) m
    group by m.osobni_cislo
  ) s
$$;

create or replace function public.import_prispevky(p_zdroj text, p_obdobi jsonb, p_radky jsonb)
returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare v_smazano integer; v_vlozeno integer;
begin
  if not public.je_spravce() then raise exception 'Nemáte oprávnění importovat příspěvky.'; end if;
  if p_zdroj not in ('ofiko','tajni') then raise exception 'Neplatný zdroj importu.'; end if;

  delete from public.prispevky p
  using jsonb_to_recordset(p_obdobi) o(rok integer, mesic integer)
  where p.rok = o.rok and p.mesic = o.mesic and p.zdroj = p_zdroj;
  get diagnostics v_smazano = row_count;

  insert into public.prispevky (osobni_cislo, rok, mesic, castka, zdroj)
  select r.osobni_cislo, r.rok, r.mesic, sum(r.castka), p_zdroj
  from jsonb_to_recordset(p_radky) r(osobni_cislo text, rok integer, mesic integer, castka numeric)
  group by r.osobni_cislo, r.rok, r.mesic;
  get diagnostics v_vlozeno = row_count;

  return jsonb_build_object('smazano', v_smazano, 'vlozeno', v_vlozeno);
end $$;
