// Live EEG hub (2026-11). Local only: loaded from server/index.mjs inside the `!process.env.VERCEL` block.
//
//   recorder (C#, same laptop) --ws--> /api/admin/eeg-live/ingest   only from loopback, with the shared secret EEG_LIVE_SECRET
//   researchers' browsers      <--ws-- /api/admin/eeg-live/ws       first message {type:'auth', token} (the researcher's JWT)
//
// The browser reaches the second path through the Angular dev server's proxy (so colleagues on the same network only need
// the portal's own port), the recorder talks to the API port directly. A viewer is accepted when the researcher is a
// superadmin or belongs to at least one research that uses EEG with the recognised device (Emotiv Insight 5). The browser
// cannot set headers on a websocket, and a token in the URL ends up in logs, so the token travels in the first message.
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { verifyToken } from '../auth/jwt.mjs';
import { getDb } from '../db.mjs';
import { RECOGNIZED_DEVICE } from '../eeg/insight5.mjs';
import { state, hooks, resetState, interpretPow, interpretDev, interpretEq, addFrame, snapshot, recordQuality, clearQuality, trackBaseline } from './state.mjs';

export const INGEST_PATH = '/api/admin/eeg-live/ingest';
export const VIEW_PATH = '/api/admin/eeg-live/ws';

const AUTH_TIMEOUT_MS = 5000;
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** Default viewer check: superadmin, or a member of a research that uses EEG with the recognised device. */
export async function defaultAuthorize(researcher) {
  if (researcher.isSuperAdmin) return true;
  const ids = Array.isArray(researcher.researchIds) ? researcher.researchIds : [];
  if (!ids.length) return false;
  const sql = getDb();
  const rows = await sql`
    SELECT 1 FROM "Research" WHERE "Id" = ANY(${ids}) AND "UsesEeg" = TRUE AND "EegDeviceType" = ${RECOGNIZED_DEVICE} LIMIT 1`;
  return rows.length > 0;
}

/**
 * @param server an http.Server (the one app.listen returned)
 * @param options.authorize  (researcher) => Promise<boolean>, replaceable in tests
 * @param options.secret     the recorder's shared secret (default env EEG_LIVE_SECRET)
 * @returns { close() }
 */
