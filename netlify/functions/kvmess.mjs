// KVMess@gerie : comptes INDÉPENDANTS du portail, KV SMS, KV Mail, contacts, notifications, clés API (Netlify Blobs, store « kvmess »).
// Session navigateur : cookie kvm_auth (HttpOnly). Programmes externes : en-tête  Authorization: Bearer SKKV1234
//  POST /api/kvmess/auth/login | auth/logout        GET /api/kvmess/sync (cookie)
//  POST /api/kvmess/messages/send {recipient,type:"sms"|"mail",message,subject?}   GET /api/kvmess/messages?since=ts   (cookie OU clé API)
//  GET  /api/kvmess/notifications   GET /api/kvmess/profile                          (cookie OU clé API)
//  POST sms/send, sms/read, mail/send, mail/draft, mail/read, mail/delete, contacts/add, contacts/delete, notifications/readall,
//       settings, password, keys/create, keys/revoke, admin/create, admin/toggle, admin/delete   (cookie)
import { prefs } from "./_lib/notif.mjs";
import { verifierCarte } from "./_lib/idsignup.mjs";
import { CONFIG } from "./_lib/config.mjs";
import crypto from "node:crypto";
import { S, json, hashPwd, newApiKey, throttle, safeEq, sleep, configOk, notConfigured } from "./_lib/core.mjs";
import { update, newId, Err, signTok, readTok, getCookie, setCookie } from "./_lib/kr.mjs";

const COOKIE = "kvm_auth", TTL = 7 * 24 * 3600, DOM = "keyrville.kv";
const ST = () => S("kvmess");
const get = async (k, d) => (await ST().get(k, { type: "json" })) ?? d;
const upd = (k, init, fn) => update(ST(), k, init, fn);
const str = (v, m) => String(v == null ? "" : v).trim().slice(0, m);
const COLORS = ["avatar-emerald", "avatar-sky", "avatar-amber", "avatar-rose", "avatar-indigo"];
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const nowFr = () => new Date().toISOString();

/* ---------- comptes ---------- */
async function mkUser({ login, name, password, role = "user", kvId, kvSms, handle, master = false, color }) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { kvId, login, name, salt, hash: await hashPwd(password, salt), kvSms, kvMail: `${handle}@${DOM}`, role: role === "admin" ? "admin" : "user", status: "Actif", color: color || COLORS[0], isMaster: master, created: Date.now() };
}
async function users() {
  const u = await get("users", null);
  if (u) return u;
  const pw = CONFIG.KVMESS_ADMIN_PASSWORD || "";
  if (pw.length < 8) throw new Err("KVMess non configuré : variable KVMESS_ADMIN_PASSWORD (8 caractères minimum) manquante.", 503);
  const admin = await mkUser({ login: "Keke73", name: "Keke73", password: pw, role: "admin", kvId: "KV-0001", kvSms: "KV-SMS-0001", handle: "keke73", master: true, color: "avatar-indigo" });
  await upd("users", () => [admin], () => ({}));
  await welcome(admin, admin);
  return get("users", []);
}
const pubFull = (u) => ({ kvId: u.kvId, login: u.login, name: u.name, kvSms: u.kvSms, kvMail: u.kvMail, role: u.role, status: u.status, color: u.color, isMaster: !!u.isMaster });
const pubDir = (u) => ({ kvId: u.kvId, name: u.name, kvSms: u.kvSms, kvMail: u.kvMail, color: u.color });
const find = (us, r) => { const x = String(r || "").trim().toLowerCase(); return us.find((u) => u.status === "Actif" && (u.kvId.toLowerCase() === x || u.kvSms.toLowerCase() === x || u.kvMail === x)); };

