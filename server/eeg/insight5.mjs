// Parsing + analysis for the CSV produced by the EmotivEEG_DataCollecting console app
// (Emotiv Insight 5, via Cortex API's "pow" band-power stream — NOT raw voltage, so there is no
// FFT/DSP step here, just arithmetic over already-computed band-power values). Kept separate
// from eeg/routes.mjs (HTTP concerns) the same way results/aggregate.mjs is kept separate from
// results/routes.mjs.
//
// CSV quirks this has to tolerate (confirmed by reading the collector app's source):
//  - Marker rows (AI_START/REPORT_START/DECISION) are mixed into the same file as data rows —
//    every field after the timestamp is just the marker code repeated, with a leading space on
//    the first few fields that plain data rows don't have. Detected here by checking whether the
//    "signal_quality" field parses as a number.
//  - Pauses between sessions leave a real gap in consecutive timestamps, with no explicit marker.

// The exact Research.EegDeviceType value that opts a participant's recording into this
// module's parsing/interpretation — must match configuration.component.ts's EEG_DEVICE_INSIGHT5
// literal exactly (that's the single source of truth for the value written to the DB; this is
// the single source of truth for what value the backend treats as parseable).
export const RECOGNIZED_DEVICE = 'Emotiv Insight 5';

export const CHANNELS = ['AF3', 'T7', 'Pz', 'T8', 'AF4'];
export const BANDS = ['theta', 'alpha', 'betaL', 'betaH', 'gamma'];

const EXPECTED_HEADER = [
  'timestamp', 'participantId', 'sessionNumber', 'signal_quality',
  ...CHANNELS.flatMap((ch) => BANDS.map((b) => `${ch}/${b}`)),
];
// Recordings made since 2026-12-04 carry six more columns at the end: Emotiv's EEG Quality (the "eq" stream, the one the Emotiv app shows):
// eq_overall (0-100) and one value per electrode (0-4). Older recordings have only the 29 columns above and are still read.
export const EQ_COLUMNS = ['eq_overall', ...CHANNELS.map((ch) => `eq_${ch}`)];
const EXTENDED_HEADER = [...EXPECTED_HEADER, ...EQ_COLUMNS];

const SEGMENT_LABEL_BY_MARKER_CODE = { AI_START: 'AI', REPORT_START: 'Report' };

/** "yyyy-MM-dd HH:mm:ss.fff" -> epoch ms. Falls back to NaN for anything unparseable. */
function toEpochMs(timestamp) {
  // The recorder writes UTC without a "Z". Read it as UTC (not as the server's local time), so it lines up with the activity log, whose times
  // carry a "Z"; everything else in the analysis only uses differences between these values.
  return new Date(timestamp.replace(' ', 'T') + 'Z').getTime();
}

export function computeIndices(pow) {
  let engagementSum = 0;
  let engagementCount = 0;
  for (const ch of CHANNELS) {
    const denom = pow[`${ch}/theta`] + pow[`${ch}/alpha`];
    if (denom > 0) {
      engagementSum += (pow[`${ch}/betaL`] + pow[`${ch}/betaH`]) / denom;
      engagementCount++;
    }
  }

  return {
    engagement: engagementCount ? engagementSum / engagementCount : null,
    // the one definition of cognitive load on the platform: live tiles, saved results and the analysis export
    cognitiveLoad: computePrimaryLoad(pow).ratio,
    frontalAsymmetry: pow['AF4/alpha'] - pow['AF3/alpha'],
  };
}

/**
 * The study's primary load measure: frontal theta over parietal alpha. Frontal theta is the mean of AF3 and AF4 theta, parietal alpha is
 * Pz alpha (the Insight has a single parietal electrode). The ratio is null when Pz alpha is not positive.
 */
export function computePrimaryLoad(pow) {
  const theta = [pow['AF3/theta'], pow['AF4/theta']].filter((v) => Number.isFinite(v));
  const frontalTheta = theta.length ? theta.reduce((a, b) => a + b, 0) / theta.length : null;
  const parietalAlpha = Number.isFinite(pow['Pz/alpha']) ? pow['Pz/alpha'] : null;
  const ratio = frontalTheta !== null && parietalAlpha !== null && parietalAlpha > 0 ? frontalTheta / parietalAlpha : null;
  return { frontalTheta, parietalAlpha, ratio };
}

