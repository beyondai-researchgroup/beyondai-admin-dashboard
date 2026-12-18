// Live EEG state (2026-11): the last frames the local recorder pushed, interpreted once on the server.
// A plain in-memory singleton: it only has data on the laptop that runs the recorder (local dev). On Vercel nothing ever
// writes to it and the status route reports `available: false`, so this module is safe to import everywhere.
//
// A frame is one `pow` message of the recorder: 25 band powers in channel-major order (AF3, T7, Pz, T8, AF4, each theta,
// alpha, betaL, betaH, gamma), about 8 per second. Contact quality comes from the `dev` message: per electrode 0..4
// (0 no contact, 4 good) and an overall percentage. The `dev` layout was read from the recorder source, not from a live
// headset, so it is interpreted defensively and the raw array is kept for checking.
import { CHANNELS, BANDS, computeIndices, MIN_EEG_QUALITY, MIN_SIGNAL_QUALITY } from '../eeg/insight5.mjs';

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
  lastActivity: null, // what the participant did last on the Code Review screen: { participantId, kind, detail, at (server ms) }
  phase: '', // the recorder's current marker while it records
  reference: null, // the participant's own baseline: { participantId, from (server ms), closed, epochs: Map<n, [{e, c}]> }
  recent: [], // index values of usable frames of the last REFERENCE.windowMs: { at, e, c }
};

/** The neutral activity kinds the Code Review backend may report (anything else is ignored). */
export const ACTIVITY_KINDS = new Set([
  'SESSION_START', 'SESSION_END', 'FILE', 'FILE_CLOSE', 'SECTION_OPEN', 'SECTION_CLOSE', 'CHAT_OPEN', 'CHAT_CLOSE', 'CHAT_WRITING', 'CHAT_SENT',
  'CHAT_REPLY', 'CHAT_STOPPED', 'DESCRIPTION_OPEN', 'DESCRIPTION_CLOSE', 'DECISION_OPEN', 'DECISION_CLOSE',
]);

/** Remembers the last activity of a participant (from the Code Review backend). Returns false for an unknown kind or a malformed body. */
export function setLastActivity(body, now = Date.now()) {
  const participantId = typeof body?.participantId === 'string' ? body.participantId.slice(0, 50) : '';
  const kind = typeof body?.kind === 'string' ? body.kind : '';
  if (!participantId || !ACTIVITY_KINDS.has(kind)) return false;
  const detail = typeof body.detail === 'string' && body.detail ? body.detail.slice(0, 120) : null;
  state.lastActivity = { participantId, kind, detail, at: now };
  return true;
}

// Set by the hub while it is attached (never on Vercel): lets other routes switch live monitoring on.
export const hooks = { setMonitoring: null };

/** The participant's signal check needs the quality streams, so it switches monitoring on when a researcher had paused it. */
export function ensureMonitoringOn() {
  if (hooks.setMonitoring && !state.monitoring) hooks.setMonitoring(true);
}

/** What the participant's signal-check page may see: quality per electrode, nothing about who is recorded or the raw frames. */
export function signalSnapshot(now = Date.now()) {
  const conn = eegConnection();
  const pick = (q) => (q ? { channels: q.channels, levels: q.levels, overall: q.overall, ageMs: now - q.at } : null);
  const eq = state.eq && now - state.eq.at < EQ_FRESH_MS ? state.eq : null;
  return {
    available: !!hooks.setMonitoring,
    connected: conn.connected,
    monitoring: state.monitoring,
    lastFrameAgeMs: state.lastFrameAt == null ? null : now - state.lastFrameAt,
    contact: state.quality ? pick(smoothed('contact', state.quality)) : null,
    eegQuality: eq ? pick(smoothed('eeg', eq)) : null,
  };
}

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
  state.lastActivity = null;
  state.phase = '';
  state.reference = null;
  state.recent = [];
  clearQuality();
}

/**
 * pow: 25 numbers. Returns null when the frame is not usable.
 * Result: { t, p: [25 rounded], tot: [5 totals per electrode], idx: { e, c, a } } — e engagement, c cognitive load (frontal theta over Pz alpha), a frontal asymmetry.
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

// ---- the two indices against the participant's OWN baseline (2026-12) ----
// Both are read the same way: higher = more (engagement beta/(alpha+theta): Pope et al. 1995; frontal theta over parietal alpha as load: Holm et al. 2009). Neither
// direction is "good" or "bad". Reference: the eyes-open phase of the instrument setup, as the task is done with open eyes (Barry et al. 2007),
// median and standard deviation of its 2 s epochs. Shown value: mean of the last 40 s; band: median +- 0.5 SD (Hitt and Pope, NASA 1997, who
// propose an absolute index over a 40 s window against a baseline median and SD, with 0.2 / 0.5 / 0.8 SD to be compared). Display only.
export const REFERENCE = {
  setupStart: 'BASELINE_EYES_CLOSED_START', phase: 'BASELINE_EYES_OPEN_START',
  trimMs: 5000, collectMs: 58_000, // the first seconds are left out as in the analysis; the status that names the phase can be 2 s late
  epochMs: 2000, minEpochs: 10, windowMs: 40_000, k: 0.5,
};

/** Follows the recorder's status: a new instrument setup drops the old baseline, its eyes-open phase measures the new one. */
export function trackBaseline(status, now = Date.now()) {
  if (status.recording && state.reference && state.reference.participantId !== status.participantId) {
    state.reference = null;
    state.recent = [];
  }
  const phase = status.recording ? status.phase : '';
  if (phase === state.phase) return;
  state.phase = phase;
  if (phase === REFERENCE.setupStart) {
    state.reference = null;
    state.recent = [];
  }
  if (phase === REFERENCE.phase) state.reference = { participantId: status.participantId, from: now, closed: false, epochs: new Map() };
  else if (state.reference) state.reference.closed = true;
}

