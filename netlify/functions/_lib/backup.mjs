// Lecture d'un fichier « MAXI BACKUP KEYRVILLE (RAW) » : repère chaque section, extrait le JSON,
// répare les accents abîmés (UTF-8 lu en Windows-1252, parfois deux fois) et classe les données par application.

// ---- Réparation des accents (« Ã© » -> « é »), couche par couche, uniquement si le décodage est valide ----
const CP1252 = { 0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b, 0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f };
const MARQUEUR = /[\u00c2\u00c3\u00e2][\u0080-\u00ff\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc\u2013-\u203a\u20ac\u2122]/;
const decoder = new TextDecoder("utf-8", { fatal: true });
function couche(s) {
  const bytes = [];
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c < 0x100) bytes.push(c);
    else if (CP1252[c] !== undefined) bytes.push(CP1252[c]);
    else return null;
  }
  try { return decoder.decode(Uint8Array.from(bytes)); } catch { return null; }
}
export function repareTexte(s) {
  let cur = s;
  for (let i = 0; i < 3 && MARQUEUR.test(cur); i++) { const n = couche(cur); if (n === null || n === cur) break; cur = n; }
  return cur;
}
export function repareDeep(v) {
  if (typeof v === "string") return repareTexte(v);
  if (Array.isArray(v)) return v.map(repareDeep);
  if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[repareTexte(k)] = repareDeep(v[k]); return o; }
  return v;
}

// ---- Extraction du premier document JSON d'un texte (ignore ce qui suit : séparateurs, « Sauvegarde enregistrée dans… ») ----
export function premierJson(s) {
  const i = s.search(/[{[]/);
  if (i < 0) return null;
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < s.length; j++) {
    const c = s[j];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") { depth--; if (depth === 0) { try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } } }
  }
  return null;
}

/* Découpe en blocs « --- TITRE --- / HTTP 200 / {json} », en gardant la rubrique (« 1 - SIRIUS ») et le compte (« COMPTE : x ») en cours. */
export function blocs(texte) {
  const lignes = String(texte).replace(/\r\n?/g, "\n").split("\n");
  const out = []; let rubrique = "", compte = null, cur = null;
  const ferme = () => { if (cur) { cur.corps = cur.lignes.join("\n"); delete cur.lignes; out.push(cur); cur = null; } };
  for (let i = 0; i < lignes.length; i++) {
    const l = lignes[i];
    const rub = /^\s*\d+\s+-\s+(.+?)\s*$/.exec(l);
    if (rub && /^=+$/.test((lignes[i - 1] || "").trim()) && /^=+$/.test((lignes[i + 1] || "").trim())) { ferme(); rubrique = repareTexte(rub[1]).toUpperCase(); compte = null; continue; }
    const cpt = /^COMPTE\s*:\s*(.+?)\s*$/.exec(l);
    if (cpt) { ferme(); compte = repareTexte(cpt[1]); continue; }
    const t = /^---\s+(.+?)\s+---\s*$/.exec(l);
    if (t) { ferme(); cur = { rubrique, compte, titre: repareTexte(t[1]).toUpperCase(), lignes: [] }; continue; }
    if (/^=+$/.test(l.trim()) && cur) { ferme(); continue; }
    if (cur) cur.lignes.push(l);
  }
  ferme();
  return out.map((b) => { const m = /^HTTP\s+(\d{3})/m.exec(b.corps); return { ...b, http: m ? Number(m[1]) : null, data: premierJson(b.corps.replace(/^\s*HTTP\s+\d{3}\s*$/m, "")) }; });
}

/* Classe les blocs par application. Résultat : { sirius, sillons, banque, kvmess:[{profil,notifications,messages}], keyrposte, ignores:[...] } */
export function lireSauvegarde(texte) {
  const res = { sirius: null, sillons: null, banque: null, kvmess: [], keyrposte: null, identites: [], ignores: [] };
  const comptes = new Map();
  const compteDe = (b) => { const k = b.compte || "?"; if (!comptes.has(k)) comptes.set(k, { compte: k }); return comptes.get(k); };
  for (const b of blocs(texte)) {
    if (b.http !== 200 || b.data == null) { res.ignores.push(`${b.rubrique || "?"} / ${b.titre} : ${b.http ? "HTTP " + b.http : "sans données"}`); continue; }
    const d = repareDeep(b.data);
    if (/SIRIUS/.test(b.rubrique) && /BASE DE DONNEES/.test(b.titre)) res.sirius = d;
    else if (/SIRIUS/.test(b.rubrique) && /SILLONS/.test(b.titre)) res.sillons = d;
    else if (/BANQUE/.test(b.rubrique)) res.banque = d;
    else if (/KVMESS/.test(b.rubrique) && /PROFIL/.test(b.titre)) compteDe(b).profil = d;
    else if (/KVMESS/.test(b.rubrique) && /NOTIFICATIONS/.test(b.titre)) compteDe(b).notifications = d;
    else if (/KVMESS/.test(b.rubrique) && /MESSAGES/.test(b.titre)) compteDe(b).messages = d;
    else if (/KEYRPOSTE/.test(b.rubrique)) res.keyrposte = d;
    else if (/KEYRIDENTIT/.test(b.rubrique) && d.identity) res.identites.push({ ...d.identity, personalCode: b.titre.replace(/^IDENTITE\s+/, "") });
    else res.ignores.push(`${b.rubrique || "?"} / ${b.titre} : section non reconnue`);
  }
  res.kvmess = [...comptes.values()].filter((c) => c.profil && c.profil.kvId);
  return res;
}