async function authCookie(req) {
  const t = readTok(getCookie(req, COOKIE));
  if (!t || !t.u) return null;
  const u = (await get("users", [])).find((x) => x.kvId === t.u);
  return u && u.status === "Actif" ? u : null;
}
async function authBearer(req) {
  const m = (req.headers.get("authorization") || "").match(/^Bearer\s+(SKKV\d{4})$/i);
  if (!m) return null;
  const th = await throttle(req, "kvm-key", 10);
  if (th.blocked) return null;
  const h = sha(m[1].toUpperCase());
  for (const u of await get("users", [])) {
    if ((await get("keys_" + u.kvId, [])).some((k) => safeEq(k.hash, h))) return u.status === "Actif" ? u : null;
  }
  await th.fail();
  return null;
}
const sessionCookie = (u) => setCookie(COOKIE, signTok({ u: u.kvId }, TTL), TTL);

/* ---------- journal, notifications ---------- */
const log = (line) => upd("logs", () => [], (a) => { a.unshift(`[${nowFr()}] ${line}`); if (a.length > 200) a.length = 200; return {}; }).catch(() => {});
const notify = async (kvId, type, title, desc) => (await prefs("kvmess", kvId)).off ? null : upd("notifs_" + kvId, () => [], (a) => { a.unshift({ id: newId("n"), type, title, desc, ts: Date.now(), unread: true }); if (a.length > 100) a.length = 100; return {}; });
async function rate(req, me) {
  const th = await throttle(req, "kvm-send:" + me.kvId, 40, 60000);
  if (th.blocked) throw new Err("Trop de requêtes : réessaie dans une minute.", 429);
  await th.fail();
}

/* ---------- SMS ---------- */
async function deliverSms(from, to, text, source) {
  const ts = Date.now();
  await upd("sms_" + from.kvId, () => ({}), (d) => {
    const t = d[to.kvSms] || (d[to.kvSms] = { messages: [], unread: 0 });
    t.messages.push({ id: newId("s"), sender: "me", text, ts, status: "Envoyé" });
    if (t.messages.length > 500) t.messages.splice(0, t.messages.length - 500);
    return {};
  });
  if (to.kvId !== from.kvId) {
    await upd("sms_" + to.kvId, () => ({}), (d) => {
      const t = d[from.kvSms] || (d[from.kvSms] = { messages: [], unread: 0 });
      t.messages.push({ id: newId("s"), sender: "them", text, ts, status: "Reçu" }); t.unread = (t.unread || 0) + 1;
      if (t.messages.length > 500) t.messages.splice(0, t.messages.length - 500);
      return {};
    });
  }
  await notify(to.kvId, "sms", `Nouveau SMS de ${source || from.name}`, text.slice(0, 120));
}

/* ---------- Mail ---------- */
async function deliverMail(from, to, subject, body, source) {
  const ts = Date.now(), base = { from: from.kvMail, fromName: source ? `${from.name} (${source})` : from.name, to: to.kvMail, subject, body, ts };
  await upd("mail_" + from.kvId, () => [], (a) => { a.unshift({ id: newId("m"), folder: "sent", unread: false, ...base }); return {}; });
  await upd("mail_" + to.kvId, () => [], (a) => { a.unshift({ id: newId("m"), folder: "inbox", unread: true, ...base }); return {}; });
  await notify(to.kvId, "mail", `Nouveau mail de ${from.name}`, subject);
}
async function welcome(acc, by) {
  const ts = Date.now();
  await upd("mail_" + acc.kvId, () => [], (a) => { a.unshift({ id: newId("m"), folder: "inbox", from: "mairie@" + DOM, fromName: "KVMess@gerie", to: acc.kvMail, subject: `Bienvenue sur KVMess@gerie, ${acc.name}`, body: `Bonjour ${acc.name},\n\nVotre compte est actif.\n\n• Identifiant : ${acc.kvId}\n• Numéro KV SMS : ${acc.kvSms}\n• Adresse KV Mail : ${acc.kvMail}`, ts, unread: true }); return {}; });
  await notify(acc.kvId, "mail", "Compte KVMess@gerie créé", `Créé par ${by.name}`);
}
const addContact = (ownerId, c) => upd("contacts_" + ownerId, () => [], (a) => { if (c.kvId && a.some((x) => x.kvId === c.kvId)) return {}; a.push({ id: newId("c"), ...c }); return {}; });

