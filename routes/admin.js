// Tableau de bord d'administration.
//
// Deux mécanismes d'autorisation COHABITENT ici, et ce n'est pas un oubli :
//  - `POST /grab` garde son `ADMIN_TOKEN` : c'est un déclencheur de tâche, appelé
//    par un script ou à la main en curl, sans navigateur ni session ;
//  - tout le reste exige un COMPTE portant le rôle (`exigerAdmin`), parce que
//    c'est une interface, qu'on y écrit, et qu'on veut savoir QUI a écrit.
//
// Le rôle ne se donne que par `npm run admin -- <email>` (cf. inc/auth/admin.js) :
// aucune route ici ne fabrique d'administrateur.
import express from 'express';
import { ObjectId } from 'mongodb';
import { randomBytes } from 'node:crypto';
import { handleResponse } from '../inc/core/response.js';
import { config } from '../inc/core/config.js';
import { runGrab, isGrabbing } from '../inc/grabber/index.js';
import { exigerAdmin } from '../inc/auth/admin.js';
import { toPublicUser } from '../inc/auth/store.js';
import { usersCol, itinerairesCol, lieuxCol } from '../db.js';
import { listItinerairesAdmin } from '../inc/itineraires/store.js';
import { toListItem } from '../inc/lieux/store.js';
import {
  adminDe, galerieComplete, majTextes, ajouterPhoto, supprimerPhotoDuLieu,
  restaurerPhoto, ordonnerPhotos,
} from '../inc/lieux/admin.js';
import { putPhoto } from '../inc/photos/storage.js';
import { fetchPhotosForLieu, PHOTO_FIELDS } from '../inc/streetlevel/fetch.js';

const router = express.Router();
export const routePath = '/admin';

// Une page de liste. Bornée : ces requêtes tournent sur une collection d'un
// million de documents, et personne ne lit mille lignes d'un coup.
const PAGE = 50;
const page = (v, max = 200) => Math.min(Math.max(parseInt(v, 10) || PAGE, 1), max);
const saut = (v) => Math.max(parseInt(v, 10) || 0, 0);

