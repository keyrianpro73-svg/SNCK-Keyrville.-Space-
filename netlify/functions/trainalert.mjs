import { S, json, throttle } from "./_lib/core.mjs";
import { update } from "./_lib/kr.mjs";

export default async (req) => {
  if (req.method !== "POST") return json({ error: "Méthode non autorisée." }, 405);
  const th = await throttle(req, "train-alert", 20);
  if (th.blocked) return json({ error: "Trop de demandes." }, 429);
  const b = await req.json().catch(() => ({})), train = String(b.train || "").trim().slice(0, 60), email = String(b.email || "").trim().toLowerCase();
  if (!train || !/^[a-z0-9._-]+@keyrville\.kv$/.test(email)) return json({ error: "Demande invalide." }, 400);
  await th.fail();
  await update(S("notif"), "trains", () => [], (a) => { if (!a.some((x) => x.train === train && x.email === email)) a.push({ train, email, t: Date.now() }); a.splice(0, a.length - 2000); return {}; });
  return json({ ok: true });
};
export const config = { path: "/api/trainalert" };