export function attachEegLive(server, { authorize = defaultAuthorize, secret = process.env.EEG_LIVE_SECRET } = {}) {
  const ingest = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const view = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 });
  const viewers = new Set(); // authorized sockets
  let recorderSocket = null;
  resetState();

  const send = (ws, obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };
  const broadcast = (obj) => { const text = JSON.stringify(obj); for (const ws of viewers) if (ws.readyState === ws.OPEN) ws.send(text); };
  const broadcastState = () => broadcast(snapshot());

  /** Tells the recorder to start or stop forwarding frames (it keeps recording to CSV regardless). */
  const sendControl = () => { if (recorderSocket) send(recorderSocket, { type: 'control', live: state.monitoring }); };
  function setMonitoring(on) {
    if (state.monitoring === on) return;
    state.monitoring = on;
    if (on) {
      // what is on screen from before the pause is not current any more
      clearQuality();
    }
    sendControl();
    broadcastState();
    console.log(`[eeg-live] monitoring ${on ? 'started' : 'stopped'} (${viewers.size} viewer(s) connected)`);
  }

  hooks.setMonitoring = setMonitoring;

  // a heartbeat of the state every second: the viewer's "last data 0.2 s ago" and the recorder status stay current
  const tick = setInterval(broadcastState, 1000);
  tick.unref?.();

  server.on('upgrade', (req, socket, head) => {
    let path;
    try { path = new URL(req.url, 'http://x').pathname; } catch { socket.destroy(); return; }
    if (path === INGEST_PATH) {
      if (!secret || !LOOPBACK.has(req.socket.remoteAddress ?? '') || !safeEqual(req.headers['x-eeg-live-secret'], secret)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      ingest.handleUpgrade(req, socket, head, (ws) => ingest.emit('connection', ws, req));
    } else if (path === VIEW_PATH) {
      view.handleUpgrade(req, socket, head, (ws) => view.emit('connection', ws, req));
    }
    // any other path: not ours (nothing else upgrades on this server), leave it to time out
  });

  ingest.on('connection', (ws) => {
    if (recorderSocket && recorderSocket.readyState === recorderSocket.OPEN) recorderSocket.close(4000, 'replaced');
    recorderSocket = ws;
    state.recorder = { connected: true, since: Date.now(), status: null };
    console.log('[eeg-live] recorder connected');
    sendControl(); // a recorder that connects while monitoring is stopped must not start sending
    broadcastState();

    let loggedDev = false;
    let loggedEq = false;
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!state.monitoring && (msg?.type === 'pow' || msg?.type === 'dev' || msg?.type === 'eq')) return;
      if (msg?.type === 'pow') {
        const t = Number(msg.t);
        const frame = interpretPow(Number.isFinite(t) ? t : Date.now(), msg.pow);
        if (!frame) return;
        addFrame(frame);
        broadcast({ type: 'pow', ...frame });
      } else if (msg?.type === 'dev') {
        const q = interpretDev(msg.dev, Date.now());
        if (!q) return;
        if (!loggedDev) { console.log('[eeg-live] first dev message:', q.rawDev); loggedDev = true; }
        state.quality = q;
        recordQuality('contact', q);
        broadcastState();
      } else if (msg?.type === 'eq') {
        const q = interpretEq(msg.cols, msg.eq, Date.now());
        if (!q) return;
        if (!loggedEq) { console.log('[eeg-live] first eq message:', q.rawEq); loggedEq = true; }
        state.eq = q;
        recordQuality('eeg', q);
        broadcastState();
      } else if (msg?.type === 'status') {
        // a recording that ends takes the participant's last activity with it (the next recording starts without an old one)
        if (state.recorder.status?.recording && !msg.recording) state.lastActivity = null;
        state.recorder.status = { recording: !!msg.recording, participantId: String(msg.participantId ?? ''), phase: String(msg.phase ?? ''), headset: String(msg.headset ?? ''), simulated: !!msg.simulated };
        trackBaseline(state.recorder.status);
      }
    });
    ws.on('close', () => {
      if (recorderSocket === ws) {
        recorderSocket = null;
        state.recorder = { connected: false, since: null, status: null };
        state.lastActivity = null;
        console.log('[eeg-live] recorder disconnected');
        broadcastState();
      }
    });
    ws.on('error', () => {});
  });

  view.on('connection', (ws) => {
    let authed = false;
    const timer = setTimeout(() => { if (!authed) ws.close(4401, 'auth timeout'); }, AUTH_TIMEOUT_MS);
    ws.on('error', () => {});
    ws.on('close', () => { clearTimeout(timer); viewers.delete(ws); });
    ws.on('message', async (data) => {
      let msg;
      if (authed) {
        // an authorized viewer may only switch monitoring on or off; anything else it sends is ignored
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg?.type === 'monitor' && typeof msg.on === 'boolean') setMonitoring(msg.on);
        return;
      }
      try { msg = JSON.parse(data.toString()); } catch { ws.close(4401, 'bad message'); return; }
      if (msg?.type !== 'auth' || typeof msg.token !== 'string') { ws.close(4401, 'auth required'); return; }
      let researcher;
      try { researcher = verifyToken(msg.token); } catch { ws.close(4401, 'invalid token'); return; }
      try {
        if (!(await authorize(researcher))) { ws.close(4403, 'no EEG research'); return; }
      } catch (err) {
        console.error('[eeg-live] authorize failed:', err);
        ws.close(1011, 'server error');
        return;
      }
      authed = true;
      clearTimeout(timer);
      // the connection must not outlive the token
      if (researcher.exp) {
        const left = researcher.exp * 1000 - Date.now();
        const expiry = setTimeout(() => ws.close(4401, 'token expired'), Math.max(0, left));
        expiry.unref?.();
        ws.on('close', () => clearTimeout(expiry));
      }
      viewers.add(ws);
      send(ws, { type: 'ready', channels: ['AF3', 'T7', 'Pz', 'T8', 'AF4'], bands: ['theta', 'alpha', 'betaL', 'betaH', 'gamma'] });
      send(ws, { type: 'history', frames: state.frames });
      send(ws, snapshot());
    });
  });

  return {
    close() {
      if (hooks.setMonitoring === setMonitoring) hooks.setMonitoring = null;
      clearInterval(tick);
      for (const ws of [...viewers, recorderSocket]) try { ws?.terminate(); } catch { /* closing */ }
      ingest.close();
      view.close();
      resetState();
    },
  };
}
