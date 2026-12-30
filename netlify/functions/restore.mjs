// Import d'une sauvegarde de l'ancien site (fichier « MAXI BACKUP KEYRVILLE (RAW) ») : chaque donnée est rangée au bon endroit.
//  POST /api/restore {text, mode?:"fusion"|"remplacer", dryRun?:true, only?:["sirius","banque","kvmess","keyrposte"]}   (Admin, session connectée)
//   Sirius    -> sillons (menu Conduite), perturbations, parc (rames), journées travaux, journal d'activité  (base centrale, /api/db)
//   Banque KR -> comptes, soldes, transactions                                                              (/api/bank)
//   KVMess    -> comptes KV, SMS, mails, notifications, contacts                                            (/api/kvmess)
//   Keyrposte -> colis en circulation + historique                                                          (/api/keyrposte)
//  « fusion » (défaut) : ajoute ce qui manque, ne modifie jamais l'existant.
//  « remplacer » : la sauvegarde l'emporte quand un même élément existe déjà ; rien n'est supprimé.
//  dryRun : simule et renvoie le rapport sans rien écrire.
import { CONFIG } from "./_lib/config.mjs";
import crypto from "node:crypto";
import { S, json, currentUser, configOk, notConfigured, hashPwd, journal } from "./_lib/core.mjs";
import { update, bankStore, ensureBank, newId, round2, Err } from "./_lib/kr.mjs";
import { idStore, photoStore, randomAlnum } from "./_lib/idlookup.mjs";
import { lireSauvegarde } from "./_lib/backup.mjs";

const PARTS = ["sirius", "banque", "kvmess", "keyrposte", "identites"];
const mdp = () => crypto.randomBytes(9).toString("base64url");
const tab = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : {});
const str = (v, m) => String(v == null ? "" : v).trim().slice(0, m);

/* Fusionne une liste d'objets par id. fusion : l'existant gagne. remplacer : la sauvegarde gagne (même position). */
function fusionId(cur, inc, mode) {
  const liste = tab(cur).slice(), pos = new Map(); liste.forEach((x, i) => { if (x && x.id != null) pos.set(x.id, i); });
  let ajoutes = 0, remplaces = 0, ignores = 0;
  for (const x of tab(inc)) {
    if (!x || typeof x !== "object") continue;
    if (x.id != null && pos.has(x.id)) { if (mode === "remplacer") { liste[pos.get(x.id)] = x; remplaces++; } else ignores++; continue; }
    liste.push(x); if (x.id != null) pos.set(x.id, liste.length - 1); ajoutes++;
  }
  return { liste, ajoutes, remplaces, ignores };
}

/* ================= SIRIUS ================= */
async function sirius(bk, mode, dry) {
  const src = obj(bk.sirius);
  let st = obj(src.state);
  if (typeof st.json === "string") { try { st = obj(JSON.parse(st.json)); } catch { st = {}; } }
  if (!tab(st.sillons).length && bk.sillons && tab(bk.sillons.sillons).length) st = { ...st, sillons: bk.sillons.sillons, perturbations: st.perturbations || bk.sillons.perturbations }; // secours : relais /api/sillons
  const out = await update(S(), "central", () => ({}), (doc) => {
    const rap = {};
    let cur = obj(doc.state);
    if (typeof cur.json === "string") { try { cur = obj(JSON.parse(cur.json)); } catch { cur = {}; } }
    const next = { ...cur };
    for (const k of ["sillons", "perturbations", "parc", "travaux"]) {
      if (!Array.isArray(st[k])) continue;
      const r = fusionId(cur[k], st[k], mode); next[k] = r.liste;
      rap[k] = { ajoutes: r.ajoutes, remplaces: r.remplaces, ignores: r.ignores };
    }
    if (Object.keys(rap).length) { next.version = Math.max(Number(cur.version) || 0, mode === "remplacer" ? Number(st.version) || 0 : 0) + 1; next.w = crypto.randomBytes(6).toString("hex"); }
    // journal d'activité : fusion sans doublon (même instant + auteur + texte), du plus récent au plus ancien
    let act = { ajoutes: 0 };
    if (Array.isArray(src.activity)) {
      const cle = (e) => `${e && e.t}|${e && e.by}|${e && e.detail}`, vus = new Set(tab(doc.activity).map(cle)), nouv = [];
      for (const e of src.activity) if (e && typeof e === "object" && !vus.has(cle(e))) { vus.add(cle(e)); nouv.push(e); }
      act.ajoutes = nouv.length; rap.activity = act;
      if (!dry) doc.activity = tab(doc.activity).concat(nouv).sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 500);
    }
    // autres clés de la base (ex. « reseau » = lignes ajoutées) : copiées si absentes (ou si remplacer) ; les comptes ne sont JAMAIS importés
    for (const k of Object.keys(src)) {
      if (["activity", "state", "accounts"].includes(k)) continue;
      if (doc[k] == null || mode === "remplacer") { rap[k] = { copie: true }; if (!dry) doc[k] = src[k]; }
    }
    if (dry) return { abort: true, rap };
    if (Object.keys(next).length) doc.state = next;
    if (JSON.stringify(doc).length > 3_800_000) throw new Err("La base Sirius dépasserait la taille maximale (4 Mo).", 413);
    return { rap };
  });
  return out.rap;
}