/** The same rule as the analysis after the session: EEG Quality when the device reports it, else contact quality. */
function usableNow(now) {
  const eq = state.eq && now - state.eq.at < EQ_FRESH_MS ? state.eq : null;
  if (eq && eq.overall != null) return eq.overall >= MIN_EEG_QUALITY;
  return state.quality?.overall != null && state.quality.overall >= MIN_SIGNAL_QUALITY;
}

function trackIndices(frame, now) {
  const { e, c } = frame.idx ?? {};
  while (state.recent.length && now - state.recent[0].at >= REFERENCE.windowMs) state.recent.shift();
  if (e == null || c == null || !usableNow(now)) return;
  state.recent.push({ at: now, e, c });
  const ref = state.reference;
  if (!ref || ref.closed) return;
  const since = now - ref.from;
  if (since < REFERENCE.trimMs || since >= REFERENCE.collectMs) return;
  const n = Math.floor((since - REFERENCE.trimMs) / REFERENCE.epochMs);
  if (!ref.epochs.has(n)) ref.epochs.set(n, []);
  ref.epochs.get(n).push({ e, c });
}

/**
 * What the two tiles show: `reference` is 'none' (no baseline of this recording), 'measuring', 'weak' (too little usable signal in it) or
 * 'ready'; each index has its value and, once ready, the level 'below' / 'around' / 'above' with the baseline median and the band.
 */
export function indexSnapshot(now = Date.now()) {
  const s = state.recorder.status;
  const ref = s?.recording && state.reference?.participantId === s.participantId ? state.reference : null;
  const epochs = ref ? [...ref.epochs.values()] : [];
  const measuring = !!ref && !ref.closed && now - ref.from < REFERENCE.collectMs;
  const ready = !!ref && !measuring && epochs.length >= REFERENCE.minEpochs;
  const recent = state.recent.filter((r) => now - r.at < REFERENCE.windowMs);
  const one = (key) => {
    const value = mean(recent.map((r) => r[key]));
    if (!ready) return { value: round(value), level: null, median: null, low: null, high: null };
    const values = epochs.map((ep) => mean(ep.map((x) => x[key]))).sort((a, b) => a - b);
    const mid = values.length >> 1;
    const median = values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    const avg = mean(values);
    const sd = Math.sqrt(values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / (values.length - 1));
    const low = median - REFERENCE.k * sd;
    const high = median + REFERENCE.k * sd;
    const level = value == null ? null : value < low ? 'below' : value > high ? 'above' : 'around';
    return { value: round(value), level, median: round(median), low: round(low), high: round(high) };
  };
  return { reference: !ref ? 'none' : measuring ? 'measuring' : ready ? 'ready' : 'weak', engagement: one('e'), cognitiveLoad: one('c') };
}

export function addFrame(frame, now = Date.now()) {
  state.frames.push(frame);
  state.lastFrameAt = now;
  trackIndices(frame, now);
  const cutoff = frame.t - HISTORY_MS;
  while (state.frames.length > MAX_FRAMES || (state.frames.length && state.frames[0].t < cutoff)) state.frames.shift();
}

/** An activity older than this is no longer "the last thing the participant did" (a lab session runs for much longer without a pause in the log). */
const ACTIVITY_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * The participant's last activity as the page shows it. It does not depend on the recorder being in the "recording" state right now (it
 * pauses between the review and the questionnaires, and a lost status message must not blank the line); it is hidden only when the recorder
 * is recording a DIFFERENT participant (an old activity of someone else must not be read as current) or when it is old.
 */
function visibleActivity(status, now) {
  const a = state.lastActivity;
  if (!a) return null;
  const ageMs = now - a.at;
  if (ageMs > ACTIVITY_MAX_AGE_MS) return null;
  const same = (x, y) => String(x ?? '').trim().toLowerCase() === String(y ?? '').trim().toLowerCase();
  if (status?.recording && status.participantId && !same(status.participantId, a.participantId)) return null;
  return { kind: a.kind, detail: a.detail, ageMs };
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
    lastActivity: visibleActivity(s, now),
    quality: currentQuality(now),
    indices: indexSnapshot(now),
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