/** Per-band average across all 5 channels, e.g. bandAverages.theta = avg(AF3/theta..AF4/theta). */
export function computeBandAverages(pow) {
  const avg = {};
  for (const band of BANDS) {
    let sum = 0;
    let count = 0;
    for (const ch of CHANNELS) {
      const v = pow[`${ch}/${band}`];
      if (v !== null && v !== undefined && !Number.isNaN(v)) {
        sum += v;
        count++;
      }
    }
    avg[band] = count ? sum / count : null;
  }
  return avg;
}

/**
 * Parses a raw CSV string. Returns `{ recognized: false }` for anything that isn't exactly the
 * Insight-5 29-column POW header — a future non-Insight-5 device's CSV just won't get
 * interpretation, but keeps working with the generic column preview/chart elsewhere.
 */
export function parseInsight5Csv(rawCsv) {
  const lines = rawCsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (!lines.length) return { recognized: false };

  const header = lines[0].split(',').map((h) => h.trim());
  const hasEq = header.length === EXTENDED_HEADER.length && EXTENDED_HEADER.every((h, i) => h === header[i]);
  if (!hasEq && (header.length !== EXPECTED_HEADER.length || !EXPECTED_HEADER.every((h, i) => h === header[i]))) {
    return { recognized: false };
  }
  const eqAt = EXPECTED_HEADER.length;
  /** A blank cell means "no eq value in the last seconds"; it must not become 0. */
  const numOrNull = (v) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

  const markers = [];
  const dataRows = [];
  // Every data row also carries the current phase in its sessionNumber column. A marker row can be missing from the file (an older recorder
  // build could lose a marker written at the same moment as a data row), so the first row of a phase whose marker row is absent stands in for it.
  const phaseOfRow = new Map();

  for (let i = 1; i < lines.length; i++) {
    const fields = lines[i].split(',').map((f) => f.trim());
    if (fields.length < EXPECTED_HEADER.length) continue; // malformed/truncated line — skip

    const signalQuality = Number(fields[3]);
    if (Number.isNaN(signalQuality)) {
      markers.push({ code: fields[3], timestamp: fields[0], timeMs: toEpochMs(fields[0]) });
      continue;
    }

    const phase = fields[2];
    if (phase && /^[A-Z][A-Z_]+$/.test(phase) && !phaseOfRow.has(phase)) phaseOfRow.set(phase, { code: phase, timestamp: fields[0], timeMs: toEpochMs(fields[0]), synthetic: true });

    const pow = {};
    let ok = true;
    for (let c = 0; c < CHANNELS.length && ok; c++) {
      for (let b = 0; b < BANDS.length; b++) {
        const v = Number(fields[4 + c * BANDS.length + b]);
        if (Number.isNaN(v)) { ok = false; break; }
        pow[`${CHANNELS[c]}/${BANDS[b]}`] = v;
      }
    }
    if (!ok) continue;

    dataRows.push({
      timestamp: fields[0],
      timeMs: toEpochMs(fields[0]),
      signalQuality,
      eegQuality: hasEq ? numOrNull(fields[eqAt]) : null,
      // Emotiv's EEG Quality of each electrode (0-4), null without the eq columns or for a blank cell
      eqChannels: hasEq ? Object.fromEntries(CHANNELS.map((ch, i) => [ch, numOrNull(fields[eqAt + 1 + i])])) : null,
      indices: computeIndices(pow),
      bandAverages: computeBandAverages(pow),
      primary: computePrimaryLoad(pow),
    });
  }

  // A marker row of that code close to the phase's first data row (within 2 s) is the real one; a stray marker of the same code much
  // later in the file (a test, a restart) does not count as it.
  for (const [code, m] of phaseOfRow) {
    const real = markers.some((x) => x.code === code && Math.abs(x.timeMs - m.timeMs) <= 2000);
    if (!real) markers.push(m);
  }
  return { recognized: true, hasEegQuality: hasEq, markers, dataRows };
}

export function avgOf(vals) {
  const clean = vals.filter((v) => v !== null && v !== undefined && !Number.isNaN(v));
  return clean.length ? clean.reduce((a, b) => a + b, 0) / clean.length : null;
}

export function avgIndex(rows, field) {
  return avgOf(rows.map((r) => r.indices[field]));
}

