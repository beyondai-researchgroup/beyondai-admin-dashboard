import { parse } from 'csv-parse/sync';

// What the participant was doing on the screen during a Code Review AI session, as time intervals, rebuilt from the activity log
// (ActivityLogService CSV: StartedAt, EndedAt, ParticipantId, StudySessionId, Mode, EventType, Detail; all times UTC with a "Z").
//
// An interval says which part of the screen was in use (chat with the AI, a documentation section open, a file's diff on screen, the PR
// description, the decision form), not where the participant was really looking. The intervals of different activities may OVERLAP (a
// documentation section stays open while the participant writes to the AI), and the EEG of each activity is averaged over its own intervals.
// Pure functions: no database, no clock.

export const ACTIVITIES = ['AI_CHAT', 'DOCS', 'CODE', 'DESCRIPTION', 'DECISION'];

/** How close in time two key presses in the chat box must be to count as one message being written. */
const COMPOSE_GAP_MS = 10_000;

const OPEN_CHAT_RE = /(Pitaj AI asistenta|Ask the AI assistant)/i;
const CLOSE_CHAT_RE = /(Zatvori chat|Close chat)/i;
const CHAT_KEY_RE = /in chat\/textarea/i;

/** The CSV text of an activity log as event objects in time order. Rows reach the file out of order (every event is its own request). */
export function parseActivityLog(rawCsv) {
  const records = parse(rawCsv, { columns: false, skip_empty_lines: true, relax_column_count: true });
  if (records.length < 2) return [];
  const col = Object.fromEntries(records[0].map((c, i) => [String(c).trim(), i]));
  const ms = (v) => (v ? Date.parse(v) : NaN);
  return records.slice(1)
    .map((r) => ({
      startMs: ms(r[col.StartedAt]),
      endMs: Number.isFinite(ms(r[col.EndedAt])) ? ms(r[col.EndedAt]) : null,
      type: r[col.EventType] ?? '',
      detail: r[col.Detail] ?? '',
    }))
    .filter((e) => Number.isFinite(e.startMs) && e.type)
    .sort((a, b) => a.startMs - b.startMs);
}

/** Merges overlapping or touching [from, to] intervals (milliseconds) and drops empty ones. */
export function mergeIntervals(list) {
  const sorted = list.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a).sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const [a, b] of sorted) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function clip(list, fromMs, toMs) {
  return mergeIntervals(list.map(([a, b]) => [Math.max(a, fromMs), Math.min(b, toMs)]));
}

/** Intervals of a chat with the AI: from the first key pressed for a message (or the moment it was sent) to the end of the reply, plus the time the chat panel was open in Hybrid mode. */
function chatIntervals(events, toMs) {
  const out = [];
  const sent = events.filter((e) => e.type === 'ChatMessageSent');
  const received = events.filter((e) => e.type === 'ChatMessageReceived');
  const usedReply = new Set();
  const keys = events.filter((e) => e.type === 'KeyPress' && CHAT_KEY_RE.test(e.detail));
  for (const s of sent) {
    const replyIdx = received.findIndex((r, i) => !usedReply.has(i) && r.startMs >= s.startMs - 1000);
    if (replyIdx < 0) continue; // sent but never answered (the session ended first)
    usedReply.add(replyIdx);
    const r = received[replyIdx];
    let from = s.startMs;
    // The message being written: the run of key presses in the chat box right before it was sent.
    const before = keys.filter((k) => k.startMs <= s.startMs);
    let prev = s.startMs;
    for (let i = before.length - 1; i >= 0 && prev - before[i].startMs <= COMPOSE_GAP_MS; i--) {
      from = before[i].startMs;
      prev = before[i].startMs;
    }
    out.push([from, r.endMs ?? r.startMs]);
  }
  // Hybrid mode: the chat panel is open between a click on "Ask the AI assistant" and one on "Close chat" (or the explicit events of newer builds).
  let openAt = null;
  for (const e of events) {
    const opens = e.type === 'HybridChatOpened' || (e.type === 'Click' && OPEN_CHAT_RE.test(e.detail));
    const closes = e.type === 'HybridChatClosed' || (e.type === 'Click' && CLOSE_CHAT_RE.test(e.detail));
    if (opens && openAt === null) openAt = e.startMs;
    else if (closes && openAt !== null) {
      out.push([openAt, e.startMs]);
      openAt = null;
    }
  }
  if (openAt !== null) out.push([openAt, toMs]);
  return out;
}

