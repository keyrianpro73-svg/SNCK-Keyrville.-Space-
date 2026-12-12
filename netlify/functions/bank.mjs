// Banque KR côté serveur : comptes, soldes et transactions centralisés (Netlify Blobs).
//  GET  /api/bank?action=state                     -> état de l'utilisateur connecté (admin : tous les comptes)
//  POST /api/bank {action:"login"|"logout"|"transfer"|"profile"|"password"|"admin_funds"|"central_transfer"|"admin_create"|"admin_delete"|"admin_setpwd"|"admin_reset"|"import"}
//  POST /api/bank {action:"transaction", numeroCarte, nomComplet, montant, justificatif}   (équivalent serveur du module BanqueKR.transaction)
import crypto from "node:crypto";
import { json, hashPwd, throttle, safeEq, configOk, notConfigured } from "./_lib/core.mjs";
import { bankStore, ensureBank, updBank, applyTx, newId, round2, Err, signTok, readTok, getCookie, setCookie } from "./_lib/kr.mjs";

const COOKIE = "kr_auth", TTL = 8 * 3600;
const view = (u) => ({ id: u.id, username: u.username, fullName: u.fullName, cardNumber: u.cardNumber, balance: u.balance, role: u.role, createdAt: u.createdAt });
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : NaN; };

async function meFrom(req, db) {
  const t = readTok(getCookie(req, COOKIE));
  return t && t.u ? (db.users.find((u) => u.id === t.u) || null) : null;
}
function stateFor(db, me) {
  const out = { me: view(me), transactions: db.transactions.filter((t) => t.userId === me.id).map(({ ref, ...t }) => t) };
  if (me.role === "admin") { out.users = db.users.map(view); out.total = round2(db.users.reduce((a, u) => a + u.balance, 0)); }
  return out;
}
function cardUnique(users) {
  for (;;) {
    const c = `KR73 ${1000 + crypto.randomInt(9000)} ${1000 + crypto.randomInt(9000)}`;
    if (!users.some((u) => u.cardNumber === c)) return c;
  }
}
const needAdmin = (me) => { if (me.role !== "admin") throw new Err("Réservé à l'administrateur.", 403); };

