import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { listLieux, getLieu } from '../inc/lieux/store.js';

const router = express.Router();
export const routePath = '/lieux';

/** "minLon,minLat,maxLon,maxLat" → [n,n,n,n] ou undefined si invalide. */
function parseBbox(s) {
  if (!s) return undefined;
  const parts = String(s).split(',').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return parts;
}

/** Un query param répétable → tableau (string simple → [string]). */
function toArray(v) {
  if (v == null) return [];
  return Array.isArray(v) ? v.map(String) : [String(v)];
}

function parseNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * GET /api/lieux — liste normalisée (équivalent du dump inline de index.php).
 * Query (tous optionnels) : bbox, eq (répétable), note_min, note_max, updated_since.
 */
router.get('/', handleResponse(async (req) => {
  const updatedSinceRaw = req.query.updated_since ? new Date(req.query.updated_since) : undefined;
  const filters = {
    bbox: parseBbox(req.query.bbox),
    eq: toArray(req.query.eq),
    noteMin: parseNum(req.query.note_min),
    noteMax: parseNum(req.query.note_max),
    updatedSince: updatedSinceRaw && !isNaN(updatedSinceRaw) ? updatedSinceRaw : undefined,
    // `source` accepte une liste séparée par des virgules (ou le param répété).
    source: toArray(req.query.source).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean),
  };
  return await listLieux(filters);
}));

/** GET /api/lieux/:id — détail (ajoute description). 404 si inconnu. */
router.get('/:id', handleResponse(async (req, res) => {
  const lieu = await getLieu(req.params.id);
  if (!lieu) {
    res.status(404);
    throw new Error('Lieu not found');
  }
  return lieu;
}));

export default router;
