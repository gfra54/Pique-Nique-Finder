// Agrégats par cellule, pour les zooms où l'on ne peut pas envoyer les points.
//
// Monté sur /lieux comme routes/photos.js, et AVANT `lieux` dans server.js :
// sinon `GET /:id` avalerait `/clusters` et répondrait « Lieu not found ».
import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { clusters } from '../inc/lieux/clusters.js';

const router = express.Router();
export const routePath = '/lieux';

/** "w,s,e,n" → [n,n,n,n] ou undefined. */
function parseBbox(s) {
  if (!s) return undefined;
  const p = String(s).split(',').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n))) return undefined;
  return p;
}

/**
 * GET /api/lieux/clusters?bbox=w,s,e,n&zoom=6&source=…&eq=…
 * Renvoie `{ cellule, clusters:[{lat,lon,n}] }`.
 */
router.get('/clusters', handleResponse(async (req, res) => {
  const bbox = parseBbox(req.query.bbox);
  const zoom = Number(req.query.zoom);
  if (!bbox || !Number.isFinite(zoom)) {
    res.status(400);
    throw new Error('bbox=w,s,e,n et zoom sont requis');
  }
  const liste = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
  return await clusters({
    bbox,
    // Bornes larges : au-delà, la taille de cellule n'a plus de sens.
    zoom: Math.max(0, Math.min(18, Math.round(zoom))),
    source: liste(req.query.source),
    eq: liste(req.query.eq),
    noteMin: Number(req.query.note_min),
    noteMax: Number(req.query.note_max),
  });
}));

export default router;
