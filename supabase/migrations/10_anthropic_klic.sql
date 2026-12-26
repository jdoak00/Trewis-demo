-- =====================================================================
-- Trewis: klic Anthropic (Claude API) pro cteni prihlasek z fotky
-- Ulozen jen na serveru jako klice Brevo a SMS - z prohlizece necitelny.
-- =====================================================================
alter table public.nastaveni add column if not exists anthropic_api_key text;
