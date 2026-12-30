// Keyrflics côté serveur : dossiers de police et de justice de Keyrville, journal d'activité, règlement des amendes par Banque KR,
// identification des personnes via Keyrville Identités (appel interne : l'application « Keyrflics » est enregistrée, révocable et journalisée).
//  GET  /api/keyrflics?action=state | logs | export       (cookie kf_auth)         GET ?photo=<personne> | ?file=<pièce jointe>
//  POST /api/keyrflics {action:"login"|"logout"|"password"|"person_lookup"|"person_save"|"person_update"|"person_view"|"record_add"|"record_delete"
//                             |"arrest_add"|"arrest_status"|"inv_add"|"inv_status"|"inv_attach"|"complaint_add"|"complaint_status"|"complaint_link"
//                             |"fine_add"|"fine_pay"|"wanted_add"|"wanted_status"|"settings_save"}
//  POST /api/keyrflics {action:"fine_pay_public", number, card}   règlement volontaire par l'habitant (avant la date limite, sans compte)
import { notifier } from "./_lib/notif.mjs";
import { S, json, wrap, readJson, str, today, DATE_RE, makeStaff, parseJpeg, jpegResponse, throttle, update, Err, round2, newId, bankDebit, appendMonthly, readMonthly } from "./_lib/hub.mjs";
import { consultInternal } from "./_lib/idlookup.mjs";

const staff = makeStaff({
  store: "keyrflics", cookie: "kf_auth",
  users: {
    KSSW: { name: "Keyrianus Snow", role: "Maire de Keyrville", initials: "KS", env: ["KEYRFLICS_KSSW_PASSWORD", "KEYRVILLE_KSSW_PASSWORD"] },
    TYSE: { name: "Thierry Soufflé", role: "Maire adjoint de Keyrville", initials: "TS", env: ["KEYRFLICS_TYSE_PASSWORD", "KEYRVILLE_TYSE_PASSWORD"] },
    POLICE: { name: "Agent de Police Keyrville", role: "Police de Keyrville", initials: "PK", env: ["KEYRFLICS_POLICE_PASSWORD"] },
  },
});
const DB = () => S("keyrflics"), FILES = () => S("keyrflics_files"), PHOTOS = () => S("keyrflics_photos");
const COLS = ["persons", "records", "arrests", "investigations", "fines", "complaints", "wanted"];
const emptyDb = () => ({ persons: [], records: [], arrests: [], investigations: [], fines: [], complaints: [], wanted: [], seq: {}, settings: { fineMarkupPercent: 50 } });
const norm = (d) => { const o = { ...emptyDb(), ...(d || {}) }; o.settings = { ...emptyDb().settings, ...(o.settings || {}) }; o.seq = o.seq || {}; for (const c of COLS) if (!Array.isArray(o[c])) o[c] = []; return o; };
const getDb = async () => norm(await DB().get("db", { type: "json" }));
const nowIso = () => new Date().toISOString();

/* Amendes : après la date limite, une amende impayée passe seule à « Majorée » (montant initial + pourcentage en vigueur à ce moment). */
const markup = (f, s) => round2(f.initialAmount * (1 + (f.markupPercent ?? s.fineMarkupPercent) / 100));
function fineView(f, s) {
  if (f.status === "Impayée" && f.dueDate < today()) return { ...f, status: "Majorée", currentAmount: markup(f, s) };
  return f;
}
function refreshFines(d) {
  for (const f of d.fines) if (f.status === "Impayée" && f.dueDate < today()) { f.markupPercent = d.settings.fineMarkupPercent; f.status = "Majorée"; f.currentAmount = markup(f, d.settings); }
}
const mut = (fn) => update(DB(), "db", emptyDb, (d) => { Object.assign(d, norm(d)); refreshFines(d); return fn(d); });

