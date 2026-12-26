// Trewis API - serverova cast aplikace (Supabase Edge Function)
//
// Jedina funkce, ktera podle pole "akce" provede:
//   aktivace          - verejne: aktivace uctu kodem a nastaveni hesla
//   uzivatele-*       - spravce: sprava uzivatelu aplikace
//   nastaveni-*       - spravce: klice k Brevu a SMS (nikdy se neposilaji do prohlizece)
//   odeslat-email     - spravce: hromadny e-mail pres Brevo (kazdy prijemce dostane vlastni e-mail)
//   odeslat-sms       - spravce: SMS pres SmsManager.cz
//
//   precist-prihlasku - spravce: vycteni udaju z fotky prihlasky (Claude API)
//
// Funkce bezi s verify_jwt = false a prihlaseni overuje sama (nove API klice nejsou JWT).

import Anthropic from "npm:@anthropic-ai/sdk@1.25.0"; // pevna verze: nova verze knihovny se nenasadi bez kontroly

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SECRET_KEY = readKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
const PUBLISHABLE_KEY = readKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
const LOGIN_DOMAIN = "uzivatele.odboryhyundai.cz";
const KOD_PLATNOST_DNI = 7;
const MIN_DELKA_HESLA = 10;

// Odkud smi prohlizec funkci volat: ostra adresa aplikace, jeji Netlify nahledy a mistni nahled
const POVOLENE_ADRESY = [/^https:\/\/odborydatabase\.netlify\.app$/, /^https:\/\/[a-z0-9-]+--odborydatabase\.netlify\.app$/, /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/];
function corsHlavicky(req: Request): Record<string, string> {
  const o = req.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": POVOLENE_ADRESY.some((r) => r.test(o)) ? o : "https://odborydatabase.netlify.app",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}

function readKey(newName: string, legacyName: string): string {
  const raw = Deno.env.get(newName);
  if (raw) {
    try { const k = JSON.parse(raw).default; if (k) return k; } catch { /* legacy */ }
  }
  return Deno.env.get(legacyName)!;
}

class Chyba extends Error {
  constructor(public status: number, message: string) { super(message); }
}

function odpoved(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

// ---------- pristup k databazi a Auth s tajnym klicem ----------
async function db(path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SECRET_KEY, "Content-Type": "application/json", Prefer: "return=representation", ...(init.headers || {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`DB ${r.status}: ${t}`);
  return t ? JSON.parse(t) : null;
}

async function authAdmin(path: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(`${SUPABASE_URL}/auth/v1/admin/${path}`, {
    ...init,
    headers: { apikey: SECRET_KEY, "Content-Type": "application/json", ...(init.headers || {}) },
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`AUTH ${r.status}: ${t}`);
  return t ? JSON.parse(t) : null;
}

async function zapisHistorie(uzivatel: string, akce: string, detail: string, osobni_cislo: string | null = null) {
  try {
    await db("audit_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ uzivatel, akce, detail, osobni_cislo }) });
  } catch (e) { console.error("historie:", e); }
}

// ---------- overeni volajiciho ----------
function dekodujJwt(token: string): any {
  const part = token.split(".")[1] || "";
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  return JSON.parse(atob(b64));
}

async function overSpravce(req: Request): Promise<any> {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) throw new Chyba(401, "Nejste přihlášeni.");
  // Supabase Auth overi podpis a platnost tokenu
  const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, { headers: { apikey: PUBLISHABLE_KEY, Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Chyba(401, "Přihlášení vypršelo, přihlaste se znovu.");
  const user = await r.json();
  if (dekodujJwt(token).aal !== "aal2") throw new Chyba(401, "Chybí ověření kódem z aplikace (2FA).");
  const profil = (await db(`profily?user_id=eq.${user.id}&stav=eq.aktivni&select=*`))[0];
  if (!profil) throw new Chyba(403, "Účet není aktivní.");
  if (profil.role !== "spravce") throw new Chyba(403, "Tuto akci smí provést jen správce.");
  return profil;
}

// ---------- aktivacni kody ----------
const ABECEDA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // bez zamenitelnych znaku (0/O, 1/I)
function novyKod(): string {
  const b = crypto.getRandomValues(new Uint8Array(12));
  let s = "";
  for (let i = 0; i < 12; i++) { s += ABECEDA[b[i] % ABECEDA.length]; if (i === 3 || i === 7) s += "-"; }
  return s;
}
function normalizujKod(kod: string): string { return String(kod || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }
async function hashKodu(username: string, kod: string): Promise<string> {
  const data = new TextEncoder().encode(`${username}:${normalizujKod(kod)}`);
  const h = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, "0")).join("");
}
function stejne(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function platnostKodu(): string { return new Date(Date.now() + KOD_PLATNOST_DNI * 864e5).toISOString(); }

function slug(s: string): string {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

// =====================================================================
// AKTIVACE (verejne)
// =====================================================================
async function aktivace(body: any) {
  const username = String(body.username || "").trim().toLowerCase();
  const heslo = String(body.heslo || "");
  if (heslo.length < MIN_DELKA_HESLA) throw new Chyba(400, `Heslo musí mít alespoň ${MIN_DELKA_HESLA} znaků.`);
  const obecnaChyba = new Chyba(400, "Neplatné přihlašovací jméno nebo aktivační kód, případně kód vypršel.");
  if (!username || !body.kod) throw obecnaChyba;

  const p = (await db(`profily?username=eq.${encodeURIComponent(username)}&select=*`))[0];
  if (!p || p.stav !== "ceka" || !p.aktivacni_hash || !p.aktivace_do || new Date(p.aktivace_do) < new Date()) throw obecnaChyba;
  if (!stejne(await hashKodu(username, body.kod), p.aktivacni_hash)) throw obecnaChyba;

  let userId = p.user_id;
  if (userId) {
    // Obnova pristupu: nove heslo a odstraneni stareho 2FA (clovek si ho nastavi znovu)
    await authAdmin(`users/${userId}`, { method: "PUT", body: JSON.stringify({ password: heslo }) });
    const u = await authAdmin(`users/${userId}`);
    for (const f of (u.factors || [])) {
      await authAdmin(`users/${userId}/factors/${f.id}`, { method: "DELETE" });
    }
  } else {
    const u = await authAdmin("users", {
      method: "POST",
      body: JSON.stringify({ email: `${username}@${LOGIN_DOMAIN}`, password: heslo, email_confirm: true, user_metadata: { username } }),
    });
    userId = u.id;
  }
  await db(`profily?id=eq.${p.id}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ user_id: userId, stav: "aktivni", aktivacni_hash: null, aktivace_do: null }),
  });
  await zapisHistorie(username, "Aktivace účtu", `${p.prijmeni} ${p.jmeno} (${username}) si nastavil(a) heslo`);
  return { ok: true, username };
}

// =====================================================================
// SPRAVA UZIVATELU (spravce)
// =====================================================================
const PROFIL_SLOUPCE = "id,user_id,jmeno,prijmeni,username,role,stav,aktivace_do,created_at,created_by";

async function nactiProfil(id: string): Promise<any> {
  const p = (await db(`profily?id=eq.${encodeURIComponent(id)}&select=${PROFIL_SLOUPCE}`))[0];
  if (!p) throw new Chyba(404, "Uživatel nenalezen.");
  return p;
}

async function pocetAktivnichSpravcu(): Promise<number> {
  return (await db("profily?role=eq.spravce&stav=eq.aktivni&select=id")).length;
}

async function hlidejPoslednihoSpravce(p: any) {
  if (p.role === "spravce" && p.stav === "aktivni" && (await pocetAktivnichSpravcu()) <= 1) {
    throw new Chyba(400, "Nelze – jde o posledního aktivního správce. Nejdřív přidejte jiného správce.");
  }
}

async function uzivateleSeznam() {
  return { uzivatele: await db(`profily?select=${PROFIL_SLOUPCE}&order=prijmeni.asc,jmeno.asc`) };
}

async function uzivatelePridat(body: any, ja: any) {
  const jmeno = String(body.jmeno || "").trim();
  const prijmeni = String(body.prijmeni || "").trim();
  const role = body.role === "spravce" ? "spravce" : "uzivatel";
  if (!jmeno || !prijmeni) throw new Chyba(400, "Vyplňte jméno a příjmení.");
  const zaklad = `${slug(jmeno)}.${slug(prijmeni)}`;
  if (zaklad.length < 3) throw new Chyba(400, "Ze jména nejde vytvořit přihlašovací jméno.");
  let username = zaklad;
  for (let i = 2; (await db(`profily?username=eq.${encodeURIComponent(username)}&select=id`)).length; i++) username = `${zaklad}${i}`;
  const kod = novyKod();
  await db("profily", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ jmeno, prijmeni, username, role, stav: "ceka", aktivacni_hash: await hashKodu(username, kod), aktivace_do: platnostKodu(), created_by: ja.username }),
  });
  await zapisHistorie(ja.username, "Přidán uživatel aplikace", `${prijmeni} ${jmeno} (${username}), role: ${role === "spravce" ? "správce" : "uživatel"}`);
  return { username, kod, platnost_do: platnostKodu() };
}

async function uzivateleNovyKod(body: any, ja: any) {
  const p = await nactiProfil(body.id);
  if (p.id === ja.id) throw new Chyba(400, "Sám sobě nový kód vygenerovat nelze (zablokovali byste se). Požádejte jiného správce.");
  await hlidejPoslednihoSpravce(p);
  const kod = novyKod();
  await db(`profily?id=eq.${p.id}`, {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ stav: "ceka", aktivacni_hash: await hashKodu(p.username, kod), aktivace_do: platnostKodu() }),
  });
  await zapisHistorie(ja.username, "Nový aktivační kód", `${p.prijmeni} ${p.jmeno} (${p.username})`);
  return { username: p.username, kod, platnost_do: platnostKodu() };
}

async function uzivateleRole(body: any, ja: any) {
  const p = await nactiProfil(body.id);
  const role = body.role === "spravce" ? "spravce" : "uzivatel";
  if (p.role === role) return { ok: true };
  if (p.id === ja.id) throw new Chyba(400, "Vlastní roli změnit nelze.");
  if (role === "uzivatel") await hlidejPoslednihoSpravce(p);
  await db(`profily?id=eq.${p.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ role }) });
  await zapisHistorie(ja.username, "Změna role uživatele", `${p.prijmeni} ${p.jmeno} (${p.username}) → ${role === "spravce" ? "správce" : "uživatel"}`);
  return { ok: true };
}

async function uzivateleStav(body: any, ja: any) {
  const p = await nactiProfil(body.id);
  const stav = body.stav === "blokovany" ? "blokovany" : "aktivni";
  if (p.id === ja.id) throw new Chyba(400, "Sám sebe zablokovat nelze.");
  if (stav === "aktivni" && !p.user_id) throw new Chyba(400, "Uživatel ještě účet neaktivoval – vygenerujte mu nový kód.");
  if (stav === "blokovany") await hlidejPoslednihoSpravce(p);
  await db(`profily?id=eq.${p.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ stav, aktivacni_hash: null, aktivace_do: null }) });
  await zapisHistorie(ja.username, stav === "blokovany" ? "Zablokován uživatel aplikace" : "Odblokován uživatel aplikace", `${p.prijmeni} ${p.jmeno} (${p.username})`);
  return { ok: true };
}

async function uzivateleSmazat(body: any, ja: any) {
  const p = await nactiProfil(body.id);
  if (p.id === ja.id) throw new Chyba(400, "Sám sebe smazat nelze.");
  await hlidejPoslednihoSpravce(p);
  if (p.user_id) await authAdmin(`users/${p.user_id}`, { method: "DELETE" });
  await db(`profily?id=eq.${p.id}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  await zapisHistorie(ja.username, "Smazán uživatel aplikace", `${p.prijmeni} ${p.jmeno} (${p.username})`);
  return { ok: true };
}

// =====================================================================
// NASTAVENI (spravce) - klice se nikdy nevraceji cele
// =====================================================================
async function nactiNastaveni(): Promise<any> {
  return (await db("nastaveni?id=eq.1&select=*"))[0] || {};
}
function konecKlice(k: string): string { return k ? "…" + k.slice(-4) : ""; }

async function nastaveniNacist() {
  const s = await nactiNastaveni();
  return {
    brevo_from_email: s.brevo_from_email || "", brevo_from_name: s.brevo_from_name || "", sms_sender: s.sms_sender || "",
    brevo_klic: konecKlice(s.brevo_api_key || ""), sms_klic: konecKlice(s.sms_api_key || ""), anthropic_klic: konecKlice(s.anthropic_api_key || ""),
  };
}

async function nastaveniUlozit(body: any, ja: any) {
  const zmena: Record<string, string> = {};
  for (const k of ["brevo_from_email", "brevo_from_name", "sms_sender"]) if (typeof body[k] === "string") zmena[k] = body[k].trim();
  if (body.brevo_api_key) zmena.brevo_api_key = String(body.brevo_api_key).trim();
  if (body.sms_api_key) zmena.sms_api_key = String(body.sms_api_key).trim();
  if (body.anthropic_api_key) zmena.anthropic_api_key = String(body.anthropic_api_key).trim();
  await db("nastaveni?id=eq.1", { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(zmena) });
  await zapisHistorie(ja.username, "Upraveno nastavení", (zmena.anthropic_api_key ? "Klíč pro čtení přihlášek (Anthropic)" : "Nastavení e-mailu / SMS") + (zmena.brevo_api_key || zmena.sms_api_key || zmena.anthropic_api_key ? " (změněn API klíč)" : ""));
  return nastaveniNacist();
}

// =====================================================================
// ODESILANI ZPRAV (spravce)
// =====================================================================
// Zaznam v historii zprav: prvni davka ho zalozi, dalsi pricitaji pocet a pripisuji prijemce.
// prijemci = [{ j: jmeno, k: e-mail nebo telefon, ok: odeslano }]
// odeslane = adresy / cisla, kterym zprava v teto davce odesla (pro pripadne doposlani prerusene rozesilky)
async function zalozNeboPripocti(zpravaId: number | null, zaznam: any, odeslano: number, prijemci: any[], odeslane: string[] = []): Promise<number | null> {
  if (zaznam.kontrolni) return null;
  if (zpravaId !== null && !(Number.isInteger(zpravaId) && zpravaId > 0)) throw new Chyba(400, "Neplatná zpráva.");
  if (!zpravaId) {
    const r = await db("zpravy", { method: "POST", body: JSON.stringify({ ...zaznam.data, pocet_odeslano: odeslano, prijemci, odeslane }) });
    return r[0].id;
  }
  const z = (await db(`zpravy?id=eq.${zpravaId}&select=pocet_odeslano,prijemci,odeslane`))[0];
  if (z) {
    const nove = new Set(odeslane);
    // kdo napoprve neprosel a pri doposlani uz ano, z chyb zmizi
    const puvodni = (z.prijemci || []).filter((p: any) => !(p.ok === false && nove.has(p.k)));
    await db(`zpravy?id=eq.${zpravaId}`, {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ pocet_odeslano: z.pocet_odeslano + odeslano, prijemci: puvodni.concat(prijemci), odeslane: (z.odeslane || []).concat(odeslane) }),
    });
  }
  return zpravaId;
}

function textZHtml(html: string): string {
  return String(html || "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n").trim();
}

// Prilohy: prohlizec je nahraje do uloziste (bucket "prilohy", jen spravce) a posle cestu.
// Brevo si soubor stahne pres docasny podepsany odkaz - velke soubory tak nejdou pres tuto funkci.
const PRILOHY_BUCKET = "prilohy";
const PRILOHY_PLATNOST_S = 7 * 86400;
async function prilohyProBrevo(prilohy: any[]): Promise<any[]> {
  const out: any[] = [];
  for (const a of prilohy.slice(0, 10)) {
    const name = String(a.name || "priloha").slice(0, 150);
    if (a.content) { out.push({ name, content: a.content }); continue; } // stary zpusob (base64)
    const path = String(a.path || "");
    if (!/^(email|koncept)\/[A-Za-z0-9._\-]+$/.test(path)) throw new Chyba(400, "Neplatná příloha.");
    const r = await fetch(`${SUPABASE_URL}/storage/v1/object/sign/${PRILOHY_BUCKET}/${path}`, {
      method: "POST",
      headers: { apikey: SECRET_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn: PRILOHY_PLATNOST_S }),
    });
    if (!r.ok) throw new Chyba(400, `Příloha ${name} nebyla nalezena v úložišti.`);
    const j = await r.json();
    out.push({ name, url: `${SUPABASE_URL}/storage/v1${j.signedURL}` });
  }
  return out;
}

// Uklid: prilohy starsi nez 7 dni, ktere uz nic nepouziva. Zustavaji:
//  - prilohy konceptu (dokud je nejaky koncept pouziva)
//  - prilohy odeslanych e-mailu 12 mesicu od posledniho odeslani (historie, poslani znovu)
const PRILOHY_HISTORIE_DNI = 365;
async function uklidPriloh() {
  try {
    const h = { apikey: SECRET_KEY, "Content-Type": "application/json" };
    const hranice = Date.now() - PRILOHY_PLATNOST_S * 1000;
    const pouzite = new Set<string>();
    for (const k of await db("email_koncepty?select=prilohy")) for (const a of (k.prilohy || [])) if (a.path) pouzite.add(a.path);
    const odRoku = new Date(Date.now() - PRILOHY_HISTORIE_DNI * 864e5).toISOString();
    for (const z of await db(`zpravy?kanal=eq.email&created_at=gte.${odRoku}&select=prilohy`))
      for (const a of (z.prilohy || [])) if (a.path) pouzite.add(a.path);
    const stare: string[] = [];
    for (const prefix of ["email", "koncept"]) {
      const r = await fetch(`${SUPABASE_URL}/storage/v1/object/list/${PRILOHY_BUCKET}`, {
        method: "POST", headers: h, body: JSON.stringify({ prefix, limit: 1000, sortBy: { column: "created_at", order: "asc" } }),
      });
      if (!r.ok) continue;
      for (const o of await r.json()) {
        const cesta = `${prefix}/${o.name}`;
        if (o.id && o.created_at && new Date(o.created_at).getTime() < hranice && !pouzite.has(cesta)) stare.push(cesta);
      }
    }
    if (stare.length) await fetch(`${SUPABASE_URL}/storage/v1/object/${PRILOHY_BUCKET}`, { method: "DELETE", headers: h, body: JSON.stringify({ prefixes: stare }) });
  } catch (e) { console.error("uklid priloh:", e); }
}

async function odeslatEmail(body: any, ja: any) {
  if (!body.zprava_id && !body.kontrolni) await uklidPriloh();
  const s = await nactiNastaveni();
  if (!s.brevo_api_key || !s.brevo_from_email) throw new Chyba(400, "Nejprve nastavte Brevo API klíč a odesílací e-mail v Nastavení.");
  const prijemci = (Array.isArray(body.prijemci) ? body.prijemci : [])
    .filter((p: any) => p && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(p.email || "").trim()))
    .slice(0, 50);
  if (!prijemci.length) throw new Chyba(400, "Žádní platní příjemci.");
  const zprava: any = {
    sender: { name: s.brevo_from_name || "Odbory HMMC", email: s.brevo_from_email },
    subject: String(body.predmet || "").slice(0, 300),
    htmlContent: String(body.html || ""),
    // kazdy prijemce dostane vlastni e-mail - ostatni adresy neuvidi
    messageVersions: prijemci.map((p: any) => ({ to: [{ email: String(p.email).trim(), name: String(p.name || "").slice(0, 120) }] })),
  };
  if (Array.isArray(body.prilohy) && body.prilohy.length) zprava.attachment = await prilohyProBrevo(body.prilohy);
  const r = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { accept: "application/json", "api-key": s.brevo_api_key, "content-type": "application/json" },
    body: JSON.stringify(zprava),
  });
  const ok = r.ok ? prijemci.length : 0;
  const detail = r.ok ? "" : (await r.text()).slice(0, 300);
  const zpravaId = await zalozNeboPripocti(Number(body.zprava_id) || null, {
    kontrolni: !!body.kontrolni,
    data: {
      kanal: "email", predmet: zprava.subject, text: String(body.text_nahled || textZHtml(body.html)).slice(0, 20000), skupina: String(body.skupina || "").slice(0, 120), pocet_prijemcu: Number(body.celkem) || prijemci.length, odeslal: ja.username,
      // co a komu se posilalo - pro doposlani prerusene rozesilky
      html: zprava.htmlContent, filtr: String(body.filtr || "").slice(0, 120), vybrani_ids: Array.isArray(body.vybrani_ids) ? body.vybrani_ids.slice(0, 5000) : [],
      prilohy: (Array.isArray(body.prilohy) ? body.prilohy : []).filter((a: any) => a && a.path).map((a: any) => ({ name: String(a.name || "").slice(0, 150), path: String(a.path) })),
    },
  }, ok, (body.vypis || !r.ok) ? prijemci.map((p: any) => ({ j: String(p.name || "").slice(0, 120), k: String(p.email).trim(), ok: r.ok })) : [],
  r.ok ? prijemci.map((p: any) => String(p.email).trim()) : []);
  // jmena se ukladaji jen u rucne vybranych prijemcu (vypis), u skupin jen ti, komu zprava nedosla
  return { odeslano: ok, chyby: prijemci.length - ok, zprava_id: zpravaId, detail };
}

