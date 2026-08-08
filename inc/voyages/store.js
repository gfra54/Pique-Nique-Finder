// Voyages (projets) et leurs dossiers : le rangement de « Mes itinéraires ».
//
// DEUX NIVEAUX, PAS TROIS. Un voyage contient des dossiers, un dossier contient
// des itinéraires, et on s'arrête là. Une arborescence libre aurait demandé un
// composant d'arbre, des déplacements récursifs et une gestion des cycles, pour
// un besoin qui est de séparer « Bretagne 2026 » de « week-ends » et, dedans,
// « aller » de « retour ».
//
// Les dossiers sont un TABLEAU DANS LE VOYAGE, pas une collection. Ils n'ont pas
// d'existence propre : on ne les partage pas, on ne les liste pas hors de leur
// voyage, et ils disparaissent avec lui. Une collection séparée aurait imposé
// une seconde requête et une jointure pour n'afficher jamais qu'un voyage à la
// fois.
import { randomBytes } from 'node:crypto';
import { voyagesCol, itinerairesCol } from '../../db.js';

const MAX_NOM = 80;
const MAX_VOYAGES = 200;      // garde-fou : c'est une liste, pas une base
const MAX_DOSSIERS = 100;

/** Nom nettoyé, ou null s'il ne reste rien d'utilisable. */
export function nomValide(raw) {
  const n = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, MAX_NOM);
  return n || null;
}

const nouvelId = () => randomBytes(6).toString('hex');

const toPublic = (v) => ({
  id: String(v._id),
  nom: v.nom,
  dossiers: (v.dossiers || []).map((d) => ({ id: d.id, nom: d.nom })),
  createdAt: v.createdAt,
});

/**
 * Les voyages d'un compte, dans l'ordre CHOISI par son propriétaire.
 * `ordre` d'abord, date ensuite : un voyage créé avant que le rangement manuel
 * n'existe n'a pas d'ordre, il se range donc à sa date, derrière ceux qu'on a
 * explicitement placés.
 */
export async function listVoyages(userId) {
  const docs = await voyagesCol().find({ userId }).sort({ ordre: 1, createdAt: -1 }).toArray();
  return docs.map(toPublic);
}

/**
 * Applique un nouvel ordre aux voyages. Le client envoie la liste complète des
 * ids dans l'ordre voulu ; on écrit la POSITION, pas un décalage : deux
 * réordonnancements concurrents donnent alors le dernier état envoyé, jamais un
 * mélange des deux.
 */
export async function ordonnerVoyages(userId, ids) {
  const { ObjectId } = await import('mongodb');
  const ops = [];
  (Array.isArray(ids) ? ids : []).forEach((id, i) => {
    try { ops.push({ updateOne: { filter: { _id: new ObjectId(String(id)), userId }, update: { $set: { ordre: i } } } }); }
    catch { /* id illisible : ignoré, le reste de la liste s'applique */ }
  });
  if (ops.length) await voyagesCol().bulkWrite(ops, { ordered: false });
  return { ok: true };
}

/** Réordonne les dossiers d'un voyage (ils vivent dans un tableau : on le réécrit). */
export async function ordonnerDossiers(userId, voyageId, ids) {
  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(voyageId)); } catch { return { erreur: 'Voyage inconnu' }; }
  const v = await voyagesCol().findOne({ _id, userId });
  if (!v) return { erreur: 'Voyage inconnu' };
  const par = new Map((v.dossiers || []).map((d) => [d.id, d]));
  // On repart de la liste reçue, puis on ajoute ce qu'elle aurait oublié : un
  // dossier absent de la requête ne doit pas disparaître du voyage.
  const ordonnes = (Array.isArray(ids) ? ids : []).map((id) => par.get(String(id))).filter(Boolean);
  for (const d of v.dossiers || []) if (!ordonnes.includes(d)) ordonnes.push(d);
  await voyagesCol().updateOne({ _id, userId }, { $set: { dossiers: ordonnes, updatedAt: new Date() } });
  return { ok: true };
}

export async function creerVoyage(userId, nomBrut) {
  const nom = nomValide(nomBrut);
  if (!nom) return { erreur: 'Nom de voyage manquant' };
  if (await voyagesCol().countDocuments({ userId }) >= MAX_VOYAGES) {
    return { erreur: `Vous avez atteint la limite de ${MAX_VOYAGES} voyages` };
  }
  const now = new Date();
  // Un voyage neuf se place EN TÊTE : c'est celui qu'on vient de créer pour y
  // ranger quelque chose, l'envoyer en bas de liste serait absurde.
  const premier = await voyagesCol().find({ userId }).sort({ ordre: 1 }).limit(1).next();
  const doc = {
    userId, nom, dossiers: [],
    ordre: premier && Number.isFinite(premier.ordre) ? premier.ordre - 1 : 0,
    createdAt: now, updatedAt: now,
  };
  const res = await voyagesCol().insertOne(doc);
  return { voyage: toPublic({ ...doc, _id: res.insertedId }) };
}

/** Renomme un voyage. Le filtre porte AUSSI sur `userId` : c'est la seule chose
 *  qui empêche de renommer le voyage de quelqu'un d'autre en connaissant son id. */
export async function renommerVoyage(userId, id, nomBrut) {
  const nom = nomValide(nomBrut);
  if (!nom) return { erreur: 'Nom de voyage manquant' };
  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(id)); } catch { return { erreur: 'Voyage inconnu' }; }
  const res = await voyagesCol().updateOne({ _id, userId }, { $set: { nom, updatedAt: new Date() } });
  return res.matchedCount ? { ok: true } : { erreur: 'Voyage inconnu' };
}

