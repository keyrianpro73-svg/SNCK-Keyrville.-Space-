// Centre de notifications : livre dans KVMess (mail + notification). Réglages par compte : { email, off }.
import { S } from "./core.mjs";
import { update, newId } from "./kr.mjs";

export const prefs = async (app, id) => (await S("notif").get(`${app}:${id}`, { type: "json" })) || { email: "", off: false };
const kvUsers = async () => (await S("kvmess").get("users", { type: "json" })) || [];

async function deposer(u, titre, message) {
  const ts = Date.now();
  await update(S("kvmess"), "mail_" + u.kvId, () => [], (a) => { a.unshift({ id: newId("m"), folder: "inbox", from: "notifications@keyrville.kv", fromName: "Notifications Keyrville", to: u.kvMail, subject: titre, body: message, ts, unread: true }); return {}; });
  await update(S("kvmess"), "notifs_" + u.kvId, () => [], (a) => { a.unshift({ id: newId("n"), type: "mail", title: titre, desc: message.slice(0, 120), ts, unread: true }); if (a.length > 100) a.length = 100; return {}; });
}

/* Destinataire : l'e-mail KV du réglage (ou fourni), sinon le compte KVMess lié à la même carte d'identité. Ne fait jamais échouer l'action d'origine. */
export async function notifier({ app, id, email, idNumber }, titre, message) {
  try {
    const p = app ? await prefs(app, id) : null;
    if (p && p.off) return;
    const mail = String((p && p.email) || email || "").toLowerCase(), us = await kvUsers();
    const u = us.find((x) => mail && x.kvMail === mail) || us.find((x) => idNumber && x.idNumber === idNumber);
    if (!u || (await prefs("kvmess", u.kvId)).off) return;
    await deposer(u, titre, message);
  } catch (e) { console.error("notif", e); }
}

/* Retards Sirius -> voyageurs Connect inscrits depuis moins de 7 jours. */
const sillonsDe = (doc) => { let s = (doc && doc.state) || {}; if (typeof s.json === "string") { try { s = JSON.parse(s.json); } catch { return []; } } return Array.isArray(s.sillons) ? s.sillons : []; };
export async function notifierRetards(avant, apres) {
  try {
    const old = new Map(sillonsDe(avant).map((s) => [s.id, Number(s.retard) || 0]));
    const enRetard = sillonsDe(apres).filter((s) => (Number(s.retard) || 0) > (old.get(s.id) || 0));
    if (!enRetard.length) return;
    const abonnes = ((await S("notif").get("trains", { type: "json" })) || []).filter((a) => Date.now() - a.t < 7 * 864e5);
    for (const s of enRetard) for (const a of abonnes) if (a.train === String(s.numero)) await notifier({ email: a.email }, `Retard : ${s.numero}`, `+${s.retard} min${s.motifRetard ? ` (${s.motifRetard})` : ""}`);
  } catch (e) { console.error("retards", e); }
}
