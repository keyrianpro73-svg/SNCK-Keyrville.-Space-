// POST /api/auth {name,password} : connexion  |  GET : utilisateur connecté (401 sinon)  |  DELETE : déconnexion
import { json, sleep, configOk, notConfigured, getAccounts, putAccounts, hexKey, hashPwd, safeEq, sessionCookie, clearCookie, currentUser, viewUser, throttle, rolesDe } from "./_lib/core.mjs";

export default async (req) => {
  if (req.method === "DELETE") return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
  if (!configOk()) return notConfigured();
  if (req.method === "GET") { const u = await currentUser(req); return u ? json(viewUser(u)) : json({ error: "Non connecté." }, 401); }
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  const th = await throttle(req, "login", 8);
  if (th.blocked) return json({ error: "Trop de tentatives. Réessaie dans 15 minutes." }, 429);
  let b = {}; try { b = await req.json(); } catch { /* corps invalide */ }
  const name = String(b.name || "").trim(), pwd = String(b.password || "");
  const all = await getAccounts(), acc = name ? all[hexKey(name)] : null;
  if (!acc || !safeEq(await hashPwd(pwd, acc.salt), acc.hash)) { await th.fail(); await sleep(600); return json({ error: "Identifiant ou mot de passe incorrect." }, 401); }
  if (acc.active === false) return json({ error: "Ce compte est désactivé. Contacte un administrateur." }, 403);
  await th.reset();
  acc.lastLogin = Date.now(); all[hexKey(acc.id)] = acc; await putAccounts(all);
  const roles = rolesDe(acc);
  return json({ name: acc.id, admin: roles.includes("admin"), roles, mustChange: acc.mustChange === true }, 200, { "Set-Cookie": sessionCookie(acc.id) });
};
export const config = { path: "/api/auth" };
