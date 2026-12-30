// Code de synchronisation : généré et vérifié côté serveur.
//  POST {action:"check", code}  : public (visiteur) -> {ok:true} si le code est le bon
//  GET                          : code actuel (Admin ou rôle Gestion)
//  POST {action:"renew"}        : crée / renouvelle le code (Admin ou rôle Gestion) ; l'ancien code cesse de fonctionner
import crypto from "node:crypto";
import { json, sleep, getPortal, putPortal, safeEq, normSync, newSyncCode, currentUser, can, throttle, journal } from "./_lib/core.mjs";

export default async (req) => {
  if (req.method === "GET") {
    const u = await currentUser(req);
    if (!can(u, "gestion")) return json({ error: u ? "Droits insuffisants." : "Connexion requise." }, u ? 403 : 401);
    const p = await getPortal(); return json({ code: p.syncCode, createdAt: p.syncAt });
  }
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  let b = {}; try { b = await req.json(); } catch { /* invalide */ }

  if (b.action === "check") {
    const th = await throttle(req, "sync", 10);
    if (th.blocked) return json({ error: "Trop de tentatives. Réessaie dans 15 minutes." }, 429);
    const code = String(b.code || "").trim().replace(/^.*(sync=|\/)/, ""), p = await getPortal();
    if (!p.syncCode) return json({ error: "Aucun code de synchronisation n'a encore été créé." }, 404);
    if (!normSync(code) || !safeEq(normSync(code), p.syncCode)) { await th.fail(); await sleep(500); return json({ error: "Code incorrect." }, 404); }
    await th.reset(); return json({ ok: true, code: p.syncCode });
  }
  if (b.action === "renew") {
    const u = await currentUser(req);
    if (!can(u, "gestion")) return json({ error: u ? "Droits insuffisants." : "Connexion requise." }, u ? 403 : 401);
    const p = await getPortal(); p.syncCode = newSyncCode(); p.syncAt = Date.now();
    await putPortal(p); await journal(u.name, "code_sync", "Nouveau code de synchronisation créé");
    return json({ code: p.syncCode, createdAt: p.syncAt });
  }
  return json({ error: "Action inconnue." }, 400);
};
export const config = { path: "/api/sync" };
