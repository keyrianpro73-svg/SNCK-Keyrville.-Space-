// Keyrshop côté serveur : catalogue, stocks par magasin, comptes clients, commandes, paiement Banque KR, espace du chef (KSSW).
//  GET  /api/keyrshop?action=catalog          catalogue public (magasins actifs, produits en vente, disponibilité par magasin)
//  GET  /api/keyrshop?photo=<produit>         photo d'un produit
//  GET  /api/keyrshop?action=me               compte client connecté + ses commandes
//  GET  /api/keyrshop?action=mgr_me | mgr_state   chef du magasin (cookie ks_mgr)
//  POST /api/keyrshop {action:"register"|"login"|"logout"|"checkout"|"cancel_request"}                       client (cookie ks_cli)
//  POST /api/keyrshop {action:"mgr_login"|"mgr_logout"|"mgr_password"|"mgr_product_save"|"mgr_product_remove"|"mgr_store_save"|"mgr_store_toggle"
//                             |"mgr_order_tracking"|"mgr_order_status"|"mgr_refund"|"mgr_restock"|"mgr_payment_resolve"}   chef
//
// Règles : prix, quantités, frais et total sont recalculés ICI ; le débit passe par le moteur Banque KR côté serveur avec une référence unique par commande
// (impossible de débiter deux fois la même commande) ; les stocks ne baissent qu'après confirmation du paiement (une réservation de 5 minutes,
// qui n'est pas une baisse de stock, empêche seulement que deux clients paient le dernier exemplaire en même temps).
import { notifier } from "./_lib/notif.mjs";
import { verifierCarte } from "./_lib/idsignup.mjs";
import { S, json, wrap, readJson, str, makeStaff, parseJpeg, jpegResponse, throttle, update, Err, round2, newId, signTok, readTok, getCookie, setCookie, bankDebit } from "./_lib/hub.mjs";
import { hashPwd, safeEq } from "./_lib/core.mjs";
import { ensureBank } from "./_lib/kr.mjs";
import crypto from "node:crypto";

const SHIPPING_FEE = 2, HOLD_MS = 5 * 60 * 1000, GRACE_MS = 60 * 1000, CLI_COOKIE = "ks_cli", CLI_TTL = 7 * 24 * 3600;
const SHOP = () => S("keyrshop"), PH = () => S("keyrshop_photos");
const staff = makeStaff({
  store: "keyrshop", cookie: "ks_mgr",
  users: { KSSW: { name: "Keyrianus Snow", role: "Chef du magasin", initials: "KS", env: ["KEYRSHOP_KSSW_PASSWORD", "KEYRVILLE_KSSW_PASSWORD"] } },
});

const emptyShop = () => ({ seq: {}, stores: [], products: [], orders: [], payments: [], history: [] });
const getShop = async () => ({ ...emptyShop(), ...((await SHOP().get("shop", { type: "json" })) || {}) });
const mut = (fn) => update(SHOP(), "shop", emptyShop, fn);
const nowIso = () => new Date().toISOString();
const money = (v) => { const n = round2(Number(v)); if (!Number.isFinite(n) || n < 0 || n > 1000000) throw new Err("Prix invalide."); return n; };
const qty = (v, max = 99) => { const n = Number(v); if (!Number.isInteger(n) || n < 1 || n > max) throw new Err("Quantité invalide."); return n; };
const stockNum = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(1000000, Math.max(0, n)) : 0; };
const refOf = (o) => "keyrshop:" + o.id;

function hist(d, actor, category, message) {
  d.history.unshift({ id: newId("his"), timestamp: nowIso(), actor, category, message });
  if (d.history.length > 5000) d.history.length = 5000;
}
function nextNumber(d) {
  const y = new Date().getUTCFullYear();
  d.seq[y] = (d.seq[y] || 0) + 1;
  return `CMD-${y}-${String(d.seq[y]).padStart(4, "0")}`;
}
const storeName = (d, id) => (d.stores.find((s) => s.id === id) || {}).name || "Magasin inconnu";
const photoUrl = (p) => `/api/keyrshop?photo=${p.id}&v=${p.photoV || 0}`;