/** Échappe une saisie destinée à une regex : un `.` tapé ne doit pas tout matcher. */
const echapper = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** `_id` Mongo depuis une chaîne, ou null (au lieu d'une exception BSON). */
const oid = (s) => (ObjectId.isValid(String(s)) ? new ObjectId(String(s)) : null);

/**
 * POST /api/admin/grab : déclenche un grab manuel (protégé par ADMIN_TOKEN).
 * Header : `X-Admin-Token: <token>` (ou `Authorization: Bearer <token>`).
 * Répond 202 immédiatement ; le grab tourne en tâche de fond.
 */
router.post('/grab', handleResponse(async (req, res) => {
  if (!config.adminToken) {
    res.status(404);
    throw new Error('Admin endpoint disabled (no ADMIN_TOKEN configured)');
  }
  const provided =
    req.get('X-Admin-Token') ||
    (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (provided !== config.adminToken) {
    res.status(401);
    throw new Error('Unauthorized');
  }
  if (isGrabbing()) {
    return { status: 'already-running' };
  }
  // Lancement en arrière-plan : on ne bloque pas la réponse ~20 min.
  runGrab().catch((err) => console.error('❌ grab admin échoué:', err));
  res.status(202);
  return { status: 'started' };
}));

// À partir d'ici, tout exige un compte administrateur.
router.use(exigerAdmin);

/** GET /api/admin/ping : la page s'en sert pour savoir si elle a le droit d'exister. */
router.get('/ping', handleResponse(async (req) => ({ ok: true, user: toPublicUser(req.user) })));

/* ------------------------------- Comptes -------------------------------- */

/**
 * GET /api/admin/utilisateurs : tous les comptes, les derniers inscrits d'abord.
 * `q` filtre sur l'adresse ou le nom. Le compte de chacun est accompagné du
 * NOMBRE d'itinéraires qu'il a édités : c'est la seule chose qu'on veut savoir
 * avant de cliquer, et une jointure par ligne coûterait une requête par compte.
 */
router.get('/utilisateurs', handleResponse(async (req) => {
  const limite = page(req.query.limite);
  const skip = saut(req.query.skip);
  const filtre = {};
  if (req.query.q) {
    const re = new RegExp(echapper(String(req.query.q).trim()), 'i');
    filtre.$or = [{ email: re }, { nom: re }];
  }
  const docs = await usersCol()
    .find(filtre).sort({ createdAt: -1 }).skip(skip).limit(limite + 1).toArray();
  const suite = docs.length > limite;
  const lot = docs.slice(0, limite);

  // Un seul passage sur `itineraires` pour toute la page : `$unwind` sur les
  // éditeurs puis comptage par éditeur.
  const ids = lot.map((u) => u._id);
  const compte = new Map();
  if (ids.length) {
    const agg = await itinerairesCol().aggregate([
      { $match: { editeurs: { $in: ids } } },
      { $unwind: '$editeurs' },
      { $match: { editeurs: { $in: ids } } },
      { $group: { _id: '$editeurs', n: { $sum: 1 } } },
    ]).toArray();
    for (const r of agg) compte.set(String(r._id), r.n);
  }

  return {
    utilisateurs: lot.map((u) => ({
      ...toPublicUser(u),
      itineraires: compte.get(String(u._id)) || 0,
    })),
    suite,
  };
}));

/** GET /api/admin/utilisateurs/:id/itineraires : les trajets d'un compte. */
router.get('/utilisateurs/:id/itineraires', handleResponse(async (req, res) => {
  const _id = oid(req.params.id);
  if (!_id) { res.status(404); throw new Error('Compte inconnu'); }
  const user = await usersCol().findOne({ _id });
  if (!user) { res.status(404); throw new Error('Compte inconnu'); }
  return {
    utilisateur: toPublicUser(user),
    ...await listItinerairesAdmin({ userId: _id, limite: page(req.query.limite), skip: saut(req.query.skip) }),
  };
}));

/**
 * GET /api/admin/itineraires/anonymes : ceux créés sans compte.
 * Ils n'apparaissent dans la liste de personne : c'est le seul endroit d'où on
 * peut les voir.
 */
router.get('/itineraires/anonymes', handleResponse(async (req) =>
  await listItinerairesAdmin({ anonymes: true, limite: page(req.query.limite), skip: saut(req.query.skip) })));

/* -------------------------------- Lieux --------------------------------- */

/**
 * GET /api/admin/lieux : recherche.
 *
 * `q` est d'abord essayé comme IDENTIFIANT exact (c'est ce qu'on colle depuis un
 * permalien), puis comme début de nom. La recherche par nom parcourt l'index
 * `{nom:1}` : sur un million de fiches c'est un balayage d'index, pas de
 * collection, mais ce n'est pas instantané pour autant — d'où la limite serrée
 * et le filtre `modifies`, qui lui ne regarde qu'une poignée de documents.
 */
router.get('/lieux', handleResponse(async (req) => {
  const limite = page(req.query.limite, 100);
  const skip = saut(req.query.skip);
  const q = String(req.query.q || '').trim();

  if (q) {
    const exact = await lieuxCol().findOne({ _id: q });
    if (exact) return { lieux: [apercu(exact)], suite: false, exact: true };
  }

  const filtre = {};
  if (q) filtre.nom = new RegExp(`^${echapper(q)}`, 'i');
  if (req.query.source) filtre.source = String(req.query.source);
  if (req.query.kind) filtre.kind = String(req.query.kind);
  // « Seulement ce qui a été retouché » : la liste de travail d'un administrateur.
  // Le test porte sur `admin.majLe`, que toute écriture pose, et non sur `admin`
  // lui-même : c'est ce champ-là qui porte l'index clairsemé (cf. db.js).
  if (req.query.modifies === '1') filtre['admin.majLe'] = { $exists: true };

  const docs = await lieuxCol().find(filtre).limit(limite + 1).skip(skip).toArray();
  return { lieux: docs.slice(0, limite).map(apercu), suite: docs.length > limite };
}));

/** Ligne de liste : l'objet public, plus ce qui n'intéresse que l'administration. */
const apercu = (doc) => ({
  ...toListItem(doc),
  nom_origine: doc.nom || '',
  retouche: !!doc.admin,
  valid: doc.valid !== false,
});

/**
 * GET /api/admin/lieux/:id : la fiche complète, valeurs de la SOURCE et
 * surcharges côte à côte — sans quoi on ne saurait pas ce qu'on est en train de
 * remplacer, ni comment revenir en arrière.
 */
router.get('/lieux/:id', handleResponse(async (req, res) => {
  const doc = await lieuxCol().findOne({ _id: String(req.params.id) });
  if (!doc) { res.status(404); throw new Error('Lieu not found'); }
  const a = adminDe(doc);
  return {
    lieu: toListItem(doc, true),
    origine: { nom: doc.nom || '', description: doc.description || '', nomSource: doc.nomSource || null },
    surcharge: { nom: a.nom || '', description: a.description || '', majLe: a.majLe || null },
    photos: galerieComplete(doc),
    meta: {
      source: doc.source || 'pique-nique.info',
      kind: doc.kind || null,
      pays: doc.pays || null,
      valid: doc.valid !== false,
      updatedAt: doc.updatedAt || null,
    },
  };
}));

/** PATCH /api/admin/lieux/:id : surcharge nom / description (champ vide = retour à la source). */
router.patch('/lieux/:id', handleResponse(async (req, res) => {
  const body = req.body || {};
  const champs = {};
  for (const cle of ['nom', 'description']) if (cle in body) champs[cle] = String(body[cle] ?? '').slice(0, 4000);
  if (!Object.keys(champs).length) { res.status(400); throw new Error('Rien à modifier'); }
  const ok = await majTextes(req.params.id, champs, req.user._id);
  if (!ok) { res.status(404); throw new Error('Lieu not found'); }
  return await fiche(req.params.id);
}));

/**
 * POST /api/admin/lieux/:id/photos : téléversement.
 *
 * Le corps EST l'image (`Content-Type: image/*`), pas un `multipart` : une seule
 * photo à la fois, donc aucun besoin d'un analyseur de formulaire (et donc pas
 * de dépendance de plus). Le crédit voyage en paramètre d'URL.
 *
 * L'image est ré-encodée en JPEG et bornée à 1600 px : ce qui sort d'un
 * téléphone pèse plusieurs mégaoctets, pour une galerie affichée en 400 px de
 * large. Le nom de fichier porte un suffixe aléatoire, sans quoi deux
 * téléversements sur le même lieu écraseraient le même objet.
 */
router.post('/lieux/:id/photos',
  express.raw({ type: ['image/*', 'application/octet-stream'], limit: '15mb' }),
  handleResponse(async (req, res) => {
    const id = String(req.params.id);
    const doc = await lieuxCol().findOne({ _id: id }, { projection: { _id: 1 } });
    if (!doc) { res.status(404); throw new Error('Lieu not found'); }
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      res.status(400);
      throw new Error('Corps vide : envoyer les octets de l\'image avec un Content-Type image/*');
    }
    const { default: sharp } = await import('sharp');
    let jpeg;
    try {
      jpeg = await sharp(req.body)
        .rotate()                                     // applique l'orientation EXIF
        .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 82 })
        .toBuffer();
    } catch {
      res.status(400);
      throw new Error('Fichier illisible : ce n\'est pas une image');
    }
    const { url, storage } = await putPhoto(id, `admin-${randomBytes(4).toString('hex')}`, jpeg);
    await ajouterPhoto(id, {
      url, storage, credit: String(req.query.credit || '').slice(0, 200), bytes: jpeg.length,
    }, req.user._id);
    return await fiche(id);
  }));

