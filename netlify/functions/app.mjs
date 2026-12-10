// Sert Sirius / Connect / Banque KR : la version déployée depuis l'interface (Paramètres F) si elle existe, sinon le fichier du dépôt (/apps/<nom>.html).
import { S } from "./_lib/core.mjs";

const APPS = ["sirius", "connect", "banque"];

export default async (req) => {
  const name = new URL(req.url).pathname.replace(/^\/app\//, "").replace(/\/$/, "");
  if (!APPS.includes(name)) return new Response("Application inconnue.", { status: 404 });
  let html = null;
  try { html = await S("apps").get(name + ":current", { type: "text" }); } catch (e) {}
  if (!html) {
    const essais = [`/apps/${name}.html`, `/apps/${name}.htm`];
    const rapport = [];
    for (const p of essais) {
      const u = new URL(p, req.url);
      try {
        const r = await fetch(u);
        if (r.ok) { html = await r.text(); break; }
        rapport.push(`${u.pathname} -> HTTP ${r.status}`);
      } catch (e) { rapport.push(`${u.pathname} -> erreur ${e && e.message}`); }
    }
    if (!html) return new Response("Fichier de l'application introuvable.\nEssais : " + rapport.join(" | "), { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "X-Frame-Options": "SAMEORIGIN", "X-Content-Type-Options": "nosniff" } });
};
export const config = { path: "/app/*" };