async function odeslatSms(body: any, ja: any) {
  const s = await nactiNastaveni();
  if (!s.sms_api_key) throw new Chyba(400, "Nejprve nastavte SMS API klíč v Nastavení.");
  const text = String(body.text || "").slice(0, 765);
  if (!text) throw new Chyba(400, "Prázdná zpráva.");
  // prijemci: [{ cislo, jmeno }] (starsi klient posilal jen cisla)
  const cisla = (Array.isArray(body.prijemci) ? body.prijemci : []).slice(0, 25)
    .map((c: any) => typeof c === "string" ? { cislo: c, jmeno: "" } : { cislo: String(c?.cislo || ""), jmeno: String(c?.jmeno || "") });
  let ok = 0;
  const zaznamy: any[] = [];
  for (const c of cisla) {
    const cislo = c.cislo.replace(/\s/g, "").replace(/^\+/, "");
    let poslano = false;
    if (/^\d{9,15}$/.test(cislo)) {
      try {
        const url = "https://http-api.smsmanager.cz/Send?apikey=" + encodeURIComponent(s.sms_api_key) +
          "&number=" + encodeURIComponent(cislo) + "&message=" + encodeURIComponent(text) + "&type=utf";
        const t = await (await fetch(url)).text();
        if (t.startsWith("OK")) { ok++; poslano = true; } else console.error("SMS:", t.slice(0, 200));
      } catch (e) { console.error("SMS:", e); }
    }
    zaznamy.push({ j: c.jmeno.slice(0, 120), k: c.cislo, ok: poslano });
  }
  const zpravaId = await zalozNeboPripocti(Number(body.zprava_id) || null, {
    kontrolni: false,
    data: { kanal: "sms", predmet: null, text, skupina: String(body.skupina || "").slice(0, 120), pocet_prijemcu: Number(body.celkem) || cisla.length, odeslal: ja.username },
  }, ok, body.vypis ? zaznamy : zaznamy.filter((z) => !z.ok), zaznamy.filter((z) => z.ok).map((z) => z.k));
  return { odeslano: ok, chyby: cisla.length - ok, zprava_id: zpravaId };
}

