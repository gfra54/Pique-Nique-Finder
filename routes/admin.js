import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { config } from '../inc/core/config.js';
import { runGrab, isGrabbing } from '../inc/grabber/index.js';

const router = express.Router();
export const routePath = '/admin';

/**
 * POST /api/admin/grab — déclenche un grab manuel (protégé par ADMIN_TOKEN).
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

export default router;