/* ---------- réservations (pas des baisses de stock) ---------- */
function holds(d, now = Date.now()) {
  const m = new Map();
  for (const o of d.orders) if (o.state === "pending" && o.holdUntil > now) for (const it of o.items) { const k = o.storeId + "|" + it.productId; m.set(k, (m.get(k) || 0) + it.qty); }
  return m;
}
const available = (d, p, storeId, h = holds(d)) => Math.max(0, Number((p.stocks || {})[storeId] || 0) - (h.get(storeId + "|" + p.id) || 0));

/* ---------- vues ---------- */
function publicCatalog(d) {
  const h = holds(d), stores = d.stores.filter((s) => s.active).map(({ id, name, address }) => ({ id, name, address }));
  const products = d.products.filter((p) => p.active).map((p) => ({ id: p.id, name: p.name, price: p.price, photoUrl: photoUrl(p), stocks: Object.fromEntries(stores.map((s) => [s.id, available(d, p, s.id, h)])) }));
  return { stores, products, shippingFee: SHIPPING_FEE };
}
const orderView = (o, d) => ({ id: o.id, number: o.number, createdAt: o.createdAt, items: o.items, itemsTotal: o.itemsTotal, shippingFee: o.shippingFee, total: o.total, mode: o.mode, storeId: o.storeId, storeName: storeName(d, o.storeId), deliveryAddress: o.deliveryAddress, status: o.status, paid: !!o.paid, state: o.state, tracking: o.tracking || "", cancelRequested: !!o.cancelRequested, cancelStatus: o.cancelStatus || "", paymentRef: o.paymentRef || "" });
// Le chef ne voit jamais le compte du client : seulement ce qu'il faut pour préparer / livrer (nom du destinataire pour une livraison).
const mgrOrderView = (o, d) => ({ ...orderView(o, d), recipientName: o.mode === "delivery" ? o.recipientName : "", restocked: !!o.restocked, stockWarning: !!o.stockWarning, refundLogged: !!o.refundLogged });

/* ---------- comptes clients ---------- */
const getClients = async () => (await SHOP().get("clients", { type: "json" })) || [];
const cliView = (c) => ({ id: c.id, username: c.username, fullName: c.fullName, address: c.address || "", bankCard: c.bankCard || "" });
const cliCookie = (c) => setCookie(CLI_COOKIE, signTok({ c: c.id, pv: c.hash.slice(0, 16) }, CLI_TTL), CLI_TTL);
async function meClient(req) {
  const t = readTok(getCookie(req, CLI_COOKIE));
  if (!t || !t.c) return null;
  const c = (await getClients()).find((x) => x.id === t.c);
  return c && c.hash.slice(0, 16) === t.pv ? c : null;
}
const needClient = async (req) => { const c = await meClient(req); if (!c) throw new Err("Connectez-vous pour continuer.", 401); return c; };

/* ---------- paiement : application du résultat ---------- */
function applyPaid(d, o, reference) {
  if (o.state === "paid") return;
  o.state = "paid"; o.paid = true; o.paymentRef = reference; o.paidAt = nowIso();
  o.status = o.mode === "delivery" ? "Payée • En préparation Keyrposte" : "Payée • À préparer";
  for (const it of o.items) {
    const p = d.products.find((x) => x.id === it.productId);
    if (!p) { o.stockWarning = true; continue; }
    const cur = Number(p.stocks[o.storeId] || 0);
    if (cur < it.qty) o.stockWarning = true;
    p.stocks[o.storeId] = Math.max(0, cur - it.qty);
  }
  const pay = d.payments.find((x) => x.orderId === o.id);
  if (pay) { pay.status = "Réussi"; pay.ref = reference; pay.issueResolved = true; pay.message = ""; }
  hist(d, "Système", "Commande validée", `${o.number} • ${o.total} KR • Réf ${reference}${o.stockWarning ? " • ATTENTION : stock insuffisant au moment du paiement, à vérifier" : ""}`);
}
function applyFailed(d, o, state, message) {
  if (o.state === "paid") return;
  o.state = state; o.paid = false; o.status = "Non payée"; o.failMessage = message;
  const pay = d.payments.find((x) => x.orderId === o.id);
  if (pay) { pay.status = "Échoué"; pay.message = message; pay.issueResolved = false; }
  hist(d, "Système", "Paiement échoué", `${o.number} (${o.total} KR) — ${message}`);
}