/* ---------- instantané ---------- */
async function snapshot(me) {
  const us = await get("users", []), admin = me.role === "admin";
  const [contacts, sms, mails, notifs, keys, logs] = await Promise.all([get("contacts_" + me.kvId, []), get("sms_" + me.kvId, {}), get("mail_" + me.kvId, []), get("notifs_" + me.kvId, []), get("keys_" + me.kvId, []), admin ? get("logs", []) : []]);
  return { me: pubFull(me), accounts: admin ? us.map(pubFull) : us.filter((u) => u.status === "Actif").map(pubDir), contacts, sms, mails, notifications: notifs, apiKeys: keys.map(({ hash, ...k }) => k), logs };
}

/* ---------- gestionnaire ---------- */
export default async (req) => {
  if (!configOk()) return notConfigured();
  try {
    const url = new URL(req.url), path = url.pathname.replace(/^\/api\/kvmess\/?/, "").replace(/\/$/, ""), POST = req.method === "POST", GET = req.method === "GET";
    let b = {}; if (POST) { try { b = await req.json(); } catch { /* vide */ } }

    if (POST && path === "auth/login") {
      const th = await throttle(req, "kvm-login", 8);
      if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
      const us = await users(), id = str(b.identifier, 120).toLowerCase();
      const u = us.find((x) => x.login.toLowerCase() === id || x.kvId.toLowerCase() === id || x.kvMail === id);
      if (!u || !safeEq(await hashPwd(String(b.password || ""), u.salt), u.hash)) { await th.fail(); await sleep(600); throw new Err("Identifiant ou mot de passe incorrect.", 401); }
      if (u.status !== "Actif") throw new Err("Ce compte est suspendu.", 403);
      await th.reset();
      return json({ ok: true, me: pubFull(u) }, 200, { "Set-Cookie": sessionCookie(u) });
    }
    if (POST && path === "auth/register") {
      const th = await throttle(req, "kvm-register", 5);
      if (th.blocked) throw new Err("Trop de créations de compte. Réessaie plus tard.", 429);
      const carte = b.identite ? await verifierCarte(req, b.identite) : null;
      const login = str(b.login, 32), name = carte ? carte.fullName : str(b.name, 60), password = String(b.password || "");
      const handle = login.normalize("NFD").toLowerCase().replace(/[^a-z0-9._-]/g, "");
      if (login.length < 2 || !name || !handle) throw new Err("Identifiant et nom requis.");
      if (password.length < 8) throw new Err("Mot de passe : 8 caractères minimum.");
      await users();
      let acc;
      const r = await upd("users", () => [], async (a) => {
        if (a.some((x) => x.login.toLowerCase() === login.toLowerCase() || x.kvMail === `${handle}@${DOM}`)) return { abort: true };
        if (carte && a.some((x) => x.idNumber === carte.idNumber)) return { abort: true };
        const n = String(Math.max(0, ...a.map((x) => Number(String(x.kvId).slice(3)) || 0), ...a.map((x) => Number(String(x.kvSms).slice(7)) || 0)) + 1).padStart(4, "0");
        acc = await mkUser({ login, name, password, kvId: "KV-" + n, kvSms: "KV-SMS-" + n, handle, color: COLORS[a.length % COLORS.length] });
        if (carte) acc.idNumber = carte.idNumber;
        a.push(acc); return {};
      });
      if (r.abort) throw new Err("Un compte existe déjà avec cet identifiant ou cette carte.", 409);
      await welcome(acc, acc);
      await th.fail();
      return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(acc) });
    }
    if (path === "auth/logout") return json({ ok: true }, 200, { "Set-Cookie": setCookie(COOKIE, "", 0) });

    const bearer = /^Bearer /i.test(req.headers.get("authorization") || "");
    const me = bearer ? await authBearer(req) : await authCookie(req);
    if (!me) throw new Err(bearer ? "Clé API invalide ou compte suspendu." : "Connexion requise.", 401);
    const apiOk = ["messages/send", "messages", "notifications", "profile"];
    if (bearer && !apiOk.includes(path)) throw new Err("Cette route n'est pas accessible avec une clé API.", 403);
    const users_ = () => get("users", []);

    if (GET && path === "sync") return json(await snapshot(me));
    if (GET && path === "profile") return json(pubFull(me));
    if (GET && path === "notifications") {
      const [n, sms, mails] = await Promise.all([get("notifs_" + me.kvId, []), get("sms_" + me.kvId, {}), get("mail_" + me.kvId, [])]);
      return json({ unread: { sms: Object.values(sms).reduce((s, t) => s + (t.unread || 0), 0), mail: mails.filter((m) => m.folder === "inbox" && m.unread).length, notifications: n.filter((x) => x.unread).length }, notifications: n.slice(0, 50) });
    }
    if (GET && path === "messages") {
      const since = Number(url.searchParams.get("since")) || 0;
      const [sms, mails] = await Promise.all([get("sms_" + me.kvId, {}), get("mail_" + me.kvId, [])]);
      const out = [];
      for (const [from, t] of Object.entries(sms)) for (const m of t.messages) if (m.sender === "them" && m.ts > since) out.push({ from, text: m.text, ts: m.ts });
      return json({ sms: out.sort((x, y) => x.ts - y.ts), mails: mails.filter((m) => m.folder === "inbox" && m.ts > since).map((m) => ({ id: m.id, from: m.from, subject: m.subject, body: m.body, ts: m.ts, unread: m.unread })) });
    }

    if (POST && path === "messages/send") {
      await rate(req, me);
      const type = b.type === "mail" ? "mail" : b.type === "sms" ? "sms" : null, text = str(b.message, type === "mail" ? 20000 : 2000);
      if (!type) throw new Err("type doit valoir « sms » ou « mail ».");
      if (!text) throw new Err("Message vide.");
      const to = find(await users_(), b.recipient);
      if (!to) throw new Err("Destinataire introuvable.", 404);
      const source = str(b.source, 40) || (bearer ? "API" : "");
      if (type === "sms") await deliverSms(me, to, text, source); else await deliverMail(me, to, str(b.subject, 200) || `Message de ${source || me.name}`, text, source);
      await log(`200 OK — POST /api/kvmess/messages/send (${type}) ${me.kvId} -> ${to.kvId}${bearer ? " [clé API]" : ""}`);
      return json({ ok: true, delivered_to: to.kvId, type, timestamp: Date.now() });
    }
    if (bearer) throw new Err("Route inconnue.", 404);

    if (POST && path === "sms/send") {
      await rate(req, me);
      const text = str(b.text, 2000), to = find(await users_(), b.to);
      if (!text) throw new Err("Message vide.");
      if (!to) throw new Err("Numéro KV SMS introuvable ou compte suspendu.", 404);
      await deliverSms(me, to, text); return json({ ok: true });
    }
    if (POST && path === "sms/read") {
      const partner = str(b.partner, 40);
      const t = (await get("sms_" + me.kvId, {}))[partner];
      if (t && t.unread) await upd("sms_" + me.kvId, () => ({}), (d) => { if (d[partner]) { d[partner].unread = 0; d[partner].messages.forEach((m) => { if (m.sender === "them") m.status = "Lu"; }); } return {}; });
      const p = (await users_()).find((u) => u.kvSms === partner);
      if (p && p.kvId !== me.kvId) await upd("sms_" + p.kvId, () => ({}), (d) => { if (d[me.kvSms]) d[me.kvSms].messages.forEach((m) => { if (m.sender === "me") m.status = "Lu"; }); return {}; });
      return json({ ok: true });
    }
    if (POST && path === "mail/send") {
      await rate(req, me);
      const to = find(await users_(), b.to), subject = str(b.subject, 200), body = str(b.body, 20000);
      if (!to) throw new Err("Destinataire KV Mail introuvable ou compte suspendu.", 404);
      if (!subject && !body) throw new Err("Objet ou contenu requis.");
      await deliverMail(me, to, subject || "(Sans objet)", body);
      if (b.draftId) await upd("mail_" + me.kvId, () => [], (a) => { const i = a.findIndex((m) => m.id === b.draftId && m.folder === "drafts"); if (i >= 0) a.splice(i, 1); return {}; });
      return json({ ok: true });
    }
    if (POST && path === "mail/draft") {
      await upd("mail_" + me.kvId, () => [], (a) => { a.unshift({ id: newId("d"), folder: "drafts", from: me.kvMail, fromName: me.name, to: str(b.to, 120) || "(Sans destinataire)", subject: str(b.subject, 200) || "(Brouillon)", body: str(b.body, 20000), ts: Date.now(), unread: false }); return {}; });
      return json({ ok: true });
    }
    if (POST && path === "mail/read") { await upd("mail_" + me.kvId, () => [], (a) => { const m = a.find((x) => x.id === b.id); if (m) m.unread = false; return {}; }); return json({ ok: true }); }
    if (POST && path === "mail/delete") {
      await upd("mail_" + me.kvId, () => [], (a) => { const i = a.findIndex((x) => x.id === b.id); if (i < 0) return {}; if (a[i].folder === "trash") a.splice(i, 1); else a[i].folder = "trash"; return {}; });
      return json({ ok: true });
    }
    if (POST && path === "contacts/add") {
      const name = str(b.name, 80); if (!name) throw new Err("Nom requis.");
      const kvId = str(b.kvId, 12).toUpperCase(), found = kvId ? (await users_()).find((u) => u.kvId === kvId) : null;
      await addContact(me.kvId, { name, kvId, kvSms: found ? found.kvSms : str(b.kvSms, 20).toUpperCase(), kvMail: found ? found.kvMail : str(b.kvMail, 120).toLowerCase(), color: found ? found.color : "avatar-emerald" });
      return json({ ok: true });
    }
    if (POST && path === "contacts/delete") { await upd("contacts_" + me.kvId, () => [], (a) => { const i = a.findIndex((c) => c.id === b.id); if (i >= 0) a.splice(i, 1); return {}; }); return json({ ok: true }); }
    if (POST && path === "notifications/readall") { await upd("notifs_" + me.kvId, () => [], (a) => { a.forEach((n) => (n.unread = false)); return {}; }); return json({ ok: true }); }

    if (POST && path === "settings") {
      const name = str(b.name, 60), color = COLORS.concat(["avatar-indigo"]).includes(b.color) ? b.color : me.color;
      if (!name) throw new Err("Nom requis.");
      await upd("users", () => [], (a) => { const u = a.find((x) => x.kvId === me.kvId); if (u) { u.name = name; u.color = color; } return {}; });
      return json({ ok: true });
    }
    if (POST && path === "password") {
      const th = await throttle(req, "kvm-pwd:" + me.kvId, 6);
      if (th.blocked) throw new Err("Trop de tentatives.", 429);
      if (!safeEq(await hashPwd(String(b.current || ""), me.salt), me.hash)) { await th.fail(); throw new Err("Mot de passe actuel incorrect.", 401); }
      const next = String(b.next || ""); if (next.length < 8) throw new Err("Nouveau mot de passe : 8 caractères minimum.");
      const salt = crypto.randomBytes(16).toString("hex"), hash = await hashPwd(next, salt);
      await upd("users", () => [], (a) => { const u = a.find((x) => x.kvId === me.kvId); if (u) { u.salt = salt; u.hash = hash; } return {}; });
      await th.reset(); return json({ ok: true });
    }

    if (POST && path === "keys/create") {
      const keys = await get("keys_" + me.kvId, []); if (keys.length >= 10) throw new Err("10 clés maximum.");
      const prises = new Set();
      for (const u of await get("users", [])) for (const k of await get("keys_" + u.kvId, [])) prises.add(k.hash);
      let token; do { token = newApiKey(); } while (prises.has(sha(token)));
      const label = str(b.label, 60) || `Clé Script #${keys.length + 1}`;
      await upd("keys_" + me.kvId, () => [], (a) => { a.push({ id: newId("k"), label, hash: sha(token), preview: "SKKV•••" + token.slice(-1), created: Date.now() }); return {}; });
      return json({ ok: true, token }); // affiché UNE seule fois
    }
    if (POST && path === "keys/revoke") { await upd("keys_" + me.kvId, () => [], (a) => { const i = a.findIndex((k) => k.id === b.id); if (i >= 0) a.splice(i, 1); return {}; }); return json({ ok: true }); }

    if (path.startsWith("admin/")) {
      if (me.role !== "admin") throw new Err("Réservé aux administrateurs.", 403);
      if (POST && path === "admin/create") {
        const login = str(b.login, 32), name = str(b.name, 60), password = String(b.password || ""), handle = str(b.mailHandle, 40).toLowerCase().replace(/[^a-z0-9._-]/g, "");
        let kvId = str(b.kvId, 12).toUpperCase(), kvSms = str(b.kvSms, 20).toUpperCase();
        if (login.length < 2 || !name || !handle) throw new Err("Identifiant, nom et adresse mail requis.");
        if (password.length < 8) throw new Err("Mot de passe : 8 caractères minimum.");
        if (!/^KV-\d{4,}$/.test(kvId) || !/^KV-SMS-\d{4,}$/.test(kvSms)) throw new Err("Formats attendus : KV-0002 et KV-SMS-0002.");
        let acc;
        const r = await upd("users", () => [], async (a) => {
          if (a.some((x) => x.login.toLowerCase() === login.toLowerCase() || x.kvId === kvId || x.kvSms === kvSms || x.kvMail === `${handle}@${DOM}`)) return { abort: true };
          acc = await mkUser({ login, name, password, role: b.role, kvId, kvSms, handle, color: COLORS[a.length % COLORS.length] }); a.push(acc); return {};
        });
        if (r.abort) throw new Err("Cet identifiant, numéro KV, numéro KV SMS ou adresse mail existe déjà.", 409);
        await welcome(acc, me);
        await addContact(me.kvId, { name: acc.name, kvId: acc.kvId, kvSms: acc.kvSms, kvMail: acc.kvMail, color: acc.color });
        await addContact(acc.kvId, { name: me.name, kvId: me.kvId, kvSms: me.kvSms, kvMail: me.kvMail, color: me.color });
        await log(`201 CREATED — compte ${login} (${kvId}) créé par ${me.login}`);
        return json({ ok: true });
      }
      if (POST && (path === "admin/toggle" || path === "admin/delete")) {
        const kvId = str(b.kvId, 12);
        const t = (await users_()).find((u) => u.kvId === kvId);
        if (!t) throw new Err("Compte introuvable.", 404);
        if (t.isMaster || t.kvId === me.kvId) throw new Err("Ce compte ne peut pas être modifié.", 400);
        if (path === "admin/toggle") { await upd("users", () => [], (a) => { const u = a.find((x) => x.kvId === kvId); if (u) u.status = u.status === "Actif" ? "Suspendu" : "Actif"; return {}; }); await log(`Statut de ${t.login} changé par ${me.login}`); }
        else { await upd("users", () => [], (a) => { const i = a.findIndex((x) => x.kvId === kvId); if (i >= 0) a.splice(i, 1); return {}; }); await log(`Compte ${t.login} supprimé par ${me.login}`); }
        return json({ ok: true });
      }
    }
    throw new Err("Route inconnue.", 404);
  } catch (e) {
    if (e instanceof Err) return json({ error: e.message }, e.status);
    console.error("kvmess", e); return json({ error: "Erreur serveur." }, 500);
  }
};
export const config = { path: ["/api/kvmess", "/api/kvmess/*"] };
