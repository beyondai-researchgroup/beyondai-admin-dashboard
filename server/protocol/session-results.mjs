import { analyzeSessionRecording } from '../eeg/analysis.mjs';

// What the researcher sees right after a laboratory session ends: the decision, how long the review took, the NASA-TLX score, the short
// post-session questionnaire, the number of messages to the AI assistant and - the quickest check - whether the EEG recording arrived and how
// usable it is. Everything is read from what the apps already stored; nothing is computed that is not in the database, except the EEG
// analysis, which is the same one the participant's EEG page shows (cached per recording, because parsing a 3 MB CSV on every refresh of the
// lab page would be wasteful).

/** NASA-TLX stores the session under its own label, not the numeric Sessions.Id (same mapping the timeline uses). */
export const TLX_LABEL = { 1: 'Uvodna sesija', 2: 'Sesija 1', 3: 'Sesija 2', 4: 'Hibridna sesija' };

const eegCache = new Map(); // `${recordingId}:${uploadedAtMs}:${rowCount}` -> summary
const EEG_CACHE_MAX = 200;

function summarizeAnalysis(analysis, meta) {
  if (!analysis) return { state: 'UNREADABLE', uploadedAt: meta.UploadedAt, rows: meta.RowCount };
  const withEq = analysis.task?.usableCriterion === 'EEG_QUALITY' || analysis.phases.some((p) => p.usableCriterion === 'EEG_QUALITY');
  const share = (w) => (w && w.usableShare != null ? Math.round(w.usableShare * 1000) / 10 : null);
  // The pause (REST) is recorded but not shown anywhere: the baseline is the other four activities.
  const phases = analysis.phases
    .filter((p) => p.phase !== 'REST')
    .map((p) => ({ phase: p.phase, complete: p.complete, usableShare: share(p), cliUsableShare: p.cliUsableShare != null ? Math.round(p.cliUsableShare * 1000) / 10 : null, avgEegQuality: p.avgEegQuality != null ? Math.round(p.avgEegQuality * 10) / 10 : null }));
  const baselineShares = phases.map((p) => p.usableShare).filter((v) => v != null);
  const weakest = phases.filter((p) => p.usableShare != null).sort((a, b) => a.usableShare - b.usableShare)[0] ?? null;
  return {
    state: 'RECEIVED',
    uploadedAt: meta.UploadedAt,
    rows: meta.RowCount,
    criterion: withEq ? 'EEG_QUALITY' : 'CONTACT_QUALITY',
    minEegQuality: analysis.minEegQuality ?? null,
    minSignalQuality: analysis.minSignalQuality ?? null,
    baselineComplete: analysis.baselineComplete === true,
    baselinePhases: phases,
    baselineMinShare: baselineShares.length ? Math.min(...baselineShares) : null,
    /** The baseline activity with the lowest usable share, so the glance can name it. */
    baselineWeakest: weakest ? { phase: weakest.phase, usableShare: weakest.usableShare } : null,
    task: analysis.task ? {
      usableShare: share(analysis.task),
      cliUsableShare: analysis.task.cliUsableShare != null ? Math.round(analysis.task.cliUsableShare * 1000) / 10 : null,
      avgEegQuality: analysis.task.avgEegQuality != null ? Math.round(analysis.task.avgEegQuality * 10) / 10 : null,
      avgContactQuality: analysis.task.avgSignalQuality != null ? Math.round(analysis.task.avgSignalQuality * 10) / 10 : null,
      durationSeconds: analysis.task.durationSeconds,
      complete: analysis.task.complete === true,
    } : null,
  };
}

async function eegSummary(sql, meta) {
  const key = `${meta.Id}:${new Date(meta.UploadedAt).getTime()}:${meta.RowCount}`;
  if (eegCache.has(key)) return eegCache.get(key);
  let summary;
  try {
    summary = summarizeAnalysis(await analyzeSessionRecording(sql, meta.ParticipantGuid, meta.SessionId), meta);
  } catch (err) {
    console.warn('[session-results] EEG analysis failed:', err?.message);
    summary = { state: 'UNREADABLE', uploadedAt: meta.UploadedAt, rows: meta.RowCount };
  }
  if (eegCache.size >= EEG_CACHE_MAX) eegCache.delete(eegCache.keys().next().value);
  eegCache.set(key, summary);
  return summary;
}

/**
 * The results of the laboratory sessions of one research (or of one participant, `guid`): a Map keyed `${participantGuid}:${sessionId}`.
 * `light` leaves out the long texts (the decision comment, the questionnaire answers), for the list of all participants.
 * Only sessions that are finished or already have some result get an entry.
 */