const actorOf = (u) => `${u.name} (${u.id})`;
const log = (actor, action, target, result = "Succès", reason = "") => appendMonthly("keyrflics", "logs", { t: Date.now(), actor, action, target: target || "—", result, reason: reason || "—" });
function nextNumber(d, prefix) {
  const key = `${prefix}-${new Date().getUTCFullYear()}`;
  d.seq[key] = (d.seq[key] || 0) + 1;
  return `${key}-${String(d.seq[key]).padStart(4, "0")}`;
}
const need = (list, id, label) => { const x = list.find((y) => y.id === id); if (!x) throw new Err(`${label} introuvable.`, 404); return x; };
const personName = (d, id) => { const p = d.persons.find((x) => x.id === id); return p ? `${p.lastName} ${p.firstName}` : "Personne inconnue"; };
const oneOf = (v, list, label) => { if (!list.includes(v)) throw new Err(`${label} invalide.`); return v; };
const req_ = (v, label, max) => { const s = str(v, max); if (!s) throw new Err(`${label} : champ obligatoire.`); return s; };
const dateField = (v, label, { notFuture = false } = {}) => { const s = str(v, 10); if (!DATE_RE.test(s) || (notFuture && s > today())) throw new Err(`${label} invalide.`); return s; };

function stateOf(d, me) {
  return {
    me, settings: d.settings,
    persons: d.persons.map((p) => ({ ...p, photoUrl: p.hasPhoto ? `/api/keyrflics?photo=${p.id}` : null })),
    records: d.records, arrests: d.arrests, investigations: d.investigations, complaints: d.complaints, wanted: d.wanted,
    fines: d.fines.map((f) => fineView(f, d.settings)),
  };
}
const done = async (me, message, extra = {}) => json({ ok: true, message, ...extra, state: stateOf(await getDb(), me) });

async function saveFile(file, me) {
  if (!file) return null;
  const data = String(file.data || ""), name = str(file.name, 120);
  if (!name || !/^[A-Za-z0-9+/=]+$/.test(data) || data.length > 4200000) throw new Err("Pièce jointe invalide ou trop lourde (3 Mo maximum).");
  const id = newId("fil");
  await FILES().set(id, data, { metadata: { name } });
  return { id, name, size: Math.floor((data.length * 3) / 4), addedAt: nowIso(), addedBy: actorOf(me) };
}

/* ---------- règlement d'une amende (police ou habitant) ---------- */
async function payFine(req, { id, number, card, me, reason }) {
  const d0 = await getDb();
  const f0 = d0.fines.find((x) => (id ? x.id === id : x.number === number));
  if (!f0) throw new Err("Amende introuvable.", 404);
  const v = fineView(f0, d0.settings);
  if (v.status === "Payée") throw new Err("Cette amende est déjà réglée.", 409);
  if (!me && v.status !== "Impayée") throw new Err("Le délai de paiement est dépassé : l'amende est majorée et ne peut plus être réglée que par la police.", 403);
  if (me && str(reason, 300).length < 3) throw new Err("Un motif d'intervention est obligatoire pour un paiement effectué par la police.");
  const p = d0.persons.find((x) => x.id === f0.personId);
  if (!p) throw new Err("Fiche de la personne introuvable.", 404);
  const cardNum = str(card, 40);
  if (!cardNum) throw new Err("Numéro de carte KR Banque requis.");
  const actor = me ? actorOf(me) : "Habitant (paiement volontaire)";

  const res = await bankDebit(req, { card: cardNum, name: `${p.firstName} ${p.lastName}`, amount: v.currentAmount, reason: `Amende Keyrflics - ${f0.number}`, ref: `keyrflics:fine:${f0.id}`, author: "Keyrflics" });
  if (!res.succes) {
    await log(actor, "Échec paiement KR Banque", f0.number, res.indeterminate ? "Indéterminé" : "Refus/Erreur", res.message);
    return { ok: false, message: res.message };
  }
  await mut((d) => {
    const f = d.fines.find((x) => x.id === f0.id);
    if (f.status === "Payée") return; // déjà enregistrée (double envoi)
    f.status = "Payée"; f.paymentRef = res.reference; f.paidAt = nowIso(); f.currentAmount = res.amount != null ? res.amount : v.currentAmount;
    f.payments = [...(f.payments || []), { amount: f.currentAmount, at: f.paidAt, mode: me ? "Police (Keyrflics)" : "Volontaire (KR Banque)", by: me ? actorOf(me) : null, reason: me ? str(reason, 300) : null, ref: res.reference }];
  });
  await log(actor, "Paiement amende KR Banque", f0.number, "Succès", me ? str(reason, 300) : "Paiement volontaire de l'habitant");
  return { ok: true, message: `Amende ${f0.number} réglée avec succès.` };
}