export function avgBand(rows, band) {
  return avgOf(rows.map((r) => r.bandAverages[band]));
}

/** Device-reported Cortex contact-quality (0-100%) — the one metric here that needs no derivation,
 *  averaged the same null-tolerant way as the composite indices/bands above. Exported so
 *  routes.mjs can compute the whole-recording figure the same way segments compute theirs. */
export function avgSignalQuality(rows) {
  return avgOf(rows.map((r) => r.signalQuality));
}

/** The same for Emotiv's EEG Quality (eq_overall); null for a recording that does not have it. */
export function avgEegQuality(rows) {
  return avgOf(rows.map((r) => r.eegQuality));
}

/** Centered moving average over a null-tolerant window — smooths the bin-to-bin jitter in the
 *  downsampled series (ratio metrics like Engagement/Cognitive Load are noisy at ~600-point
 *  resolution) without touching the true per-segment means computed above from unsmoothed rows. */
function movingAverage(values, windowSize = 9) {
  const half = Math.floor(windowSize / 2);
  return values.map((_, i) => avgOf(values.slice(Math.max(0, i - half), i + half + 1)));
}

/**
 * Segments the recording using AI_START/REPORT_START markers: everything before the first one is
 * a "Uvod" (baseline) segment; each AI_START/REPORT_START opens a segment that runs until the
 * next marker (typically DECISION) or the next AI_START/REPORT_START, whichever comes first.
 */
export function buildSegments(markers, dataRows) {
  if (!dataRows.length) return [];

  const boundaries = markers
    .filter((m) => m.code in SEGMENT_LABEL_BY_MARKER_CODE)
    .sort((a, b) => a.timeMs - b.timeMs);
  const otherMarkerTimes = markers
    .filter((m) => !(m.code in SEGMENT_LABEL_BY_MARKER_CODE))
    .map((m) => m.timeMs)
    .sort((a, b) => a - b);

  const segments = [];
  const firstBoundaryMs = boundaries.length ? boundaries[0].timeMs : Infinity;

  const baselineRows = dataRows.filter((r) => r.timeMs < firstBoundaryMs);
  if (baselineRows.length) {
    segments.push({
      label: 'Uvod',
      avgIndices: { engagement: avgIndex(baselineRows, 'engagement'), cognitiveLoad: avgIndex(baselineRows, 'cognitiveLoad'), frontalAsymmetry: avgIndex(baselineRows, 'frontalAsymmetry') },
      avgSignalQuality: avgSignalQuality(baselineRows),
    });
  }

  for (let i = 0; i < boundaries.length; i++) {
    const startMs = boundaries[i].timeMs;
    const nextBoundaryMs = i + 1 < boundaries.length ? boundaries[i + 1].timeMs : Infinity;
    const nextOtherMarkerMs = otherMarkerTimes.find((t) => t > startMs) ?? Infinity;
    const endMs = Math.min(nextBoundaryMs, nextOtherMarkerMs);

    const rows = dataRows.filter((r) => r.timeMs >= startMs && r.timeMs < endMs);
    if (rows.length) {
      segments.push({
        label: SEGMENT_LABEL_BY_MARKER_CODE[boundaries[i].code],
        avgIndices: { engagement: avgIndex(rows, 'engagement'), cognitiveLoad: avgIndex(rows, 'cognitiveLoad'), frontalAsymmetry: avgIndex(rows, 'frontalAsymmetry') },
        avgSignalQuality: avgSignalQuality(rows),
      });
    }
  }

  return segments;
}

// ---- Laboratory design: one recording per session, with a guided baseline in front of the task -----------------------------------
//
// Markers written into the file by the platform: BASELINE_<PHASE>_START / _END for the five baseline phases (EYES_CLOSED, EYES_OPEN, REST,
// READING, TYPING), BASELINE_DONE, then AI_START / REPORT_START / HYBRID_START, DECISION_OPENED, DECISION and TLX_DONE.

export const BASELINE_PHASES = ['EYES_CLOSED', 'EYES_OPEN', 'REST', 'READING', 'TYPING'];
export const TASK_START_CODES = ['AI_START', 'REPORT_START', 'HYBRID_START'];
/** The first seconds after a phase starts are left out: the participant is still settling (closing the eyes, finding the text). */
export const TRIM_SECONDS = 5;
/**
 * A row counts as usable when Cortex's overall contact quality (0 to 100, the signal_quality column) is at least this. The study's own
 * criterion is not stated in the paper, so this is a documented default to confirm against the OSF protocol.
 */
