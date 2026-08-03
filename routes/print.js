import express from 'express';
import { lieuxCol } from '../db.js';
import { buildRouteSheet } from '../inc/print/routesheet.js';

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

/** Point { lat, lon, label } validé, ou null. */
function point(p) {
  if (!p) return null;
  const lat = num(p.lat), lon = num(p.lon);
  if (lat == null || lon == null) return null;
  return { lat, lon, label: String(p.label || '').slice(0, 120) };
}

/**
 * POST /api/print/itineraire — feuille de route PDF.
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
    const coordinates = Array.isArray(b.route && b.route.coordinates)
      ? b.route.coordinates
        .filter((c) => Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]))
        .slice(0, 4000)
      : [];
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
      // Même ordre de préférence que la galerie du site : vue niveau rue,
      // sinon photo de la fiche, sinon (seulement) la vue aérienne.
      const views = (d.photosStreet || []).filter((p) => p && p.url);
      const street = views.find((p) => p.provider !== 'aerien');
      const aerial = views.find((p) => p.provider === 'aerien');
      const own = d.photos && d.photos[0];
      const best = street || (own ? { url: own, attribution: 'pique-nique.info' } : aerial);
      return {
        id,
        nom: d.nom || id,
        lat: d.latitude,
        lon: d.longitude,
        photo: (best && best.url) || null,
        credit: (best && best.attribution) || '',
        equipements: d.equipementsActifs || [],
        noteAvg: d.noteAvg ?? null,
        noteCount: d.noteCount || 0,
        kindLabel: kindLabel(d),
      };
    }).filter((e) => e && Number.isFinite(e.lat) && Number.isFinite(e.lon));

    const legs = (Array.isArray(b.legs) ? b.legs : [])
      .map((l) => ({ distance: num(l.distance) || 0, duration: num(l.duration) || 0 }));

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
