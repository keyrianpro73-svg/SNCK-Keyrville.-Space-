// Keyrvilimo côté serveur : comptes, annonces, photos, messagerie, locations, paiements (Netlify Blobs).
//  GET  /api/kv?action=sync        -> instantané des données visibles par l'utilisateur
//  GET  /api/kv?photo=<clé>        -> image d'une annonce
//  POST /api/kv {action:"register|login|logout|listing|owner_action|end_rental|start_conv|send_msg|read|pay"}
import { notifier } from "./_lib/notif.mjs";
import { verifierCarte } from "./_lib/idsignup.mjs";
import crypto from "node:crypto";
import { S, json, hashPwd, throttle, safeEq, configOk, notConfigured } from "./_lib/core.mjs";
import { bankStore, ensureBank, updBank, applyTx, findUser, update, newId, round2, Err, signTok, readTok, getCookie, setCookie } from "./_lib/kr.mjs";

const COOKIE = "kv_auth", TTL = 7 * 24 * 3600, LOCK_MS = 60000;
const KV = () => S("kv"), PH = () => S("kvphotos");
const get = async (k, def) => (await KV().get(k, { type: "json" })) ?? def;
const upd = (k, fn) => update(KV(), k, () => [], fn);
const str = (v, max) => String(v == null ? "" : v).trim().slice(0, max);
const EMAIL = /^[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+$/;

async function authUser(req) {
  const t = readTok(getCookie(req, COOKIE));
  if (!t || !t.u) return null;
  return (await get("users", [])).find((u) => u.id === t.u) || null;
}
const needMe = (me) => { if (!me) throw new Err("Connexion requise.", 401); return me; };

/* ---------- instantané ---------- */
async function snapshot(me) {
  const [users, listings, rentals, txs, convs] = await Promise.all([get("users", []), get("listings", []), get("rentals", []), get("txs", []), get("convs", [])]);
  const mine = (l) => me && (l.ownerId === me.id);
  const pubL = (l) => {
    const { creditCard, creditName, reservedBy, reservedAt, txId, ...p } = l;
    return mine(l) ? { ...p, creditCard, creditName } : p;
  };
  const vis = listings.filter((l) => l.status === "active" || l.status === "reserved" || (me && (l.ownerId === me.id || l.buyerId === me.id)));
  const myRentals = me ? rentals.filter((r) => r.tenantId === me.id || r.ownerId === me.id).map(({ creditCard, creditName, payLock, ...r }) => r) : [];
  const myTx = me ? txs.filter((t) => t.buyerId === me.id || t.ownerId === me.id) : [];
  const myConvs = me ? convs.filter((c) => c.a === me.id || c.b === me.id) : [];
  const withMsgs = await Promise.all(myConvs.map(async (c) => ({ ...c, messages: await get("msgs_" + c.id, []) })));
  return {
    me: me ? { id: me.id, name: me.name, email: me.email, created: me.created } : null,
    users: users.map((u) => ({ id: u.id, name: u.name })),
    listings: vis.map(pubL), rentals: myRentals, transactions: myTx, convs: withMsgs,
  };
}

/* ---------- photos ---------- */
const DATAURL = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
async function storePhotos(list, previous, ownerId) {
  if (!Array.isArray(list) || list.length < 2) throw new Err("Ajoute au moins deux photos.");
  if (list.length > 8) throw new Err("Maximum 8 photos.");
  const keys = [];
  for (const p of list) {
    if (typeof p !== "string") throw new Err("Photo invalide.");
    if (DATAURL.test(p)) {
      if (p.length > 700000) throw new Err("Une photo est trop lourde.");
      const key = newId("ph");
      await PH().set(key, p.slice("data:image/jpeg;base64,".length), { metadata: { owner: ownerId } });
      keys.push(key);
    } else if (previous.includes(p)) keys.push(p);
    else throw new Err("Photo invalide.");
  }
  return keys;
}
const dropPhotos = (keys) => Promise.all((keys || []).map((k) => PH().delete(k).catch(() => {})));

/* ---------- paiements : réservation -> débit+crédit atomiques -> finalisation ---------- */
async function abandon(txId, message) {
  await upd("listings", (arr) => { for (const l of arr) if (l.status === "reserved" && l.txId === txId) { l.status = "active"; delete l.reservedBy; delete l.reservedAt; delete l.txId; } return {}; });
  await upd("rentals", (arr) => { for (const r of arr) if (r.payLock && r.payLock.tx === txId) delete r.payLock; return {}; });
  await upd("txs", (arr) => { const t = arr.find((x) => x.id === txId); if (t && t.status === "pending") { t.status = "failed"; t.bankMsg = message; } return {}; });
}
async function finalize(txId) {
  const tx = (await get("txs", [])).find((t) => t.id === txId);
  if (!tx || tx.status === "ok") return;
  if (tx.rawKind === "loyer") {
    await upd("rentals", (arr) => { const r = arr.find((x) => x.id === tx.rentalId); if (r && !r.payments.some((p) => p.txId === txId)) r.payments.push({ n: r.payments.length, date: tx.date, amount: tx.amount, txId }); if (r) delete r.payLock; return {}; });
  } else {
    const l = (await get("listings", [])).find((x) => x.id === tx.listingId);
    await upd("listings", (arr) => { const x = arr.find((y) => y.id === tx.listingId); if (x) { x.status = tx.rawKind === "achat" ? "sold" : "rented"; if (tx.rawKind === "achat") x.buyerId = tx.buyerId; x.updated = Date.now(); delete x.reservedBy; delete x.reservedAt; delete x.txId; } return {}; });
    if (tx.rawKind === "location" && l) {
      await upd("rentals", (arr) => { if (!arr.some((r) => r.id === "r_" + txId)) arr.push({ id: "r_" + txId, listingId: l.id, listingTitle: l.title, location: l.location, tenantId: tx.buyerId, tenantName: tx.buyerName, ownerId: l.ownerId, ownerName: tx.ownerName, creditCard: l.creditCard, creditName: l.creditName, rent: tx.amount, start: tx.date, status: "active", payments: [{ n: 0, date: tx.date, amount: tx.amount, txId }] }); return {}; });
    }
  }
  await upd("txs", (arr) => { const t = arr.find((x) => x.id === txId); if (t) { t.status = "ok"; t.bankMsg = "Paiement validé"; } return {}; });
}
/* paiements restés bloqués (plantage, coupure) : on regarde dans la banque si le débit a eu lieu */
async function reconcile() {
  const now = Date.now();
  const [ls, rs] = await Promise.all([get("listings", []), get("rentals", [])]);
  const stale = [...ls.filter((l) => l.status === "reserved" && now - l.reservedAt > LOCK_MS).map((l) => l.txId), ...rs.filter((r) => r.payLock && now - r.payLock.at > LOCK_MS).map((r) => r.payLock.tx)].filter(Boolean);
  if (!stale.length) return;
  const bank = (await bankStore().get("bank", { type: "json" })) || { transactions: [] };
  for (const id of new Set(stale)) {
    if (bank.transactions.some((t) => t.ref === id && t.type === "debit")) await finalize(id);
    else await abandon(id, "Paiement interrompu : aucun débit effectué.");
  }
}

async function pay(req, me, b) {
  const kind = b.kind, card = str(b.card, 40), name = str(b.name, 80);
  if (!["achat", "location", "loyer"].includes(kind)) throw new Err("Type de transaction invalide.");
  if (!card || !name) throw new Err("Renseigne le nom et le numéro de carte Banque KR.");
  const th = await throttle(req, "kv-card", 10);
  if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
  const reqId = /^[\w-]{8,60}$/.test(b.reqId || "") ? b.reqId : newId("rq");
  const txId = "KVTX_" + reqId.replace(/[^\w]/g, "").toUpperCase().slice(0, 28);
  const old = (await get("txs", [])).find((t) => t.id === txId);
  if (old) { if (old.status === "ok") return { ok: true, msg: "Paiement déjà enregistré.", txId }; throw new Err("Cette requête a déjà été traitée. Recommence."); }
  await reconcile();

  /* 1. réservation (le bien ne peut plus être pris par un autre) */
  let ctx;
  if (kind === "loyer") {
    const r = await upd("rentals", (arr) => {
      const R = arr.find((x) => x.id === b.rentalId);
      if (!R || R.status !== "active" || R.tenantId !== me.id) return { abort: true, err: "Cette location n'est plus active." };
      if (R.payLock && Date.now() - R.payLock.at < LOCK_MS) return { abort: true, err: "Un paiement est déjà en cours pour cette location." };
      if (R.payments.length !== Number(b.expectedN)) return { abort: true, err: "Ce loyer a déjà été payé ou la location a changé. Actualise la page." };
      if (round2(R.rent) !== round2(b.amount)) return { abort: true, err: "Le montant du loyer a changé. Recommence." };
      R.payLock = { at: Date.now(), tx: txId };
      return { R: { ...R } };
    });
    if (r.abort) throw new Err(r.err, 409);
    const R = r.R;
    ctx = { amount: R.rent, title: R.listingTitle, location: R.location, ownerId: R.ownerId, ownerName: R.ownerName, cc: R.creditCard, cn: R.creditName, listingId: R.listingId, rentalId: R.id };
  } else {
    const r = await upd("listings", (arr) => {
      const L = arr.find((x) => x.id === b.listingId);
      if (!L || L.status !== "active") return { abort: true, err: "Ce bien n'est plus disponible." };
      if (L.ownerId === me.id) return { abort: true, err: "Tu ne peux pas acheter ou louer ton propre bien." };
      if ((L.type === "vente") !== (kind === "achat")) return { abort: true, err: "Le type d'annonce a changé. Recommence." };
      if (round2(L.price) !== round2(b.amount)) return { abort: true, err: "Le prix a changé depuis l'affichage. Recommence." };
      if (!L.creditCard || !L.creditName) return { abort: true, err: "Le propriétaire n'a pas renseigné de compte à créditer." };
      L.status = "reserved"; L.reservedBy = me.id; L.reservedAt = Date.now(); L.txId = txId;
      return { L: { ...L } };
    });
    if (r.abort) throw new Err(r.err, 409);
    const L = r.L, owner = (await get("users", [])).find((u) => u.id === L.ownerId);
    ctx = { amount: L.price, title: L.title, location: L.location, ownerId: L.ownerId, ownerName: owner ? owner.name : "Propriétaire", cc: L.creditCard, cn: L.creditName, listingId: L.id };
  }
  const amount = round2(ctx.amount);
  const rea = { achat: ["Achat immobilier — ", "Vente immobilière — "], location: ["Premier mois de location — ", "Premier mois de loyer reçu — "], loyer: ["Loyer mensuel — ", "Loyer mensuel reçu — "] }[kind];
  const reasonD = rea[0] + ctx.title, reasonC = rea[1] + ctx.title;
  const date = new Date().toISOString();
  await upd("txs", (arr) => { arr.push({ id: txId, rawKind: kind, kind: kind === "location" ? "premier_loyer" : kind, listingId: ctx.listingId, rentalId: ctx.rentalId || null, listingTitle: ctx.title, location: ctx.location, buyerId: me.id, buyerName: me.name, ownerId: ctx.ownerId, ownerName: ctx.ownerName, amount, reason: reasonD, status: "pending", date, bankMsg: "" }); return {}; });

  /* 2. débit de l'acheteur + crédit du propriétaire, dans UNE seule écriture de la banque */
  let res;
  try {
    res = await updBank((db) => {
      const d = applyTx(db, { numeroCarte: card, nomComplet: name, montant: -amount, justificatif: reasonD, author: "Keyrvilimo", ref: txId });
      if (!d.succes) return { abort: true, r: d };
      const c = applyTx(db, { numeroCarte: ctx.cc, nomComplet: ctx.cn, montant: amount, justificatif: reasonC, author: "Keyrvilimo", ref: txId });
      if (!c.succes) return { abort: true, r: { succes: false, message: "Le compte du propriétaire ne peut pas être crédité : " + c.message + " Aucun débit effectué." } };
      if (c.userId === d.userId) return { abort: true, r: { succes: false, message: "Tu ne peux pas te payer toi-même. Aucun débit effectué." } };
      return { r: d };
    });
  } catch (e) {
    /* état inconnu : on ne libère rien, la réconciliation tranchera d'après l'historique bancaire */
    throw new Err("Le paiement est en cours de vérification. Réessaie dans une minute ; rien n'est perdu (réf. " + txId + ").", 503);
  }
  if (!res.r.succes) {
    if (/Vérification refusée/.test(res.r.message)) await th.fail();
    await abandon(txId, res.r.message);
    return { ok: false, msg: res.r.message };
  }
  await finalize(txId);
  return { ok: true, msg: res.r.message, txId };
}

/* ---------- gestionnaire ---------- */
export default async (req) => {
  if (!configOk()) return notConfigured();
  try {
    const url = new URL(req.url);
    if (req.method === "GET") {
      const key = url.searchParams.get("photo");
      if (key) {
        if (!/^[\w-]{8,80}$/.test(key)) return new Response("Introuvable", { status: 404 });
        const b64 = await PH().get(key, { type: "text" });
        if (!b64) return new Response("Introuvable", { status: 404 });
        return new Response(Buffer.from(b64, "base64"), { headers: { "Content-Type": "image/jpeg", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" } });
      }
      const me = await authUser(req);
      await reconcile();
      return json(await snapshot(me));
    }
    if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
    let b = {}; try { b = await req.json(); } catch { /* vide */ }
    const a = b.action;

    if (a === "register") {
      const th = await throttle(req, "kv-reg", 10);
      if (th.blocked) throw new Err("Trop de tentatives. Réessaie plus tard.", 429);
      const carte = b.identite ? await verifierCarte(req, b.identite) : null;
      const name = carte ? carte.fullName : str(b.name, 60), email = str(b.email, 120).toLowerCase(), pw = String(b.password || "");
      if (name.length < 2) throw new Err("Indique ton nom et prénom.");
      if (!EMAIL.test(email)) throw new Err("Adresse e-mail invalide.");
      if (pw.length < 6) throw new Err("Mot de passe : 6 caractères minimum.");
      const salt = crypto.randomBytes(16).toString("hex"), u = { id: newId("u"), name, email, salt, hash: await hashPwd(pw, salt), created: new Date().toISOString(), ...(carte ? { idNumber: carte.idNumber } : {}) };
      const r = await upd("users", (arr) => { if (arr.some((x) => x.email === email || (carte && x.idNumber === carte.idNumber))) return { abort: true }; arr.push(u); return {}; });
      if (r.abort) { await th.fail(); throw new Err("Un compte existe déjà avec cet e-mail."); }
      return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, signTok({ u: u.id }, TTL), TTL) });
    }
    if (a === "login") {
      const th = await throttle(req, "kv-login", 8);
      if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
      const email = str(b.email, 120).toLowerCase(), u = (await get("users", [])).find((x) => x.email === email);
      if (!u || !safeEq(await hashPwd(String(b.password || ""), u.salt), u.hash)) { await th.fail(); throw new Err("E-mail ou mot de passe incorrect.", 401); }
      await th.reset();
      return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, signTok({ u: u.id }, TTL), TTL) });
    }
    if (a === "logout") return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, "", 0) });

    const me = needMe(await authUser(req));

    if (a === "listing") {
      const title = str(b.title, 100), description = str(b.description, 4000), location = str(b.location, 120), price = round2(b.price);
      const type = b.type, mode = b.contactMode, cv = str(b.contactValue, 120), cName = str(b.creditName, 80).replace(/\s+/g, " "), cCard = str(b.creditCard, 30);
      if (!title || !description || !location) throw new Err("Titre, description et localisation sont obligatoires.");
      if (!(price > 0)) throw new Err("Indique un prix supérieur à 0.");
      if (!["vente", "location"].includes(type)) throw new Err("Type d'annonce invalide.");
      if (!["msg", "email", "tel"].includes(mode)) throw new Err("Moyen de contact invalide.");
      if (mode === "email" && !EMAIL.test(cv)) throw new Err("Adresse e-mail de contact invalide.");
      if (mode === "tel" && !/^[+0-9 ().-]{6,20}$/.test(cv)) throw new Err("Numéro de téléphone de contact invalide.");
      if (cName.length < 2 || !/^[A-Za-z0-9 ]{6,30}$/.test(cCard)) throw new Err("Compte Banque KR à créditer invalide.");
      const th = await throttle(req, "kv-card", 10);
      if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
      if (!findUser(await ensureBank(), cCard, cName)) { await th.fail(); throw new Err("Compte Banque KR à créditer introuvable : vérifie le numéro de carte et le nom."); }
      const prev = b.id ? ((await get("listings", [])).find((l) => l.id === b.id && l.ownerId === me.id) || null) : null;
      if (b.id && !prev) throw new Err("Tu ne peux modifier que tes propres annonces.", 403);
      if (prev && !["active", "hidden"].includes(prev.status)) throw new Err("Ce bien est vendu, loué ou en cours de paiement : il ne peut pas être modifié.");
      const photos = await storePhotos(b.photos, prev ? prev.photos : [], me.id);
      const f = { title, description, location, price, type, photos, contactMode: mode, contactValue: mode === "msg" ? "" : cv, creditName: cName, creditCard: cCard, updated: Date.now() };
      let id = prev ? prev.id : newId("l"), removed = [];
      const r = await upd("listings", (arr) => {
        if (prev) {
          const l = arr.find((x) => x.id === prev.id);
          if (!l || l.ownerId !== me.id || !["active", "hidden"].includes(l.status)) return { abort: true };
          removed = l.photos.filter((k) => !photos.includes(k)); Object.assign(l, f);
        } else arr.push({ id, ownerId: me.id, status: "active", created: Date.now(), ...f });
        return {};
      });
      if (r.abort) { await dropPhotos(photos.filter((k) => !(prev && prev.photos.includes(k)))); throw new Err("Ce bien ne peut plus être modifié."); }
      await dropPhotos(removed);
      return json({ ok: true, id });
    }

    if (a === "owner_action") {
      const op = b.op; if (!["hide", "show", "del"].includes(op)) throw new Err("Action inconnue.");
      let gone = [];
      const r = await upd("listings", (arr) => {
        const i = arr.findIndex((x) => x.id === b.id), l = arr[i];
        if (!l || l.ownerId !== me.id) return { abort: true, err: "Action non autorisée." };
        if (op === "hide" && l.status !== "active") return { abort: true, err: "Ce bien ne peut pas être masqué." };
        if (op === "show" && l.status !== "hidden") return { abort: true, err: "Cette annonce n'est pas masquée." };
        if (op === "del" && !["active", "hidden"].includes(l.status)) return { abort: true, err: "Ce bien est vendu, loué ou en cours de paiement." };
        if (op === "del") { gone = l.photos; arr.splice(i, 1); } else { l.status = op === "hide" ? "hidden" : "active"; l.updated = Date.now(); }
        return {};
      });
      if (r.abort) throw new Err(r.err, 403);
      await dropPhotos(gone); return json({ ok: true });
    }

    if (a === "end_rental") {
      let lid;
      const r = await upd("rentals", (arr) => {
        const R = arr.find((x) => x.id === b.id);
        if (!R || R.ownerId !== me.id || R.status !== "active") return { abort: true };
        if (R.payLock && Date.now() - R.payLock.at < LOCK_MS) return { abort: true, err: "Un paiement de loyer est en cours." };
        R.status = "ended"; R.end = new Date().toISOString(); lid = R.listingId; return {};
      });
      if (r.abort) throw new Err(r.err || "Action non autorisée.", 403);
      await upd("listings", (arr) => { const l = arr.find((x) => x.id === lid); if (l && l.status === "rented") { l.status = "active"; l.updated = Date.now(); } return {}; });
      return json({ ok: true });
    }

    if (a === "start_conv") {
      const l = (await get("listings", [])).find((x) => x.id === b.listingId);
      if (!l || l.status === "hidden" || l.ownerId === me.id) throw new Err("Conversation impossible.");
      let id;
      await upd("convs", (arr) => { let c = arr.find((x) => x.listingId === l.id && x.a === me.id && x.b === l.ownerId); if (!c) { c = { id: newId("c"), listingId: l.id, listingTitle: l.title, a: me.id, b: l.ownerId, created: Date.now(), reads: {}, lastAt: Date.now() }; arr.push(c); } id = c.id; return {}; });
      return json({ ok: true, id });
    }
    if (a === "send_msg") {
      const text = str(b.text, 2000); if (!text) throw new Err("Message vide.");
      const c = (await get("convs", [])).find((x) => x.id === b.convId);
      if (!c || (c.a !== me.id && c.b !== me.id)) throw new Err("Conversation non autorisée.", 403);
      const now = Date.now();
      await upd("msgs_" + c.id, (arr) => { arr.push({ from: me.id, text, date: now }); if (arr.length > 500) arr.splice(0, arr.length - 500); return {}; });
      await upd("convs", (arr) => { const x = arr.find((y) => y.id === c.id); if (x) { x.lastAt = now; x.reads = x.reads || {}; x.reads[me.id] = now; } return {}; });
      await notifier({ app: "keyrvilimo", id: c.a === me.id ? c.b : c.a }, `Keyrvilimo : nouveau message (${c.listingTitle})`, text);
      return json({ ok: true });
    }
    if (a === "read") {
      await upd("convs", (arr) => { const x = arr.find((y) => y.id === b.convId); if (x && (x.a === me.id || x.b === me.id)) { x.reads = x.reads || {}; x.reads[me.id] = Date.now(); } return {}; });
      return json({ ok: true });
    }
    if (a === "pay") return json(await pay(req, me, b));
    throw new Err("Action inconnue.");
  } catch (e) {
    if (e instanceof Err) return json({ error: e.message }, e.status);
    console.error("kv", e); return json({ error: "Erreur serveur." }, 500);
  }
};
export const config = { path: "/api/kv" };
