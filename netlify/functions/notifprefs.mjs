import { S, json, configOk, notConfigured } from "./_lib/core.mjs";
import { readTok, getCookie } from "./_lib/kr.mjs";
import { prefs } from "./_lib/notif.mjs";

const APPS = { banque: ["kr_auth", "u"], kvmess: ["kvm_auth", "u"], keyrshop: ["ks_cli", "c"], keyrvilimo: ["kv_auth", "u"] };

export default async (req) => {
  if (!configOk()) return notConfigured();
  const app = new URL(req.url).searchParams.get("app"), def = Object.hasOwn(APPS, app) ? APPS[app] : null;
  const t = def && readTok(getCookie(req, def[0])), id = t && t[def[1]];
  if (!id) return json({ error: "Connecte-toi d'abord." }, 401);
  if (req.method === "GET") return json(await prefs(app, id));
  if (req.method !== "POST" || !(req.headers.get("content-type") || "").includes("application/json")) return json({ error: "Requête invalide." }, 400);
  const b = await req.json().catch(() => ({})), email = String(b.email || "").trim().toLowerCase().slice(0, 120);
  if (email && !/^[a-z0-9._-]+@keyrville\.kv$/.test(email)) return json({ error: "Adresse attendue : nom@keyrville.kv" }, 400);
  const p = { email, off: b.off === true };
  await S("notif").setJSON(`${app}:${id}`, p);
  return json(p);
};
export const config = { path: "/api/notifprefs" };