/* ================= BANQUE KR ================= */
async function banque(bk, mode, dry, ident) {
  const src = obj(bk.banque), me = obj(src.me);
  const users = tab(src.users).length ? tab(src.users) : (me.username ? [me] : []);
  await ensureBank();
  const out = await update(bankStore(), "bank", () => { throw new Err("Banque KR introuvable.", 503); }, async (db) => {
    const rap = { comptesAjoutes: 0, comptesMisAJour: 0, comptesIgnores: 0, transactionsAjoutees: 0, transactionsIgnorees: 0 }, mdps = [], idMap = new Map();
    db.users = tab(db.users); db.transactions = tab(db.transactions);
    for (const u of users) {
      if (!u || !u.username) continue;
      const ex = db.users.find((x) => String(x.username).toLowerCase() === String(u.username).toLowerCase() || (u.cardNumber && x.cardNumber === u.cardNumber));
      const solde = round2(Number(u.balance) || 0);
      if (ex) {
        idMap.set(u.id, ex.id);
        const vierge = Number(ex.balance) === 0 && !db.transactions.some((t) => t.userId === ex.id); // compte tout neuf (ex. Keke73 créé au premier lancement) : il reprend les valeurs de la sauvegarde
        if (mode === "remplacer" || vierge) { ex.fullName = str(u.fullName, 80) || ex.fullName; ex.balance = solde; if (u.cardNumber) ex.cardNumber = str(u.cardNumber, 30); if (u.createdAt) ex.createdAt = str(u.createdAt, 30); rap.comptesMisAJour++; }
        else rap.comptesIgnores++;
        continue;
      }
      const salt = crypto.randomBytes(16).toString("hex"), pwd = mdp();
      let id = str(u.id, 40) || newId("u"); if (db.users.some((x) => x.id === id)) id = newId("u");
      idMap.set(u.id, id);
      db.users.push({ id, username: str(u.username, 32), fullName: str(u.fullName, 80) || str(u.username, 32), salt, hash: await hashPwd(pwd, salt), role: u.role === "admin" ? "admin" : "client", balance: solde, cardNumber: str(u.cardNumber, 30), createdAt: str(u.createdAt, 30) });
      mdps.push({ app: "Banque KR", compte: u.username, motDePasse: pwd }); rap.comptesAjoutes++;
    }
    const ids = new Set(db.transactions.map((t) => t.id));
    for (const t of tab(src.transactions)) {
      if (!t || !t.id) continue;
      const uid = idMap.get(t.userId) || (db.users.some((x) => x.id === t.userId) ? t.userId : null);
      if (!uid) { rap.transactionsIgnorees++; continue; }
      if (ids.has(t.id)) { if (mode === "remplacer") { const i = db.transactions.findIndex((x) => x.id === t.id); db.transactions[i] = { ...t, userId: uid }; } rap.transactionsIgnorees++; continue; }
      db.transactions.push({ id: str(t.id, 80), userId: uid, type: t.type === "credit" ? "credit" : "debit", amount: round2(Math.abs(Number(t.amount) || 0)), reason: str(t.reason, 300), author: str(t.author, 80) || "Import", date: t.date || new Date().toISOString() });
      ids.add(t.id); rap.transactionsAjoutees++;
    }
    if (dry) return { abort: true, rap, mdps };
    return { rap, mdps };
  });
  ident.push(...out.mdps);
  return out.rap;
}

