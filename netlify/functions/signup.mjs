// POST /api/signup {code, check:true}  -> vérifie le code d'autorisation ; {code,name,password} -> crée le compte.
// Le code attendu vit UNIQUEMENT dans la variable Netlify SIGNUP_CODE (jamais dans le code public).
import { CONFIG } from "./_lib/config.mjs";
import { json, sleep, configOk, notConfigured, getAccounts, putAccounts, hexKey, newAccount, NOM_VALIDE, safeEq, sessionCookie, throttle, journal, rolesDe } from "./_lib/core.mjs";

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  if (!configOk()) return notConfigured();
  if (!CONFIG.SIGNUP_CODE) return json({ error: "Création de compte non configurée (variable SIGNUP_CODE)." }, 503);
  const th = await throttle(req, "signup", 6);
  if (th.blocked) return json({ error: "Trop de tentatives. Réessaie dans 15 minutes." }, 429);
  let b = {}; try { b = await req.json(); } catch { /* invalide */ }
  if (!safeEq(String(b.code || ""), CONFIG.SIGNUP_CODE)) { await th.fail(); await sleep(700); return json({ error: "Code d'autorisation incorrect." }, 403); }
  if (b.check) return json({ ok: true });

  const name = String(b.name || "").trim(), pwd = String(b.password || "");
  if (!NOM_VALIDE.test(name)) return json({ error: "Identifiant invalide (2 à 32 caractères : lettres, chiffres, _ . - espace)." }, 400);
  if (pwd.length < 6) return json({ error: "Mot de passe : 6 caractères minimum." }, 400);
  const all = await getAccounts();
  if (all[hexKey(name)]) return json({ error: "Cet identifiant existe déjà." }, 409);
  const premier = Object.keys(all).length === 0; // le tout premier compte devient administrateur principal
  const acc = await newAccount(name, pwd, premier ? { admin: true, principal: true } : { roles: [] });
  all[hexKey(name)] = acc; await putAccounts(all);
  await journal(acc.id, "creation_compte", "Création du compte " + acc.id + (premier ? " (administrateur principal)" : " (inscription)"), acc.id);
  const roles = rolesDe(acc);
  return json({ ok: true, premier, name: acc.id, admin: roles.includes("admin"), roles, mustChange: false }, 200, { "Set-Cookie": sessionCookie(acc.id) });
};
export const config = { path: "/api/signup" };
