// Briques communes aux services Keyrshop, Keyrflics et Keyrville Identités :
// comptes responsables (mot de passe haché, session signée), lecture JSON, journaux mensuels, photos, paiement Banque KR idempotent.
import { CONFIG } from "./config.mjs";
import crypto from "node:crypto";
import { S, json, hashPwd, safeEq, throttle, configOk, notConfigured } from "./core.mjs";
import { update, updBank, ensureBank, applyTx, Err, round2, newId, signTok, readTok, getCookie, setCookie } from "./kr.mjs";

export { S, json, safeEq, throttle, configOk, notConfigured, update, Err, round2, newId, signTok, readTok, getCookie, setCookie };

export const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
export const today = () => new Date().toISOString().slice(0, 10);
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

/* Corps JSON : exige Content-Type: application/json (barrière contre les requêtes inter-sites par formulaire). */
export async function readJson(req) {
  if (req.method !== "POST") return {};
  if (!(req.headers.get("content-type") || "").toLowerCase().includes("application/json")) throw new Err("Requête invalide.", 415);
  try { const b = await req.json(); return b && typeof b === "object" && !Array.isArray(b) ? b : {}; } catch { throw new Err("Corps de requête invalide.", 400); }
}

/* Enveloppe commune : configuration, erreurs métier -> JSON {error}. */
export const wrap = (name, handler) => async (req) => {
  if (!configOk()) return notConfigured();
  try { return await handler(req); } catch (e) {
    if (e instanceof Err) return json({ error: e.message }, e.status);
    console.error(name, e); return json({ error: "Erreur serveur." }, 500);
  }
};

/* ============ Comptes responsables ============
   Les mots de passe ne figurent jamais dans le code : ils viennent des variables Netlify (premier démarrage ou réinitialisation),
   puis sont conservés uniquement sous forme PBKDF2 (sel + hash). Un mot de passe changé depuis l'interface prime sur la variable. */
const MIN_PWD = 6;
const envPwd = (names) => { for (const n of names) { const v = CONFIG[n]; if (v && v.length >= MIN_PWD) return v; } return null; };
const fingerprint = (pwd) => crypto.createHmac("sha256", CONFIG.AUTH_SECRET || "").update("staff-fp:" + pwd).digest("hex");

export function makeStaff({ store, cookie, ttl = 8 * 3600, users }) {
  const st = () => S(store);
  const pub = (id) => ({ id, name: users[id].name, role: users[id].role, initials: users[id].initials });
  const getRec = async (id) => ((await st().get("staff", { type: "json" })) || {})[id] || null;
  async function putRec(id, pwd, src, envFp) {
    const salt = crypto.randomBytes(16).toString("hex");
    const rec = { id, salt, hash: await hashPwd(pwd, salt), src, envFp: envFp || null, updatedAt: Date.now() };
    await update(st(), "staff", () => ({}), (doc) => { doc[id] = rec; });
    return rec;
  }
  async function login(req, idRaw, pwd) {
    const id = str(idRaw, 32).toUpperCase(), th = await throttle(req, store + "-login", 8);
    if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
    const def = users[id];
    let rec = null, ok = false;
    if (def) {
      rec = await getRec(id);
      const env = envPwd(def.env);
      if (env && (!rec || (rec.src === "env" && rec.envFp !== fingerprint(env)))) rec = await putRec(id, env, "env", fingerprint(env));
      if (!rec) throw new Err(`Compte non configuré sur le serveur : définir la variable Netlify ${def.env[0]} puis redéployer.`, 503);
      ok = safeEq(await hashPwd(String(pwd || ""), rec.salt), rec.hash);
    } else await hashPwd(String(pwd || ""), "00"); // même durée de réponse qu'un identifiant valide
    if (!ok) { await th.fail(); throw new Err("Identifiant ou mot de passe incorrect.", 401); }
    await th.reset();
    return { user: pub(id), cookie: setCookie(cookie, signTok({ s: id, pv: rec.hash.slice(0, 16) }, ttl), ttl) };
  }
  async function me(req) {
    const t = readTok(getCookie(req, cookie));
    if (!t || !t.s || !users[t.s]) return null;
    const rec = await getRec(t.s);
    return rec && rec.hash.slice(0, 16) === t.pv ? pub(t.s) : null; // mot de passe changé = anciennes sessions coupées
  }
  const need = async (req) => { const u = await me(req); if (!u) throw new Err("Connexion requise.", 401); return u; };
  async function changePassword(req, user, oldPwd, nextPwd) {
    const th = await throttle(req, store + "-pwd", 8);
    if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
    const rec = await getRec(user.id);
    if (!rec || !safeEq(await hashPwd(String(oldPwd || ""), rec.salt), rec.hash)) { await th.fail(); throw new Err("Mot de passe actuel incorrect.", 403); }
    const n = String(nextPwd || "");
    if (n.length < 8) throw new Err("Le nouveau mot de passe doit contenir au moins 8 caractères.");
    const nr = await putRec(user.id, n, "user");
    return setCookie(cookie, signTok({ s: user.id, pv: nr.hash.slice(0, 16) }, ttl), ttl);
  }
  return { login, me, need, changePassword, logoutCookie: () => setCookie(cookie, "", 0), pub };
}

