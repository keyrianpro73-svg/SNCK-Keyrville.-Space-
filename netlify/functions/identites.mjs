// Keyrville Identités côté serveur : registre des cartes, espace habitant, vérification QR, administration, API pour les autres applications.
//  Public    GET  /api/identites?verify=<réf QR>        vérification d'authenticité (nom, photo, dates, statut)
//            GET  /api/identites?photo=<réf QR>         photo du titulaire (utilisée par la carte et la page de vérification)
//            POST /api/identites {action:"resident", code}   consultation de sa carte avec le code personnel
//  Admin     POST /api/identites {action:"login"|"logout"|"me"|"password"|"list"|"create"|"update"|"renew"|"invalidate"|"duplicate"|"delete"
//                                  |"apps"|"app_create"|"app_toggle"|"api_logs"|"api_test"}      (cookie idt_auth, comptes KSSW / TYSE)
//  Apps      POST /api/identites/verify {personalCode}  + clé (en-tête X-API-Key ou Authorization: Bearer)  -> identité autorisée
import { json, wrap, readJson, str, DATE_RE, today, makeStaff, parseJpeg, jpegResponse, throttle, update, Err, newId } from "./_lib/hub.mjs";
import { idStore, photoStore, getCards, effStatus, randomAlnum, getApps, newKey, ensureBuiltinApps, findAppByKey, consult } from "./_lib/idlookup.mjs";

