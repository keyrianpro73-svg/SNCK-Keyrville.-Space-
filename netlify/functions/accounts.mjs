// Gestion des comptes (mêmes règles que Sirius). Toutes les autorisations sont vérifiées ICI, côté serveur.
//  GET               : liste (admin)            GET ?view=conducteurs : noms Admin/ADC actifs (connecté)
//  POST {name,password,roles} : créer (admin)   PUT {name,roles?,active?} : modifier (admin)   DELETE {name} (admin)
//  POST ?action=reset {name} : mot de passe temporaire (admin)   POST ?action=password {current,next} : le sien
import { json, sleep, getAccounts, putAccounts, hexKey, hashPwd, safeEq, newAccount, normRoles, rolesDe, vueCompte, NOM_VALIDE, currentUser, throttle, journal, ROLES } from "./_lib/core.mjs";
import crypto from "node:crypto";

const lib = (r) => (r.length ? r.map((k) => k.toUpperCase()).join(", ") : "aucun rôle");
const tempPwd = () => { const a = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"; return Array.from(crypto.randomBytes(10)).map((b) => a[b % a.length]).join(""); };

export default async (req) => {
  const u = await currentUser(req);
  if (!u) return json({ error: "Session absente ou expirée." }, 401);
  const url = new URL(req.url), action = url.searchParams.get("action"), view = url.searchParams.get("view");
  let body = {}; if (req.method !== "GET") { try { body = await req.json(); } catch { /* vide */ } }
  const all = await getAccounts();

  if (req.method === "GET" && view === "conducteurs")
    return json(Object.values(all).filter((a) => a.active !== false && (rolesDe(a).includes("admin") || rolesDe(a).includes("adc"))).map((a) => a.id).sort((a, b) => a.localeCompare(b)));

  if (req.method === "POST" && action === "password") { // le sien : tout compte connecté
    const th = await throttle(req, "pwd:" + u.name, 6);
    if (th.blocked) return json({ error: "Trop de tentatives. Réessaie plus tard." }, 429);
    const acc = all[hexKey(u.name)], cur = String(body.current || ""), next = String(body.next || "");
    if (!safeEq(await hashPwd(cur, acc.salt), acc.hash)) { await th.fail(); await sleep(600); return json({ error: "Mot de passe actuel incorrect." }, 401); }
    if (next.length < 6) return json({ error: "Nouveau mot de passe : 6 caractères minimum." }, 400);
    if (next === cur) return json({ error: "Le nouveau mot de passe doit être différent de l'ancien." }, 400);
    await th.reset();
    acc.salt = crypto.randomBytes(16).toString("hex"); acc.hash = await hashPwd(next, acc.salt); delete acc.mustChange;
    await putAccounts(all); await journal(u.name, "mdp_change", "Changement du mot de passe");
    return json({ ok: true });
  }

  if (!u.admin) return json({ error: "Réservé à l'administrateur." }, 403);

  if (req.method === "GET") return json(Object.values(all).map(vueCompte).sort((a, b) => (b.principal - a.principal) || (b.admin - a.admin) || a.id.localeCompare(b.id)));

  if (req.method === "POST" && action === "reset") {
    const acc = all[hexKey(String(body.name || ""))];
    if (!acc) return json({ error: "Compte introuvable." }, 404);
    if (acc.principal && acc.id !== u.name) return json({ error: "Le mot de passe de l'administrateur principal ne peut être réinitialisé que par lui-même." }, 403);
    const temp = tempPwd();
    acc.salt = crypto.randomBytes(16).toString("hex"); acc.hash = await hashPwd(temp, acc.salt); acc.mustChange = true;
    await putAccounts(all); await journal(u.name, "admin_reset_mdp", "Réinitialisation du mot de passe de " + acc.id, acc.id);
    return json({ password: temp }); // affiché une seule fois à l'administrateur
  }

  const name = String(body.name || "").trim(), key = hexKey(name);
  if (req.method === "POST") {
    const pwd = String(body.password || "");
    if (!NOM_VALIDE.test(name)) return json({ error: "Identifiant invalide (2 à 32 caractères : lettres, chiffres, _ . -)." }, 400);
    if (pwd.length < 6) return json({ error: "Mot de passe : 6 caractères minimum." }, 400);
    if (all[key]) return json({ error: "Cet identifiant existe déjà." }, 409);
    const roles = normRoles(body.roles);
    all[key] = await newAccount(name, pwd, { roles }); await putAccounts(all);
    await journal(u.name, "admin_creation_compte", "Création du compte " + name + " (" + lib(roles) + ")", name);
    return json({ ok: true });
  }
  const acc = all[key];
  if (req.method === "PUT") {
    if (!acc) return json({ error: "Compte introuvable." }, 404);
    if (acc.principal) return json({ error: "Le compte administrateur principal ne peut être ni modifié ni désactivé." }, 400);
    if (body.roles !== undefined) {
      const roles = normRoles(body.roles);
      if (acc.id === u.name && !roles.includes("admin")) return json({ error: "Tu ne peux pas retirer ton propre rôle Admin." }, 400);
      if (JSON.stringify(rolesDe(acc)) !== JSON.stringify(roles)) { await journal(u.name, "admin_roles", "Rôles de " + acc.id + " : " + lib(rolesDe(acc)) + " → " + lib(roles), acc.id); acc.roles = roles; acc.admin = roles.includes("admin"); }
    }
    if (body.active !== undefined) {
      const actif = body.active === true;
      if (!actif && acc.id === u.name) return json({ error: "Tu ne peux pas désactiver ton propre compte." }, 400);
      if ((acc.active !== false) !== actif) { acc.active = actif; await journal(u.name, actif ? "admin_reactivation" : "admin_desactivation", (actif ? "Réactivation" : "Désactivation") + " du compte " + acc.id, acc.id); }
    }
    await putAccounts(all); return json({ ok: true });
  }
  if (req.method === "DELETE") {
    if (acc && acc.principal) return json({ error: "Le compte administrateur ne peut pas être supprimé." }, 400);
    if (acc && acc.id === u.name) return json({ error: "Tu ne peux pas supprimer ton propre compte." }, 400);
    if (acc) { delete all[key]; await putAccounts(all); await journal(u.name, "admin_suppression", "Suppression du compte " + acc.id, acc.id); }
    return json({ ok: true });
  }
  return json({ error: "Méthode non autorisée." }, 405);
};
export const config = { path: "/api/accounts" };
