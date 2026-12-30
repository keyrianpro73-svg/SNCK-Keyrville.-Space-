// Registre Keyrville Identités partagé : utilisé par /api/identites et, côté serveur, par Keyrflics.
import crypto from "node:crypto";
import { newApiKey } from "./core.mjs";
import { S, update, today, sha256 } from "./hub.mjs";

export const idStore = () => S("identites");
export const photoStore = () => S("identites_photos");
export const getCards = async () => (await idStore().get("cards", { type: "json" })) || [];
export const effStatus = (c) => (c.status === "Valide" && c.expiresAt < today() ? "Expirée" : c.status);
export const BUILTIN_KEYRFLICS = "app-keyrflics";

const ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const randomAlnum = (n) => Array.from({ length: n }, () => ALPHA[crypto.randomInt(ALPHA.length)]).join("");
export const maskCode = (c) => { const s = String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 10); return s ? s.slice(0, 2) + "*".repeat(Math.max(0, s.length - 2)) : "—"; };

/* Applications autorisées : la clé n'est jamais conservée, seulement son empreinte SHA-256 (format SKKV + 4 chiffres). */
export const getApps = async () => (await idStore().get("apps", { type: "json" })) || [];
export function newKey() { const key = newApiKey(); return { key, keyHash: sha256(key), keyHint: "SKKV•••" + key.slice(-1) }; }
export async function ensureBuiltinApps() {
  const apps = await getApps();
  if (apps.some((a) => a.id === BUILTIN_KEYRFLICS)) return apps;
  await update(idStore(), "apps", () => [], (arr) => {
    if (!arr.some((a) => a.id === BUILTIN_KEYRFLICS)) arr.push({ id: BUILTIN_KEYRFLICS, name: "Keyrflics", builtin: true, active: true, scopes: { dob: true, photo: true }, createdAt: Date.now() });
  });
  return getApps();
}
export async function findAppByKey(key) {
  if (!key) return null;
  const h = sha256(String(key).toUpperCase()), apps = await getApps();
  return apps.find((a) => a.keyHash && a.keyHash === h) || null;
}

/* Journal des consultations (300 dernières). Le code est masqué : le journal ne doit pas devenir une liste de codes personnels. */
export async function logConsult({ appId, app, code, result }) {
  try { await update(idStore(), "apilogs", () => [], (arr) => { arr.unshift({ t: Date.now(), appId, app, code: maskCode(code), result }); if (arr.length > 300) arr.length = 300; }); }
  catch (e) { console.error("apilog", e); }
}

/* Données renvoyées : toujours le minimum ; date de naissance et photo seulement si l'application y est autorisée. */
export async function buildIdentity(card, scopes = {}) {
  const id = { idNumber: card.idNumber, lastName: card.lastName, firstName: card.firstName, issuedAt: card.issuedAt, expiresAt: card.expiresAt, status: effStatus(card) };
  if (scopes.dob) id.dob = card.dob;
  if (scopes.photo) { const b = await photoStore().get(card.id, { type: "text" }); if (b) id.photo = "data:image/jpeg;base64," + b; }
  return id;
}

/* Consultation par code personnel pour une application déjà authentifiée. Renvoie {http, body}. */
export async function consult(app, rawCode) {
  const code = String(rawCode || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{1,10}$/.test(code)) return { http: 400, body: { found: false, status: 400, error: "Code personnel invalide (10 caractères maximum, lettres et chiffres)." } };
  const card = (await getCards()).find((c) => c.personalCode === code);
  if (!card) { await logConsult({ appId: app.id, app: app.name, code, result: "404 Not Found" }); return { http: 404, body: { found: false, status: 404, error: "Code personnel introuvable." } }; }
  const identity = await buildIdentity(card, app.scopes || {});
  await logConsult({ appId: app.id, app: app.name, code, result: `200 OK — ${identity.status}` });
  return { http: 200, body: { found: true, status: 200, application: app.name, identity } };
}

/* Appel interne (Keyrflics) : sans clé, mais soumis aux mêmes règles : application enregistrée, active, révocable, consultations journalisées. */
export async function consultInternal(rawCode) {
  const app = (await ensureBuiltinApps()).find((a) => a.id === BUILTIN_KEYRFLICS);
  if (!app || !app.active) return { http: 403, body: { found: false, status: 403, error: "L'accès de Keyrflics à Keyrville Identités est révoqué." } };
  return consult(app, rawCode);
}
