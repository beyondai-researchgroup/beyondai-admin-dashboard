import { Router } from 'express';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { toCsv } from '../results/csv.mjs';
import { analyzeSessionRecording } from '../eeg/analysis.mjs';
import { BASELINE_PHASES } from '../eeg/insight5.mjs';

// Dataset for the statistical analysis (2026-11): ONE row per participant and review session of a PROTOCOL research with the laboratory design,
// in the long format the mixed-effects models want. Joins everything a session produced: the condition and the PR, TLX, the post-session
// answers, the AI chat counts (and which model / prompt answered), the EEG baseline and task measures, and the participant's REI-40 / Big Five
// scores. Excluded participants and test participants are left out. The older per-instrument exports are untouched.
//
// Own router and base path (route-collision discipline).
const router = Router();
router.use(requireAuth);

// The NASA-TLX app labels a session's result by its condition, not by its position (see its DB_SESSION_TO_TLX).
const TLX_LABEL = { 1: 'Uvodna sesija', 2: 'Sesija 1', 3: 'Sesija 2', 4: 'Hibridna sesija' };
const CONDITION = { 2: 'AI classic', 3: 'Report', 4: 'AI mode' };

function scopeGuard(req, res, id) {
  try {
    resolveResearchScope(req.researcher, id);
    return true;
  } catch (err) {
    if (err instanceof ScopeForbiddenError) {
      res.status(403).json({ error: err.message });
      return false;
    }
    throw err;
  }
}

