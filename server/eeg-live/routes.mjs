import { Router } from 'express';
import { requireAuth } from '../auth/middleware.mjs';
import { recorderInfo, eegConnection } from './state.mjs';

// Status of the live EEG feed. The feed itself is a websocket (hub.mjs) that exists only when the API runs on the laptop that
// hosts the recorder; on Vercel there is no websocket, so `available` is false and the page explains that.
const router = Router();
router.use(requireAuth);

router.get('/status', (_req, res) => {
  res.json({ available: !process.env.VERCEL, ...recorderInfo(), connected: eegConnection().connected });
});

export default router;
