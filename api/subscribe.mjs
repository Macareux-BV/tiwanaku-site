/**
 * POST /api/subscribe   { email, name, website }
 *
 * Zet een aanmelding door naar Laposta. De API-sleutel blijft server-side;
 * de browser ziet hem nooit.
 *
 * Omgevingsvariabelen (Vercel > project > Settings > Environment Variables,
 * voor Production, Preview en Development):
 *
 *   NEWSLETTER_API_KEY       sleutel van Laposta                  verplicht
 *   NEWSLETTER_LIST_ID       id van de lijst                      verplicht
 *   NEWSLETTER_NAME_FIELD    key van het naamveld (standaard: firstname)
 *   NEWSLETTER_DOUBLE_OPTIN  "true" als de lijst dubbele opt-in gebruikt
 *
 * Dubbele opt-in staat bij Laposta standaard uit en vereist een betaald
 * account. Zonder dubbele opt-in wordt de relatie direct actief; stuur dan
 * een welkomstmail via een Laposta-automation met startmoment "Inschrijven"
 * en herkomst "overal" — anders wordt een aanmelding via de API overgeslagen.
 *
 * Van dienst wisselen? Dan verander je alleen addSubscriber() hieronder.
 *
 * Let op de extensie .mjs — Vercel leest een .js-bestand als CommonJS tenzij
 * er een package.json met "type": "module" naast staat. Dit is een
 * ES-module. De URL blijft /api/subscribe.
 */

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_NAME_LENGTH = 80;

// Geheugenrem tegen herhaald posten vanaf hetzelfde adres. Overleeft geen
// koude start — bewust, want het is een rem, geen slot.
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
 * De enige plek die per dienst verschilt. Nu ingericht voor Laposta v2:
 * POST https://api.laposta.nl/v2/member, met HTTP Basic-authenticatie waarbij
 * de API-sleutel de gebruikersnaam is en het wachtwoord leeg blijft.
 */
async function addSubscriber(email, name, ip) {
  const key = (process.env.NEWSLETTER_API_KEY || "").trim();
  const list = (process.env.NEWSLETTER_LIST_ID || "").trim();

  if (!key || !list) {
    const missing = [!key && "NEWSLETTER_API_KEY", !list && "NEWSLETTER_LIST_ID"]
      .filter(Boolean)
      .join(" + ");
    console.error(`ontbrekende omgevingsvariabele: ${missing}`);
    return { ok: false, status: 500, reason: "not-configured" };
  }

  const doubleOptIn = process.env.NEWSLETTER_DOUBLE_OPTIN === "true";
  const nameField = (process.env.NEWSLETTER_NAME_FIELD || "firstname").trim();

  async function post(withName) {
    const body = new URLSearchParams();
    body.set("list_id", list);
    body.set("email", email);
    if (ip) body.set("ip", ip);
    if (withName && name) body.set(`custom_fields[${nameField}]`, name);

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

  // Kent de lijst het naamveld niet, dan weigert Laposta het hele verzoek.
  // Liever een adres zonder naam dan een verloren aanmelding.
  if (!res.ok && res.status === 400 && /custom_field/i.test(text) && name) {
    console.error(`Laposta kent het veld '${nameField}' niet — opnieuw zonder naam.`);
    ({ res, text } = await post(false));
  }

  if (res.ok) return { ok: true, pending: doubleOptIn };

  // Al aangemeld is voor de bezoeker geen fout.
  if (/bestaat al|already exists|duplicate|unique/i.test(text)) {
    return { ok: true, pending: false };
  }

  // Laposta stuurt uitleg mee; die is nodig om een fout te kunnen vinden.
  console.error(`Laposta ${res.status}: ${text.slice(0, 400)}`);
  return { ok: false, status: 502, reason: `provider-${res.status}` };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  if (ip && rateLimited(ip)) {
    return res.status(429).json({ error: "Too many requests" });
  }

  const { email, name, website } = req.body ?? {};

  // Honeypot: alleen bots vullen dit veld in. Doe alsof het gelukt is.
  if (website) return res.status(200).json({ ok: true, pending: false });

  if (typeof email !== "string" || !EMAIL_RE.test(email.trim())) {
    return res.status(400).json({ error: "Invalid email" });
  }

  const cleanName =
    typeof name === "string" ? name.trim().slice(0, MAX_NAME_LENGTH) : "";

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