export const MIN_SIGNAL_QUALITY = 50;
/**
 * When a recording carries Emotiv's EEG Quality (eq_overall, 0-100), a row counts as usable only if that is at least this (the study's own
 * criterion). Rows with no eq value then do not count. Without the eq columns (older recordings) the contact-quality rule above is used.
 */
export const MIN_EEG_QUALITY = 85;
/**
 * The electrodes the cognitive load index (CLI) is computed from: frontal theta (AF3, AF4) over parietal alpha (Pz). A row counts as usable for
 * the CLI by the EEG Quality of these three only, so a poor T7 or T8 (which pulls down eq_overall) does not throw away rows the CLI does not use.
 * Their quality is the mean of their eq values (0-4) as a percentage (x 25), held to the same MIN_EEG_QUALITY. This is the platform's own
 * choice (the per-electrode analogue of eq_overall), not a value taken from Emotiv's documentation.
 */
export const CLI_CHANNELS = ['AF3', 'AF4', 'Pz'];
const PHASE_FALLBACK_MS = 60_000;
/** The pause (REST) lasts half a minute since December 2026; it is not analysed, so this only keeps its window honest when the END marker is missing. */
const REST_FALLBACK_MS = 30_000;

/** Does the recording carry Emotiv's EEG Quality (so "usable" means eq_overall >= MIN_EEG_QUALITY), or only the contact quality (>= MIN_SIGNAL_QUALITY)? */
export function usesEegQuality(rows) {
  return rows.some((r) => r.eegQuality !== null && r.eegQuality !== undefined);
}

/** The study's rule for a usable row; `byEeg` is decided once for the whole recording (usesEegQuality), never per window. */
export function isUsableRow(row, byEeg) {
  return byEeg
    ? Number.isFinite(row.eegQuality) && row.eegQuality >= MIN_EEG_QUALITY
    : Number.isFinite(row.signalQuality) && row.signalQuality >= MIN_SIGNAL_QUALITY;
}

/** EEG Quality of the CLI electrodes (AF3, AF4, Pz) as 0-100, or null when any of the three has no value in this row. */
export function cliEegQuality(row) {
  const v = CLI_CHANNELS.map((ch) => row.eqChannels?.[ch]);
  return v.every((x) => Number.isFinite(x)) ? (v.reduce((a, b) => a + b, 0) / v.length) * 25 : null;
}

/** Usable for the CLI: with EEG Quality, the CLI electrodes' own quality (cliEegQuality) must reach MIN_EEG_QUALITY; without it, the rule above. */
export function isCliUsableRow(row, byEeg) {
  if (!byEeg) return isUsableRow(row, false);
  const q = cliEegQuality(row);
  return q !== null && q >= MIN_EEG_QUALITY;
}

/**
 * The cognitive load index (CLI), the engagement index (EI) and the band powers over a set of rows, from the USABLE rows only (the rule above),
 * with how many rows there were and how many of them were usable. The CLI uses its own usable rows (isCliUsableRow). CLI = mean AF3/AF4 theta over Pz alpha (computePrimaryLoad); EI = mean over the five channels of
 * (betaL + betaH) / (theta + alpha) - see computeIndices.
 */
export function statsOfRows(rows, byEeg) {
  const usable = rows.filter((r) => isUsableRow(r, byEeg));
  const cliUsable = rows.filter((r) => isCliUsableRow(r, byEeg));
  const bands = {};
  for (const b of BANDS) bands[b] = avgBand(usable, b);
  return {
    samples: rows.length,
    usableSamples: usable.length,
    usableShare: rows.length ? usable.length / rows.length : null,
    avgEegQuality: byEeg ? avgOf(rows.map((r) => r.eegQuality)) : null,
    cliUsableSamples: cliUsable.length,
    cliUsableShare: rows.length ? cliUsable.length / rows.length : null,
    avgCliEegQuality: byEeg ? avgOf(rows.map(cliEegQuality)) : null,
    cli: avgIndex(cliUsable, 'cognitiveLoad'),
    ei: avgIndex(usable, 'engagement'),
    bands,
  };
}

