-- =====================================================================
-- Trewis: rychle nacteni prispevku za rok
-- Misto tisicu radku (po strankach max. 1000) vrati jeden objekt
-- { "osobni_cislo": { "mesic": castka, ... }, ... }.
-- security invoker = plati stejna pravidla zabezpeceni jako pro tabulku prispevky
-- (cist smi jen prihlaseny uzivatel s 2FA).
-- =====================================================================
create or replace function public.prispevky_rok(p_rok integer) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_object_agg(s.osobni_cislo, s.mesice), '{}'::jsonb)
  from (
    select p.osobni_cislo, jsonb_object_agg(p.mesic::text, p.castka) as mesice
    from public.prispevky p
    where p.rok = p_rok
    group by p.osobni_cislo
  ) s
$$;
revoke execute on function public.prispevky_rok(integer) from public, anon;
grant execute on function public.prispevky_rok(integer) to authenticated;