// =====================================================================
// CTENI PRIHLASKY Z FOTKY (spravce) - Claude vycte udaje, nic se neuklada;
// formular v aplikaci je predvyplni a clovek je pred pridanim zkontroluje
// =====================================================================
const POLE_PRIHLASKY = ["prijmeni", "jmeno", "email", "mobil", "ulice", "mesto", "psc", "osobni_cislo", "hala", "linka", "smena", "vstup_mesic", "vstup_rok", "typ"];
const SCHEMA_PRIHLASKY = {
  type: "object",
  properties: {
    prijmeni: { type: "string" }, jmeno: { type: "string" }, email: { type: "string" }, mobil: { type: "string" },
    ulice: { type: "string" }, mesto: { type: "string" }, psc: { type: "string" },
    osobni_cislo: { type: "string" }, hala: { type: "string" }, linka: { type: "string" }, smena: { type: "string" },
    vstup_mesic: { type: "string" }, vstup_rok: { type: "string" },
    typ: { type: "string", enum: ["ofiko", "tajny", "nevim"] },
    nejiste: { type: "array", items: { type: "string", enum: POLE_PRIHLASKY } },
    poznamka: { type: "string" },
  },
  required: [...POLE_PRIHLASKY, "nejiste", "poznamka"],
  additionalProperties: false,
};
const POKYNY_PRIHLASKY = `Na obrázku je vyplněná odborová přihláška (#ODBOROVÁ PŘIHLÁŠKA, OS KOVO Hyundai). Fotka může být otočená, zmačkaná nebo šikmo.
Přečti z ní tyto údaje a vrať je přesně podle schématu:
- prijmeni, jmeno: z polí PŘÍJMENÍ a KŘESTNÍ JMÉNO; piš s velkým počátečním písmenem a s diakritikou (Novák, Jiří). Pokud jsou zjevně prohozené (v poli příjmení je běžné křestní jméno), vrať je správně a uveď to v poznámce.
- email: malými písmeny, bez mezer.
- mobil: jen číslice s předvolbou ve tvaru +420 123 456 789 (bez předvolby doplň +420).
- ulice (ULICE / Č.P.), mesto, psc (5 číslic ve tvaru 739 51).
- osobni_cislo: pole ID ČÍSLO, jen číslice (obvykle 8 číslic, začíná 1810 nebo 8000).
- hala: pokud odpovídá jedné z hodnot Stamping, Welding, Paint, Assembly, Quality Control, Quality Assurance, Maintenance, Production Control, Admin, vrať ji přesně v tomto tvaru; jinak vrať, co je napsáno.
- linka: jak je napsáno. smena: A, B, C, Ranní, 12A, 12B, 12C nebo 12D, jinak jak je napsáno.
- vstup_mesic: číslo měsíce 1–12 z pole VSTUP OD / MĚSÍC (i když je napsán slovem), vstup_rok: čtyřmístný rok.
- typ: "tajny", pokud jde o přihlášku TAJNÉHO ČLENA (růžová hlavička s nápisem TAJNÉHO ČLENA), "ofiko" pro běžnou přihlášku (modrá), jinak "nevim".
Nevyplněné nebo nečitelné pole vrať jako prázdný řetězec. Nic si nevymýšlej. Každé pole, které je špatně čitelné nebo si jím nejsi jistý, uveď v "nejiste".
Do "poznamka" krátce česky napiš, co by měl člověk při kontrole ověřit (nebo prázdný řetězec). Datum narození, podpisy a razítka nečti.`;

