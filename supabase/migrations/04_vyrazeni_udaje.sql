-- =====================================================================
-- Trewis: vyrazeni clenove si nesou vsechny udaje clena
--  * data_clena: kompletni zaznam z tabulky clenove v okamziku vyrazeni
--    (pri obnoveni se clen vrati se vsemi udaji)
--  * poznamky, typ_clenstvi: vlastni sloupce (i pro import z historie)
--  * stare zaznamy: udaje ulozene jako JSON za "||" v duvodu ukonceni
--    se presunou do data_clena a duvod se vycisti
-- Platby (prispevky) jsou vazane na osobni cislo a pri vyrazeni se nemazou.
-- =====================================================================
alter table public.vyrazeni add column if not exists poznamky text;
alter table public.vyrazeni add column if not exists typ_clenstvi text;
alter table public.vyrazeni add column if not exists data_clena jsonb;
create index if not exists vyrazeni_evidencni_cislo_idx on public.vyrazeni (evidencni_cislo);

do $$
declare r record; x jsonb;
begin
  for r in select id, duvod_ukonceni from public.vyrazeni where duvod_ukonceni like '%||{%' loop
    begin
      x := substring(r.duvod_ukonceni from position('||{' in r.duvod_ukonceni) + 2)::jsonb;
      update public.vyrazeni set
        data_clena = jsonb_strip_nulls(jsonb_build_object(
          'email', nullif(x->>'email',''), 'mobil', nullif(x->>'telefon',''), 'adresa', nullif(x->>'adresa',''),
          'vedouci', nullif(x->>'vedouci',''), 'skupina', nullif(x->>'skupina',''), 'typ_clenstvi', nullif(x->>'typ',''))),
        typ_clenstvi = coalesce(typ_clenstvi, nullif(x->>'typ','')),
        duvod_ukonceni = nullif(trim(split_part(r.duvod_ukonceni, '||', 1)), '')
      where id = r.id;
    exception when others then
      raise notice 'vyrazeni % : JSON nelze precist, ponechano', r.id;
    end;
  end loop;
end $$;
