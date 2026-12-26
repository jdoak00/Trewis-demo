-- =====================================================================
-- Trewis: dokonceni prerusene rozesilky
--  * html, prilohy, filtr, vybrani_ids: co a komu se posilalo (pro doposlani)
--  * odeslane: e-maily / cisla, kterym zprava uz odesla (pridava serverova funkce po kazde davce)
-- =====================================================================
alter table public.zpravy add column if not exists html text;
alter table public.zpravy add column if not exists prilohy jsonb not null default '[]'::jsonb;
alter table public.zpravy add column if not exists filtr text;
alter table public.zpravy add column if not exists vybrani_ids jsonb not null default '[]'::jsonb;
alter table public.zpravy add column if not exists odeslane jsonb not null default '[]'::jsonb;