/**
 * Supprime un voyage. Les itinéraires qu'il contenait ne sont PAS supprimés :
 * ils redeviennent non classés. Ranger et jeter sont deux gestes différents, et
 * confondre les deux ferait perdre un trajet pour un dossier vidé.
 */
export async function supprimerVoyage(userId, id) {
  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(id)); } catch { return { erreur: 'Voyage inconnu' }; }
  const res = await voyagesCol().deleteOne({ _id, userId });
  if (!res.deletedCount) return { erreur: 'Voyage inconnu' };
  await declasser(userId, String(id));
  return { ok: true };
}

export async function ajouterDossier(userId, voyageId, nomBrut) {
  const nom = nomValide(nomBrut);
  if (!nom) return { erreur: 'Nom de dossier manquant' };
  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(voyageId)); } catch { return { erreur: 'Voyage inconnu' }; }
  const v = await voyagesCol().findOne({ _id, userId });
  if (!v) return { erreur: 'Voyage inconnu' };
  if ((v.dossiers || []).length >= MAX_DOSSIERS) {
    return { erreur: `Ce voyage a atteint la limite de ${MAX_DOSSIERS} dossiers` };
  }
  const dossier = { id: nouvelId(), nom };
  await voyagesCol().updateOne({ _id, userId }, {
    $push: { dossiers: dossier },
    $set: { updatedAt: new Date() },
  });
  return { dossier };
}

export async function renommerDossier(userId, voyageId, dossierId, nomBrut) {
  const nom = nomValide(nomBrut);
  if (!nom) return { erreur: 'Nom de dossier manquant' };
  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(voyageId)); } catch { return { erreur: 'Voyage inconnu' }; }
  const res = await voyagesCol().updateOne(
    { _id, userId, 'dossiers.id': String(dossierId) },
    { $set: { 'dossiers.$.nom': nom, updatedAt: new Date() } },
  );
  return res.matchedCount ? { ok: true } : { erreur: 'Dossier inconnu' };
}

/** Supprime un dossier ; ses itinéraires remontent à la racine du voyage. */
export async function supprimerDossier(userId, voyageId, dossierId) {
  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(voyageId)); } catch { return { erreur: 'Voyage inconnu' }; }
  const res = await voyagesCol().updateOne(
    { _id, userId },
    { $pull: { dossiers: { id: String(dossierId) } }, $set: { updatedAt: new Date() } },
  );
  if (!res.matchedCount) return { erreur: 'Voyage inconnu' };
  await declasser(userId, String(voyageId), String(dossierId));
  return { ok: true };
}

/**
 * Retire un classement devenu caduc (voyage ou dossier supprimé).
 * Le classement est stocké PAR UTILISATEUR sur l'itinéraire
 * (`classement.<userId>`), parce qu'un itinéraire modifiable à plusieurs
 * appartient à la liste de chacun : le rangement de l'un n'a pas à déplacer
 * celui de l'autre.
 */
async function declasser(userId, voyageId, dossierId = null) {
  const cle = `classement.${String(userId)}`;
  const filtre = dossierId
    ? { [`${cle}.voyageId`]: voyageId, [`${cle}.dossierId`]: dossierId }
    : { [`${cle}.voyageId`]: voyageId };
  const maj = dossierId
    ? { $set: { [`${cle}.dossierId`]: null } }   // le dossier disparaît, le voyage reste
    : { $unset: { [cle]: '' } };
  await itinerairesCol().updateMany(filtre, maj);
}

/**
 * Range un itinéraire. `voyageId` null = hors voyage ; `dossierId` null = à la
 * racine du voyage. Le voyage et le dossier sont vérifiés : sans cela, un
 * classement pourrait pointer vers le voyage d'un autre compte.
 */
export async function ordonnerItineraires(userId, ids) {
  const cle = `classement.${String(userId)}.ordre`;
  const ops = (Array.isArray(ids) ? ids : []).map((id, i) => ({
    updateOne: { filter: { _id: String(id), editeurs: userId }, update: { $set: { [cle]: i } } },
  }));
  if (ops.length) await itinerairesCol().bulkWrite(ops, { ordered: false });
  return { ok: true };
}

export async function classerItineraire(userId, itineraireId, voyageId, dossierId) {
  const cle = `classement.${String(userId)}`;
  // Le filtre exige `editeurs: userId` : on ne range que ce qui est à soi.
  const filtre = { _id: String(itineraireId), editeurs: userId };

  if (!voyageId) {
    const res = await itinerairesCol().updateOne(filtre, { $unset: { [cle]: '' } });
    return res.matchedCount ? { ok: true } : { erreur: 'Itinéraire inconnu' };
  }

  const { ObjectId } = await import('mongodb');
  let _id;
  try { _id = new ObjectId(String(voyageId)); } catch { return { erreur: 'Voyage inconnu' }; }
  const v = await voyagesCol().findOne({ _id, userId });
  if (!v) return { erreur: 'Voyage inconnu' };
  const did = dossierId ? String(dossierId) : null;
  if (did && !(v.dossiers || []).some((d) => d.id === did)) return { erreur: 'Dossier inconnu' };

  // `$set` sur les deux champs plutôt que sur l'objet entier : remplacer l'objet
  // effacerait la position au premier déplacement d'un dossier à l'autre.
  const res = await itinerairesCol().updateOne(filtre, {
    $set: { [`${cle}.voyageId`]: String(voyageId), [`${cle}.dossierId`]: did },
  });
  return res.matchedCount ? { ok: true } : { erreur: 'Itinéraire inconnu' };
}