/**
 * DELETE /api/admin/lieux/:id/photos : retire une photo (corps `{url}`).
 * Une photo téléversée ici est réellement effacée ; une photo venue d'une source
 * est masquée, et se restaure (cf. inc/lieux/admin.js).
 */
router.delete('/lieux/:id/photos', handleResponse(async (req, res) => {
  const url = String((req.body && req.body.url) || '');
  if (!url) { res.status(400); throw new Error('url manquante'); }
  const r = await supprimerPhotoDuLieu(req.params.id, url, req.user._id);
  if (r.erreur) { res.status(404); throw new Error(r.erreur); }
  return { ...await fiche(req.params.id), mode: r.mode };
}));

/** POST /api/admin/lieux/:id/photos/restaurer : défait un masque (corps `{url}`). */
router.post('/lieux/:id/photos/restaurer', handleResponse(async (req, res) => {
  const url = String((req.body && req.body.url) || '');
  if (!url) { res.status(400); throw new Error('url manquante'); }
  const ok = await restaurerPhoto(req.params.id, url, req.user._id);
  if (!ok) { res.status(404); throw new Error('Lieu not found'); }
  return await fiche(req.params.id);
}));

/**
 * POST /api/admin/lieux/:id/photos/recuperer : relance la chaîne street-level +
 * vue aérienne pour ce lieu, tout de suite.
 *
 * Même code que `npm run photos` et que le worker de la file (`fetchPhotosForLieu`),
 * pour que les trois écrivent le même document. La différence est le
 * DÉCLENCHEUR : ici, on ne passe pas par la file Redis et on ne teste pas
 * `NEEDS_PHOTOS` — un lieu déjà marqué « sans couverture » (`photoStreetMiss`)
 * est précisément celui qu'on veut pouvoir réessayer à la main, par exemple
 * après avoir corrigé ses coordonnées.
 *
 * Réponse synchrone : la chaîne dure quelques secondes, et l'administrateur qui
 * a cliqué veut le résultat, pas un « c'est parti ». `?all=1` interroge tous les
 * fournisseurs au lieu de s'arrêter au premier qui répond.
 */