export async function loadSessionResults(sql, researchId, { guid = null, light = false } = {}) {
  const one = guid ?? null;
  const [decisions, tlx, post, chat, recs] = await Promise.all([
    sql`SELECT d."ParticipantGuid", d."SessionId", d."Decision", d."Comment", d."DecidedAt", d."ReviewMode" FROM "ReviewDecision" d JOIN "Participant" p ON p."Guid" = d."ParticipantGuid"
        WHERE p."ResearchId" = ${researchId} AND (${one}::uuid IS NULL OR d."ParticipantGuid" = ${one}::uuid)`,
    sql`SELECT t."ParticipantGuid", t."SessionId" AS "Label", t."CompletedAt", t."RawTLX", t."WeightedTLX", t."IsTimedOut" FROM "TlxResult" t JOIN "Participant" p ON p."Guid" = t."ParticipantGuid"
        WHERE p."ResearchId" = ${researchId} AND (${one}::uuid IS NULL OR t."ParticipantGuid" = ${one}::uuid)`,
    sql`SELECT s."ParticipantGuid", s."SessionId", s."Answers", s."CompletedAt" FROM "PostSessionResponse" s JOIN "Participant" p ON p."Guid" = s."ParticipantGuid"
        WHERE p."ResearchId" = ${researchId} AND (${one}::uuid IS NULL OR s."ParticipantGuid" = ${one}::uuid)`,
    sql`SELECT c."ParticipantGuid", c."SessionId", c."Role", COUNT(*)::int AS "N" FROM "ChatMessage" c JOIN "Participant" p ON p."Guid" = c."ParticipantGuid"
        WHERE p."ResearchId" = ${researchId} AND (${one}::uuid IS NULL OR c."ParticipantGuid" = ${one}::uuid) GROUP BY c."ParticipantGuid", c."SessionId", c."Role"`,
    sql`SELECT r."Id", r."ParticipantGuid", r."SessionId", r."UploadedAt", r."RowCount" FROM "EegRecording" r JOIN "Participant" p ON p."Guid" = r."ParticipantGuid"
        WHERE p."ResearchId" = ${researchId} AND r."SessionId" > 0 AND (${one}::uuid IS NULL OR r."ParticipantGuid" = ${one}::uuid)`,
  ]);

  const map = new Map();
  const at = (g, sid) => {
    const k = `${g}:${sid}`;
    if (!map.has(k)) map.set(k, { sessionId: sid, decision: null, tlx: null, post: null, chat: null, eeg: null });
    return map.get(k);
  };
  for (const d of decisions) at(d.ParticipantGuid, d.SessionId).decision = { value: d.Decision, comment: light ? null : d.Comment, hasComment: !!d.Comment, decidedAt: d.DecidedAt, mode: d.ReviewMode };
  const sessionOfLabel = Object.fromEntries(Object.entries(TLX_LABEL).map(([id, label]) => [label, Number(id)]));
  for (const t of tlx) {
    const sid = sessionOfLabel[t.Label];
    if (!sid) continue;
    const weighted = t.WeightedTLX != null ? Number(t.WeightedTLX) : null;
    const raw = t.RawTLX != null ? Number(t.RawTLX) : null;
    at(t.ParticipantGuid, sid).tlx = { score: weighted ?? raw, kind: weighted != null ? 'WEIGHTED' : 'RAW', timedOut: t.IsTimedOut === true, completedAt: t.CompletedAt };
  }
  for (const p of post) at(p.ParticipantGuid, p.SessionId).post = { completedAt: p.CompletedAt, answers: light ? null : p.Answers };
  for (const c of chat) {
    const r = at(c.ParticipantGuid, c.SessionId);
    r.chat ??= { user: 0, assistant: 0 };
    if (c.Role === 'user') r.chat.user = c.N; else r.chat.assistant += c.N;
  }
  for (const m of recs) at(m.ParticipantGuid, m.SessionId).eeg = await eegSummary(sql, m);
  return map;
}

/** One session's result with the time the review took (from the release by the researcher to the decision). */
export function resultOfSession(map, guid, sessionRow) {
  const r = map.get(`${guid}:${sessionRow.sessionId}`) ?? { sessionId: sessionRow.sessionId, decision: null, tlx: null, post: null, chat: null, eeg: null };
  const from = sessionRow.reviewReleasedAt ? new Date(sessionRow.reviewReleasedAt).getTime() : null;
  const to = r.decision?.decidedAt ? new Date(r.decision.decidedAt).getTime() : null;
  return { ...r, reviewMinutes: from != null && to != null && to >= from ? Math.round(((to - from) / 60000) * 10) / 10 : null };
}