/* ================= KVMESS@GERIE ================= */
const COLORS = ["avatar-emerald", "avatar-sky", "avatar-amber", "avatar-rose", "avatar-indigo"];
async function kvmess(bk, mode, dry, ident, warn) {
  const ST = () => S("kvmess");
  const get = async (k, d) => (await ST().get(k, { type: "json" })) ?? d;
  const mod = async (k, init, fn) => {
    if (!dry) return update(ST(), k, init, fn);
    const doc = structuredClone(await get(k, init())); return (await fn(doc)) || {};
  };
  const rap = { comptesAjoutes: 0, comptesMisAJour: 0, comptesIgnores: 0, smsAjoutes: 0, mailsAjoutes: 0, notificationsAjoutees: 0, contactsAjoutes: 0 };
  const profils = tab(bk.kvmess);
  const existants = await get("users", []);
  const finals = existants.map((u) => ({ ...u })), aEcrire = [];
  const parKv = (id) => finals.find((u) => u.kvId === id);

  // --- comptes ---
  for (const { profil: p } of profils) {
    const ex = parKv(p.kvId);
    if (ex) {
      if (mode === "remplacer") { Object.assign(ex, { name: str(p.name, 60) || ex.name, color: p.color || ex.color, status: p.status === "Suspendu" && !ex.isMaster ? "Suspendu" : ex.status }); if (!ex.isMaster && p.role) ex.role = p.role === "admin" ? "admin" : "user"; rap.comptesMisAJour++; } else rap.comptesIgnores++;
      continue;
    }
    const conflit = finals.find((u) => String(u.login).toLowerCase() === String(p.login).toLowerCase() || u.kvSms === p.kvSms || u.kvMail === p.kvMail);
    if (conflit) { warn.push(`KVMess : le compte ${p.login} (${p.kvId}) entre en conflit avec ${conflit.login} (${conflit.kvId}) : ignoré.`); rap.comptesIgnores++; continue; }
    const salt = crypto.randomBytes(16).toString("hex"), envPwd = CONFIG.KVMESS_ADMIN_PASSWORD || "";
    const pwd = p.isMaster && envPwd.length >= 8 ? envPwd : mdp();
    const nu = { kvId: p.kvId, login: str(p.login, 32), name: str(p.name, 60) || str(p.login, 32), salt, hash: await hashPwd(pwd, salt), kvSms: p.kvSms, kvMail: String(p.kvMail || "").toLowerCase(), role: p.role === "admin" ? "admin" : "user", status: p.status === "Suspendu" ? "Suspendu" : "Actif", color: p.color || COLORS[finals.length % COLORS.length], isMaster: p.isMaster === true, created: Date.now() };
    finals.push(nu); aEcrire.push(nu); rap.comptesAjoutes++;
    ident.push({ app: "KVMess@gerie", compte: nu.login, motDePasse: p.isMaster && envPwd.length >= 8 ? "(variable KVMESS_ADMIN_PASSWORD)" : pwd });
  }
  if (aEcrire.length || mode === "remplacer") {
    await mod("users", () => [], (a) => {
      for (const u of finals) { const i = a.findIndex((x) => x.kvId === u.kvId); if (i < 0) a.push(u); else if (mode === "remplacer") a[i] = { ...a[i], name: u.name, color: u.color, status: u.status, role: u.role }; }
      return {};
    });
  }
  const parSms = (s) => finals.find((u) => u.kvSms === s);
  const parMail = (m) => finals.find((u) => u.kvMail === String(m || "").toLowerCase());

  // --- messages, notifications ---
  const ajoutSms = {}, ajoutMail = {}, ajoutNotif = {};
  const pousse = (o, k, v) => (o[k] || (o[k] = [])).push(v);
  for (const c of profils) {
    const me = parKv(c.profil.kvId); if (!me) continue;
    const m = obj(c.messages), n = obj(c.notifications), nonLusSms = Number(obj(n.unread).sms) || 0;
    const recus = tab(m.sms).slice().sort((a, b) => a.ts - b.ts);
    recus.forEach((s, i) => {
      if (!s || !s.text) return;
      const lu = i < recus.length - nonLusSms, exp = parSms(s.from);
      pousse(ajoutSms, me.kvId, { partner: s.from, msg: { sender: "them", text: str(s.text, 2000), ts: s.ts, status: lu ? "Lu" : "Reçu" }, unread: lu ? 0 : 1 });
      if (exp && exp.kvId !== me.kvId) pousse(ajoutSms, exp.kvId, { partner: me.kvSms, msg: { sender: "me", text: str(s.text, 2000), ts: s.ts, status: lu ? "Lu" : "Envoyé" }, unread: 0 }); // copie « envoyé » côté expéditeur
    });
    for (const x of tab(m.mails)) {
      if (!x || !x.id) continue;
      const exp = parMail(x.from);
      pousse(ajoutMail, me.kvId, { id: x.id, folder: "inbox", from: x.from, fromName: exp ? exp.name : /^mairie@/.test(x.from) ? "KVMess@gerie" : x.from, to: me.kvMail, subject: str(x.subject, 200), body: str(x.body, 20000), ts: x.ts, unread: x.unread === true });
      if (exp && exp.kvId !== me.kvId) pousse(ajoutMail, exp.kvId, { id: x.id + "_s", folder: "sent", from: exp.kvMail, fromName: exp.name, to: me.kvMail, subject: str(x.subject, 200), body: str(x.body, 20000), ts: x.ts, unread: false });
    }
    for (const x of tab(n.notifications)) if (x && x.id) pousse(ajoutNotif, me.kvId, { id: x.id, type: x.type === "sms" ? "sms" : "mail", title: str(x.title, 200), desc: str(x.desc, 300), ts: x.ts, unread: x.unread === true });
  }
  for (const u of finals.filter((x) => profils.some((c) => c.profil.kvId === x.kvId))) {
    const kv = u.kvId;
    if (ajoutSms[kv]) {
      const r = await mod("sms_" + kv, () => ({}), (d) => {
        let n = 0;
        for (const { partner, msg, unread } of ajoutSms[kv]) {
          const t = d[partner] || (d[partner] = { messages: [], unread: 0 });
          if (t.messages.some((x) => x.ts === msg.ts && x.sender === msg.sender && x.text === msg.text)) continue;
          t.messages.push({ id: newId("s"), ...msg }); t.unread = (t.unread || 0) + unread; if (msg.sender === "them") n++;
        }
        for (const t of Object.values(d)) t.messages.sort((a, b) => a.ts - b.ts);
        return { n };
      });
      rap.smsAjoutes += r.n || 0;
    }
    if (ajoutMail[kv]) {
      const r = await mod("mail_" + kv, () => [], (a) => {
        let n = 0; const ids = new Set(a.map((x) => x.id));
        for (const x of ajoutMail[kv]) if (!ids.has(x.id)) { a.push(x); ids.add(x.id); if (x.folder === "inbox") n++; }
        a.sort((x, y) => y.ts - x.ts); return { n };
      });
      rap.mailsAjoutes += r.n || 0;
    }
    if (ajoutNotif[kv]) {
      const r = await mod("notifs_" + kv, () => [], (a) => {
        let n = 0; const ids = new Set(a.map((x) => x.id));
        for (const x of ajoutNotif[kv]) if (!ids.has(x.id)) { a.push(x); ids.add(x.id); n++; }
        a.sort((x, y) => y.ts - x.ts); if (a.length > 100) a.length = 100; return { n };
      });
      rap.notificationsAjoutees += r.n || 0;
    }
  }
  // --- contacts : l'administrateur principal <-> chaque compte (comme à la création d'un compte) ---
  const maitre = finals.find((u) => u.isMaster);
  if (maitre) {
    const fiche = (u) => ({ name: u.name, kvId: u.kvId, kvSms: u.kvSms, kvMail: u.kvMail, color: u.color });
    for (const u of finals.filter((x) => x.kvId !== maitre.kvId && profils.some((c) => c.profil.kvId === x.kvId))) {
      for (const [prop, cible] of [[maitre, u], [u, maitre]]) {
        const r = await mod("contacts_" + prop.kvId, () => [], (a) => { if (a.some((x) => x.kvId === cible.kvId)) return { n: 0 }; a.push({ id: newId("c"), ...fiche(cible) }); return { n: 1 }; });
        rap.contactsAjoutes += r.n || 0;
      }
    }
  }
  return rap;
}