router.post('/lieux/:id/photos/recuperer', handleResponse(async (req, res) => {
  const id = String(req.params.id);
  const doc = await lieuxCol().findOne({ _id: id }, { projection: PHOTO_FIELDS });
  if (!doc) { res.status(404); throw new Error('Lieu not found'); }
  if (!Number.isFinite(doc.latitude) || !Number.isFinite(doc.longitude)) {
    res.status(400);
    throw new Error('Coordonnées inexploitables : aucun fournisseur ne peut être interrogé');
  }
  const r = await fetchPhotosForLieu(doc, { all: req.query.all === '1' });
  return {
    ...await fiche(id),
    recuperation: {
      status: r.status,                       // 'ok' | 'vide' | 'erreur'
      vues: r.entries.length,
      rue: r.streetCount,
      erreur: (r.error && r.error.message) || (r.aerialError && r.aerialError.message) || null,
    },
  };
}));

/** PUT /api/admin/lieux/:id/photos/ordre : ordre d'affichage (corps `{urls:[…]}`). */
router.put('/lieux/:id/photos/ordre', handleResponse(async (req, res) => {
  const ok = await ordonnerPhotos(req.params.id, req.body && req.body.urls, req.user._id);
  if (!ok) { res.status(404); throw new Error('Lieu not found'); }
  return await fiche(req.params.id);
}));

/**
 * État de la fiche après écriture : chaque route de modification le renvoie, ce
 * qui évite au client de recharger et, surtout, d'afficher un état qu'il aurait
 * deviné plutôt que lu.
 */
async function fiche(id) {
  const doc = await lieuxCol().findOne({ _id: String(id) });
  if (!doc) return { lieu: null, photos: [] };
  const a = adminDe(doc);
  return {
    lieu: toListItem(doc, true),
    origine: { nom: doc.nom || '', description: doc.description || '', nomSource: doc.nomSource || null },
    surcharge: { nom: a.nom || '', description: a.description || '', majLe: a.majLe || null },
    photos: galerieComplete(doc),
  };
}

export default router;
