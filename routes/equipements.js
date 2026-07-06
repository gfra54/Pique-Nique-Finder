import express from 'express';
import { handleResponse } from '../inc/core/response.js';
import { EQUIPEMENTS } from '../inc/core/equipements.js';

const router = express.Router();
export const routePath = '/equipements';

/** GET /api/equipements — le contrat figé (§3.4) pour piloter la toolbar. */
router.get('/', handleResponse(async () => EQUIPEMENTS));

export default router;
