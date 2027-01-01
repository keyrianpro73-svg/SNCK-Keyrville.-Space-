// Relais lecture seule pour Connect : ne renvoie que les horaires et compositions utiles.
import { json, S, authorizeData } from "./_lib/core.mjs";

export default async (req) => {
  if (req.method !== "GET") return json({ error: "Méthode non autorisée." }, 405);
  const a = await authorizeData(req, new URL(req.url).searchParams.get("id") || "");
  if (!a.ok) return json({ error: a.error }, a.status);
  const doc = (await S().get("central", { type: "json" })) || {};
  let state = doc.state || {};
  if (typeof state.json === "string") { try { state = JSON.parse(state.json); } catch { state = {}; } }
  const sillons = (Array.isArray(state.sillons) ? state.sillons : []).map((s) => ({ ...s, ligne: s && s.ligne ? s.ligne : "fontaine", voies: s && s.voies && typeof s.voies === "object" ? s.voies : {} }));
  const materiels = (Array.isArray(state.parc) ? state.parc : []).map((m) => ({
    id: m.id,
    locomotives: m.locomotives ?? m.nbLocomotives ?? 1,
    voitures: m.voitures ?? m.wagons ?? m.nbVoitures ?? 5,
  }));
  return json({ sillons, perturbations: Array.isArray(state.perturbations) ? state.perturbations : [], materiels });
};
export const config = { path: "/api/sillons" };