/** Intervals a documentation section was open: the SectionCollapse rows carry the whole interval; a section never collapsed stays open to the end. */
function docsIntervals(events, toMs) {
  const out = [];
  const collapses = events.filter((e) => e.type === 'SectionCollapse' && e.endMs !== null).sort((a, b) => a.endMs - b.endMs);
  const used = new Set();
  for (const c of collapses) out.push([c.startMs, c.endMs]);
  for (const ex of events.filter((e) => e.type === 'SectionExpand')) {
    const i = collapses.findIndex((c, idx) => !used.has(idx) && c.detail === ex.detail && c.endMs >= ex.startMs - 500);
    if (i >= 0) used.add(i);
    else out.push([ex.startMs, toMs]);
  }
  return out;
}

/** The diff of a file on screen: from choosing a file until the next thing that replaces it (deselecting, the description, the decision form). */
function codeIntervals(events, toMs) {
  const out = [];
  let from = null;
  const close = (t) => { if (from !== null) { out.push([from, t]); from = null; } };
  for (const e of events) {
    if (e.type === 'FileSelected') {
      if (/^\(deselected\)$/i.test(e.detail.trim())) close(e.startMs);
      else if (from === null) from = e.startMs;
    } else if ((e.type === 'DescriptionToggled' && /opened/i.test(e.detail)) || e.type === 'FinishModalOpened') close(e.startMs);
  }
  close(toMs);
  return out;
}

/** The PR description on screen: opened until closed, or until a file is chosen (which swaps it for the diff), or the decision form opens. */
function descriptionIntervals(events, toMs) {
  const out = [];
  let from = null;
  const close = (t) => { if (from !== null) { out.push([from, t]); from = null; } };
  for (const e of events) {
    if (e.type === 'DescriptionToggled') {
      if (/opened/i.test(e.detail)) { if (from === null) from = e.startMs; } else close(e.startMs);
    } else if ((e.type === 'FileSelected' && !/^\(deselected\)$/i.test(e.detail.trim())) || e.type === 'FinishModalOpened') close(e.startMs);
  }
  close(toMs);
  return out;
}

/** The decision form open: until it is closed or the decision is submitted. */
function decisionIntervals(events, toMs) {
  const out = [];
  let from = null;
  for (const e of events) {
    if (e.type === 'FinishModalOpened' && from === null) from = e.startMs;
    else if ((e.type === 'FinishModalClosed' || e.type === 'DecisionSubmitted') && from !== null) { out.push([from, e.startMs]); from = null; }
  }
  if (from !== null) out.push([from, toMs]);
  return out;
}

/**
 * The intervals (UTC milliseconds, merged, cut to [fromMs, toMs]) of every activity: `{ AI_CHAT, DOCS, CODE, DESCRIPTION, DECISION }`.
 * @param {{ startMs: number, endMs: number|null, type: string, detail: string }[]} events  parseActivityLog() output
 */
export function buildActivityIntervals(events, fromMs, toMs) {
  const sorted = [...events].sort((a, b) => a.startMs - b.startMs);
  return {
    AI_CHAT: clip(chatIntervals(sorted, toMs), fromMs, toMs),
    DOCS: clip(docsIntervals(sorted, toMs), fromMs, toMs),
    CODE: clip(codeIntervals(sorted, toMs), fromMs, toMs),
    DESCRIPTION: clip(descriptionIntervals(sorted, toMs), fromMs, toMs),
    DECISION: clip(decisionIntervals(sorted, toMs), fromMs, toMs),
  };
}
