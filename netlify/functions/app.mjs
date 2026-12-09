// Sert Sirius / Connect / Banque KR : la version déployée depuis l'interface (Paramètres F) si elle existe, sinon le fichier du dépôt (/apps/<nom>.html).
import { S } from "./_lib/core.mjs";

export default async (req) => {
  const name = new URL(req.url).pathname.replace(/^\/app\//, "").replace(/\/$/, "");
  if (!["sirius", "connect", "banque"].includes(name)) return new Response("Application inconnue.", { status: 404 });
  let html = await S("apps").get(name + ":current", { type: "text" });
  if (!html) {
    const r = await fetch(new URL(`/apps/${name}.html`, req.url));
    if (!r.ok) return new Response("Fichier de l'application introuvable.", { status: 404 });
    html = await r.text();
  }
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Frame-Options": "SAMEORIGIN", "X-Content-Type-Options": "nosniff" } });
};
export const config = { path: "/app/*" };
