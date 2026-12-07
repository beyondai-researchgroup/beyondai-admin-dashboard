import { Router } from 'express';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { toCsv } from '../results/csv.mjs';
import { withCodes } from '../participants/code.mjs';

// Results of the short post-session questionnaire (filled in right after NASA-TLX), with the emphasis on WHICH PR was reviewed and in WHICH mode
// (2026-12). Own router at its own base path (route-collision discipline). The questionnaire is fixed (not researcher-authored), so the answers are
// read straight from PostSessionResponse. The PR comes from the participant's session row (ParticipantSession.PrConfigId; the Intro uses the research's
// intro PR) and the mode from ParticipantSession.ReviewMode or, for the fixed sessions, from Sessions.Id (1 Intro, 2 AI, 3 Report, 4 Hybrid).
// Filters (PR and mode, each alone or both) are applied here, so the summary always describes exactly the rows that are shown.
const router = Router();
router.use(requireAuth);

const MODES = {
  INTRO: { sr: 'Uvodna sesija', en: 'Introduction' },
  REPORT: { sr: 'Report', en: 'Report' },
  HYBRID: { sr: 'AI mode', en: 'AI mode' },
  AI: { sr: 'AI klasični', en: 'Classic AI' },
};
const MODE_ORDER = ['REPORT', 'HYBRID', 'AI', 'INTRO'];
const FIXED_MODE = { 1: 'INTRO', 2: 'AI', 3: 'REPORT', 4: 'HYBRID' };

/** Likert-like numeric answers, in the order shown (v1 keys and v2 keys; a response only carries the ones it was asked). */
export const NUMERIC_KEYS = ['q1', 'q2', 'q3', 'q4', 'q4_docs', 'q4_ai', 'q4_prior', 'q6'];
const MAIN_LABELS = { docs: 'Dokumentacija', ai: 'AI asistent', prior: 'Prethodno znanje i iskustvo', other: 'Drugo' };

const round = (n, d = 2) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
const sd = (v) => {
  if (v.length < 2) return null;
  const m = mean(v);
  return Math.sqrt(v.reduce((a, b) => a + (b - m) ** 2, 0) / (v.length - 1));
};

function parseParams(req, res) {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return null;
  }
  try {
    resolveResearchScope(req.researcher, researchId);
  } catch (err) {
    if (err instanceof ScopeForbiddenError) {
      res.status(403).json({ error: err.message });
      return null;
    }
    throw err;
  }
  let prConfigId = null;
  if (req.query.prConfigId !== undefined && req.query.prConfigId !== '') {
    prConfigId = Number(req.query.prConfigId);
    if (!Number.isInteger(prConfigId) || prConfigId <= 0) {
      res.status(400).json({ error: 'Invalid PR filter' });
      return null;
    }
  }
  let mode = null;
  if (req.query.mode !== undefined && req.query.mode !== '') {
    mode = String(req.query.mode).toUpperCase();
    if (!MODES[mode]) {
      res.status(400).json({ error: 'Invalid mode filter' });
      return null;
    }
  }
  return { researchId, prConfigId, mode };
}

/** Every post-session response of the research with its PR and mode (excluded participants are left out, as in the analysis export). */
async function loadAll(sql, researchId) {
  const introPr = (await sql`SELECT "Id" FROM "ResearchPrConfig" WHERE "ResearchId" = ${researchId} AND "IsIntro" = TRUE ORDER BY "Id" LIMIT 1`)[0]?.Id ?? null;
  const rows = await sql`
    SELECT psr."ParticipantId", psr."SessionId", psr."Language", psr."Answers", psr."CompletedAt",
           g."Name" AS "GroupName", ps."ReviewMode", ps."PrConfigId"
    FROM "PostSessionResponse" psr
    JOIN "Participant" p ON p."Guid" = psr."ParticipantGuid"
    LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId"
    LEFT JOIN "ParticipantSession" ps ON ps."ParticipantGuid" = psr."ParticipantGuid" AND ps."SessionId" = psr."SessionId"
    WHERE p."ResearchId" = ${researchId} AND p."ExcludedAt" IS NULL
    ORDER BY psr."CompletedAt" DESC
  `;
  const prs = await sql`SELECT "Id","Label","GitHubPrNumber" FROM "ResearchPrConfig" WHERE "ResearchId" = ${researchId}`;
  const prById = new Map(prs.map((r) => [r.Id, r]));
  return rows.map((r) => {
    const mode = r.ReviewMode && MODES[r.ReviewMode] ? r.ReviewMode : FIXED_MODE[r.SessionId] ?? 'INTRO';
    const prId = r.PrConfigId ?? (r.SessionId === 1 ? introPr : null);
    const pr = prId != null ? prById.get(prId) : null;
    return {
      participantId: r.ParticipantId, groupName: r.GroupName ?? null, sessionId: r.SessionId, language: r.Language,
      mode, modeLabelSr: MODES[mode].sr, modeLabelEn: MODES[mode].en,
      prConfigId: pr?.Id ?? null, prNumber: pr?.GitHubPrNumber ?? null, prLabel: pr ? pr.Label || `PR #${pr.GitHubPrNumber}` : null,
      version: Number(r.Answers?.v) === 2 ? 2 : 1,
      answers: r.Answers ?? {}, submittedAt: r.CompletedAt,
    };
  });
}