/* ---------- actions du personnel ---------- */
async function action(req, me, a, b) {
  const actor = actorOf(me);

  if (a === "password") { const cookie = await staff.changePassword(req, me, b.old, b.next); await log(actor, "Changement de mot de passe", "Compte"); return json({ ok: true, message: "Mot de passe modifié." }, 200, { "Set-Cookie": cookie }); }

  /* --- personnes --- */
  if (a === "person_lookup") {
    const code = str(b.code, 10).toUpperCase();
    const r = await consultInternal(code);
    await log(actor, "Consultation Keyrville Identités", `Code ${code.slice(0, 2)}${"*".repeat(Math.max(0, code.length - 2))}`, r.body.found ? "Succès" : "Refus/Introuvable", "Identification d'une personne");
    if (!r.body.found) throw new Err(r.body.error || "Code introuvable dans Keyrville Identités.", r.http);
    return json({ found: true, identity: r.body.identity });
  }
  if (a === "person_save") {
    const code = str(b.code, 10).toUpperCase(); let f, photo = null, verified = false;
    if (code) {
      const r = await consultInternal(code);
      await log(actor, "Consultation Keyrville Identités", `Code ${code.slice(0, 2)}${"*".repeat(Math.max(0, code.length - 2))}`, r.body.found ? "Succès" : "Refus/Introuvable", "Création de fiche");
      if (!r.body.found) throw new Err(r.body.error || "Code introuvable dans Keyrville Identités.", r.http);
      const i = r.body.identity;
      f = { lastName: i.lastName, firstName: i.firstName, dob: i.dob, idNumber: i.idNumber }; verified = true;
      if (i.photo) photo = parseJpeg(i.photo, 700000);
    } else {
      f = { lastName: req_(b.lastName, "Nom", 60).toUpperCase(), firstName: req_(b.firstName, "Prénom", 60), dob: dateField(b.dob, "Date de naissance", { notFuture: true }), idNumber: str(b.idNumber, 40) };
    }
    const pid = newId("per");
    if (photo) await PHOTOS().set(pid, photo);
    await mut((d) => {
      if (f.idNumber && d.persons.some((p) => p.idNumber === f.idNumber)) throw new Err("Une fiche existe déjà pour ce N° d'identité.", 409);
      d.persons.unshift({ id: pid, ...f, bankCard: str(b.bankCard, 40), hasPhoto: !!photo, identityVerified: verified, createdAt: nowIso(), createdBy: me.id });
    });
    await log(actor, "Création fiche personne", `${f.lastName} ${f.firstName}`, "Succès", verified ? "Identité vérifiée via Keyrville Identités" : "Saisie manuelle (identité non vérifiée)");
    return done(me, "Fiche individuelle enregistrée.");
  }
  if (a === "person_update") {
    let p; await mut((d) => { p = need(d.persons, b.id, "Fiche"); p.bankCard = str(b.bankCard, 40); });
    await log(actor, "Modification fiche personne", `${p.lastName} ${p.firstName}`, "Succès", "Carte KR Banque");
    return done(me, "Carte KR Banque enregistrée.");
  }
  if (a === "person_view") {
    const p = need((await getDb()).persons, b.id, "Fiche");
    await log(actor, "Consultation fiche sensible", `${p.lastName} ${p.firstName}`, "Succès", "Accès dossier individuel");
    return json({ ok: true });
  }

  /* --- casier --- */
  if (a === "record_add") {
    const rec = { id: newId("inf"), personId: str(b.personId, 60), title: req_(b.title, "Intitulé", 120), description: req_(b.description, "Description", 2000), dateFacts: dateField(b.dateFacts, "Date des faits", { notFuture: true }), dateRecorded: today(), author: me.name, authorId: me.id, observations: str(b.observations, 500), deleted: false };
    await mut((d) => { need(d.persons, rec.personId, "Fiche"); d.records.unshift(rec); });
    await log(actor, "Ajout infraction casier", `${rec.title} (${personName(await getDb(), rec.personId)})`, "Succès", rec.observations || "Inscription au casier");
    return done(me, "Infraction ajoutée au casier judiciaire.");
  }
  if (a === "record_delete") {
    const reason = str(b.reason, 500); if (reason.length < 3) throw new Err("Le motif de suppression est obligatoire.");
    let rec;
    await mut((d) => { rec = need(d.records, b.id, "Infraction"); if (rec.deleted) throw new Err("Infraction déjà supprimée.", 409); Object.assign(rec, { deleted: true, deletedBy: me.name, deletedById: me.id, deletedAt: nowIso(), deleteReason: reason }); });
    await log(actor, "Suppression infraction casier", `${rec.title} (${personName(await getDb(), rec.personId)})`, "Succès", reason);
    return done(me, "Infraction supprimée et tracée dans le journal.");
  }

  /* --- arrestations --- */
  if (a === "arrest_add") {
    let arr;
    await mut((d) => { need(d.persons, str(b.personId, 60), "Fiche"); arr = { id: newId("arr"), number: nextNumber(d, "ARR"), personId: str(b.personId, 60), dateTime: nowIso(), reason: req_(b.reason, "Motif", 200), description: req_(b.description, "Description des faits", 2000), observations: str(b.observations, 500), agent: me.name, agentId: me.id, status: "Enregistrée", gavStart: null, gavEnd: null }; d.arrests.unshift(arr); });
    await log(actor, "Création arrestation", `${arr.number} (${personName(await getDb(), arr.personId)})`, "Succès", arr.reason);
    return done(me, `Dossier ${arr.number} créé.`);
  }
  if (a === "arrest_status") {
    const flow = { start: ["Enregistrée", "En cours"], end: ["En cours", "Terminée"], archive: ["Terminée", "Archivée"] }[b.step];
    if (!flow) throw new Err("Étape invalide.");
    let arr;
    await mut((d) => { arr = need(d.arrests, b.id, "Dossier"); if (arr.status !== flow[0]) throw new Err(`Ce dossier n'est pas « ${flow[0]} ».`, 409); arr.status = flow[1]; if (b.step === "start") arr.gavStart = nowIso(); if (b.step === "end") arr.gavEnd = nowIso(); });
    await log(actor, `Garde à vue → ${arr.status}`, arr.number, "Succès", `Mise à jour par ${me.name}`);
    return done(me, `Dossier ${arr.number} : ${arr.status}.`);
  }

  /* --- enquêtes --- */
  if (a === "inv_add") {
    const file = await saveFile(b.file, me); let inv;
    await mut((d) => {
      const personIds = (Array.isArray(b.personIds) ? b.personIds : []).map((x) => str(x, 60)).filter((x) => d.persons.some((p) => p.id === x));
      inv = { id: newId("enq"), number: nextNumber(d, "ENQ"), title: req_(b.title, "Titre / Motif", 160), description: req_(b.description, "Description des faits", 3000), investigators: str(b.investigators, 200) || me.name, personIds, openDate: today(), status: "En cours", attachments: file ? [file] : [], complaintId: null, history: [{ at: nowIso(), by: actor, text: "Ouverture de l'enquête" }] };
      if (b.complaintId) { const c = need(d.complaints, str(b.complaintId, 60), "Plainte"); c.status = "Transmise à une enquête"; c.investigationId = inv.id; inv.complaintId = c.id; inv.history.push({ at: nowIso(), by: actor, text: `Issue de la plainte ${c.number}` }); }
      d.investigations.unshift(inv);
    });
    await log(actor, "Ouverture enquête", inv.number, "Succès", inv.title);
    return done(me, `Enquête ${inv.number} ouverte.`);
  }
  if (a === "inv_status") {
    const status = oneOf(b.status, ["En cours", "Suspendue", "Clôturée"], "Statut"); let inv;
    await mut((d) => { inv = need(d.investigations, b.id, "Enquête"); if (inv.status === status) return; inv.status = status; inv.history.push({ at: nowIso(), by: actor, text: `Statut : ${status}` }); });
    await log(actor, "Modification statut enquête", inv.number, "Succès", `Nouveau statut : ${status}`);
    return done(me, `Enquête ${inv.number} : ${status}.`);
  }
  if (a === "inv_attach") {
    const file = await saveFile(b.file, me); if (!file) throw new Err("Aucun fichier.");
    let inv; await mut((d) => { inv = need(d.investigations, b.id, "Enquête"); inv.attachments.push(file); inv.history.push({ at: nowIso(), by: actor, text: `Pièce jointe ajoutée : ${file.name}` }); });
    await log(actor, "Ajout pièce jointe enquête", inv.number, "Succès", file.name);
    return done(me, "Pièce jointe ajoutée.");
  }

  /* --- plaintes --- */
  if (a === "complaint_add") {
    const file = await saveFile(b.file, me); let c;
    await mut((d) => {
      const accusedId = str(b.accusedId, 60); need(d.persons, str(b.complainantId, 60), "Plaignant"); if (accusedId) need(d.persons, accusedId, "Personne mise en cause");
      c = { id: newId("pln"), number: nextNumber(d, "PLN"), complainantId: str(b.complainantId, 60), accusedId: accusedId || null, location: req_(b.location, "Lieu des faits", 160), dateFacts: dateField(b.dateFacts || today(), "Date des faits", { notFuture: true }), description: req_(b.description, "Description", 3000), dateFiled: today(), agent: me.name, status: "Nouvelle", attachments: file ? [file] : [], investigationId: null };
      d.complaints.unshift(c);
    });
    await log(actor, "Enregistrement plainte", c.number, "Succès", c.location);
    return done(me, `Plainte ${c.number} enregistrée.`);
  }
  if (a === "complaint_status") {
    const status = oneOf(b.status, ["Nouvelle", "En cours de traitement", "Clôturée"], "Statut"); let c;
    await mut((d) => { c = need(d.complaints, b.id, "Plainte"); c.status = status; });
    await log(actor, "Modification statut plainte", c.number, "Succès", `Nouveau statut : ${status}`);
    return done(me, `Plainte ${c.number} : ${status}.`);
  }
  if (a === "complaint_link") {
    let c, inv;
    await mut((d) => { c = need(d.complaints, b.id, "Plainte"); inv = need(d.investigations, b.investigationId, "Enquête"); c.status = "Transmise à une enquête"; c.investigationId = inv.id; inv.complaintId = inv.complaintId || c.id; inv.history.push({ at: nowIso(), by: actor, text: `Plainte ${c.number} associée` }); });
    await log(actor, "Association plainte / enquête", `${c.number} → ${inv.number}`);
    return done(me, `Plainte ${c.number} associée à l'enquête ${inv.number}.`);
  }

  /* --- amendes --- */
  if (a === "fine_add") {
    const amount = round2(Number(b.amount)); if (!(amount > 0) || amount > 1000000) throw new Err("Montant invalide.");
    const due = dateField(b.dueDate, "Date limite de paiement"); if (due < today()) throw new Err("La date limite ne peut pas être dans le passé.");
    let f;
    await mut((d) => { need(d.persons, str(b.personId, 60), "Fiche"); f = { id: newId("amd"), number: nextNumber(d, "AMD"), personId: str(b.personId, 60), reason: req_(b.reason, "Motif", 200), description: str(b.description, 1000), initialAmount: amount, currentAmount: amount, issuedDate: today(), dueDate: due, status: "Impayée", paymentRef: null, issuedBy: actor, payments: [] }; d.fines.unshift(f); });
    await log(actor, "Création amende", `${f.number} (${personName(await getDb(), f.personId)})`, "Succès", `${amount} KR — ${f.reason}`);
    const fiche = ((await getDb()).persons || []).find((x) => x.id === f.personId);
    if (fiche) await notifier({ idNumber: fiche.idNumber }, `Keyrflics : amende ${f.number}`, `${amount} KR à payer avant le ${due}. Motif : ${f.reason}`);
    return done(me, `Amende ${f.number} émise.`);
  }
  if (a === "fine_pay") {
    const r = await payFine(req, { id: str(b.id, 60), card: b.card, me, reason: b.reason });
    return r.ok ? done(me, r.message) : json({ ok: false, message: r.message, state: stateOf(await getDb(), me) });
  }
  if (a === "settings_save") {
    const pct = Number(b.fineMarkupPercent); if (!Number.isFinite(pct) || pct < 0 || pct > 500) throw new Err("Majoration invalide (0 à 500 %).");
    await mut((d) => { d.settings.fineMarkupPercent = round2(pct); });
    await log(actor, "Mise à jour paramètres", "Règles des amendes", "Succès", `Majoration : +${pct}% (appliquée aux amendes qui expireront ensuite)`);
    return done(me, "Paramètres enregistrés.");
  }

  /* --- avis de recherche --- */
  if (a === "wanted_add") {
    let w;
    await mut((d) => { need(d.persons, str(b.personId, 60), "Fiche"); w = { id: newId("avs"), personId: str(b.personId, 60), caseRef: str(b.caseRef, 40), reason: req_(b.reason, "Motif de recherche", 1000), priority: oneOf(b.priority, ["Faible", "Moyen", "Élevé", "Critique"], "Priorité"), isPublic: b.isPublic === true, status: "Actif", datePublished: today(), publishedBy: actor }; d.wanted.unshift(w); });
    await log(actor, "Publication avis de recherche", personName(await getDb(), w.personId), "Succès", w.reason);
    return done(me, "Avis de recherche publié.");
  }
  if (a === "wanted_status") {
    const status = oneOf(b.status, ["Actif", "Personne retrouvée", "Annulé"], "Statut"); let w;
    await mut((d) => { w = need(d.wanted, b.id, "Avis"); w.status = status; });
    await log(actor, "Modification avis de recherche", personName(await getDb(), w.personId), "Succès", `Statut : ${status}`);
    return done(me, "Avis mis à jour.");
  }
  throw new Err("Action inconnue.", 400);
}

