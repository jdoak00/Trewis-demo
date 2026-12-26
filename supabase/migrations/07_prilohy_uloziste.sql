-- =====================================================================
-- Trewis: prilohy e-mailu v ulozisti (misto posilani pres serverovou funkci)
--  * soukromy bucket "prilohy", max. 10 MB na soubor
--  * nahrat / cist / mazat smi jen spravce; Brevo dostane docasny podepsany odkaz
-- =====================================================================
insert into storage.buckets (id, name, public, file_size_limit)
values ('prilohy', 'prilohy', false, 10485760)
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit;

create policy prilohy_nahrani on storage.objects for insert to authenticated
  with check (bucket_id = 'prilohy' and public.je_spravce());
create policy prilohy_cteni on storage.objects for select to authenticated
  using (bucket_id = 'prilohy' and public.je_spravce());
create policy prilohy_mazani on storage.objects for delete to authenticated
  using (bucket_id = 'prilohy' and public.je_spravce());