async function precistPrihlasku(body: any, ja: any) {
  const s = await nactiNastaveni();
  if (!s.anthropic_api_key) throw new Chyba(400, "Nejprve vložte klíč pro čtení přihlášek (Anthropic) v Nastavení.");
  const data = String(body.obrazek || "");
  const typ = String(body.media_type || "image/jpeg");
  if (!/^image\/(jpeg|png|webp)$/.test(typ) || data.length < 100 || data.length > 7_000_000) throw new Chyba(400, "Neplatný obrázek přihlášky.");
  const claude = new Anthropic({ apiKey: s.anthropic_api_key });
  let odpoved: any;
  try {
    odpoved = await (claude.beta.messages as any).create({
      model: "claude-opus-5-5",
      max_tokens: 4000,
      // pri odmitnuti bezpecnostnim filtrem zkusi API automaticky nahradni model
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { format: { type: "json_schema", schema: SCHEMA_PRIHLASKY } },
      messages: [{
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: typ, data } },
          { type: "text", text: POKYNY_PRIHLASKY },
        ],
      }],
    });
  } catch (e) {
    console.error("Claude:", e);
    const st = (e as any)?.status;
    if (st === 401) throw new Chyba(400, "Klíč pro čtení přihlášek (Anthropic) je neplatný. Zkontrolujte ho v Nastavení.");
    if (st === 402 || /credit/i.test(String((e as any)?.message || ""))) throw new Chyba(400, "Na účtu Anthropic došel kredit. Dobijte ho v Claude Console.");
    if (st === 429 || st === 529) throw new Chyba(503, "Služba je teď přetížená, zkuste to za chvíli.");
    throw new Chyba(502, "Přihlášku se nepodařilo přečíst. Zkuste to znovu nebo údaje vyplňte ručně.");
  }
  if (odpoved.stop_reason === "refusal") throw new Chyba(422, "Přihlášku se nepodařilo přečíst. Vyplňte údaje ručně.");
  const text = (odpoved.content || []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
  let udaje: any;
  try { udaje = JSON.parse(text); } catch { throw new Chyba(502, "Odpověď se nepodařilo zpracovat. Zkuste to znovu."); }
  await zapisHistorie(ja.username, "Načtena přihláška z fotky", `${udaje.prijmeni || ""} ${udaje.jmeno || ""}`.trim() || "—", udaje.osobni_cislo || null);
  return { udaje, model: odpoved.model, tokeny: { vstup: odpoved.usage?.input_tokens || 0, vystup: odpoved.usage?.output_tokens || 0 } };
}

