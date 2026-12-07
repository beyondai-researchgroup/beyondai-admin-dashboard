// Live EEG state (2026-11): the last frames the local recorder pushed, interpreted once on the server.
// A plain in-memory singleton: it only has data on the laptop that runs the recorder (local dev). On Vercel nothing ever
// writes to it and the status route reports `available: false`, so this module is safe to import everywhere.
//
// A frame is one `pow` message of the recorder: 25 band powers in channel-major order (AF3, T7, Pz, T8, AF4, each theta,
// alpha, betaL, betaH, gamma), about 8 per second. Contact quality comes from the `dev` message: per electrode 0..4
// (0 no contact, 4 good) and an overall percentage. The `dev` layout was read from the recorder source, not from a live
// headset, so it is interpreted defensively and the raw array is kept for checking.
import { CHANNELS, BANDS, computeIndices } from '../eeg/insight5.mjs';

export const HISTORY_MS = 130_000; // enough for the longest chart window (2 min)
const MAX_FRAMES = 1300;

const round = (n, d = 4) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);

export const state = {
  // Monitoring on/off, shared by every viewer. While off the recorder is told to stop sending and the hub drops what still arrives,
  // so nothing is computed, stored or drawn (the recorder's own CSV recording is a separate thing and is never affected).
  monitoring: true,
  recorder: { connected: false, since: null, status: null },
  frames: [],
  lastFrameAt: null, // server clock (ms) of the last pow frame
  quality: null, // from the dev stream: { channels: {AF3: 0..4, ...}, overall: 0..100|null, battery: 0..100|null, rawDev, at }
  eq: null, // from the eq stream (what the Emotiv app shows): same shape plus rawEq; preferred while fresh
};

// How long the EEG Quality card keeps the last value when the eq stream goes quiet (it used to disappear after 6 s).
const EQ_FRESH_MS = 10_000;

// ---- display smoothing (2026-12): what a viewer sees is the average of the last few seconds and a colour that only changes
// when the average crosses a threshold by a margin, so a value that keeps touching a limit does not make the dot blink.
// This is a display change only: the recorder's CSV and the analysis after the session are never touched.
export const SMOOTH_MS = 3000;
// Per electrode (0..4): good from 3.5 up, back to fair only below 3.0; poor below 1.5, back to fair from 2.0 up.
export const LEVEL_THRESHOLDS = { goodUp: 3.5, goodDown: 3.0, poorDown: 1.5, poorUp: 2.0 };

/** history: samples of the last SMOOTH_MS per stream; levels: the colour each electrode currently shows (with hysteresis). */
const smooth = { contact: { hist: [], levels: {} }, eeg: { hist: [], levels: {} } };

/** The next colour from the smoothed value and the colour shown now (null = nothing shown yet). */
export function nextLevel(avg, current) {
  if (avg == null || !Number.isFinite(avg)) return null;
  const T = LEVEL_THRESHOLDS;
  if (current === 'good') return avg < T.goodDown ? (avg < T.poorDown ? 'poor' : 'fair') : 'good';
  if (current === 'poor') return avg >= T.poorUp ? (avg >= T.goodUp ? 'good' : 'fair') : 'poor';
  if (current === 'fair') return avg >= T.goodUp ? 'good' : avg < T.poorDown ? 'poor' : 'fair';
  return avg >= T.goodUp ? 'good' : avg >= T.poorUp ? 'fair' : 'poor'; // first value: no history to hold on to
}