const staff = makeStaff({
  store: "identites", cookie: "idt_auth",
  users: {
    KSSW: { name: "Keyrianus Snow", role: "Maire de Keyrville", initials: "KS", env: ["IDENTITES_KSSW_PASSWORD", "KEYRVILLE_KSSW_PASSWORD"] },
    TYSE: { name: "Thierry Soufflé", role: "Maire adjoint de Keyrville", initials: "TS", env: ["IDENTITES_TYSE_PASSWORD", "KEYRVILLE_TYSE_PASSWORD"] },
  },
});

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key" };
const addYears = (iso, y) => { const d = new Date(iso + "T12:00:00Z"); d.setUTCFullYear(d.getUTCFullYear() + y); return d.toISOString().slice(0, 10); };
const adminView = (c) => ({ id: c.id, idNumber: c.idNumber, personalCode: c.personalCode, qrRef: c.qrRef, lastName: c.lastName, firstName: c.firstName, dob: c.dob, issuedAt: c.issuedAt, expiresAt: c.expiresAt, status: effStatus(c), photoUrl: `/api/identites?photo=${c.qrRef}` });
const residentView = adminView; // l'habitant voit exactement ce qui figure sur sa carte
const publicView = (c) => ({ idNumber: c.idNumber, lastName: c.lastName, firstName: c.firstName, issuedAt: c.issuedAt, expiresAt: c.expiresAt, status: effStatus(c), photoUrl: `/api/identites?photo=${c.qrRef}` });
const appView = (a) => ({ id: a.id, name: a.name, builtin: !!a.builtin, active: a.active, keyHint: a.keyHint || null, scopes: a.scopes || {}, createdAt: a.createdAt });
const nameOk = (v) => /^[\p{L}\p{N}][\p{L}\p{M}\p{N}' ._-]{0,59}$/u.test(v);

function checkIdentity(b) {
  const lastName = str(b.lastName, 60).toUpperCase(), firstName = str(b.firstName, 60), dob = str(b.dob, 10);
  if (!nameOk(lastName) || !nameOk(firstName)) throw new Err("Nom et prénom invalides.");
  if (!DATE_RE.test(dob) || dob > today() || dob < "1900-01-01") throw new Err("Date de naissance invalide.");
  return { lastName, firstName, dob };
}
const uniqueIds = (cards) => {
  let idNumber, personalCode, qrRef;
  do { idNumber = `KV-${new Date().getUTCFullYear()}-${100000 + Math.floor(Math.random() * 899999)}`; } while (cards.some((c) => c.idNumber === idNumber));
  do { personalCode = randomAlnum(10); } while (cards.some((c) => c.personalCode === personalCode));
  do { qrRef = "KRV-REF-" + randomAlnum(10); } while (cards.some((c) => c.qrRef === qrRef));
  return { idNumber, personalCode, qrRef };
};
const cardById = (cards, id) => { const c = cards.find((x) => x.id === id); if (!c) throw new Err("Dossier introuvable.", 404); return c; };

/* ---------- API pour les autres applications ---------- */
async function apiVerify(req) {
  if (req.method !== "POST") return json({ found: false, status: 405, error: "Méthode non autorisée (POST attendu)." }, 405);
  const th = await throttle(req, "idt-api", 30);
  if (th.blocked) return json({ found: false, status: 429, error: "Trop de requêtes. Réessaie plus tard." }, 429);
  const b = await readJson(req);
  const h = req.headers.get("authorization") || "", key = str(req.headers.get("x-api-key") || h.replace(/^Bearer\s+/i, "") || b.apiKey, 80);
  const app = await findAppByKey(key);
  if (!app || !app.active) { await th.fail(); return json({ found: false, status: 403, error: "Clé API absente, invalide ou révoquée." }, 403); }
  const r = await consult(app, b.personalCode);
  if (r.http === 404) await th.fail();
  return json(r.body, r.http);
}

async function adminAction(req, a, b) {
  if (a === "login") {
    const { user, cookie } = await staff.login(req, b.id, b.password);
    return json({ user }, 200, { "Set-Cookie": cookie });
  }
  if (a === "logout") return json({ ok: true }, 200, { "Set-Cookie": staff.logoutCookie() });
  if (a === "me") return json({ user: await staff.me(req) });
  const me = await staff.need(req);

  if (a === "password") { const cookie = await staff.changePassword(req, me, b.old, b.next); return json({ ok: true, message: "Mot de passe modifié." }, 200, { "Set-Cookie": cookie }); }
  if (a === "list") return json({ cards: (await getCards()).map(adminView) });

  if (a === "create") {
    const f = checkIdentity(b), photo = parseJpeg(b.photo);
    const id = newId("card");
    await photoStore().set(id, photo);
    let card;
    await update(idStore(), "cards", () => [], (cards) => {
      const t = today();
      card = { id, ...uniqueIds(cards), ...f, issuedAt: t, expiresAt: addYears(t, 5), status: "Valide", createdBy: me.id, createdAt: Date.now() };
      cards.unshift(card);
    });
    return json({ card: adminView(card), message: `Carte créée. Code personnel : ${card.personalCode}` });
  }
  if (a === "update") {
    const f = checkIdentity(b); let card;
    await update(idStore(), "cards", () => [], (cards) => { card = cardById(cards, b.id); Object.assign(card, f, { updatedBy: me.id, updatedAt: Date.now() }); });
    return json({ card: adminView(card), message: "Dossier mis à jour." });
  }
  if (a === "renew") {
    let card;
    await update(idStore(), "cards", () => [], (cards) => {
      card = cardById(cards, b.id);
      if (card.status === "Invalide") throw new Err("Une carte invalide ne peut pas être renouvelée : créez un duplicata.", 409);
      const t = today(); card.issuedAt = t; card.expiresAt = addYears(t, 5); card.status = "Valide"; card.updatedBy = me.id; card.updatedAt = Date.now();
    });
    return json({ card: adminView(card), message: `Carte renouvelée jusqu'au ${card.expiresAt.split("-").reverse().join("/")}.` });
  }
  if (a === "invalidate") {
    let card;
    await update(idStore(), "cards", () => [], (cards) => { card = cardById(cards, b.id); card.status = "Invalide"; card.updatedBy = me.id; card.updatedAt = Date.now(); });
    return json({ card: adminView(card), message: `Carte ${card.idNumber} déclarée invalide.` });
  }
  if (a === "duplicate") {
    const dupId = newId("card"); let dup, oldId;
    await update(idStore(), "cards", () => [], (cards) => {
      const old = cardById(cards, b.id); oldId = old.id;
      if (old.status === "Invalide") throw new Err("Cette carte est déjà invalide : un duplicata existe sans doute déjà.", 409);
      old.status = "Invalide"; old.updatedBy = me.id; old.updatedAt = Date.now();
      const ids = uniqueIds(cards), t = today();
      dup = { id: dupId, ...ids, idNumber: b.keepId === false ? ids.idNumber : old.idNumber, lastName: old.lastName, firstName: old.firstName, dob: old.dob, issuedAt: t, expiresAt: addYears(t, 5), status: "Valide", createdBy: me.id, createdAt: Date.now(), duplicateOf: old.id };
      cards.unshift(dup);
    });
    const ph = await photoStore().get(oldId, { type: "text" });
    if (ph) await photoStore().set(dup.id, ph);
    return json({ card: adminView(dup), message: `Duplicata créé. Nouveau code : ${dup.personalCode}` });
  }
  if (a === "delete") {
    let gone;
    await update(idStore(), "cards", () => [], (cards) => { const i = cards.findIndex((x) => x.id === b.id); if (i < 0) throw new Err("Dossier introuvable.", 404); [gone] = cards.splice(i, 1); });
    await photoStore().delete(gone.id).catch(() => {});
    console.log("identites: dossier supprimé par", me.id, gone.idNumber);
    return json({ ok: true, message: "Dossier supprimé." });
  }

  /* --- Connexion API --- */
  if (a === "apps") return json({ apps: (await ensureBuiltinApps()).map(appView) });
  if (a === "app_create") {
    const name = str(b.name, 60); if (name.length < 2) throw new Err("Nom d'application requis.");
    let key, keyHash, keyHint;
    const existantes = await ensureBuiltinApps();
    do { ({ key, keyHash, keyHint } = newKey()); } while (existantes.some((x) => x.keyHash === keyHash));
    const app = { id: "app-" + randomAlnum(6).toLowerCase(), name, keyHash, keyHint, active: true, scopes: { dob: b.dob === true, photo: b.photo === true }, createdAt: Date.now(), createdBy: me.id };
    await update(idStore(), "apps", () => [], (arr) => { arr.push(app); });
    return json({ app: appView(app), key, message: `Clé API générée pour « ${name} ». Copiez-la maintenant : elle ne sera plus affichée.` });
  }
  if (a === "app_toggle") {
    let app;
    await update(idStore(), "apps", () => [], (arr) => { app = arr.find((x) => x.id === b.id); if (!app) throw new Err("Application introuvable.", 404); app.active = !app.active; });
    return json({ app: appView(app), message: `Accès API de « ${app.name} » ${app.active ? "réactivé" : "révoqué"}.` });
  }
  if (a === "api_logs") return json({ logs: ((await idStore().get("apilogs", { type: "json" })) || []).slice(0, 50) });
  if (a === "api_test") {
    const app = (await ensureBuiltinApps()).find((x) => x.id === b.appId);
    if (!app) throw new Err("Choisissez une application.", 404);
    if (!app.active) return json({ http: 403, body: { found: false, status: 403, error: "Clé API absente, invalide ou révoquée." } });
    const r = await consult(app, b.code);
    return json({ http: r.http, body: r.body.identity && r.body.identity.photo ? { ...r.body, identity: { ...r.body.identity, photo: "(image JPEG omise de l'aperçu)" } } : r.body });
  }
  throw new Err("Action inconnue.", 400);
}

const handler = wrap("identites", async (req) => {
  const url = new URL(req.url);
  if (/\/verify\/?$/.test(url.pathname)) return apiVerify(req);

  const ref = url.searchParams.get("verify"), photoRef = url.searchParams.get("photo");
  if (ref !== null || photoRef !== null) {
    const th = await throttle(req, "idt-public", 40);
    if (th.blocked) throw new Err("Trop de recherches. Réessaie dans 15 minutes.", 429);
    const wanted = String(ref !== null ? ref : photoRef).trim().toUpperCase();
    const card = /^KRV-REF-[A-Z0-9]{10}$/.test(wanted) ? (await getCards()).find((c) => c.qrRef === wanted) : null;
    if (!card) { await th.fail(); throw new Err("Référence introuvable.", 404); }
    if (ref !== null) return json(publicView(card));
    const b64 = await photoStore().get(card.id, { type: "text" });
    if (!b64) throw new Err("Aucune photo.", 404);
    return jpegResponse(b64, "public, max-age=300");
  }

  const b = await readJson(req);
  const a = b.action || url.searchParams.get("action");
  if (a === "resident") {
    const th = await throttle(req, "idt-resident", 8);
    if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
    const code = str(b.code, 10).toUpperCase();
    const card = /^[A-Z0-9]{10}$/.test(code) ? (await getCards()).find((c) => c.personalCode === code) : null;
    if (!card) { await th.fail(); throw new Err("Aucune carte d'identité trouvée pour ce code personnel.", 404); }
    await th.reset();
    return json({ card: residentView(card) });
  }
  return adminAction(req, a, b);
});

export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const r = await handler(req);
  if (/\/verify\/?$/.test(new URL(req.url).pathname)) for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
};
export const config = { path: ["/api/identites", "/api/identites/*"] };
