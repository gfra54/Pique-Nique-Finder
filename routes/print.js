import express from 'express';
import { lieuxCol } from '../db.js';
import { buildRouteSheet } from '../inc/print/routesheet.js';
import { galerieDe, nomEffectif } from '../inc/lieux/admin.js';

const router = express.Router();
export const routePath = '/print';

// Une même thématique peut venir de plusieurs imports (aires OSM *et* IGN) :
// le libellé porte la provenance entre parenthèses.
const KIND_LABEL = {
  'aire-de-jeux': 'Aire de jeux',
  'aire-de-repos': 'Aire de repos',
  'aire-de-service': 'Aire de service',
  'station-service': 'Station-service',
};
const SOURCE_LABEL = {
  openstreetmap: 'OSM',
  'ign-bdtopo': 'IGN',
  'prix-carburants.gouv.fr': 'prix-carburants.gouv.fr',
};
const kindLabel = (doc) => {
  const kind = KIND_LABEL[doc.kind];
  if (!kind) return null;
  const source = SOURCE_LABEL[doc.source];
  return source ? `${kind} (${source})` : kind;
};

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// Bandeau de photos de la fiche : au-delà, le bloc de l'étape mangerait la page
// (et les vues suivantes sont rarement informatives).
const PHOTOS_MAX = 6;

/**
 * Toutes les photos d'un lieu, dans le même ordre d'utilité que la galerie du
 * site : photos ajoutées à la main, vues niveau rue, photos de la fiche, puis la
 * vue aérienne, qui existe partout et ne doit donc jamais passer devant une
 * vraie photo du lieu. Les masquages et l'ordre décidés dans le tableau de bord
 * s'appliquent ici aussi : le papier et l'écran montrent la même fiche.
 */
const photosOf = (doc) =>
  galerieDe(doc).map((p) => ({ url: p.url, credit: p.credit })).slice(0, PHOTOS_MAX);

/** Polyligne `[[lon,lat], …]` validée et bornée. */
const coords = (v, max) => (Array.isArray(v)
  ? v.filter((c) => Array.isArray(c) && c.length >= 2
      && Number.isFinite(c[0]) && Number.isFinite(c[1])).slice(0, max)
  : []);

/** Point { lat, lon, label } validé, ou null. */
function point(p) {
  if (!p) return null;
  const lat = num(p.lat), lon = num(p.lon);
  if (lat == null || lon == null) return null;
  return { lat, lon, label: String(p.label || '').slice(0, 120) };
}

/**
 * POST /api/print/itineraire : feuille de route PDF.
 *
 * Le client envoie l'itinéraire déjà calculé (géométrie simplifiée, tronçons,
 * totaux) et la LISTE D'IDS des étapes ; le serveur récupère lui-même les
 * fiches (nom, photos, équipements, note) puis compose la carte à partir des
 * tuiles du fond choisi. Réponse : application/pdf en pièce jointe.
 */
router.post('/itineraire', async (req, res) => {
  try {
    const b = req.body || {};
    const from = point(b.from), to = point(b.to);
    const coordinates = coords(b.route && b.route.coordinates, 4000);
    if (!from || !to || coordinates.length < 2) {
      return res.status(400).json({ error: 'itinéraire incomplet' });
    }

    // Étapes : ids + ordre côté client, contenu côté base.
    const ids = (Array.isArray(b.etapes) ? b.etapes : []).map(String).slice(0, 40);
    const docs = ids.length
      ? await lieuxCol().find({ _id: { $in: ids } }).toArray()
      : [];
    const byId = new Map(docs.map((d) => [d._id, d]));
    const etapes = ids.map((id) => {
      const d = byId.get(id);
      if (!d) return null;
      return {
        id,
        nom: nomEffectif(d) || id,
        lat: d.latitude,
        lon: d.longitude,
        photos: photosOf(d),
        equipements: d.equipementsActifs || [],
        noteAvg: d.noteAvg ?? null,
        noteCount: d.noteCount || 0,
        kindLabel: kindLabel(d),
      };
    }).filter((e) => e && Number.isFinite(e.lat) && Number.isFinite(e.lon));

    // Tronçons : chiffres + géométrie propre au tronçon (déjà simplifiée par le
    // client), qui sert à composer l'aperçu de carte de la feuille de route.
    const legs = (Array.isArray(b.legs) ? b.legs : []).slice(0, 41).map((l) => ({
      distance: num(l.distance) || 0,
      duration: num(l.duration) || 0,
      coordinates: coords(l && l.coordinates, 1500),
    }));

    const pdf = await buildRouteSheet({
      from,
      to,
      etapes,
      route: {
        distance: num(b.route.distance) || 0,
        duration: num(b.route.duration) || 0,
        coordinates,
      },
      legs,
      base: b.base && num(b.base.distance) != null
        ? { distance: num(b.base.distance), duration: num(b.base.duration) }
        : null,
      mode: b.mode === 'bike' ? 'bike' : 'car',
      // Heure de départ saisie sur le site (« HH:MM »), si elle l'est.
      start: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(b.start || '')) ? String(b.start) : null,
      style: String(b.style || 'plan'),
      durationFactor: num(b.durationFactor) || 1,
      // Liens du PDF : l'origine réelle du site (derrière proxy, `trust proxy`
      // n'est pas activé → on se fie à l'hôte demandé).
      baseUrl: `${req.protocol}://${req.get('host')}`,
      // Lien court de l'itinéraire, fourni par le client (qui le crée au besoin).
      shareUrl: typeof b.shareUrl === 'string' && /^https?:\/\/[^\s"]{5,300}$/.test(b.shareUrl)
        ? b.shareUrl
        : null,
    });

    const slug = (s) => (s || '').split(',')[0].trim().normalize('NFD')
      .replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'trajet';
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition',
      `attachment; filename="feuille-de-route-${slug(from.label)}-${slug(to.label)}.pdf"`);
    res.setHeader('Content-Length', pdf.length);
    res.send(pdf);
  } catch (err) {
    console.error('génération PDF échouée', err);
    res.status(500).json({ error: 'génération du PDF impossible' });
  }
});

export default router;