function applyFilters(all, { prConfigId, mode }) {
  return all.filter((r) => (prConfigId == null || r.prConfigId === prConfigId) && (mode == null || r.mode === mode));
}

/**
 * Count / mean / SD per numeric question, and how often each source was named as the most important one. Version 1 (the Intro and classic
 * researches) and version 2 (the review sessions of a protocol research) ask different questions under the same keys (q2), so they are
 * summarised separately.
 */
function summarizeVersion(rows) {
  const questions = NUMERIC_KEYS.map((key) => {
    const values = rows.map((r) => Number(r.answers[key])).filter((v) => Number.isFinite(v) && v > 0);
    return { key, n: values.length, mean: round(mean(values)), sd: round(sd(values)), min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null };
  }).filter((q) => q.n > 0);
  const main = {};
  for (const r of rows) {
    const code = r.answers.q4_main;
    if (code) main[code] = (main[code] ?? 0) + 1;
  }
  return { n: rows.length, questions, mostImportant: Object.entries(main).map(([code, count]) => ({ code, label: MAIN_LABELS[code] ?? code, count })) };
}

function summarize(rows) {
  return [2, 1].map((version) => ({ version, ...summarizeVersion(rows.filter((r) => r.version === version)) })).filter((x) => x.n > 0);
}

router.get('/:researchId', async (req, res) => {
  const p = parseParams(req, res);
  if (!p) return;
  try {
    const sql = getDb();
    const all = await loadAll(sql, p.researchId);
    const rows = applyFilters(all, p);
    const rows2 = await withCodes(sql, p.researchId, rows.map((r) => ({ ParticipantId: r.participantId })));
    const codeOf = new Map(rows2.map((r) => [r.ParticipantId, r.ParticipantCode ?? null]));
    // The choices of the two filters come from ALL responses, so picking one never hides the other's options.
    const prCounts = new Map();
    for (const r of all) if (r.prConfigId != null) prCounts.set(r.prConfigId, { id: r.prConfigId, label: r.prLabel, prNumber: r.prNumber, count: (prCounts.get(r.prConfigId)?.count ?? 0) + 1 });
    const modeCounts = new Map();
    for (const r of all) modeCounts.set(r.mode, (modeCounts.get(r.mode) ?? 0) + 1);
    res.json({
      total: all.length,
      filteredTotal: rows.length,
      prs: [...prCounts.values()].sort((a, b) => (a.prNumber ?? 0) - (b.prNumber ?? 0)),
      modes: MODE_ORDER.filter((m) => modeCounts.has(m)).map((m) => ({ code: m, labelSr: MODES[m].sr, labelEn: MODES[m].en, count: modeCounts.get(m) })),
      summary: summarize(rows),
      responses: rows.map((r) => ({ ...r, participantCode: codeOf.get(r.participantId) ?? null })),
    });
  } catch (err) {
    console.error('[post-session-results] get error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.get('/:researchId/export', async (req, res) => {
  const p = parseParams(req, res);
  if (!p) return;
  try {
    const sql = getDb();
    const rows = applyFilters(await loadAll(sql, p.researchId), p);
    const hasGroups = rows.some((r) => r.groupName);
    const out = rows.map((r) => {
      const o = { ParticipantId: r.participantId };
      if (hasGroups) o.Group = r.groupName ?? '';
      Object.assign(o, { PR: r.prLabel ?? '', PrNumber: r.prNumber ?? '', Mode: r.modeLabelEn, Session: r.sessionId, Version: r.version, Language: r.language, SubmittedAt: r.submittedAt });
      for (const k of NUMERIC_KEYS) o[k] = r.answers[k] ?? '';
      o.q4_main = r.answers.q4_main ?? '';
      o.q4_main_other = r.answers.q4_main_other ?? '';
      o.q5_comment = r.answers.q5 ?? '';
      return o;
    });
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="post-session-results.csv"');
    res.send(toCsv(await withCodes(sql, p.researchId, out)));
  } catch (err) {
    console.error('[post-session-results] export error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

export default router;