function windowStats(rows) {
  const contactUsable = rows.filter((r) => Number.isFinite(r.signalQuality) && r.signalQuality >= MIN_SIGNAL_QUALITY);
  const withEq = rows.some((r) => r.eegQuality !== null && r.eegQuality !== undefined);
  const usable = withEq ? rows.filter((r) => Number.isFinite(r.eegQuality) && r.eegQuality >= MIN_EEG_QUALITY) : contactUsable;
  // the CLI (primary measure) is computed from the rows usable by the quality of its own electrodes
  const cliUsable = rows.filter((r) => isCliUsableRow(r, withEq));
  const ratios = cliUsable.map((r) => r.primary?.ratio).filter((v) => v !== null && v !== undefined && Number.isFinite(v));
  return {
    samples: rows.length,
    usableSamples: usable.length,
    usableShare: rows.length ? usable.length / rows.length : null,
    usableCriterion: withEq ? 'EEG_QUALITY' : 'CONTACT_QUALITY',
    // the other measure, for comparison: share of rows whose contact quality alone would have passed
    contactUsableShare: rows.length ? contactUsable.length / rows.length : null,
    avgSignalQuality: avgSignalQuality(rows),
    avgEegQuality: withEq ? avgOf(rows.map((r) => r.eegQuality)) : null,
    cliUsableShare: rows.length ? cliUsable.length / rows.length : null,
    avgCliEegQuality: withEq ? avgOf(rows.map(cliEegQuality)) : null,
    primaryLoad: avgOf(ratios),
    frontalTheta: avgOf(cliUsable.map((r) => r.primary?.frontalTheta)),
    parietalAlpha: avgOf(cliUsable.map((r) => r.primary?.parietalAlpha)),
  };
}

/**
 * Splits one session's recording into its baseline phases and the task and computes the primary measure (frontal theta / Pz alpha) of each.
 * A phase is [START + TRIM_SECONDS, END) (END falls back to START + 60 s, the pause 30 s); the task runs from the first AI_START / REPORT_START /
 * HYBRID_START to DECISION (else TLX_DONE, else the end of the recording). `ratioToBaseline[phase]` = task primary measure / that phase's, so
 * the analysis can choose its reference phase.
 */