export default async (req) => {
  if (!configOk()) return notConfigured();
  try {
    let b = {};
    if (req.method === "POST") { try { b = await req.json(); } catch { /* vide */ } }
    const action = b.action || new URL(req.url).searchParams.get("action") || "state";
    const db0 = await ensureBank();

    /* --- module « Hub » : débit/crédit par N° de carte + nom (compatible BanqueKR.transaction) --- */
    if (action === "transaction") {
      const th = await throttle(req, "bank-tx", 10);
      if (th.blocked) return json({ succes: false, message: "Trop de tentatives. Réessaie dans 15 minutes." }, 429);
      const res = await updBank((db) => {
        const r = applyTx(db, { numeroCarte: b.numeroCarte, nomComplet: b.nomComplet, nomPrenom: b.nomPrenom, montant: b.montant, justificatif: b.justificatif });
        if (!r.succes) return { abort: true, r };
        return { r };
      });
      if (!res.r.succes) { if (/Vérification refusée/.test(res.r.message)) await th.fail(); return json({ succes: false, message: res.r.message }); }
      const { userId, ...pub } = res.r; return json(pub);
    }

    if (action === "login") {
      const th = await throttle(req, "bank-login", 8);
      if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
      const u = db0.users.find((x) => x.username.toLowerCase() === String(b.username || "").trim().toLowerCase());
      if (!u || !safeEq(await hashPwd(String(b.password || ""), u.salt), u.hash)) { await th.fail(); throw new Err("Identifiant ou mot de passe incorrect.", 401); }
      await th.reset();
      return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, signTok({ u: u.id }, TTL), TTL) });
    }
    if (action === "logout") return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, "", 0) });

    const me = await meFrom(req, db0);
    if (!me) throw new Err("Connexion requise.", 401);
    if (action === "state") return json(stateFor(db0, me));

    let msg = "", dup = false;
    const out = await updBank(async (db) => {
      const cur = db.users.find((u) => u.id === me.id);
      if (!cur) throw new Err("Compte introuvable.", 401);
      const bad = (m, s = 400) => { throw new Err(m, s); };

      if (action === "transfer") {
        const raw = String(b.target || "").trim(), cc = raw.replace(/\s+/g, "").toUpperCase(), amount = num(b.amount), reason = String(b.reason || "").trim();
        if (!raw || !reason) bad("Veuillez remplir le destinataire et le justificatif.");
        if (!(amount > 0)) bad("Montant invalide.");
        if (cur.balance < amount) bad("Solde insuffisant pour effectuer ce virement.");
        const rec = db.users.find((u) => u.cardNumber.replace(/\s+/g, "").toUpperCase() === cc || u.username.toLowerCase() === raw.toLowerCase());
        if (!rec) bad("Aucun compte trouvé avec ce numéro de carte ou cet identifiant.");
        if (rec.id === cur.id) bad("Vous ne pouvez pas vous faire un virement à vous-même.");
        cur.balance = round2(cur.balance - amount); rec.balance = round2(rec.balance + amount);
        const d = new Date().toISOString();
        db.transactions.push({ id: newId("tx") + "_s", userId: cur.id, type: "debit", amount: round2(amount), reason: `Virement vers ${rec.fullName} (${rec.cardNumber}) — ${reason}`, author: cur.fullName, date: d });
        db.transactions.push({ id: newId("tx") + "_r", userId: rec.id, type: "credit", amount: round2(amount), reason: `Virement reçu de ${cur.fullName} — ${reason}`, author: cur.fullName, date: d });
        msg = `Virement de ${round2(amount).toFixed(2)} KR envoyé à ${rec.fullName} !`;
      } else if (action === "central_transfer") {
        /* Bridge Minecraft : virement atomique bkbe <-> compte cible, idempotent via requestId. */
        /* Autorisé pour le rôle admin OU pour le compte central bkbe lui-même. */
        if (cur.role !== "admin" && cur.username.toLowerCase() !== "bkbe") throw new Err("Réservé à l'administrateur ou au compte bkbe.", 403);
        const requestId = String(b.requestId || "").trim(), dir = String(b.direction || ""), input = String(b.target || "").trim();
        const amount = num(b.amount), reason = String(b.reason || "").trim();
        if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) bad("Identifiant de transaction invalide.");
        if (dir !== "add" && dir !== "remove") bad("Sens de transaction invalide.");
        if (!input || input.length > 100) bad("Compte cible invalide.");
        if (!(amount > 0) || amount > 1000000 || round2(amount) !== amount) bad("Montant invalide.");
        if (!reason || reason.length > 300) bad("Justificatif obligatoire (300 caractères maximum).");

        db.bridgeRequests = db.bridgeRequests || [];
        if (db.bridgeRequests.some((x) => x.requestId === requestId)) {
          dup = true; msg = "Demande déjà traitée.";
        } else {
          const central = db.users.find((u) => u.username.toLowerCase() === "bkbe");
          if (!central) bad("Compte central bkbe introuvable.");
          const cc = input.replace(/\s+/g, "").toUpperCase();
          const tgt = db.users.find((u) => u.username.toLowerCase() === input.toLowerCase() || String(u.cardNumber).replace(/\s+/g, "").toUpperCase() === cc);
          if (!tgt) bad("Compte cible introuvable.");
          if (tgt.id === central.id) bad("Le compte cible ne peut pas être bkbe.");

          const src = dir === "add" ? central : tgt, dst = dir === "add" ? tgt : central;
          if (src.balance < amount) bad(`Solde insuffisant sur le compte ${src.username} (${src.balance.toFixed(2)} KR).`);
          src.balance = round2(src.balance - amount); dst.balance = round2(dst.balance + amount);

          const d = new Date().toISOString(), id = newId("tx");
          db.transactions.push({ id: id + "_bd", userId: src.id, type: "debit", amount: round2(amount), reason: `Bridge Minecraft — ${reason}`, author: cur.username, date: d });
          db.transactions.push({ id: id + "_bc", userId: dst.id, type: "credit", amount: round2(amount), reason: `Bridge Minecraft — ${reason}`, author: cur.username, date: d });
          db.bridgeRequests.push({ requestId, transactionId: id, direction: dir, amount: round2(amount), date: d });
          if (db.bridgeRequests.length > 5000) db.bridgeRequests = db.bridgeRequests.slice(-5000);
          msg = `Transfert Banque KR confirmé : ${round2(amount).toFixed(2)} KR ${dir === "add" ? "de bkbe vers" : "de"} ${tgt.fullName}${dir === "add" ? "" : " vers bkbe"}.`;
        }
      } else if (action === "profile") {
        const n = String(b.fullName || "").trim().slice(0, 80);
        if (!n) bad("Le Nom et Prénom ne peuvent pas être vides.");
        cur.fullName = n; msg = "Nom et Prénom mis à jour avec succès !";
      } else if (action === "password") {
        if (!safeEq(await hashPwd(String(b.old || ""), cur.salt), cur.hash)) bad("Mot de passe actuel incorrect.");
        const np = String(b.next || "").trim();
        if (np.length < 6) bad("Le nouveau mot de passe doit contenir au moins 6 caractères.");
        if (np !== String(b.confirm || "").trim()) bad("Les nouveaux mots de passe ne correspondent pas.");
        cur.salt = crypto.randomBytes(16).toString("hex"); cur.hash = await hashPwd(np, cur.salt); msg = "Mot de passe mis à jour.";
      } else if (action === "admin_funds") {
        needAdmin(cur);
        const t = db.users.find((u) => u.id === b.targetUserId), amount = num(b.amount), reason = String(b.reason || "").trim();
        if (!reason) bad("Opération refusée : le justificatif est obligatoire !");
        if (!(amount > 0)) bad("Veuillez saisir un montant supérieur à 0 KR.");
        if (!t) bad("Compte cible introuvable.");
        const add = b.fund === "add";
        if (!add && t.balance < amount) bad(`Solde insuffisant sur le compte de ${t.fullName} (${t.balance.toFixed(2)} KR).`);
        t.balance = round2(t.balance + (add ? amount : -amount));
        db.transactions.push({ id: newId("tx"), userId: t.id, type: add ? "credit" : "debit", amount: round2(amount), reason, author: cur.username, date: new Date().toISOString() });
        msg = `${round2(amount).toFixed(2)} KR ${add ? "ajoutés au" : "retirés du"} compte de ${t.fullName}.`;
      } else if (action === "admin_create") {
        needAdmin(cur);
        const username = String(b.username || "").trim(), fullName = String(b.fullName || "").trim(), pw = String(b.password || "").trim(), init = round2(num(b.initial) || 0);
        if (!username || !fullName || !pw) bad("Veuillez remplir tous les champs.");
        if (!/^[\p{L}\p{N}_.\-]{2,32}$/u.test(username)) bad("Identifiant invalide (2 à 32 caractères, sans espace).");
        if (pw.length < 6) bad("Mot de passe : 6 caractères minimum.");
        if (init < 0) bad("Le solde initial ne peut pas être négatif.");
        if (db.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) bad(`L'identifiant "${username}" existe déjà.`);
        const salt = crypto.randomBytes(16).toString("hex");
        const nu = { id: newId("u"), username, fullName, salt, hash: await hashPwd(pw, salt), role: "client", balance: init, cardNumber: cardUnique(db.users), createdAt: new Date().toLocaleDateString("fr-FR") };
        db.users.push(nu);
        if (init > 0) db.transactions.push({ id: newId("tx") + "_init", userId: nu.id, type: "credit", amount: init, reason: "Ouverture de compte (Dépôt initial)", author: cur.username, date: new Date().toISOString() });
        msg = `Compte créé pour ${fullName} — Carte : ${nu.cardNumber}`;
      } else if (action === "admin_delete") {
        needAdmin(cur);
        const t = db.users.find((u) => u.id === b.userId);
        if (!t || t.username === "Keke73") bad("Ce compte ne peut pas être supprimé.");
        db.users = db.users.filter((u) => u.id !== t.id); db.transactions = db.transactions.filter((x) => x.userId !== t.id);
        msg = `Compte de ${t.fullName} supprimé.`;
      } else if (action === "admin_setpwd") {
        needAdmin(cur);
        const t = db.users.find((u) => u.id === b.userId), pw = String(b.password || "").trim();
        if (!t) bad("Compte introuvable."); if (pw.length < 6) bad("Mot de passe : 6 caractères minimum.");
        t.salt = crypto.randomBytes(16).toString("hex"); t.hash = await hashPwd(pw, t.salt); msg = `Mot de passe de ${t.username} modifié.`;
      } else if (action === "admin_reset") {
        needAdmin(cur);
        const keep = db.users.find((u) => u.username === "Keke73");
        db.users = [{ ...keep, balance: 0 }]; db.transactions = []; msg = "Banque réinitialisée à zéro (Keke73 : 0,00 KR).";
      } else if (action === "import") {
        /* migration unique des données du navigateur (banque_kr_hub_v1) : ajoute les comptes absents */
        needAdmin(cur);
        const src = b.data || {}; let n = 0;
        for (const u of Array.isArray(src.users) ? src.users : []) {
          if (!u || !u.username || !u.fullName || !u.password || !u.cardNumber) continue;
          if (db.users.some((x) => x.username.toLowerCase() === String(u.username).toLowerCase() || x.cardNumber === u.cardNumber)) continue;
          const salt = crypto.randomBytes(16).toString("hex");
          const nu = { id: newId("u"), username: String(u.username).slice(0, 32), fullName: String(u.fullName).slice(0, 80), salt, hash: await hashPwd(String(u.password), salt), role: "client", balance: round2(num(u.balance) || 0), cardNumber: String(u.cardNumber), createdAt: String(u.createdAt || "") };
          db.users.push(nu); n++;
          for (const t of (src.transactions || []).filter((x) => x.userId === u.id)) db.transactions.push({ id: newId("tx"), userId: nu.id, type: t.type === "credit" ? "credit" : "debit", amount: round2(num(t.amount) || 0), reason: String(t.reason || "").slice(0, 300), author: String(t.author || "Import"), date: t.date || new Date().toISOString() });
        }
        msg = `${n} compte(s) importé(s). Les mots de passe sont conservés (mais stockés chiffrés).`;
      } else bad("Action inconnue.");
      return { fresh: stateFor(db, db.users.find((u) => u.id === me.id) || cur) };
    });
    return json({ ...out.fresh, message: msg, ...(dup ? { duplicate: true } : {}) });
  } catch (e) {
    if (e instanceof Err) return json({ error: e.message }, e.status);
    console.error("bank", e); return json({ error: "Erreur serveur." }, 500);
  }
};
export const config = { path: "/api/bank" };
