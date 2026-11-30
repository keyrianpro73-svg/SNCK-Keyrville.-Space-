// Contenu public du portail (description + annonces). Écriture : Admin ou rôle Gestion.
import crypto from "node:crypto";
import { json, getPortal, putPortal, currentUser, can } from "./_lib/core.mjs";

export default async (req) => {
  if (req.method === "GET") { const p = await getPortal(); return json({ description: p.description, announcements: [...p.announcements].sort((a, b) => b.date - a.date) }); }
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  const u = await currentUser(req);
  if (!can(u, "gestion")) return json({ error: u ? "Droits insuffisants." : "Connexion requise." }, u ? 403 : 401);
  let b = {}; try { b = await req.json(); } catch { /* invalide */ }
  const p = await getPortal();
  if (b.action === "announce") {
    const title = String(b.title || "").trim(), content = String(b.content || "").trim(), cat = b.category;
    if (!title || !content) return json({ error: "Titre et contenu requis." }, 400);
    if (!["SNCK", "Keyrville"].includes(cat)) return json({ error: "Catégorie invalide." }, 400);
    if (title.length > 120 || content.length > 4000) return json({ error: "Texte trop long." }, 400);
    p.announcements = [{ id: crypto.randomUUID(), title, content, category: cat, date: Date.now(), by: u.name }, ...p.announcements].slice(0, 300);
  } else if (b.action === "delete") {
    p.announcements = p.announcements.filter((a) => a.id !== b.id);
  } else if (b.action === "description") {
    const t = String(b.text || "").trim();
    if (!t || t.length > 4000) return json({ error: "Description vide ou trop longue (4000 caractères maximum)." }, 400);
    p.description = t;
  } else return json({ error: "Action inconnue." }, 400);
  await putPortal(p);
  return json({ ok: true, description: p.description, announcements: [...p.announcements].sort((a, b) => b.date - a.date) });
};
export const config = { path: "/api/content" };
