// Sauvegardes automatiques (Admin du portail) : liste, téléchargement, sauvegarde immédiate, restauration.
import { S, json, currentUser, configOk, notConfigured, journal } from "./_lib/core.mjs";
import { STORES, sauvegarder, dates, restaurer } from "./_lib/snapshot.mjs";

export default async (req) => {
  if (!configOk()) return notConfigured();
  const u = await currentUser(req);
  if (!u || !u.admin) return json({ error: "Réservé à l'administrateur." }, 403);
  if (req.method === "GET") {
    const date = new URL(req.url).searchParams.get("date");
    if (!date) return json({ dates: await dates() });
    if (!(await dates()).includes(date)) return json({ error: "Sauvegarde introuvable." }, 404);
    const tout = {};
    for (const s of STORES) tout[s] = await S("backups").get(`${date}/${s}`, { type: "json" });
    return new Response(new Blob([JSON.stringify(tout)]).stream(), { headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="keyrville-${date}.json"`, "Cache-Control": "no-store" } });
  }
  const b = await req.json().catch(() => ({}));
  if (b.action === "now") return json({ date: await sauvegarder() });
  if (b.action === "restore" && (await dates()).includes(b.date)) {
    await sauvegarder("avant-restauration-" + Date.now());
    await restaurer(b.date);
    await journal(u.name, "admin_restauration", `Restauration de la sauvegarde automatique du ${b.date}`);
    return json({ ok: true });
  }
  return json({ error: "Action inconnue." }, 400);
};
export const config = { path: "/api/backups" };
