// Gestion des fichiers HTML de Sirius et Connect (ADMIN uniquement) : télécharger, remplacer, restaurer.
//  GET ?action=info | ?action=download&name=sirius[&ts=…]
//  POST {action:"upload", name, html} | {action:"restore", name, ts} | {action:"reset", name}
import crypto from "node:crypto";
import { json, S, currentUser } from "./_lib/core.mjs";

const NAMES = ["sirius", "connect"], KEEP = 10;
const sha = (t) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);
const st = () => S("apps");

async function defaultHtml(req, name) { const r = await fetch(new URL(`/apps/${name}.html`, req.url)); return r.ok ? r.text() : null; }
async function currentHtml(req, name) { return (await st().get(name + ":current", { type: "text" })) || (await defaultHtml(req, name)); }
const getIndex = async (name) => (await st().get(name + ":index", { type: "json" })) || [];

// Sauvegarde la version actuellement en ligne avant tout remplacement.
async function backup(req, name, by, note) {
  const html = await currentHtml(req, name); if (!html) return;
  const ts = Date.now(), idx = await getIndex(name);
  await st().set(`${name}:v:${ts}`, html);
  idx.unshift({ ts, by, size: html.length, sha: sha(html), note });
  for (const old of idx.splice(KEEP)) await st().delete(`${name}:v:${old.ts}`);
  await st().setJSON(name + ":index", idx);
}
function validate(name, html) {
  if (typeof html !== "string" || html.length < 2000) return "Fichier trop petit ou vide.";
  if (html.length > 5_500_000) return "Fichier trop volumineux (5,5 Mo maximum).";
  if (html.includes("\u0000")) return "Fichier invalide (caractères illisibles).";
  if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html) || !/<body[\s>]/i.test(html)) return "Ce n'est pas un document HTML complet (<html>, <body>, </html> attendus).";
  const mot = name === "sirius" ? /sirius/i : /connect/i;
  if (!mot.test(html)) return `Ce fichier ne ressemble pas à ${name === "sirius" ? "Sirius" : "Connect"} : remplacement refusé pour ne pas écraser la mauvaise application.`;
  return null;
}
// Vérifie que le site en ligne sert bien le nouveau fichier.
async function verifyLive(req, name, expected) {
  try { const r = await fetch(new URL(`/app/${name}`, req.url), { headers: { "Cache-Control": "no-cache" } }); return r.ok && sha(await r.text()) === sha(expected); } catch { return false; }
}

export default async (req) => {
  const u = await currentUser(req);
  if (!u) return json({ error: "Connexion requise." }, 401);
  if (!u.admin) return json({ error: "Réservé à l'administrateur." }, 403);
  const url = new URL(req.url);

  if (req.method === "GET") {
    const action = url.searchParams.get("action") || "info", name = url.searchParams.get("name");
    if (action === "info") {
      const out = {};
      for (const n of NAMES) { const cur = await currentHtml(req, n), over = !!(await st().get(n + ":current", { type: "text" })); out[n] = { source: over ? "remplacé" : "dépôt", size: cur ? cur.length : 0, sha: cur ? sha(cur) : null, versions: await getIndex(n) }; }
      return json(out);
    }
    if (action === "download" && NAMES.includes(name)) {
      const ts = url.searchParams.get("ts");
      const html = ts ? await st().get(`${name}:v:${+ts}`, { type: "text" }) : await currentHtml(req, name);
      if (!html) return json({ error: "Version introuvable." }, 404);
      return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Content-Disposition": `attachment; filename="${name}${ts ? "-" + ts : ""}.html"`, "Cache-Control": "no-store" } });
    }
    return json({ error: "Action inconnue." }, 400);
  }
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);

  let b = {}; try { b = await req.json(); } catch { return json({ error: "JSON invalide." }, 400); }
  if (!NAMES.includes(b.name)) return json({ error: "Application inconnue." }, 400);
  const name = b.name;
  let newHtml = null, note = "";
  if (b.action === "upload") { const err = validate(name, b.html); if (err) return json({ error: err }, 400); newHtml = b.html; note = "remplacement"; }
  else if (b.action === "restore") { newHtml = await st().get(`${name}:v:${+b.ts}`, { type: "text" }); if (!newHtml) return json({ error: "Version introuvable." }, 404); note = "restauration"; }
  else if (b.action === "reset") { note = "retour à la version du dépôt"; }
  else return json({ error: "Action inconnue." }, 400);

  await backup(req, name, u.name, note); // sauvegarde AVANT d'écraser
  const before = await st().get(name + ":current", { type: "text" });
  if (newHtml === null) await st().delete(name + ":current"); else await st().set(name + ":current", newHtml);
  const expected = newHtml ?? (await defaultHtml(req, name));
  const ok = expected ? await verifyLive(req, name, expected) : false;
  if (!ok) { // la vérification a échoué : on remet l'ancienne version
    if (before) await st().set(name + ":current", before); else await st().delete(name + ":current");
    return json({ error: "Vérification après déploiement échouée : l'ancienne version a été remise en place." }, 502);
  }
  return json({ ok: true, size: expected.length, sha: sha(expected), verified: true });
};
export const config = { path: "/api/apps" };