const num = (v) => (v === null || v === undefined ? null : Number(v));
const round = (v, d = 4) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
const dayOf = (d) => (d ? new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Belgrade' }).format(new Date(d)) : null);
const key = (guid, sessionId) => `${guid}:${sessionId}`;

/** Builds the rows of the dataset (objects with a fixed column order). Exported for tests. */
export async function buildAnalysisRows(sql, researchId) {
  const sessions = await sql`
    SELECT p."Guid", p."ParticipantId", p."ParticipantCode", g."Name" AS "GroupName", ps."SessionId", ps."SequenceOrder",
           pc."Label" AS "PrLabel", ps."OpenedAt", ps."BaselineDoneAt", ps."FinishedAt"
    FROM "Participant" p
    JOIN "ParticipantSession" ps ON ps."ParticipantGuid" = p."Guid"
    LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId"
    LEFT JOIN "ResearchPrConfig" pc ON pc."Id" = ps."PrConfigId"
    WHERE p."ResearchId" = ${researchId} AND p."ExcludedAt" IS NULL AND p."IsTestParticipant" = FALSE AND ps."SequenceOrder" IN (1, 2) AND ps."ReviewMode" IS NULL
    ORDER BY p."ParticipantId", ps."SequenceOrder"
  `;
  if (!sessions.length) return [];
  const guids = [...new Set(sessions.map((s) => s.Guid))];

  const [decisions, tlx, post, chat, rei, typing, bigfive] = await Promise.all([
    sql`SELECT "ParticipantGuid","SessionId","Decision","DecidedAt","Comment" FROM "ReviewDecision" WHERE "ParticipantGuid" = ANY(${guids}::uuid[])`,
    sql`SELECT "ParticipantGuid","SessionId","RawTLX","MentalDemand","PhysicalDemand","TemporalDemand","Performance","Effort","Frustration","IsTimedOut"
        FROM "TlxResult" WHERE "ParticipantGuid" = ANY(${guids}::uuid[])`,
    sql`SELECT "ParticipantGuid","SessionId","Answers" FROM "PostSessionResponse" WHERE "ParticipantGuid" = ANY(${guids}::uuid[])`,
    sql`SELECT "ParticipantGuid","SessionId",
               COUNT(*) FILTER (WHERE "Role" = 'user')::int AS "UserMessages", COUNT(*) FILTER (WHERE "Role" = 'assistant')::int AS "AssistantMessages",
               string_agg(DISTINCT "Model", ' | ') AS "Models", string_agg(DISTINCT "PromptVersion", ' | ') AS "PromptVersions", AVG("LatencyMs") AS "AvgLatencyMs"
        FROM "ChatMessage" WHERE "ParticipantGuid" = ANY(${guids}::uuid[]) GROUP BY "ParticipantGuid","SessionId"`,
    sql`SELECT "ParticipantGuid","Variant","RationalAbility","RationalEngagement","ExperientialAbility","ExperientialEngagement","Rationality","Experientiality"
        FROM "Rei40Result" WHERE "ParticipantGuid" = ANY(${guids}::uuid[])`,
    sql`SELECT "ParticipantGuid","SessionId","TypedChars" FROM "SessionBaselinePhase" WHERE "Phase" = 'TYPING' AND "ParticipantGuid" = ANY(${guids}::uuid[])`,
    sql`SELECT "ParticipantGuid","Openness","Conscientiousness","Extraversion","Agreeableness","Neuroticism" FROM "BigFiveResult" WHERE "ParticipantGuid" = ANY(${guids}::uuid[])`,
  ]);
  const decisionBy = new Map(decisions.map((d) => [key(d.ParticipantGuid, d.SessionId), d]));
  const tlxBy = new Map(tlx.map((t) => [`${t.ParticipantGuid}:${t.SessionId}`, t]));
  const postBy = new Map(post.map((p) => [key(p.ParticipantGuid, p.SessionId), p]));
  const chatBy = new Map(chat.map((c) => [key(c.ParticipantGuid, c.SessionId), c]));
  const reiBy = new Map(rei.map((r) => [r.ParticipantGuid, r]));
  const bfBy = new Map(bigfive.map((b) => [b.ParticipantGuid, b]));
  const typedBy = new Map(typing.map((t) => [key(t.ParticipantGuid, t.SessionId), t.TypedChars]));

  const rows = [];
  for (const s of sessions) {
    const k = key(s.Guid, s.SessionId);
    const d = decisionBy.get(k);
    const t = tlxBy.get(`${s.Guid}:${TLX_LABEL[s.SessionId]}`);
    const answers = postBy.get(k)?.Answers ?? {};
    const c = chatBy.get(k);
    const eeg = await analyzeSessionRecording(sql, s.Guid, s.SessionId).catch(() => null);
    const r = reiBy.get(s.Guid);
    const b = bfBy.get(s.Guid);
    const row = {
      participant_id: s.ParticipantId,
      participant_code: s.ParticipantCode,
      group_sequence: s.GroupName,
      session_order: s.SequenceOrder,
      condition: CONDITION[s.SessionId] ?? String(s.SessionId),
      pr: s.PrLabel,
      session_day: dayOf(s.OpenedAt),
      opened_at: s.OpenedAt ? new Date(s.OpenedAt).toISOString() : null,
      baseline_done_at: s.BaselineDoneAt ? new Date(s.BaselineDoneAt).toISOString() : null,
      baseline_typed_chars: typedBy.get(k) ?? null,
      decision_at: d?.DecidedAt ? new Date(d.DecidedAt).toISOString() : null,
      finished_at: s.FinishedAt ? new Date(s.FinishedAt).toISOString() : null,
      minutes_baseline_end_to_decision: d?.DecidedAt && s.BaselineDoneAt ? round((new Date(d.DecidedAt) - new Date(s.BaselineDoneAt)) / 60000, 2) : null,
      decision: d?.Decision ?? null,
      timed_out: d ? d.Decision === 'TimedOut' : null,
      comment_chars: d?.Comment ? d.Comment.length : null,
      tlx_raw: num(t?.RawTLX),
      tlx_mental: num(t?.MentalDemand), tlx_physical: num(t?.PhysicalDemand), tlx_temporal: num(t?.TemporalDemand),
      tlx_performance: num(t?.Performance), tlx_effort: num(t?.Effort), tlx_frustration: num(t?.Frustration),
      tlx_timed_out: t ? t.IsTimedOut === true : null,
      post_q1: answers.q1 ?? null, post_q2: answers.q2 ?? null, post_q3: answers.q3 ?? null, post_q4: answers.q4 ?? null, post_q5: answers.q5 ?? null, post_q6: answers.q6 ?? null,
      chat_user_messages: c ? c.UserMessages : (s.SessionId === 3 ? null : 0),
      chat_assistant_messages: c ? c.AssistantMessages : (s.SessionId === 3 ? null : 0),
      ai_models: c?.Models ?? null,
      ai_prompt_versions: c?.PromptVersions ?? null,
      ai_latency_ms_avg: c?.AvgLatencyMs != null ? Math.round(Number(c.AvgLatencyMs)) : null,
      eeg_has_recording: !!eeg,
      eeg_baseline_complete: eeg ? eeg.baselineComplete : null,
      eeg_task_usable_share: round(eeg?.task?.usableShare ?? null),
      // which rule decided "usable": EEG_QUALITY (eq_overall >= 85; for the CLI, the EEG Quality of AF3, AF4, Pz) or CONTACT_QUALITY (older recordings, contact >= 50)
      eeg_task_usable_criterion: eeg?.task?.usableCriterion ?? null,
      eeg_task_primary: round(eeg?.task?.primaryLoad ?? null),
      eeg_task_cli_usable_share: round(eeg?.task?.cliUsableShare ?? null),
    };
    for (const phase of BASELINE_PHASES) {
      const w = eeg?.phases.find((p) => p.phase === phase);
      row[`eeg_${phase.toLowerCase()}_primary`] = round(w?.primaryLoad ?? null);
      row[`eeg_${phase.toLowerCase()}_usable_share`] = round(w?.usableShare ?? null);
      row[`eeg_${phase.toLowerCase()}_cli_usable_share`] = round(w?.cliUsableShare ?? null);
      row[`eeg_task_over_${phase.toLowerCase()}`] = round(eeg?.ratioToBaseline?.[phase] ?? null);
    }
    row.rei_rationality = num(r?.Rationality); row.rei_experientiality = num(r?.Experientiality);
    row.rei_rational_ability = num(r?.RationalAbility); row.rei_rational_engagement = num(r?.RationalEngagement);
    row.rei_experiential_ability = num(r?.ExperientialAbility); row.rei_experiential_engagement = num(r?.ExperientialEngagement);
    row.bigfive_openness = num(b?.Openness); row.bigfive_conscientiousness = num(b?.Conscientiousness); row.bigfive_extraversion = num(b?.Extraversion);
    row.bigfive_agreeableness = num(b?.Agreeableness); row.bigfive_neuroticism = num(b?.Neuroticism);
    rows.push(row);
  }
  return rows;
}

// One row per participant and review session, as CSV (or JSON with ?format=json for the page / tests).
router.get('/:researchId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return;
  }
  if (!scopeGuard(req, res, researchId)) return;
  try {
    const sql = getDb();
    const research = (await sql`SELECT "FlowMode" FROM "Research" WHERE "Id" = ${researchId} LIMIT 1`)[0];
    if (!research) {
      res.status(404).json({ error: 'Research not found' });
      return;
    }
    if (research.FlowMode !== 'PROTOCOL') {
      res.status(400).json({ error: 'NOT_PROTOCOL' });
      return;
    }
    const rows = await buildAnalysisRows(sql, researchId);
    if (req.query.format === 'json') {
      res.json({ rows });
      return;
    }
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="analysis-dataset-${date}.csv"`);
    // A BOM so Excel reads the UTF-8 right; an empty dataset is an empty file rather than an error.
    res.send('﻿' + toCsv(rows));
  } catch (err) {
    console.error('[analysis-export] error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

export default router;
