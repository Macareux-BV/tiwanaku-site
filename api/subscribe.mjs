/**
 * POST /api/subscribe   { email, name, website }
 *
 * Zet een aanmelding door naar de nieuwsbriefdienst. De API-sleutel blijft
 * server-side; de browser ziet hem nooit.
 *
 * Omgevingsvariabelen (Vercel > Settings > Environment Variables):
 *   NEWSLETTER_API_KEY      sleutel van de dienst
 *   NEWSLETTER_LIST_ID      id van de lijst
 *   NEWSLETTER_DOUBLE_OPTIN "true" als de lijst dubbele opt-in gebruikt
 *   NEWSLETTER_NAME_FIELD   key van het naamveld in Laposta (standaard: firstname)
 *
 * Van dienst wisselen? Dan verander je alleen addSubscriber() hieronder.
 *
 * Let op de extensie .mjs — Vercel leest een .js-bestand als CommonJS
 * tenzij er een package.json met "type": "module" naast staat. Deze code is
 * een ES-module, dus .mjs. De URL blijft /api/subscribe.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

// Simpele geheugenrem tegen herhaald posten vanaf hetzelfde adres.
// Overleeft geen koude start — bewust, want het is een rem, geen slot.
const recent = new Map();
const WINDOW_MS = 60_000;
const MAX_PER_WINDOW = 5;

function rateLimited(ip) {
  const now = Date.now();
  const hits = (recent.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  hits.push(now);
  recent.set(ip, hits);
  if (recent.size > 5000) recent.clear();
  return hits.length > MAX_PER_WINDOW;
}

/**
 * De enige plek die per dienst verschilt. Nu ingericht voor Laposta.
 *
 * Laposta v2: POST https://api.laposta.nl/v2/member
 * Authenticatie is HTTP Basic met de API-sleutel als gebruikersnaam en een
 * leeg wachtwoord.
 *
 * Dubbele opt-in zet je aan bij de lijst zelf in Laposta, niet hier. Staat
 * die aan, dan stuurt Laposta de bevestigingsmail; wij geven dat door aan
 * de pagina zodat die het juiste bericht toont.
 */
async function addSubscriber(email, name, ip) {
  const key = (process.env.NEWSLETTER_API_KEY || "").trim();
  const list = (process.env.NEWSLETTER_LIST_ID || "").trim();
  if (!key || !list) {
    // Benoem welke ontbreekt, zodat de log meteen het antwoord geeft.
    const missing = [!key && "NEWSLETTER_API_KEY", !list && "NEWSLETTER_LIST_ID"]
      .filter(Boolean)
      .join(" + ");
    // Alleen namen loggen, nooit waarden. Systeemvariabelen van het
    // platform filteren we weg, zodat alleen jouw eigen variabelen resteren.
    const systeem = /^(VERCEL|AWS|LAMBDA|NODE|PATH|HOME|_|TZ|LANG|PWD|SHLVL|NOW_)/;
    const eigen = Object.keys(process.env)
      .filter((k) => !systeem.test(k))
      .sort()
      .join(", ") || "geen enkele";
    console.error(`ontbreekt: ${missing}`);
    console.error(`eigen variabelen die de functie ziet: ${eigen}`);
    return { ok: false, status: 500, reason: "not-configured" };
  }

  const doubleOptIn = process.env.NEWSLETTER_DOUBLE_OPTIN === "true";
  const veld = (process.env.NEWSLETTER_NAME_FIELD || "firstname").trim();

  async function post(metNaam) {
    const body = new URLSearchParams();
    body.set("list_id", list);
    body.set("email", email);
    if (ip && ip !== "onbekend") body.set("ip", ip);
    if (metNaam && name) body.set(`custom_fields[${veld}]`, name);

    const res = await fetch("https://api.laposta.nl/v2/member", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: "Basic " + Buffer.from(`${key}:`).toString("base64"),
      },
      body,
    });
    return { res, text: res.ok ? "" : await res.text() };
  }

  let { res, text } = await post(true);

  // Bestaat het custom field 'naam' niet in de lijst, dan weigert Laposta
  // het hele verzoek. Liever het adres zonder naam dan geen aanmelding.
  if (!res.ok && res.status === 400 && /custom_field/i.test(text) && name) {
    console.error("Laposta weigert het veld 'naam' — opnieuw zonder naam.");
    ({ res, text } = await post(false));
  }

  if (res.ok) return { ok: true, pending: doubleOptIn };

  // Laposta stuurt uitleg mee. Loggen, zodat de oorzaak zichtbaar is.
  console.error(`Laposta ${res.status}: ${text.slice(0, 400)}`);

  // Al aangemeld is geen fout voor de bezoeker.
  if (/bestaat al|already exists|duplicate|unique/i.test(text)) {
    return { ok: true, pending: false };
  }
  return { ok: false, status: 502, reason: `provider-${res.status}` };
}


export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const ip =
    (req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "onbekend";
  if (rateLimited(ip)) {
    return res.status(429).json({ error: "Too many requests" });
  }

  const { email, name, website } = req.body ?? {};

  // Honeypot: alleen bots vullen dit veld in. Doe alsof het gelukt is.
  if (website) return res.status(200).json({ ok: true, pending: false });

  if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: "Invalid email" });
  }

  const cleanName =
    typeof name === "string" ? name.trim().slice(0, 80) : "";

  const result = await addSubscriber(
    email.trim().toLowerCase(),
    cleanName,
    ip
  );

  if (result.ok) {
    return res.status(200).json({ ok: true, pending: Boolean(result.pending) });
  }

  console.error("subscribe failed:", result.reason);
  return res
    .status(result.status)
    .json({ error: "Could not subscribe", code: result.reason });
}
