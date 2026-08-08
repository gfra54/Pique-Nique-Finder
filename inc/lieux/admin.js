// Surcharges d'administration d'un lieu : nom, description, photos.
//
// **Pourquoi un sous-document séparé.** Tout importeur réécrit la fiche EN
// ENTIER (`$set: normalizeLieu(raw)`, cf. tools/import-osm*.js,
// tools/import-stations.js, inc/grabber/index.js) : une correction écrite dans
// `nom` ou `photos` serait effacée au prochain passage, en silence, et personne
// ne saurait pourquoi la carte a « oublié » la retouche. Elle est donc rangée
// dans `admin`, un sous-document qu'AUCUN importeur ne mentionne, et c'est la
// LECTURE (`toListItem`) qui l'applique par-dessus la valeur de la source.
//
// Corollaire assumé : la valeur d'origine reste en base, visible dans le
// tableau de bord à côté de la surcharge, et vider le champ suffit à revenir à
// la source. Rien n'est jamais perdu.
import { lieuxCol } from '../../db.js';
import { supprimerPhoto } from '../photos/storage.js';

/** Sous-document admin, jamais `null` : les lectures n'ont pas à se garder. */
export const adminDe = (doc) => (doc && doc.admin) || {};

/** Une surcharge de texte vide vaut « pas de surcharge ». */
const texte = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || null;
};

/** Nom affiché : la surcharge gagne sur celui de la source. */
export function nomEffectif(doc) {
  return adminDe(doc).nom || doc.nom || '';
}

/** Description affichée : idem (une surcharge vide n'en est pas une, cf. `texte`). */
export function descriptionEffective(doc) {
  return adminDe(doc).description || doc.description || '';
}

/**
 * Rang d'affichage imposé par l'administrateur, s'il en a défini un.
 * Tri **stable** : ce que l'ordre ne mentionne pas (une photo arrivée depuis)
 * reste à la fin, dans l'ordre où la source l'a donnée.
 */
export function ordonnerGalerie(items, ordre) {
  if (!Array.isArray(ordre) || !ordre.length) return items;
  const rang = new Map(ordre.map((u, i) => [u, i]));
  const r = (u) => (rang.has(u) ? rang.get(u) : Number.MAX_SAFE_INTEGER);
  return items
    .map((it, i) => ({ it, i }))
    .sort((a, b) => (r(a.it.url) - r(b.it.url)) || (a.i - b.i))
    .map((x) => x.it);
}

/**
 * Galerie effective d'un document Mongo, dans l'ordre d'affichage.
 *
 * Ordre par défaut, du plus au moins utile : photos ajoutées à la main (quelqu'un
 * les a choisies), vues niveau rue, photos de la fiche d'origine, vue aérienne
 * (toujours présente, donc jamais principale tant qu'une vraie photo existe).
 * L'ordre admin, s'il existe, passe par-dessus.
 *
 * @param {object} doc document `lieux` brut
 * @returns {{url:string, credit:string, provider:string, admin?:boolean}[]}
 */
export function galerieDe(doc) {
  return galerieComplete(doc).filter((p) => !p.masquee).map(({ masquee, ...p }) => p);
}

/**
 * Comme `galerieDe`, mais SANS retirer les photos masquées : elles portent
 * `masquee:true`. C'est ce que voit le tableau de bord, où « supprimer » doit
 * pouvoir se défaire.
 */
export function galerieComplete(doc) {
  const a = adminDe(doc);
  const masquees = new Set(a.photosMasquees || []);
  const out = [];
  const push = (url, credit, provider, admin = false) => {
    if (!url || out.some((p) => p.url === url)) return;
    out.push({ url, credit: credit || '', provider, admin, masquee: masquees.has(url) });
  };

  for (const p of a.photosAjoutees || []) push(p.url, p.credit, 'admin', true);
  const vues = (doc.photosStreet || []).filter((p) => p && p.url);
  for (const v of vues) if (v.provider !== 'aerien') push(v.url, v.attribution, v.provider);
  for (const u of doc.photos || []) push(u, 'pique-nique.info', 'fiche');
  for (const v of vues) if (v.provider === 'aerien') push(v.url, v.attribution, v.provider);

  return ordonnerGalerie(out, a.photosOrdre);
}

/* ----------------------------- Écritures -------------------------------- */

/** `$set`/`$unset` d'un champ du sous-document, avec la trace de l'auteur. */
async function ecrire(id, set, unset, userId) {
  const maj = { $set: { 'admin.majLe': new Date(), 'admin.par': userId || null, ...set } };
  if (unset) maj.$unset = unset;
  const res = await lieuxCol().updateOne({ _id: String(id) }, maj);
  return res.matchedCount > 0;
}