/* ================= KEYRPOSTE ================= */
const ID_RE = /^[A-Z0-9]{10}$/, SECRET_RE = /^\d{6}$/;
async function keyrposte(bk, mode, dry, warn) {
  const src = obj(bk.keyrposte), rap = { actifsAjoutes: 0, historiqueAjoute: 0, remplaces: 0, ignores: 0, invalides: 0 };
  const norm = (p) => {
    const id = str(p.id, 10).toUpperCase(), sec = str(p.secretCode, 6);
    if (!ID_RE.test(id) || !SECRET_RE.test(sec)) return null;
    const steps = tab(p.steps);
    const o = { ...p, id, secretCode: sec, steps: Array.from({ length: 6 }, (_, i) => { const s = steps[i] || {}; return { completed: s.completed === true, timestamp: s.completed === true ? str(s.timestamp, 40) : "" }; }) };
    return o;
  };
  const out = await update(S("keyrposte"), "data", () => ({ active: [], history: [] }), (doc) => {
    doc.active = tab(doc.active); doc.history = tab(doc.history);
    const nouveaux = { active: [], history: [] };
    let r = { ...rap };
    for (const [liste, cle] of [["active", "actifsAjoutes"], ["history", "historiqueAjoute"]]) {
      for (const p0 of tab(src[liste])) {
        const p = p0 && typeof p0 === "object" ? norm(p0) : null;
        if (!p) { r.invalides++; continue; }
        const ia = doc.active.findIndex((x) => x.id === p.id), ih = doc.history.findIndex((x) => x.id === p.id);
        if (ia >= 0 || ih >= 0) { if (mode === "remplacer") { if (ia >= 0) doc.active[ia] = p; else doc.history[ih] = p; r.remplaces++; } else r.ignores++; continue; }
        nouveaux[liste].push(p); r[cle]++;
      }
    }
    if (dry) return { abort: true, r };
    doc.active = nouveaux.active.concat(doc.active).slice(0, 3000); doc.history = nouveaux.history.concat(doc.history).slice(0, 8000);
    return { r };
  });
  if (out.r.invalides) warn.push(`Keyrposte : ${out.r.invalides} colis ignoré(s) (n° de suivi ou code secret invalide).`);
  return out.r;
}

