// Keyrposte : suivi de colis. Un seul compte administrateur, aucune création de compte possible.
//  GET  /api/keyrposte?track=<N° de suivi>   PUBLIC : état d'un colis en circulation (sans code secret, téléphone ni e-mail)
//  GET  /api/keyrposte?action=me             {me} : compte connecté (ou null)
//  POST /api/keyrposte {action:"login"|"logout"}                                 connexion (cookie)
//  GET  /api/keyrposte?key=<clé API>          {active, history} complets (compte connecté ou clé API)
//  POST /api/keyrposte {action:"create"|"save"|"archive", ...}                   gestion des colis (compte, ou clé si API_KEY_WRITE)
import { CONFIG } from "./_lib/config.mjs";
import { notifier } from "./_lib/notif.mjs";
import { json, S, throttle, safeEq, configOk, notConfigured } from "./_lib/core.mjs";
import { update, Err, signTok, readTok, getCookie, setCookie } from "./_lib/kr.mjs";

// Compte administrateur unique (configuration KEYRPOSTE_ADMIN_USER / KEYRPOSTE_ADMIN_PASSWORD).
const ADMIN_USER = CONFIG.KEYRPOSTE_ADMIN_USER;
const ADMIN_PASSWORD = CONFIG.KEYRPOSTE_ADMIN_PASSWORD;
// Accès des scripts / services externes : clé API (configuration KEYRPOSTE_API_KEY).
// Envoi de la clé : ?key=...  ou en-tête X-API-Key: ...  ou Authorization: Bearer ...
// Sans clé valide ni compte connecté, la lecture complète et l'écriture sont refusées (401).
const API_KEY = CONFIG.KEYRPOSTE_API_KEY;
const API_KEY_WRITE = false; // false = la clé API est en lecture seule ; true = elle peut aussi créer / modifier / archiver des colis
const COOKIE = "kp_auth", TTL = 12 * 3600;
const store = () => S("keyrposte");
const KEY = "data", NSTEPS = 6, MAX_ACTIVE = 3000, MAX_HISTORY = 8000;
const ID_RE = /^[A-Z0-9]{10}$/, SECRET_RE = /^\d{6}$/, DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const init = () => ({ active: [], history: [] });
const fresh = (d) => ({ active: Array.isArray(d && d.active) ? d.active : [], history: Array.isArray(d && d.history) ? d.history : [] });

const ADMIN = { id: "admin", username: ADMIN_USER, role: "admin" };
async function meOf(req) {
  const t = readTok(getCookie(req, COOKIE));
  return t && t.u === ADMIN.id ? ADMIN : null;
}
async function staff(req, url, write) {
  if (await meOf(req)) return { ok: true }; // compte Keyrposte connecté
  const h = req.headers.get("authorization") || "", k = (req.headers.get("x-api-key") || url.searchParams.get("key") || h.replace(/^Bearer\s+/i, "")).trim();
  if (!k) return { ok: false, status: 401, error: "Connexion ou clé API requise (?key=… ou en-tête X-API-Key)." };
  const th = await throttle(req, "kp-key", 10);
  if (th.blocked) return { ok: false, status: 429, error: "Trop de tentatives. Réessaie dans 15 minutes." };
  if (!safeEq(k, API_KEY)) { await th.fail(); return { ok: false, status: 401, error: "Clé API invalide." }; }
  if (write && !API_KEY_WRITE) return { ok: false, status: 403, error: "Clé API en lecture seule." };
  return { ok: true };
}
// Champs modifiables d'un colis (jamais id / code secret / date de création).
function fields(p) {
  const steps = Array.isArray(p.steps) ? p.steps : [];
  return {
    lastName: str(p.lastName, 80), firstName: str(p.firstName, 80), phone: str(p.phone, 40), email: str(p.email, 120),
    content: str(p.content, 1000), disruption: str(p.disruption, 300),
    estimatedDate: DATE_RE.test(p.estimatedDate || "") ? p.estimatedDate : "", estimatedSlot: str(p.estimatedSlot, 40),
    steps: Array.from({ length: NSTEPS }, (_, i) => { const s = steps[i] || {}; return { completed: s.completed === true, timestamp: s.completed === true ? str(s.timestamp, 40) : "" }; }),
  };
}
const complete = (f) => f.lastName && f.firstName && f.phone && f.email && f.content;

// Vue publique : uniquement ce qui est affiché à l'invité.
const publicView = (p) => ({ id: p.id, firstName: p.firstName, lastName: p.lastName, content: p.content, disruption: p.disruption || "", estimatedDate: p.estimatedDate || "", estimatedSlot: p.estimatedSlot || "", steps: p.steps });

