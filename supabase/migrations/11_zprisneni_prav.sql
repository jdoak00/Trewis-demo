-- 11: Zprisneni prav (lze spustit opakovane)
-- Pravidla RLS zustavaji beze zmeny. Prihlasenym se jen odebiraji prava, ktera aplikace nepouziva,
-- hlavne TRUNCATE (vyprazdneni cele tabulky), na ktere se RLS nevztahuje.

begin;

do $$
declare t text;
begin
  foreach t in array array['clenove','prispevky','vyrazeni','statistiky_clenu','email_koncepty','audit_log','zpravy','import_davky'] loop
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

grant select, insert, update, delete on public.clenove, public.prispevky, public.vyrazeni, public.statistiky_clenu, public.email_koncepty to authenticated;
grant select, insert         on public.audit_log    to authenticated;  -- historie se neda menit ani mazat
grant select                 on public.zpravy       to authenticated;  -- zapisuje jen serverova funkce
grant select, insert, delete on public.import_davky to authenticated;

-- Nove tabulky, funkce a citace uz nebudou samy od sebe pristupne z internetu.
-- Kazda nova tabulka tedy potrebuje RLS, pravidla a vyslovny grant.
alter default privileges for role postgres in schema public revoke all on tables    from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on functions from anon, authenticated;
alter default privileges for role postgres revoke execute on functions from public;

commit;