// =====================================================================
Deno.serve(async (req: Request) => {
  const cors = corsHlavicky(req);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const res = await zpracuj(req);
  for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
  return res;
});

async function zpracuj(req: Request): Promise<Response> {
  if (req.method !== "POST") return odpoved({ chyba: "Pouze POST." }, 405);
  try {
    const body = await req.json().catch(() => ({}));
    const akce = String(body.akce || "");
    if (akce === "aktivace") return odpoved(await aktivace(body));

    const ja = await overSpravce(req);
    switch (akce) {
      case "uzivatele-seznam": return odpoved(await uzivateleSeznam());
      case "uzivatele-pridat": return odpoved(await uzivatelePridat(body, ja));
      case "uzivatele-novy-kod": return odpoved(await uzivateleNovyKod(body, ja));
      case "uzivatele-role": return odpoved(await uzivateleRole(body, ja));
      case "uzivatele-stav": return odpoved(await uzivateleStav(body, ja));
      case "uzivatele-smazat": return odpoved(await uzivateleSmazat(body, ja));
      case "nastaveni-nacist": return odpoved(await nastaveniNacist());
      case "nastaveni-ulozit": return odpoved(await nastaveniUlozit(body, ja));
      case "odeslat-email": return odpoved(await odeslatEmail(body, ja));
      case "odeslat-sms": return odpoved(await odeslatSms(body, ja));
      case "precist-prihlasku": return odpoved(await precistPrihlasku(body, ja));
      default: return odpoved({ chyba: "Neznámá akce." }, 400);
    }
  } catch (e) {
    if (e instanceof Chyba) return odpoved({ chyba: e.message }, e.status);
    console.error(e);
    return odpoved({ chyba: "Chyba serveru. Zkuste to znovu." }, 500);
  }
}