/* Commandes restées « en attente » (réponse perdue, onglet fermé) : on interroge la Banque ; débit trouvé = payée, sinon expirée. Aucun nouveau débit. */
async function reconcilePending() {
  const now = Date.now(), d0 = await getShop();
  const stale = d0.orders.filter((o) => o.state === "pending" && o.holdUntil + GRACE_MS < now);
  if (!stale.length) return;
  let bank; try { bank = await ensureBank(); } catch { return; }
  const txOf = new Map(stale.map((o) => [o.id, (bank.transactions || []).find((t) => t.ref === refOf(o))]));
  await mut((d) => {
    for (const o of d.orders) {
      if (o.state !== "pending" || o.holdUntil + GRACE_MS >= now || !txOf.has(o.id)) continue;
      const tx = txOf.get(o.id);
      if (tx) applyPaid(d, o, tx.id); else applyFailed(d, o, "expired", "Paiement non confirmé par Banque KR : commande expirée, aucun débit.");
    }
  });
}

/* ---------- commande ---------- */
async function checkout(req, me, b) {
  const idem = str(b.idemKey, 64);
  if (!/^[\w-]{8,64}$/.test(idem)) throw new Err("Requête de paiement invalide : rechargez la page.");
  const mode = b.mode === "delivery" ? "delivery" : b.mode === "pickup" ? "pickup" : null;
  if (!mode) throw new Err("Choisissez un mode de réception.");
  const card = str(b.card, 40);
  if (!card) throw new Err("Numéro de carte KR Banque requis.");
  const want = new Map();
  for (const it of Array.isArray(b.items) ? b.items : []) want.set(str(it && it.productId, 60), (want.get(str(it && it.productId, 60)) || 0) + qty(it && it.qty));
  if (!want.size) throw new Err("Panier vide.");
  const address = str(b.deliveryAddress, 200);
  if (mode === "delivery" && !address) throw new Err("Veuillez saisir une adresse de livraison.");

  // Phase 1 : contrôle des stocks + création de la commande « en attente » avec réservation (atomique).
  const p1 = await mut((d) => {
    const prior = d.orders.find((o) => o.clientId === me.id && o.idem === idem);
    if (prior) return { abort: true, order: prior };
    const st = d.stores.find((s) => s.id === b.storeId && s.active);
    if (!st) throw new Err("Magasin indisponible : choisissez un magasin actif.");
    const h = holds(d), items = [];
    for (const [pid, q] of want) {
      const p = d.products.find((x) => x.id === pid && x.active);
      if (!p) throw new Err("Un produit du panier n'est plus en vente.", 409);
      const av = available(d, p, st.id, h);
      if (q > av) throw new Err(`Stock insuffisant pour « ${p.name} » dans ${st.name} (${av} disponible${av > 1 ? "s" : ""}).`, 409);
      items.push({ productId: p.id, name: p.name, price: p.price, qty: q });
    }
    const itemsTotal = round2(items.reduce((s, x) => s + x.price * x.qty, 0)), shippingFee = mode === "delivery" ? SHIPPING_FEE : 0;
    const o = { id: newId("ord"), number: nextNumber(d), idem, clientId: me.id, recipientName: me.fullName, items, itemsTotal, shippingFee, total: round2(itemsTotal + shippingFee), mode, storeId: st.id, deliveryAddress: mode === "delivery" ? address : "", state: "pending", paid: false, status: "En attente de paiement", tracking: "", cancelRequested: false, cancelStatus: "", refundLogged: false, paymentRef: "", createdAt: nowIso(), holdUntil: Date.now() + HOLD_MS };
    d.orders.unshift(o);
    d.payments.unshift({ id: newId("pay"), orderId: o.id, orderNumber: o.number, amount: o.total, status: "En attente", ref: "", issueResolved: false, message: "", createdAt: nowIso() });
    hist(d, "Client", "Commande créée", `${o.number} • ${o.total} KR • en attente de paiement`);
    return { order: o };
  });
  let o = p1.order;
  const done = async () => { const d = await getShop(); return d; };

  if (o.state === "paid") { const d = await done(); return { ok: true, message: `Commande ${o.number} déjà confirmée.`, order: orderView(o, d) }; }
  if (o.state === "failed" || o.state === "expired") { const d = await done(); return { ok: false, message: o.failMessage || "Paiement non validé.", order: orderView(o, d) }; }

  // Phase 2 : débit Banque KR (idempotent sur la référence de la commande).
  const res = await bankDebit(req, { card, name: me.fullName, amount: o.total, reason: `Commande Keyrshop - ${o.number}`, ref: refOf(o), author: "Keyrshop" });

  // Phase 3 : enregistrement du résultat (atomique avec la baisse des stocks).
  if (res.indeterminate) return { ok: false, pending: true, message: "Banque KR n'a pas encore confirmé le paiement. Ne payez pas à nouveau : la commande sera confirmée automatiquement si le débit a bien eu lieu (consultez « Mes commandes »).", order: orderView(o, await done()) };
  const fin = await mut((d) => {
    const cur = d.orders.find((x) => x.id === o.id);
    if (res.succes) applyPaid(d, cur, res.reference); else applyFailed(d, cur, "failed", res.message || "Paiement refusé.");
    return { order: cur };
  });
  o = fin.order;
  const d = await getShop();
  return res.succes ? { ok: true, message: `Commande ${o.number} confirmée !`, order: orderView(o, d) } : { ok: false, message: res.message || "Paiement refusé. Commande non validée.", order: orderView(o, d) };
}

