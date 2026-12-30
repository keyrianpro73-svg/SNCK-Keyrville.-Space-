import { sauvegarder } from "./_lib/snapshot.mjs";
export default async () => { await sauvegarder(); };
export const config = { schedule: "@daily" };
