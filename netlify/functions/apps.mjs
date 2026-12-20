// Sert Sirius / Connect / Banque KR / Keyrvilimo / Keyrposte / KVMess / Keyrshop / Keyrflics / Identités : la version déployée depuis l'interface (Paramètres F) si elle existe, sinon le fichier du dépôt (apps/<nom>.html).
import { S } from "./_lib/core.mjs";
import { readFile } from "node:fs/promises";
import path from "node:path";

const APPS = ["sirius", "connect", "banque", "keyrvilimo", "keyrposte", "kvmess", "keyrshop", "keyrflics", "identites"];

async function lireFichier(name) {
  const bases = [process.env.LAMBDA_TASK_ROOT, process.cwd(), "/var/task"].filter(Boolean);
  for (const b of bases) {
    for (const rel of [`apps/${name}.html`, `../apps/${name}.html`]) {
      try { return await readFile(path.join(b, rel), "utf8"); } catch (e) {}
    }
  }
  return null;
}

export default async (req) => {
  const name = new URL(req.url).pathname.replace(/^\/app\//, "").replace(/\/$/, "");
  if (!APPS.includes(name)) return new Response("Application inconnue.", { status: 404 });
  let html = null;
  try { html = await S("apps").get(name + ":current", { type: "text" }); } catch (e) {}
  if (!html) html = await lireFichier(name);
  if (!html) {
    try {
      const r = await fetch(new URL(`/apps/${name}.html`, req.url));
      if (r.ok) html = await r.text();
      else return new Response(`Fichier de l'application introuvable.\nLecture disque impossible, puis /apps/${name}.html -> HTTP ${r.status}`, { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    } catch (e) {
      return new Response("Fichier de l'application introuvable.", { status: 404 });
    }
  }
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", "Content-Security-Policy": "frame-ancestors 'self' https://*.netlify.app", "X-Content-Type-Options": "nosniff" } });
};
export const config = { path: "/app/*" };