/* ---------- actions ---------- */
async function clientAction(req, a, b) {
  if (a === "register") {
    const th = await throttle(req, "ks-register", 10);
    if (th.blocked) throw new Err("Trop de créations de compte. Réessaie plus tard.", 429);
    const carte = b.identite ? await verifierCarte(req, b.identite) : null;
    const username = str(b.username, 32).toLowerCase(), fullName = carte ? carte.fullName : str(b.fullName, 80), pwd = String(b.password || "");
    if (!/^[a-z0-9_.-]{3,32}$/.test(username)) throw new Err("Identifiant : 3 à 32 caractères (lettres, chiffres, point, tiret, underscore).");
    if (!fullName) throw new Err("Le nom complet est obligatoire.");
    if (pwd.length < 6) throw new Err("Le mot de passe doit contenir au moins 6 caractères.");
    const salt = crypto.randomBytes(16).toString("hex"), hash = await hashPwd(pwd, salt);
    let c;
    await update(SHOP(), "clients", () => [], (arr) => {
      if (arr.some((x) => x.username === username)) throw new Err("Cet identifiant existe déjà.", 409);
      if (carte && arr.some((x) => x.idNumber === carte.idNumber)) throw new Err("Un compte existe déjà pour cette carte.", 409);
      c = { idNumber: carte ? carte.idNumber : undefined, id: newId("cli"), username, fullName, salt, hash, address: str(b.address, 200), bankCard: str(b.bankCard, 40), createdAt: nowIso() };
      arr.push(c);
    });
    await th.fail(); // compte comme une création (limite par IP)
    return json({ client: cliView(c), message: "Compte client créé." }, 200, { "Set-Cookie": cliCookie(c) });
  }
  if (a === "login") {
    const th = await throttle(req, "ks-login", 8);
    if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
    const c = (await getClients()).find((x) => x.username === str(b.username, 32).toLowerCase());
    const ok = c ? safeEq(await hashPwd(String(b.password || ""), c.salt), c.hash) : (await hashPwd("x", "00"), false);
    if (!ok) { await th.fail(); throw new Err("Identifiant ou mot de passe incorrect.", 401); }
    await th.reset();
    return json({ client: cliView(c) }, 200, { "Set-Cookie": cliCookie(c) });
  }
  if (a === "logout") return json({ ok: true }, 200, { "Set-Cookie": setCookie(CLI_COOKIE, "", 0) });

  if (a === "checkout") return json(await checkout(req, await needClient(req), b));
  if (a === "cancel_request") {
    const me = await needClient(req);
    await mut((d) => {
      const o = d.orders.find((x) => x.id === b.orderId && x.clientId === me.id);
      if (!o || !o.paid) throw new Err("Commande introuvable.", 404);
      if (o.cancelRequested) throw new Err("Une demande d'annulation existe déjà pour cette commande.", 409);
      if (/^Annulée/.test(o.status)) throw new Err("Commande déjà annulée.", 409);
      o.cancelRequested = true; o.cancelStatus = "En attente du chef";
      hist(d, "Client", "Demande annulation", o.number);
    });
    return json({ ok: true, message: "Demande d'annulation transmise au chef du magasin." });
  }
  return null;
}

