// Inscription « Continuer avec Keyridentités » : nom + numéro de carte d'identité. Sert uniquement à CRÉER un compte, jamais à se connecter.
import { throttle } from "./core.mjs";
import { Err } from "./kr.mjs";
import { getCards, effStatus } from "./idlookup.mjs";

const norm = (s) => String(s || "").normalize("NFD").replace(/\p{M}/gu, "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();

export async function verifierCarte(req, id) {
  const th = await throttle(req, "idt-signup", 8);
  if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
  const numero = String((id && id.number) || "").trim().toUpperCase(), nom = norm(id && id.name);
  const c = (await getCards()).find((x) => x.idNumber === numero && effStatus(x) === "Valide" && [norm(x.lastName), norm(`${x.firstName} ${x.lastName}`), norm(`${x.lastName} ${x.firstName}`)].includes(nom));
  if (!c) { await th.fail(); throw new Err("Carte d'identité non reconnue (vérifie le nom et le numéro).", 404); }
  return { idNumber: c.idNumber, fullName: `${c.firstName} ${c.lastName}` };
}
