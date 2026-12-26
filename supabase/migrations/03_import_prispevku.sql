-- =====================================================================
-- Trewis: import prispevku (ofiko = mesicni soubor od zamestnavatele,
-- tajni = rocni prehled prosinec..listopad)
--  * kazda platba nese zdroj, aby nahrazeni jedne skupiny nesahlo na druhou
--  * import_prispevky: v jedne transakci smaze platby daneho zdroje
--    za zadana obdobi a vlozi nove (opakovane nahrani nic nezdvoji)
-- =====================================================================
alter table public.prispevky add column if not exists zdroj text
  check (zdroj in ('ofiko','tajni','rucne'));

-- stavajici platby: podle typu clenstvi
update public.prispevky p set zdroj = case
  when exists (select 1 from public.clenove c where c.osobni_cislo = p.osobni_cislo and c.typ_clenstvi = 'Tajný člen') then 'tajni'
  else 'ofiko' end
where p.zdroj is null;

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
  select r.osobni_cislo, r.rok, r.mesic, r.castka, p_zdroj
  from jsonb_to_recordset(p_radky) r(osobni_cislo text, rok integer, mesic integer, castka numeric)
  on conflict (osobni_cislo, rok, mesic) do update set castka = excluded.castka, zdroj = excluded.zdroj;
  get diagnostics v_vlozeno = row_count;

  return jsonb_build_object('smazano', v_smazano, 'vlozeno', v_vlozeno);
end $$;
revoke execute on function public.import_prispevky(text, jsonb, jsonb) from public, anon;
grant execute on function public.import_prispevky(text, jsonb, jsonb) to authenticated;
