// Copie de toutes les données (tous les stockages) dans le stockage « backups ».
import { S } from "./core.mjs";
export const STORES = ["space", "kr", "kv", "kvphotos", "kvmess", "keyrposte", "keyrshop", "keyrshop_photos", "keyrflics", "keyrflics_files", "keyrflics_photos", "identites", "identites_photos", "apps", "notif"];
const GARDER = 14;

export async function sauvegarder(nom = new Date().toISOString().slice(0, 10)) {
  const out = S("backups");
  for (const s of STORES) {
    const st = S(s), data = {};
    for (const { key } of (await st.list()).blobs) {
      const v = await st.get(key, { type: "arrayBuffer" });
      if (v != null) data[key] = Buffer.from(v).toString("base64");
    }
    await out.setJSON(`${nom}/${s}`, data);
  }
  const jours = (await dates()).filter((d) => d.length === 10);
  for (const d of jours.slice(GARDER)) for (const s of STORES) await out.delete(`${d}/${s}`);
  return nom;
}
export const dates = async () => [...new Set((await S("backups").list()).blobs.map((b) => b.key.split("/")[0]))].sort().reverse();
export async function restaurer(nom) {
  for (const s of STORES) {
    const data = (await S("backups").get(`${nom}/${s}`, { type: "json" })) || {};
    for (const [key, v] of Object.entries(data)) await S(s).set(key, new Blob([Buffer.from(v, "base64")]));
  }
}