const mean = (xs) => {
  const v = xs.filter((x) => x != null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};

/** Feeds one quality frame ('contact' = dev stream, 'eeg' = eq stream) into the smoother. */
export function recordQuality(kind, q) {
  const s = smooth[kind];
  s.hist.push(q);
  const cutoff = q.at - SMOOTH_MS;
  while (s.hist.length > 1 && s.hist[0].at < cutoff) s.hist.shift();
  for (const ch of CHANNELS) {
    const avg = mean(s.hist.map((h) => h.channels[ch]));
    s.levels[ch] = nextLevel(avg, s.levels[ch]);
  }
}

export function clearQuality() {
  state.quality = null;
  state.eq = null;
  smooth.contact = { hist: [], levels: {} };
  smooth.eeg = { hist: [], levels: {} };
}

/** The last frame of a stream with channels, overall and levels replaced by their smoothed counterparts. */
function smoothed(kind, latest) {
  if (!latest) return null;
  const s = smooth[kind];
  const channels = {};
  const levels = {};
  for (const ch of CHANNELS) {
    channels[ch] = round(mean(s.hist.map((h) => h.channels[ch])), 2);
    levels[ch] = s.levels[ch] ?? null;
  }
  return { ...latest, channels, levels, overall: round(mean(s.hist.map((h) => h.overall)), 1) ?? latest.overall };
}

export function resetState() {
  state.monitoring = true;
  state.recorder = { connected: false, since: null, status: null };
  state.frames = [];
  state.lastFrameAt = null;
  clearQuality();
}

/**
 * pow: 25 numbers. Returns null when the frame is not usable.
 * Result: { t, p: [25 rounded], tot: [5 totals per electrode], idx: { e, c, a } } — e engagement, c cognitive load, a frontal asymmetry.
 */
export function interpretPow(t, pow) {
  if (!Array.isArray(pow) || pow.length !== CHANNELS.length * BANDS.length) return null;
  const nums = pow.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const keyed = {};
  CHANNELS.forEach((ch, ci) => BANDS.forEach((b, bi) => { keyed[`${ch}/${b}`] = nums[ci * BANDS.length + bi]; }));
  const idx = computeIndices(keyed);
  const tot = CHANNELS.map((_, ci) => round(nums.slice(ci * BANDS.length, (ci + 1) * BANDS.length).reduce((a, b) => a + b, 0)));
  return { t, p: nums.map((n) => round(n)), tot, idx: { e: round(idx.engagement), c: round(idx.cognitiveLoad), a: round(idx.frontalAsymmetry) } };
}

/**
 * dev: [battery?, signal?, [per-electrode contact quality 0..4 ..., optional overall percentage], batteryPercent?]
 * Returns null when there is no per-electrode array.
 */
export function interpretDev(dev, at) {
  if (!Array.isArray(dev) || !Array.isArray(dev[2])) return null;
  const arr = dev[2].map(Number);
  const channels = {};
  CHANNELS.forEach((ch, i) => { channels[ch] = Number.isFinite(arr[i]) && arr[i] >= 0 && arr[i] <= 4 ? arr[i] : null; });
  const known = Object.values(channels).filter((v) => v !== null);
  let overall = null;
  if (arr.length > CHANNELS.length && Number.isFinite(arr[CHANNELS.length]) && arr[CHANNELS.length] > 4) overall = Math.min(100, arr[CHANNELS.length]);
  else if (known.length) overall = (known.reduce((a, b) => a + b, 0) / known.length / 4) * 100;
  const pct = Number(dev[3]);
  const battery = Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
  return { channels, overall: round(overall, 1), battery, rawDev: JSON.stringify(dev).slice(0, 200), at };
}

/**
 * eq: the EEG quality stream, the one the Emotiv app itself draws its colours from. `cols` are the column names Cortex
 * announced when subscribing (e.g. BATTERY_PERCENT, OVERALL, SAMPLE_RATE_QUALITY, AF3, T7, Pz, T8, AF4); values are matched
 * by name, never by position. Per electrode 0..4, OVERALL 0..100.
 */
export function interpretEq(cols, eq, at) {
  if (!Array.isArray(cols) || !Array.isArray(eq) || cols.length !== eq.length) return null;
  const by = {};
  cols.forEach((c, i) => { by[String(c).toUpperCase().replace(/^EQ\./, '')] = Number(eq[i]); });
  const channels = {};
  let found = 0;
  CHANNELS.forEach((ch) => {
    const v = by[ch.toUpperCase()];
    channels[ch] = Number.isFinite(v) && v >= 0 && v <= 4 ? v : null;
    if (channels[ch] !== null) found++;
  });
  if (!found) return null;
  const ov = by.OVERALL;
  const bat = by.BATTERY_PERCENT;
  return {
    channels,
    overall: Number.isFinite(ov) ? round(Math.max(0, Math.min(100, ov)), 1) : null,
    battery: Number.isFinite(bat) && bat >= 0 && bat <= 100 ? bat : null,
    rawEq: JSON.stringify({ cols, eq }).slice(0, 300),
    at,
  };
}

/** The quality a viewer should see: eq while it keeps arriving, otherwise what the dev stream gave. */
function currentQuality(now) {
  const q = state.quality;
  const e = state.eq;
  if (e && now - e.at < EQ_FRESH_MS) {
    const se = smoothed('eeg', e);
    return { channels: se.channels, levels: se.levels, overall: se.overall ?? q?.overall ?? null, battery: e.battery ?? q?.battery ?? null, source: 'eq', at: e.at };
  }
  return q ? { ...smoothed('contact', q), source: 'dev' } : null;
}

export function addFrame(frame, now = Date.now()) {
  state.frames.push(frame);
  state.lastFrameAt = now;
  const cutoff = frame.t - HISTORY_MS;
  while (state.frames.length > MAX_FRAMES || (state.frames.length && state.frames[0].t < cutoff)) state.frames.shift();
}

/** What a viewer needs to draw the status bar and the head diagram. */
export function snapshot(now = Date.now()) {
  const s = state.recorder.status;
  return {
    type: 'state',
    serverTime: now,
    monitoring: state.monitoring,
    recorderConnected: state.recorder.connected,
    lastFrameAgeMs: state.lastFrameAt == null ? null : now - state.lastFrameAt,
    recording: !!s?.recording,
    participantId: s?.participantId || null,
    phase: s?.phase || null,
    headset: s?.headset || null,
    simulated: !!s?.simulated,
    quality: currentQuality(now),
    // The two quality streams of the Emotiv app, shown separately: Contact Quality (dev stream, how well each electrode touches the head)
    // and EEG Quality (eq stream, how good the recorded signal is). Each is null until its stream has delivered something.
    contact: state.quality ? { ...smoothed('contact', state.quality), source: 'dev' } : null,
    eegQuality: state.eq && now - state.eq.at < EQ_FRESH_MS ? { ...smoothed('eeg', state.eq), source: 'eq' } : null,
  };
}

export function recorderInfo() {
  return { recorderConnected: state.recorder.connected, lastFrameAgeMs: state.lastFrameAt == null ? null : Date.now() - state.lastFrameAt };
}

/**
 * Is the EEG device connected? The recorder app has to be linked to this server AND report a headset (or run in simulation). Used to keep
 * the baseline from starting without the device.
 */
export function eegConnection() {
  const st = state.recorder.status;
  const recorderConnected = state.recorder.connected === true;
  const headset = st?.headset ?? '';
  const simulated = st?.simulated === true;
  return { connected: recorderConnected && (simulated || headset.length > 0), recorderConnected, headset: headset || null, simulated };
}