export default wrap("keyrflics", async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") {
    const a = url.searchParams.get("action") || "state";
    if (a === "me") return json({ user: await staff.me(req) });
    const me = await staff.need(req);
    const photo = url.searchParams.get("photo"), file = url.searchParams.get("file");
    if (photo) { const b64 = await PHOTOS().get(photo, { type: "text" }); if (!b64) throw new Err("Aucune photo.", 404); return jpegResponse(b64, "private, max-age=300"); }
    if (file) {
      const r = await FILES().getWithMetadata(file, { type: "text" });
      if (!r || r.data == null) throw new Err("Fichier introuvable.", 404);
      const name = String((r.metadata && r.metadata.name) || "piece-jointe").replace(/[^\w. -]/g, "_");
      return new Response(Buffer.from(r.data, "base64"), { headers: { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${name}"`, "X-Content-Type-Options": "nosniff", "Cache-Control": "private, no-store" } });
    }
    if (a === "state") { const d = await getDb(); return json(stateOf(d, me)); }
    if (a === "logs") return json({ logs: await readMonthly("keyrflics", "logs", 3, 1000) });
    if (a === "export") {
      const d = await getDb(), logs = await readMonthly("keyrflics", "logs", 12, 20000);
      await log(actorOf(me), "Export base de données", "Backup JSON", "Succès", "Téléchargement manuel");
      return new Response(JSON.stringify({ exportedAt: nowIso(), exportedBy: actorOf(me), ...d, logs }, null, 2), { headers: { "Content-Type": "application/json", "Content-Disposition": `attachment; filename="keyrflics-backup-${today()}.json"`, "Cache-Control": "no-store" } });
    }
    throw new Err("Action inconnue.", 400);
  }
  if (req.method !== "POST") throw new Err("Méthode non autorisée.", 405);
  const b = await readJson(req), a = String(b.action || "");

  if (a === "login") {
    try {
      const { user, cookie } = await staff.login(req, b.id, b.password);
      await log(actorOf(user), "Connexion", "Système Keyrflics", "Succès", "Ouverture de session");
      return json({ user, state: stateOf(await getDb(), user) }, 200, { "Set-Cookie": cookie });
    } catch (e) {
      if (e instanceof Err && e.status === 401) await log(`Inconnu (${str(b.id, 20).replace(/[^\w.-]/g, "")})`, "Échec de connexion", "Système Keyrflics", "Refus", "Identifiant ou mot de passe incorrect");
      throw e;
    }
  }
  if (a === "logout") { const u = await staff.me(req); if (u) await log(actorOf(u), "Déconnexion", "Système Keyrflics", "Succès", "Fermeture de session"); return json({ ok: true }, 200, { "Set-Cookie": staff.logoutCookie() }); }
  if (a === "fine_pay_public") {
    const th = await throttle(req, "kf-pubpay", 10);
    if (th.blocked) throw new Err("Trop de tentatives. Réessaie dans 15 minutes.", 429);
    const number = str(b.number, 30).toUpperCase();
    try {
      const r = await payFine(req, { number, card: b.card, me: null });
      if (!r.ok) await th.fail();
      return json(r);
    } catch (e) { if (e instanceof Err && e.status === 404) await th.fail(); throw e; }
  }
  return action(req, await staff.need(req), a, b);
});
export const config = { path: "/api/keyrflics" };
