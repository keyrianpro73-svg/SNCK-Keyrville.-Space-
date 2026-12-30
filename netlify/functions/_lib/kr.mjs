// Outils communs Banque KR + Keyrvilimo : écriture sans conflit, sessions, moteur de transaction.
import crypto from "node:crypto";
import { S, sleep, hashPwd } from "./core.mjs";
import { CONFIG } from "./config.mjs";

export const bankStore = () => S("kr");
export const newId = (p) => p + "_" + Date.now().toString(36) + crypto.randomBytes(4).toString("hex");
export const round2 = (n) => Math.round(Number(n) * 100) / 100;
export class Err extends Error { constructor(m, status = 400) { super(m); this.status = status; } }

/* Lecture-modification-écriture avec contrôle de version (etag) et nouvel essai en cas de conflit.
   fn(doc) modifie doc en place et renvoie un résultat ; {abort:true,...} = ne rien écrire.
   fn doit être rejouable : aucun effet de bord hors de doc. */
export async function update(store, key, init, fn) {
  for (let i = 0; i < 12; i++) {
    const r = await store.getWithMetadata(key, { type: "json" });
    const doc = r && r.data != null ? r.data : init();
    const etag = r && r.etag;
    const out = (await fn(doc)) || {};
    if (out.abort) return out;
    const w = await store.setJSON(key, doc, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
    if (w && w.modified === false) { await sleep(15 + Math.random() * 50 * (i + 1)); continue; }
    return out;
  }
  throw new Err("Serveur très sollicité : réessaie dans un instant.", 503);
}

/* ---------- sessions signées (cookie HttpOnly), mêmes secrets que le portail ---------- */
const secret = () => CONFIG.AUTH_SECRET;
export function signTok(payload, ttl) {
  const p = Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttl })).toString("base64url");
  return p + "." + crypto.createHmac("sha256", secret()).update(p).digest("base64url");
}
export function readTok(token) {
  if (!token || !secret()) return null;
  const [p, s] = token.split(".");
  if (!p || !s) return null;
  const e = crypto.createHmac("sha256", secret()).update(p).digest("base64url");
  if (s.length !== e.length || !crypto.timingSafeEqual(Buffer.from(s), Buffer.from(e))) return null;
  try { const d = JSON.parse(Buffer.from(p, "base64url").toString()); return d.exp > Date.now() / 1000 ? d : null; } catch { return null; }
}
export const getCookie = (req, name) => { const m = (req.headers.get("cookie") || "").match(new RegExp("(?:^|;\\s*)" + name + "=([^;]+)")); return m ? m[1] : null; };
export const setCookie = (name, value, maxAge) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

/* ---------- banque ---------- */
export async function freshBank() {
  const salt = crypto.randomBytes(16).toString("hex");
  const pwd = CONFIG.BANK_ADMIN_PASSWORD;
  if (pwd.length < 6) throw new Err("Banque KR non configurée : BANK_ADMIN_PASSWORD (6 caractères minimum) manquant dans CONFIG.", 503);
  return { users: [{ id: "u_keke73", username: "Keke73", fullName: "Keke 73", salt, hash: await hashPwd(pwd, salt), role: "admin", balance: 0, cardNumber: "KR73 0000 0001", createdAt: new Date().toLocaleDateString("fr-FR") }], transactions: [] };
}
export async function ensureBank() {
  const st = bankStore();
  let d = await st.get("bank", { type: "json" });
  if (d) return d;
  const seed = await freshBank();
  await update(st, "bank", () => seed, () => ({}));
  return (await st.get("bank", { type: "json" })) || seed;
}
export const updBank = (fn) => update(bankStore(), "bank", () => { throw new Err("Banque KR introuvable.", 503); }, fn);

const normCard = (s) => String(s || "").replace(/\s+/g, "").toUpperCase();
const normNom = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
export function findUser(db, numeroCarte, nom) {
  const cc = normCard(numeroCarte), cn = normNom(nom);
  if (!cc || !cn) return null;
  return (db.users || []).find((u) => {
    const uc = normCard(u.cardNumber), un = normNom(u.fullName), inv = un.split(" ").reverse().join(" ");
    return uc === cc && (un === cn || inv === cn);
  }) || null;
}

/* Même règles, mêmes messages que le module officiel BanqueKR.transaction (section 11),
   mais exécuté sur le serveur, sur le document bancaire central. Modifie db en place. */
export function applyTx(db, { numeroCarte, nomComplet, nomPrenom, montant, justificatif, author = "Site du Hub", ref }) {
  const cleanCarte = normCard(numeroCarte), cleanNom = normNom(nomComplet || nomPrenom), valeur = Number(montant);
  if (!cleanCarte || !cleanNom || isNaN(valeur) || valeur === 0) return { succes: false, message: "Veuillez renseigner un N° de carte, un Nom/Prénom et un montant valide." };
  if (!justificatif || !String(justificatif).trim()) return { succes: false, message: "Un justificatif est obligatoire." };
  const user = findUser(db, numeroCarte, nomComplet || nomPrenom);
  if (!user) return { succes: false, message: "Vérification refusée : N° de carte ou Nom/Prénom incorrect." };
  if (valeur < 0 && user.balance + valeur < 0) return { succes: false, message: `Solde insuffisant (${user.balance.toFixed(2)} KR disponibles).` };
  const avant = user.balance;
  user.balance = Math.round((user.balance + valeur) * 100) / 100;
  if (Math.abs(user.balance - avant - valeur) > 0.005) { user.balance = avant; return { succes: false, message: "Écart de montant détecté : opération annulée." }; }
  db.transactions = db.transactions || [];
  const tx = { id: "tx_hub_" + Date.now() + "_" + crypto.randomBytes(3).toString("hex"), userId: user.id, type: valeur > 0 ? "credit" : "debit", amount: Math.abs(valeur), reason: String(justificatif).trim(), author, date: new Date().toISOString() };
  if (ref) tx.ref = ref;
  db.transactions.push(tx);
  return { succes: true, message: `Paiement validé ! Nouveau solde : ${user.balance.toFixed(2)} KR.`, nouveauSolde: user.balance, userId: user.id };
}