async function managerAction(req, a, b) {
  if (a === "mgr_login") { const { user, cookie } = await staff.login(req, b.id, b.password); await mut((d) => hist(d, `${user.role} (${user.id})`, "Connexion chef", "Accès espace gestion")); return json({ user }, 200, { "Set-Cookie": cookie }); }
  if (a === "mgr_logout") return json({ ok: true }, 200, { "Set-Cookie": staff.logoutCookie() });
  const me = await staff.need(req), who = `${me.role} (${me.id})`;

  if (a === "mgr_password") { const cookie = await staff.changePassword(req, me, b.old, b.next); await mut((d) => hist(d, who, "Sécurité", "Mot de passe modifié")); return json({ ok: true, message: "Mot de passe modifié." }, 200, { "Set-Cookie": cookie }); }

  if (a === "mgr_product_save") {
    const name = str(b.name, 80); if (!name) throw new Err("Le nom du produit est obligatoire.");
    const price = money(b.price), pid = b.id ? str(b.id, 60) : newId("prd"), photo = b.photo ? parseJpeg(b.photo, 700000) : null;
    if (!b.id && !photo) throw new Err("Une photo est obligatoire (une seule).");
    if (photo) await PH().set(pid, photo);
    await mut((d) => {
      let p = d.products.find((x) => x.id === pid);
      if (b.id && !p) throw new Err("Produit introuvable.", 404);
      const stocks = {}; for (const s of d.stores) stocks[s.id] = stockNum(b.stocks && b.stocks[s.id]);
      if (!p) { p = { id: pid, active: true, photoV: 0 }; d.products.unshift(p); hist(d, who, "Ajout produit", `${name} (${price} KR)`); }
      else hist(d, who, "Modification produit", `${name} (${price} KR) • stocks : ${d.stores.map((s) => `${s.name}=${stocks[s.id]}`).join(", ")}`);
      p.name = name; p.price = price; p.stocks = { ...(p.stocks || {}), ...stocks };
      if (b.id && typeof b.active === "boolean") p.active = b.active;
      if (photo) p.photoV = (p.photoV || 0) + 1;
    });
    return json({ ok: true, message: "Produit enregistré." });
  }
  if (a === "mgr_product_remove") {
    await mut((d) => { const p = d.products.find((x) => x.id === b.id); if (!p) throw new Err("Produit introuvable.", 404); p.active = false; hist(d, who, "Retrait produit", p.name); });
    return json({ ok: true, message: "Produit retiré de la vente." });
  }
  if (a === "mgr_store_save") {
    const name = str(b.name, 80), address = str(b.address, 160);
    if (!name || !address) throw new Err("Le nom et l'adresse du magasin sont obligatoires.");
    const sid = b.id ? str(b.id, 60) : newId("str");
    await mut((d) => {
      let s = d.stores.find((x) => x.id === sid);
      if (b.id && !s) throw new Err("Magasin introuvable.", 404);
      if (!s) { s = { id: sid, active: true }; d.stores.push(s); hist(d, who, "Création magasin", `${name} (${address})`); }
      else hist(d, who, "Modification magasin", `${s.name} → ${name} (${address})`);
      s.name = name; s.address = address;
    });
    return json({ ok: true, message: b.id ? "Magasin modifié." : "Magasin ajouté." });
  }
  if (a === "mgr_store_toggle") {
    await mut((d) => { const s = d.stores.find((x) => x.id === b.id); if (!s) throw new Err("Magasin introuvable.", 404); s.active = !s.active; hist(d, who, "Statut magasin", `${s.name} → ${s.active ? "Actif" : "Désactivé"}`); });
    return json({ ok: true });
  }
  const order = (d) => { const o = d.orders.find((x) => x.id === b.id && x.paid); if (!o) throw new Err("Commande introuvable.", 404); return o; };
  if (a === "mgr_order_tracking") {
    const tracking = str(b.tracking, 40);
    await mut((d) => {
      const o = order(d);
      if (o.mode !== "delivery") throw new Err("Le suivi Keyrposte ne concerne que les livraisons.");
      if (/^Annulée/.test(o.status)) throw new Err("Commande annulée.", 409);
      o.tracking = tracking; if (tracking && o.status !== "Livrée") o.status = "En transit Keyrposte";
      hist(d, who, "Suivi Keyrposte", `${o.number} → ${tracking || "(effacé)"}`);
    });
    return json({ ok: true, message: "Suivi mis à jour." });
  }
  if (a === "mgr_order_status") {
    let cmd;
    await mut((d) => { const o = order(d); cmd = o; if (/^Annulée/.test(o.status)) throw new Err("Commande annulée.", 409); o.status = o.mode === "delivery" ? "Livrée" : "Prête en magasin"; hist(d, who, "État commande", `${o.number} → ${o.status}`); });
    await notifier({ app: "keyrshop", id: cmd.clientId }, `Keyrshop : commande ${cmd.number}`, cmd.status);
    return json({ ok: true, message: "État de commande mis à jour." });
  }
  if (a === "mgr_refund") {
    const note = str(b.note, 300);
    await mut((d) => {
      const o = order(d);
      if (!o.cancelRequested || o.cancelStatus === "Traitée") throw new Err("Aucune demande d'annulation à traiter.", 409);
      o.cancelStatus = "Traitée";
      if (b.approve === true) { o.status = "Annulée (Remboursement manuel tracé)"; o.refundLogged = true; hist(d, who, "Remboursement manuel", `${o.number} • ${o.total} KR • à rembourser manuellement, stock NON réapprovisionné automatiquement${note ? " • " + note : ""}`); }
      else { o.status = o.mode === "delivery" ? (o.tracking ? "En transit Keyrposte" : "Payée • En préparation Keyrposte") : "Payée • À préparer"; hist(d, who, "Refus annulation", `${o.number}${note ? " • " + note : ""}`); }
    });
    return json({ ok: true, message: "Décision enregistrée dans l'historique." });
  }
  if (a === "mgr_restock") {
    await mut((d) => {
      const o = order(d);
      if (!/^Annulée/.test(o.status) || o.restocked) throw new Err("Réapprovisionnement impossible pour cette commande.", 409);
      for (const it of o.items) { const p = d.products.find((x) => x.id === it.productId); if (p) p.stocks[o.storeId] = Number(p.stocks[o.storeId] || 0) + it.qty; }
      o.restocked = true; hist(d, who, "Réapprovisionnement", `${o.number} • articles remis en stock (${storeName(d, o.storeId)}) après vérification du chef`);
    });
    return json({ ok: true, message: "Stock réapprovisionné." });
  }
  if (a === "mgr_payment_resolve") {
    await mut((d) => { const p = d.payments.find((x) => x.id === b.id); if (!p || p.status !== "Échoué") throw new Err("Paiement introuvable.", 404); p.issueResolved = true; hist(d, who, "Résolution paiement", `${p.orderNumber} (${p.ref || "sans référence"})`); });
    return json({ ok: true });
  }
  return null;
}