/* ============ Journaux mensuels (ajout seul, jamais modifiés ni effacés depuis l'interface) ============ */
export async function appendMonthly(store, prefix, entry) {
  try {
    const key = `${prefix}_${new Date(entry.t).toISOString().slice(0, 7)}`;
    await update(S(store), key, () => [], (arr) => { arr.unshift(entry); });
  } catch (e) { console.error("journal", e); }
}
export async function readMonthly(store, prefix, months = 3, limit = 1000) {
  const d = new Date(), out = [];
  for (let i = 0; i < months; i++) {
    const k = `${prefix}_${new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).toISOString().slice(0, 7)}`;
    const arr = await S(store).get(k, { type: "json" });
    if (Array.isArray(arr)) out.push(...arr);
    if (out.length >= limit) break;
  }
  return out.slice(0, limit);
}

/* ============ Photos (JPEG uniquement, redimensionnées par le navigateur) ============ */
export function parseJpeg(dataUrl, maxChars = 600000) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ""));
  if (!m || m[1].length > maxChars) throw new Err("Photo invalide : image JPEG de 450 Ko maximum attendue.");
  const head = Buffer.from(m[1].slice(0, 8), "base64");
  if (head[0] !== 0xff || head[1] !== 0xd8 || head[2] !== 0xff) throw new Err("Photo invalide : le fichier n'est pas une image JPEG.");
  return m[1];
}
export const jpegResponse = (b64, cache = "private, max-age=300") =>
  new Response(Buffer.from(b64, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": cache, "X-Content-Type-Options": "nosniff" } });

/* ============ Paiement Banque KR côté serveur ============
   Même moteur et mêmes règles que le module officiel BanqueKR.transaction (/api/bank), exécutés sur le serveur :
   le montant est calculé par le serveur, jamais fourni par le navigateur.
   Idempotent : une référence (ref) ne peut débiter qu'une seule fois ; la rejouer renvoie le premier résultat sans nouveau débit.
   Réponse : {succes, reference, amount, message} ; {indeterminate:true} si la Banque n'a pas pu confirmer (ne rien considérer comme payé). */
export async function bankDebit(req, { card, name, amount, reason, ref, author }) {
  const th = await throttle(req, "hub-pay", 10);
  if (th.blocked) return { succes: false, message: "Trop de tentatives de paiement. Réessaie dans 15 minutes." };
  const amt = round2(amount);
  if (!(amt > 0)) return { succes: false, message: "Montant invalide." };
  let out;
  try {
    out = await updBank((db) => {
      db.transactions = db.transactions || [];
      const prior = db.transactions.find((t) => t.ref === ref);
      if (prior) return { abort: true, r: { succes: true, duplicate: true, reference: prior.id, amount: prior.amount, message: "Paiement déjà enregistré." } };
      const r = applyTx(db, { numeroCarte: card, nomComplet: name, nomPrenom: name, montant: -amt, justificatif: reason, author, ref });
      if (!r.succes) return { abort: true, r };
      return { r: { succes: true, reference: db.transactions[db.transactions.length - 1].id, amount: amt, message: r.message } };
    });
  } catch (e) {
    console.error("bankDebit", e);
    return { succes: false, indeterminate: true, message: "Banque KR n'a pas confirmé l'opération. Vérification en cours : ne payez pas une seconde fois." };
  }
  if (!out.r.succes && /Vérification refusée/.test(out.r.message)) await th.fail();
  return out.r;
}
/* Retrouve un débit déjà enregistré par la Banque pour une référence (réconciliation après réponse perdue). */
export async function bankFind(ref) {
  const db = await ensureBank();
  return (db.transactions || []).find((t) => t.ref === ref) || null;
}
