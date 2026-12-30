// Base centrale Sirius : accès par session connectée (?id=_session_) ou par code de synchronisation.
// Les comptes ne vivent PAS dans ce document : ils sont gérés par /api/accounts et ne sortent jamais d'ici.
import { notifierRetards } from "./_lib/notif.mjs";
import { json, S, authorizeData } from "./_lib/core.mjs";
import { update } from "./_lib/kr.mjs";

export default async (req) => {
  const id = new URL(req.url).searchParams.get("id") || "";
  const a = await authorizeData(req, id);
  if (!a.ok) return json({ error: a.error }, a.status);
  const store = S();
  if (req.method === "GET") { const doc = (await store.get("central", { type: "json" })) || {}; delete doc.accounts; return json(doc); }
  if (req.method === "PUT") {
    const text = await req.text();
    if (text.length > 4_000_000) return json({ error: "Document trop volumineux." }, 413);
    let body; try { body = JSON.parse(text); } catch { return json({ error: "JSON invalide." }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "Document invalide." }, 400);
    delete body.accounts; // un client ne peut jamais écrire les comptes
    // Écriture avec contrôle de version + le journal d'activité écrit côté serveur (comptes, restauration) n'est jamais effacé par un PUT venu d'un client qui avait lu le document avant.
    const cle = (e) => `${e && e.t}|${e && e.by}|${e && e.detail}`;
    const avant = (await store.get("central", { type: "json" })) || {};
    await update(store, "central", () => ({}), (doc) => {
      const mien = Array.isArray(body.activity) ? body.activity : [], vus = new Set(mien.map(cle));
      const extra = (Array.isArray(doc.activity) ? doc.activity : []).filter((e) => e && !vus.has(cle(e)));
      const next = { ...body }; if (mien.length || extra.length) next.activity = mien.concat(extra).sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 500);
      for (const k of Object.keys(doc)) delete doc[k];
      Object.assign(doc, next);
      return {};
    });
    await notifierRetards(avant, body);
    return json({ ok: true });
  }
  return json({ error: "Méthode non autorisée." }, 405);
};
export const config = { path: "/api/db" };
