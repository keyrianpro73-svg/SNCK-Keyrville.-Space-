import { json, configOk, notConfigured } from "./_lib/core.mjs";
import { Err } from "./_lib/kr.mjs";
import { verifierCarte } from "./_lib/idsignup.mjs";

export default async (req) => {
  if (!configOk()) return notConfigured();
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  try { const b = await req.json().catch(() => ({})); return json({ fullName: (await verifierCarte(req, b)).fullName }); }
  catch (e) { if (e instanceof Err) return json({ error: e.message }, e.status); console.error("idsignup", e); return json({ error: "Erreur serveur." }, 500); }
};
export const config = { path: "/api/idsignup" };
