// Noyau commun : stockage central (Netlify Blobs), session signée, comptes, droits, anti-force-brute.
import { CONFIG } from "./config.mjs";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { getStore } from "@netlify/blobs";

const pbkdf2 = promisify(crypto.pbkdf2);
export const S = (name = "space") => getStore({ name, consistency: "strong" });
export const json = (b, status = 200, headers = {}) =>
  new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const SESSION_ID = "_session_"; // identifiant réservé : « utilise ma session connectée »

// ---- Rôles (mêmes clés que Sirius) ----
export const ROLES = {
  horairiste: "Gère les sillons", adc: "Conduit les trains", gpsk: "Gestion du parc SNCK",
  rr: "Responsable réseau : gère la journée travaux",
  gestion: "Gère le portail : annonces, description et code de synchronisation",
  admin: "Gère les comptes et possède tous les droits",
};
export const ROLE_KEYS = Object.keys(ROLES);
export const normRoles = (r) => { const x = [...new Set((Array.isArray(r) ? r : []).filter((k) => ROLE_KEYS.includes(k)))]; return x.includes("admin") ? ROLE_KEYS.slice() : x; };
export const rolesDe = (acc) => (!acc ? [] : acc.admin === true ? ROLE_KEYS.slice() : normRoles(acc.roles));

// ---- Comptes : sel + hash PBKDF2 (jamais de mot de passe stocké ni renvoyé) ----
export const hexKey = (s) => Buffer.from(String(s).trim().toLowerCase()).toString("hex");
export const hashPwd = async (pwd, salt) => (await pbkdf2(String(pwd), salt, 150000, 32, "sha256")).toString("hex");
export const getAccounts = async () => (await S().get("accounts", { type: "json" })) || {};
export const putAccounts = (a) => S().setJSON("accounts", a);
export async function newAccount(name, pwd, { admin = false, roles = [], principal = false } = {}) {
  const salt = crypto.randomBytes(16).toString("hex");
  const r = admin ? ROLE_KEYS.slice() : normRoles(roles);
  return { id: name, salt, hash: await hashPwd(pwd, salt), admin: r.includes("admin"), roles: r, active: true, createdAt: Date.now(), lastLogin: null, principal };
}
export const vueCompte = (a) => { const roles = rolesDe(a); return { id: a.id, admin: roles.includes("admin"), roles, active: a.active !== false, createdAt: a.createdAt || null, lastLogin: a.lastLogin || null, principal: a.principal === true, mustChange: a.mustChange === true }; };
export const NOM_VALIDE = /^[\p{L}\p{N}_.\- ]{2,32}$/u;

// ---- Session : cookie signé HMAC (HttpOnly, Secure, SameSite=Strict) ----
const secret = () => CONFIG.AUTH_SECRET || "";
export const configOk = () => secret().length >= 32;
export function sign(payload, ttl = 8 * 3600) {
  const p = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttl })).toString("base64url");
  return p + "." + crypto.createHmac("sha256", secret()).update(p).digest("base64url");
}
function verify(token) {
  if (!token || !secret()) return null;
  const [p, s] = token.split(".");
  if (!p || !s) return null;
  const e = crypto.createHmac("sha256", secret()).update(p).digest("base64url");
  if (s.length !== e.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(e))) return null;
  try { const d = JSON.parse(Buffer.from(p, "base64url").toString()); return d.exp > Date.now() / 1000 ? d : null; } catch { return null; }
}
export const cookie = (value, maxAge) => `snck_auth=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
export const sessionCookie = (name) => cookie(sign({ u: name }), 8 * 3600);
export const clearCookie = () => cookie("", 0);

// Utilisateur courant, relu dans la base à CHAQUE requête (compte désactivé/supprimé = accès coupé aussitôt).
export async function currentUser(req) {
  const m = (req.headers.get("cookie") || "").match(/(?:^|;\s*)snck_auth=([^;]+)/);
  const s = m ? verify(m[1]) : null;
  if (!s) return null;
  const acc = (await getAccounts())[hexKey(s.u)];
  if (!acc || acc.active === false) return null;
  const roles = rolesDe(acc);
  return { name: acc.id, admin: roles.includes("admin"), roles, mustChange: acc.mustChange === true, acc };
}
export const can = (u, role) => !!u && (u.admin || u.roles.includes(role));
export const viewUser = (u) => ({ name: u.name, admin: u.admin, roles: u.roles, mustChange: u.mustChange });

// ---- Données du portail : code de synchro, description, annonces ----
export const DESCRIPTION_DEFAUT = "SNCK & Keyrville Space est le portail central des services de la SNCK et de Keyrville : annonces, accès aux applications, comptes et synchronisation des données.";
export const normSync = (v) => { const m = /^\s*SKKV\s*[•-]\s*(\d{4})\s*$/i.exec(String(v || "")); return m ? `SKKV • ${m[1]}` : null; };
export const newSyncCode = () => `SKKV • ${String(crypto.randomInt(10000)).padStart(4, "0")}`;
export const newApiKey = () => `SKKV${String(crypto.randomInt(10000)).padStart(4, "0")}`;
export const getPortal = async () => { const p = (await S().get("portal", { type: "json" })) || {}; return { syncCode: normSync(p.syncCode), syncAt: p.syncAt || null, description: p.description || DESCRIPTION_DEFAUT, announcements: Array.isArray(p.announcements) ? p.announcements : [] }; };
export const putPortal = (p) => S().setJSON("portal", p);

export const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

// Accès aux données Sirius/Connect : session connectée (id réservé) OU code de synchronisation valide.
export async function authorizeData(req, id) {
  if (id === SESSION_ID) return (await currentUser(req)) ? { ok: true } : { ok: false, status: 401, error: "Connexion requise." };
  const p = await getPortal();
  const th = await throttle(req, "sync", 10);
  if (th.blocked) return { ok: false, status: 429, error: "Trop de tentatives. Réessaie dans 15 minutes." };
  const code = normSync(id);
  if (!code || !p.syncCode || !safeEq(code, p.syncCode)) { if (code) await th.fail(); return { ok: false, status: 404, error: "Code de synchronisation invalide." }; }
  return { ok: true };
}

// Anti-force-brute : N échecs par adresse IP et par fenêtre.
export async function throttle(req, key, max = 8, windowMs = 15 * 60 * 1000) {
  const ip = req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "?").split(",")[0].trim();
  const k = `${key}:${ip}`.replace(/[^\w:.-]/g, "_"), st = S("throttle");
  let r = (await st.get(k, { type: "json" })) || { n: 0, t: Date.now() };
  if (Date.now() - r.t > windowMs) r = { n: 0, t: Date.now() };
  return { blocked: r.n >= max, fail: async () => { r.n++; await st.setJSON(k, r); }, reset: async () => { if (r.n) await st.delete(k); } };
}

// Journal d'activité de Sirius (même format : tableau dans la base centrale).
export async function journal(by, type, detail, target) {
  try {
    const doc = (await S().get("central", { type: "json" })) || {};
    const e = { t: Date.now(), by, type, detail }; if (target) e.target = target;
    doc.activity = [e, ...(Array.isArray(doc.activity) ? doc.activity : [])].slice(0, 500);
    await S().setJSON("central", doc);
  } catch { /* le journal ne doit jamais bloquer l'action */ }
}
export const notConfigured = () => json({ error: "Serveur non configuré : variable AUTH_SECRET (32 caractères minimum) manquante." }, 503);
