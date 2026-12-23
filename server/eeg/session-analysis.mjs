import {
  BANDS, BASELINE_PHASES, TRIM_SECONDS, MIN_EEG_QUALITY, MIN_SIGNAL_QUALITY,
  avgOf, avgBand, avgIndex, usesEegQuality, isUsableRow, isCliUsableRow, statsOfRows, sortedMarkers, findPhaseWindow, findTaskWindow,
} from './insight5.mjs';
import { ACTIVITIES, buildActivityIntervals } from './activity-segments.mjs';

// The EEG of one study session shown in two separate parts, although both are recorded in ONE csv:
//  - the baseline: the activities of the instrument setup (eyes closed, eyes open, reading, typing; the pause is left out), each a short
//    stretch of band power over time;
//  - the session: band power and the two indices (CLI, EI) over time, their averages over the whole session and over the stretches in which
//    each activity of the activity log was going on.
// Only usable rows count (EEG Quality >= 85 when the recording has it, else contact quality >= 50; for the CLI, the EEG Quality of AF3, AF4 and Pz): their means are what the averages are, and a
// stretch of the chart with no usable row stays empty instead of being drawn from bad signal.

/** The baseline activities shown (REST, the pause, is recorded but not shown). */
export const BASELINE_ACTIVITIES = BASELINE_PHASES.filter((p) => p !== 'REST');
const SESSION_CHART_POINTS = 600;
const round = (v, d = 3) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);

/** Groups rows into bins of `widthMs` starting at `fromMs`; a bin is `{ midSec, rows }` (midSec counted from `originMs`). */
function binRows(rows, fromMs, widthMs, originMs) {
  const bins = new Map();
  for (const r of rows) {
    const k = Math.floor((r.timeMs - fromMs) / widthMs);
    if (!bins.has(k)) bins.set(k, []);
    bins.get(k).push(r);
  }
  return [...bins.entries()].sort((a, b) => a[0] - b[0]).map(([k, list]) => ({ k, midSec: (fromMs + (k + 0.5) * widthMs - originMs) / 1000, rows: list }));
}

/** Smooths over neighbouring bins but never fills a gap: an empty bin stays empty. */
function smooth(values, windowSize = 5) {
  const half = Math.floor(windowSize / 2);
  return values.map((v, i) => (v === null ? null : avgOf(values.slice(Math.max(0, i - half), i + half + 1))));
}

function seriesOf(rows, fromMs, toMs, widthMs, originMs, byEeg, { withIndices }) {
  const bins = binRows(rows.filter((r) => r.timeMs >= fromMs && r.timeMs < toMs), fromMs, widthMs, originMs);
  const t = [];
  const cols = Object.fromEntries([...BANDS, ...(withIndices ? ['cli', 'ei'] : [])].map((c) => [c, []]));
  for (const b of bins) {
    const usable = b.rows.filter((r) => isUsableRow(r, byEeg));
    const cliUsable = b.rows.filter((r) => isCliUsableRow(r, byEeg));
    t.push(round(b.midSec, 1));
    for (const band of BANDS) cols[band].push(usable.length ? round(avgBand(usable, band), 4) : null);
    if (withIndices) {
      cols.cli.push(cliUsable.length ? round(avgIndex(cliUsable, 'cognitiveLoad'), 4) : null);
      cols.ei.push(usable.length ? round(avgIndex(usable, 'engagement'), 4) : null);
    }
  }
  const smoothed = {};
  for (const c of Object.keys(cols)) smoothed[c] = smooth(cols[c]).map((v) => round(v, 4));
  return { t, ...smoothed };
}

const publicStats = (s) => ({
  samples: s.samples,
  usableSamples: s.usableSamples,
  usableShare: s.usableShare === null ? null : round(s.usableShare * 100, 1),
  avgEegQuality: round(s.avgEegQuality, 1),
  cliUsableShare: s.cliUsableShare === null ? null : round(s.cliUsableShare * 100, 1),
  avgCliEegQuality: round(s.avgCliEegQuality, 1),
  cli: round(s.cli, 3),
  ei: round(s.ei, 3),
});

/**
 * @param {{ markers: object[], dataRows: object[], hasEegQuality: boolean }} parsed  parseInsight5Csv() output
 * @param {{ startMs: number, endMs: number|null, type: string, detail: string }[]|null} activityEvents  parseActivityLog() output, or null when there is no log
 */
export function buildSessionAnalysis(parsed, activityEvents) {
  const { markers, dataRows } = parsed;
  const sorted = sortedMarkers(markers);
  const byEeg = usesEegQuality(dataRows);
  const trimMs = TRIM_SECONDS * 1000;

  // ---- baseline -------------------------------------------------------------------------------------------------------------------
  const phases = [];
  for (const phase of BASELINE_ACTIVITIES) {
    const w = findPhaseWindow(sorted, phase);
    if (!w) continue;
    const from = w.startMs + trimMs;
    const rows = dataRows.filter((r) => r.timeMs >= from && r.timeMs < w.endMs);
    phases.push({
      phase,
      complete: w.complete,
      durationSec: Math.max(0, Math.round((w.endMs - from) / 1000)),
      ...publicStats(statsOfRows(rows, byEeg)),
      series: seriesOf(rows, from, w.endMs, 1000, from, byEeg, { withIndices: false }),
    });
  }

  // ---- session --------------------------------------------------------------------------------------------------------------------
  let session = null;
  const tw = findTaskWindow(sorted, dataRows);
  if (tw) {
    const from = tw.startMs + trimMs;
    const rows = dataRows.filter((r) => r.timeMs >= from && r.timeMs < tw.endMs);
    const widthMs = Math.max(1000, Math.ceil((tw.endMs - from) / SESSION_CHART_POINTS / 1000) * 1000);
    const intervalsMs = activityEvents ? buildActivityIntervals(activityEvents, from, tw.endMs) : null;
    const segments = ACTIVITIES.map((key) => {
      const list = intervalsMs ? intervalsMs[key] : [];
      const inside = rows.filter((r) => list.some(([a, b]) => r.timeMs >= a && r.timeMs < b));
      return {
        key,
        intervals: list.map(([a, b]) => ({ fromSec: round((a - from) / 1000, 1), toSec: round((b - from) / 1000, 1) })),
        totalSec: Math.round(list.reduce((s, [a, b]) => s + (b - a), 0) / 1000),
        ...publicStats(statsOfRows(inside, byEeg)),
      };
    });
    session = {
      startMarker: tw.startMarker,
      startedAt: tw.startedAt,
      complete: tw.complete,
      durationSec: Math.max(0, Math.round((tw.endMs - from) / 1000)),
      overall: publicStats(statsOfRows(rows, byEeg)),
      series: seriesOf(rows, from, tw.endMs, widthMs, from, byEeg, { withIndices: true }),
      activityLog: { available: activityEvents !== null },
      segments,
    };
  }

  return {
    recognized: true,
    hasEegQuality: parsed.hasEegQuality === true,
    criterion: byEeg ? 'EEG_QUALITY' : 'CONTACT_QUALITY',
    minEegQuality: MIN_EEG_QUALITY,
    minSignalQuality: MIN_SIGNAL_QUALITY,
    trimSeconds: TRIM_SECONDS,
    baseline: { phases, complete: BASELINE_ACTIVITIES.every((p) => phases.find((x) => x.phase === p)?.complete) },
    session,
  };
}