/* ================= KEYRVILLE IDENTITÉS ================= */
async function identites(bk, mode, dry, warn) {
  const rap = { cartesAjoutees: 0, cartesRemplacees: 0, cartesIgnorees: 0, photosImportees: 0, invalides: 0 };
  const photos = [];
  const out = await update(idStore(), "cards", () => [], (cards) => {
    const r = { ...rap }; photos.length = 0;
    for (const x of tab(bk.identites)) {
      const personalCode = str(x.personalCode, 10).toUpperCase();
      const lastName = str(x.lastName, 60).toUpperCase(), firstName = str(x.firstName, 60), idNumber = str(x.idNumber, 20);
      if (!/^[A-Z0-9]{10}$/.test(personalCode) || !lastName || !firstName || !idNumber) { r.invalides++; continue; }
      const i = cards.findIndex((c) => c.personalCode === personalCode);
      if (i >= 0 && mode !== "remplacer") { r.cartesIgnorees++; continue; }
      const cur = i >= 0 ? cards[i] : null;
      const card = {
        ...(cur || { id: newId("card"), qrRef: "KRV-REF-" + randomAlnum(10), createdBy: "import", createdAt: Date.now() }),
        idNumber, personalCode, lastName, firstName, dob: str(x.dob, 10) || (cur && cur.dob) || "",
        issuedAt: str(x.issuedAt, 10), expiresAt: str(x.expiresAt, 10), status: x.status === "Invalide" ? "Invalide" : "Valide",
      };
      if (cur) { cards[i] = card; r.cartesRemplacees++; } else { cards.push(card); r.cartesAjoutees++; }
      const ph = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(x.photo || ""));
      if (ph && ph[1].length <= 600000) { photos.push([card.id, ph[1]]); r.photosImportees++; }
    }
    return dry ? { abort: true, r } : { r };
  });
  if (!dry) for (const [id, b64] of photos) await photoStore().set(id, b64);
  if (out.r.invalides) warn.push(`Keyridentités : ${out.r.invalides} carte(s) ignorée(s) (données incomplètes).`);
  return out.r;
}