/**
 * Pose (ou retire) les surcharges de texte. Un champ absent du corps n'est pas
 * touché ; une chaîne vide RETIRE la surcharge et fait réapparaître la valeur de
 * la source, ce qui est exactement ce qu'attend quelqu'un qui vide le champ.
 * @param {string} id
 * @param {{nom?:string, description?:string}} champs
 */
export async function majTextes(id, champs, userId) {
  const set = {};
  const unset = {};
  for (const cle of ['nom', 'description']) {
    if (!(cle in champs)) continue;
    const v = texte(champs[cle]);
    if (v) set[`admin.${cle}`] = v;
    else unset[`admin.${cle}`] = '';
  }
  if (!Object.keys(set).length && !Object.keys(unset).length) return true;
  if (!Object.keys(set).length) {
    // Rien que des retraits : inutile d'écrire (et de marquer la fiche comme
    // « retouchée ») si elle ne portait aucune surcharge au départ.
    const doc = await lieuxCol().findOne({ _id: String(id) }, { projection: { admin: 1 } });
    if (!doc) return false;
    if (!doc.admin) return true;
  }
  return await ecrire(id, set, Object.keys(unset).length ? unset : null, userId);
}

/** Ajoute une photo téléversée : elle prend la tête de la galerie. */
export async function ajouterPhoto(id, photo, userId) {
  const res = await lieuxCol().updateOne({ _id: String(id) }, {
    $push: { 'admin.photosAjoutees': { ...photo, ajouteeLe: new Date(), par: userId || null } },
    $set: { 'admin.majLe': new Date(), 'admin.par': userId || null },
  });
  return res.matchedCount > 0;
}

/**
 * « Supprime » une photo.
 *
 * Deux cas, et un seul efface vraiment des octets :
 *  - une photo **téléversée ici** est retirée de la liste et son objet est
 *    effacé du stockage : personne d'autre ne la référence ;
 *  - une photo **venue d'une source** (fiche, Panoramax, vue aérienne) est
 *    seulement MASQUÉE : ses octets ne nous appartiennent pas, et le prochain
 *    import la réécrirait de toute façon. Le masque, lui, survit aux imports.
 */
export async function supprimerPhotoDuLieu(id, url, userId) {
  const doc = await lieuxCol().findOne({ _id: String(id) }, { projection: { admin: 1 } });
  if (!doc) return { erreur: 'Lieu inconnu' };
  const a = adminDe(doc);
  const ajoutee = (a.photosAjoutees || []).find((p) => p && p.url === url);

  if (ajoutee) {
    await lieuxCol().updateOne({ _id: String(id) }, {
      $pull: { 'admin.photosAjoutees': { url }, 'admin.photosOrdre': url },
      $set: { 'admin.majLe': new Date(), 'admin.par': userId || null },
    });
    // Les octets en dernier : si l'effacement échoue, la base est déjà propre et
    // il ne reste qu'un objet orphelin, pas une photo fantôme dans la galerie.
    await supprimerPhoto(url).catch((err) => console.warn('photo non effacée', url, err.message));
    return { ok: true, mode: 'effacee' };
  }

  await lieuxCol().updateOne({ _id: String(id) }, {
    $addToSet: { 'admin.photosMasquees': url },
    $set: { 'admin.majLe': new Date(), 'admin.par': userId || null },
  });
  return { ok: true, mode: 'masquee' };
}

/** Défait un masque (la photo de la source réapparaît). */
export async function restaurerPhoto(id, url, userId) {
  const res = await lieuxCol().updateOne({ _id: String(id) }, {
    $pull: { 'admin.photosMasquees': url },
    $set: { 'admin.majLe': new Date(), 'admin.par': userId || null },
  });
  return res.matchedCount > 0;
}

/**
 * Fixe l'ordre d'affichage. La liste est **absolue** (le client envoie la
 * galerie entière), comme le rangement des voyages : deux réordonnancements
 * concurrents donnent le dernier état envoyé, pas un mélange des deux.
 */
export async function ordonnerPhotos(id, urls, userId) {
  const liste = (Array.isArray(urls) ? urls : []).map(String).filter(Boolean).slice(0, 100);
  if (!liste.length) return await ecrire(id, {}, { 'admin.photosOrdre': '' }, userId);
  return await ecrire(id, { 'admin.photosOrdre': liste }, null, userId);
}