const handler = async (req) => {
  const url = new URL(req.url);
  try {
    // ---- Suivi public ----
    const track = url.searchParams.get("track");
    if (track !== null) {
      if (req.method !== "GET") return json({ error: "Méthode non autorisée." }, 405);
      const th = await throttle(req, "kp-track", 40);
      if (th.blocked) return json({ error: "Trop de recherches. Réessaie dans 15 minutes." }, 429);
      const code = track.trim().toUpperCase();
      const p = ID_RE.test(code) ? fresh(await store().get(KEY, { type: "json" })).active.find((x) => x.id === code) : null;
      if (!p) { await th.fail(); return json({ error: "Colis introuvable." }, 404); }
      return json(publicView(p));
    }

    // ---- Connexion (compte unique) ----
    const act = url.searchParams.get("action");
    if (req.method === "GET" && act === "me") { const me = await meOf(req); return json({ me, setup: false, ...(me ? { apiKey: API_KEY, apiWrite: API_KEY_WRITE } : {}) }); } // la clé API n'est montrée qu'au compte connecté
    let b = {}; if (req.method === "POST") { try { b = await req.json(); } catch { /* invalide */ } }
    if (req.method === "POST" && b.action === "logout") return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, "", 0) });
    if (req.method === "POST" && b.action === "login") {
      if (!configOk()) return notConfigured();
      if (!ADMIN_USER || !ADMIN_PASSWORD) return json({ error: "Keyrposte non configuré : paramètres administrateur manquants dans CONFIG." }, 503);
      const th = await throttle(req, "kp-login", 8);
      if (th.blocked) return json({ error: "Trop de tentatives. Réessaie dans 15 minutes." }, 429);
      const okU = safeEq(String(b.username || "").trim().toLowerCase(), ADMIN_USER.toLowerCase()), okP = safeEq(String(b.password || ""), ADMIN_PASSWORD);
      if (!okU || !okP) { await th.fail(); return json({ error: "Identifiant ou mot de passe incorrect." }, 401); }
      return json({ ok: true, me: ADMIN }, 200, { "Set-Cookie": setCookie(COOKIE, signTok({ u: ADMIN.id }, TTL), TTL) });
    }

    // ---- Gestion des colis ----
    const a = await staff(req, url, req.method === "POST");
    if (!a.ok) return json({ error: a.error }, a.status);

    if (req.method === "GET") return json(fresh(await store().get(KEY, { type: "json" })));
    if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
    const p = b.parcel && typeof b.parcel === "object" ? b.parcel : {};

    const faites = (x) => (x && x.steps ? x.steps.filter((s) => s.completed).length : 0);
    const pid = str(b.action === "archive" || b.action === "notif_email" ? b.id : p.id, 10).toUpperCase();
    const ancien = fresh(await store().get(KEY, { type: "json" })).active.find((x) => x.id === pid);
    const avant = faites(ancien), perturbAvant = (ancien && ancien.disruption) || "";
    const out = await update(store(), KEY, init, (doc) => {
      doc.active = Array.isArray(doc.active) ? doc.active : []; doc.history = Array.isArray(doc.history) ? doc.history : [];
      if (b.action === "create") {
        const id = str(p.id, 10).toUpperCase(), secretCode = str(p.secretCode, 6), f = fields(p);
        if (!ID_RE.test(id) || !SECRET_RE.test(secretCode)) throw new Err("N° de suivi ou code secret invalide.");
        if (!complete(f)) throw new Err("Tous les champs du destinataire et le contenu sont obligatoires.");
        if (doc.active.some((x) => x.id === id) || doc.history.some((x) => x.id === id)) throw new Err("Ce n° de suivi existe déjà : régénère-le.", 409);
        if (doc.active.length >= MAX_ACTIVE) throw new Err("Trop de colis en circulation : archive des colis livrés.");
        doc.active.unshift({ id, secretCode, ...f, createdAt: str(p.createdAt, 40) });
        return { ok: true };
      }
      if (b.action === "save") {
        const cur = doc.active.find((x) => x.id === str(p.id, 10).toUpperCase());
        if (!cur) throw new Err("Colis introuvable (peut-être déjà archivé).", 404);
        const f = fields(p);
        if (!complete(f)) throw new Err("Tous les champs du destinataire et le contenu sont obligatoires.");
        Object.assign(cur, f);
        return { ok: true };
      }
      if (b.action === "notif_email") {
        const cur = doc.active.find((x) => x.id === str(b.id, 10).toUpperCase()), mail = str(b.email, 120).toLowerCase();
        if (!cur) throw new Err("Colis introuvable.", 404);
        if (mail && !/^[a-z0-9._-]+@keyrville\.kv$/.test(mail)) throw new Err("Adresse attendue : nom@keyrville.kv");
        cur.notifEmail = mail;
        return { ok: true };
      }
      if (b.action === "archive") {
        const i = doc.active.findIndex((x) => x.id === str(b.id, 10).toUpperCase());
        if (i < 0) throw new Err("Colis introuvable (peut-être déjà archivé).", 404);
        const cur = doc.active[i];
        if (!safeEq(str(b.secret, 40).toUpperCase(), String(cur.secretCode).toUpperCase())) throw new Err("Code secret incorrect.", 403);
        const now = str(b.now, 40);
        if (!cur.steps[NSTEPS - 1].completed) cur.steps[NSTEPS - 1] = { completed: true, timestamp: now };
        cur.archivedAt = now;
        doc.active.splice(i, 1); doc.history.unshift(cur);
        doc.history = doc.history.slice(0, MAX_HISTORY);
        return { ok: true };
      }
      throw new Err("Action inconnue.");
    }).then(async () => fresh(await store().get(KEY, { type: "json" })));
    const colis = out.active.concat(out.history).find((x) => x.id === pid);
    const dest = colis && (colis.notifEmail || colis.email);
    if (colis && colis.disruption && colis.disruption !== perturbAvant) await notifier({ email: dest }, `Colis ${colis.id} : perturbation`, colis.disruption);
    if (colis && faites(colis) > avant) await notifier({ email: dest }, `Colis ${colis.id} : nouvelle étape`, `Ton colis a avancé (étape ${faites(colis)} sur ${NSTEPS}).`);
    return json(out);
  } catch (e) {
    if (e instanceof Err) return json({ error: e.message }, e.status);
    return json({ error: "Erreur serveur." }, 500);
  }
};

// CORS ouvert : un site externe peut appeler l'API en une ligne (sans cookie ni clé) :
//   fetch("https://VOTRE-SITE.netlify.app/api/keyrposte?track=ABCDE12345").then(r => r.json())
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key" };
export default async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const r = await handler(req);
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
};
export const config = { path: "/api/keyrposte" };