/* ================= gestionnaire ================= */
export default async (req) => {
  if (!configOk()) return notConfigured();
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  const u = await currentUser(req);
  if (!u) return json({ error: "Connexion requise." }, 401);
  if (!u.admin) return json({ error: "Réservé à l'administrateur." }, 403);
  try {
    let b = {};
    const brut = await req.text();
    if (brut.length > 10_000_000) return json({ error: "Fichier trop volumineux (10 Mo maximum)." }, 413);
    try { b = JSON.parse(brut); } catch { return json({ error: "Corps de requête invalide (JSON attendu : {text, mode, dryRun})." }, 400); }
    const texte = typeof b.text === "string" ? b.text : "";
    if (!texte.trim()) return json({ error: "Aucun contenu de sauvegarde reçu." }, 400);
    const mode = b.mode === "remplacer" ? "remplacer" : "fusion", dry = b.dryRun === true;
    const only = Array.isArray(b.only) && b.only.length ? b.only.filter((x) => PARTS.includes(x)) : PARTS;

    const bk = lireSauvegarde(texte);
    const trouve = { sirius: !!(bk.sirius || bk.sillons), banque: !!bk.banque, kvmess: bk.kvmess.length > 0, keyrposte: !!bk.keyrposte, identites: bk.identites.length > 0 };
    if (!Object.values(trouve).some(Boolean)) return json({ error: "Aucune donnée reconnue : ce fichier ne ressemble pas à une sauvegarde « MAXI BACKUP KEYRVILLE ».", ignores: bk.ignores }, 422);

    const rapport = {}, ident = [], warn = [];
    const run = async (nom, fn) => { if (!trouve[nom] || !only.includes(nom)) return; try { rapport[nom] = await fn(); } catch (e) { rapport[nom] = { erreur: e instanceof Err ? e.message : "Erreur serveur." }; if (!(e instanceof Err)) console.error("restore", nom, e); } };
    await run("sirius", () => sirius(bk, mode, dry));
    await run("banque", () => banque(bk, mode, dry, ident));
    await run("kvmess", () => kvmess(bk, mode, dry, ident, warn));
    await run("keyrposte", () => keyrposte(bk, mode, dry, warn));
    await run("identites", () => identites(bk, mode, dry, warn));
    if (!dry) {
      const faits = Object.keys(rapport).filter((k) => !rapport[k].erreur);
      if (faits.length) await journal(u.name, "admin_restauration", `Restauration d'une sauvegarde (${mode}) : ${faits.join(", ")}`);
    }
    return json({ ok: true, dryRun: dry, mode, trouve, rapport, avertissements: warn.concat(bk.ignores), identifiants: dry ? [] : ident });
  } catch (e) {
    if (e instanceof Err) return json({ error: e.message }, e.status);
    console.error("restore", e); return json({ error: "Erreur serveur." }, 500);
  }
};
export const config = { path: "/api/restore" };