export default wrap("keyrshop", async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const photo = url.searchParams.get("photo");
    if (photo) { const b = await PH().get(photo, { type: "text" }); if (!b) throw new Err("Photo introuvable.", 404); return jpegResponse(b, "public, max-age=3600"); }
    const a = url.searchParams.get("action") || "catalog";
    if (a === "catalog") return json(publicCatalog(await getShop()));
    if (a === "me") {
      const c = await meClient(req);
      if (!c) return json({ client: null, orders: [] });
      await reconcilePending();
      const d = await getShop();
      return json({ client: cliView(c), orders: d.orders.filter((o) => o.clientId === c.id).map((o) => orderView(o, d)) });
    }
    if (a === "mgr_me") return json({ user: await staff.me(req) });
    if (a === "mgr_state") {
      await staff.need(req); await reconcilePending();
      const d = await getShop();
      return json({
        stores: d.stores, products: d.products.map((p) => ({ id: p.id, name: p.name, price: p.price, active: p.active, photoUrl: photoUrl(p), stocks: p.stocks || {} })),
        orders: d.orders.filter((o) => o.paid).map((o) => mgrOrderView(o, d)),
        payments: d.payments.map(({ id, orderNumber, amount, status, ref, issueResolved, createdAt, message }) => ({ id, orderNumber, amount, status, ref, issueResolved, createdAt, message })),
        history: d.history.slice(0, 500),
      });
    }
    throw new Err("Action inconnue.", 400);
  }
  if (req.method !== "POST") throw new Err("Méthode non autorisée.", 405);
  const b = await readJson(req), a = String(b.action || "");
  const r = a.startsWith("mgr_") ? await managerAction(req, a, b) : await clientAction(req, a, b);
  if (!r) throw new Err("Action inconnue.", 400);
  return r;
});
export const config = { path: "/api/keyrshop" };