/** Markers with a usable time, in time order. */
export function sortedMarkers(markers) {
  return [...markers].filter((m) => Number.isFinite(m.timeMs)).sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Where one baseline phase ran: `{ startMs, endMs, complete, startedAt }`, or null when its START marker is missing. A phase restarted after a
 * reload has several START markers: the last one before the END counts. The last phase (typing) has no END marker of its own in every recording;
 * BASELINE_DONE, written right after it, closes it. Without any END the phase is taken to last 60 s (the pause 30 s).
 */
export function findPhaseWindow(sorted, phase) {
  const starts = sorted.filter((m) => m.code === `BASELINE_${phase}_START`);
  if (!starts.length) return null;
  const lastPhase = phase === BASELINE_PHASES[BASELINE_PHASES.length - 1];
  const end = sorted.find((m) => m.code === `BASELINE_${phase}_END`) ?? (lastPhase ? sorted.find((m) => m.code === 'BASELINE_DONE') : undefined);
  const start = [...starts].filter((m) => !end || m.timeMs <= end.timeMs).pop() ?? starts[starts.length - 1];
  const endMs = end && end.timeMs > start.timeMs ? end.timeMs : start.timeMs + (phase === 'REST' ? REST_FALLBACK_MS : PHASE_FALLBACK_MS);
  return { startMs: start.timeMs, endMs, complete: !!end, startedAt: start.timestamp };
}

/**
 * Where the task (the review) ran: from the first AI_START / REPORT_START / HYBRID_START to DECISION (else TLX_DONE, else the end of the
 * recording). `{ startMs, endMs, complete, startMarker, startedAt }`, or null when there is no start marker.
 */
export function findTaskWindow(sorted, dataRows) {
  const taskStart = sorted.find((m) => TASK_START_CODES.includes(m.code));
  if (!taskStart) return null;
  const stop = sorted.find((m) => m.timeMs > taskStart.timeMs && (m.code === 'DECISION' || m.code === 'TLX_DONE'));
  const endMs = stop ? stop.timeMs : (dataRows.length ? dataRows[dataRows.length - 1].timeMs + 1 : taskStart.timeMs);
  return { startMs: taskStart.timeMs, endMs, complete: !!stop, startMarker: taskStart.code, startedAt: taskStart.timestamp };
}

export function buildProtocolAnalysis(markers, dataRows) {
  const sorted = sortedMarkers(markers);
  const rowsBetween = (from, to) => dataRows.filter((r) => r.timeMs >= from && r.timeMs < to);

  const phases = [];
  for (const phase of BASELINE_PHASES) {
    const w = findPhaseWindow(sorted, phase);
    if (!w) continue;
    const rows = rowsBetween(w.startMs + TRIM_SECONDS * 1000, w.endMs);
    phases.push({ phase, startedAt: w.startedAt, durationSeconds: Math.round((w.endMs - w.startMs) / 1000), complete: w.complete, ...windowStats(rows) });
  }

  let task = null;
  const tw = findTaskWindow(sorted, dataRows);
  if (tw) {
    const rows = rowsBetween(tw.startMs + TRIM_SECONDS * 1000, tw.endMs);
    task = { startMarker: tw.startMarker, startedAt: tw.startedAt, durationSeconds: Math.round((tw.endMs - tw.startMs) / 1000), complete: tw.complete, ...windowStats(rows) };
  }

  const ratioToBaseline = {};
  if (task?.primaryLoad != null) {
    for (const p of phases) ratioToBaseline[p.phase] = p.primaryLoad ? task.primaryLoad / p.primaryLoad : null;
  }
  const baselineComplete = BASELINE_PHASES.every((p) => phases.find((x) => x.phase === p)?.complete);
  return { phases, task, ratioToBaseline, baselineComplete, minSignalQuality: MIN_SIGNAL_QUALITY, minEegQuality: MIN_EEG_QUALITY, trimSeconds: TRIM_SECONDS };
}

/** Bins dataRows into ~maxPoints windows (averaging each index/band per bin) so a 10-20 min
 *  recording at 8Hz (~5-10k rows) renders as a smooth chart instead of a huge/laggy one. */
export function downsampleSeries(dataRows, maxPoints = 600) {
  if (!dataRows.length) {
    return {
      timestamps: [], elapsedSeconds: [], engagement: [], cognitiveLoad: [], frontalAsymmetry: [],
      bands: { theta: [], alpha: [], betaL: [], betaH: [], gamma: [] },
    };
  }

  const binSize = Math.max(1, Math.ceil(dataRows.length / maxPoints));
  const startMs = dataRows[0].timeMs;
  const timestamps = [];
  const elapsedSeconds = [];
  const engagement = [];
  const cognitiveLoad = [];
  const frontalAsymmetry = [];
  const bands = { theta: [], alpha: [], betaL: [], betaH: [], gamma: [] };

  for (let i = 0; i < dataRows.length; i += binSize) {
    const bin = dataRows.slice(i, i + binSize);
    const mid = bin[Math.floor(bin.length / 2)];
    timestamps.push(mid.timestamp);
    // X-axis for both EEG time-series charts: ordinal second since the recording's first row —
    // computed here off the already-parsed timeMs rather than re-parsing the timestamp string on
    // the frontend, which turned out to be unreliable across browsers/formats.
    elapsedSeconds.push(Number.isFinite(mid.timeMs) ? Math.round((mid.timeMs - startMs) / 1000) : null);
    engagement.push(avgIndex(bin, 'engagement'));
    cognitiveLoad.push(avgIndex(bin, 'cognitiveLoad'));
    frontalAsymmetry.push(avgIndex(bin, 'frontalAsymmetry'));
    for (const band of BANDS) bands[band].push(avgBand(bin, band));
  }

  // Smoothing pass over the binned series only — a rendering concern, not a change to the
  // per-segment true means computed by buildSegments() from unsmoothed rows.
  const smoothedBands = {};
  for (const band of BANDS) smoothedBands[band] = movingAverage(bands[band]);

  return {
    timestamps,
    elapsedSeconds,
    engagement: movingAverage(engagement),
    cognitiveLoad: movingAverage(cognitiveLoad),
    frontalAsymmetry: movingAverage(frontalAsymmetry),
    bands: smoothedBands,
  };
}
