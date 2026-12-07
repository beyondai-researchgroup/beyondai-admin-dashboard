// Buttons of the lab server: pull a research from the online database and push the lab results back. Superadmin only, and inert on every
// server that is not started as a lab server (see labSyncConfig).
import { Router } from 'express';
import { requireAuth, requireSuperAdmin } from '../auth/middleware.mjs';
import { LabSyncError, labStatus, labSyncConfig, pullResearch, pushChanges } from './sync.mjs';

const router = Router();
router.use(requireAuth, requireSuperAdmin);

let busy = false; // one transfer at a time

function handle(action, { exclusive = false } = {}) {
  return async (req, res) => {
    const cfg = labSyncConfig();
    if (!cfg) {
      if (req.method === 'GET') res.json({ enabled: false });
      else res.status(404).json({ error: 'NOT_A_LAB_SERVER' });
      return;
    }
    if (exclusive && busy) {
      res.status(409).json({ error: 'BUSY' });
      return;
    }
    if (exclusive) busy = true;
    try {
      res.json(await action(cfg, req));
    } catch (err) {
      if (err instanceof LabSyncError) {
        res.status(err.status).json({ error: err.code, details: err.details });
        return;
      }
      console.error('[lab-sync]', err);
      res.status(500).json({ error: 'LAB_SYNC_FAILED' });
    } finally {
      if (exclusive) busy = false;
    }
  };
}

router.get('/', handle((cfg) => labStatus(cfg)));

router.post('/pull/:researchId', handle((cfg, req) => {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) throw new LabSyncError('INVALID_RESEARCH', 400);
  return pullResearch(cfg, researchId, { discard: req.body?.discard === true });
}, { exclusive: true }));

router.post('/push', handle((cfg) => pushChanges(cfg), { exclusive: true }));

export default router;
