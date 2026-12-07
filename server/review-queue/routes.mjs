import { Router } from 'express';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { toCsv } from '../results/csv.mjs';

// Reference-review queue (2026-12): one person (the owner of the reviewed repository) reviews several PRs one after another, each started by
// themselves. The time from the moment a PR is shown to the decision is the measurement this research exists for (it validates the length
// of the review timer of the main study), so it gets its own small read-only API: one row per participant and PR, plus a summary of the times.
//
// Own router and base path (route-collision discipline). Read-only; any member of the research may read it.
const router = Router();
router.use(requireAuth);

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

const round1 = (v) => (v == null ? null : Math.round(v * 100) / 100); // minutes with two decimals

/** Quantile by linear interpolation (the usual definition), for a sorted array. */
function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Median, mean, 90th percentile, shortest and longest of a list of minutes (null when there are none). */
export function summarize(minutes) {
  const sorted = [...minutes].sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, median: null, mean: null, p90: null, min: null, max: null };
  const mean = sorted.reduce((a, b) => a + b, 0) / sorted.length;
  return {
    n: sorted.length,
    median: round1(quantile(sorted, 0.5)),
    mean: round1(mean),
    p90: round1(quantile(sorted, 0.9)),
    min: round1(sorted[0]),
    max: round1(sorted[sorted.length - 1]),
  };
}

/** One row per participant and queue PR, with the time to the decision (minutes). */
export async function buildQueueRows(sql, researchId) {
  const rows = await sql`
    SELECT p."ParticipantId", p."ParticipantCode", ps."SessionId", ps."SequenceOrder", ps."ReviewMode", ps."PrConfigId", c."Label" AS "PrLabel",
           ps."ReviewFirstStartedAt", ps."ReviewStartedAt", ps."ReviewAttempts", ps."IsFinished",
           d."Decision", d."Comment", d."DecidedAt",
           CASE WHEN d."DecidedAt" IS NOT NULL AND ps."ReviewStartedAt" IS NOT NULL AND d."DecidedAt" >= ps."ReviewStartedAt"
                THEN EXTRACT(EPOCH FROM (d."DecidedAt" - ps."ReviewStartedAt")) / 60 END AS "Minutes",
           CASE WHEN d."DecidedAt" IS NOT NULL AND ps."ReviewFirstStartedAt" IS NOT NULL AND d."DecidedAt" >= ps."ReviewFirstStartedAt"
                THEN EXTRACT(EPOCH FROM (d."DecidedAt" - ps."ReviewFirstStartedAt")) / 60 END AS "MinutesSinceFirst"
    FROM "ParticipantSession" ps
    JOIN "Participant" p ON p."Guid" = ps."ParticipantGuid"
    LEFT JOIN "ResearchPrConfig" c ON c."Id" = ps."PrConfigId"
    LEFT JOIN "ReviewDecision" d ON d."ParticipantGuid" = ps."ParticipantGuid" AND d."SessionId" = ps."SessionId"
    WHERE ps."ResearchId" = ${researchId} AND ps."ReviewMode" IS NOT NULL AND p."ExcludedAt" IS NULL
    ORDER BY p."ParticipantId", ps."SequenceOrder", ps."SessionId"
  `;
  return rows.map((r) => ({
    participantId: r.ParticipantId,
    participantCode: r.ParticipantCode ?? null,
    position: r.SequenceOrder,
    pr: r.PrLabel ?? null,
    mode: r.ReviewMode,
    finished: r.IsFinished === true,
    attempts: r.ReviewAttempts,
    // More than one attempt: the review was interrupted (the page was closed) and started again, so the time may include a break.
    interrupted: r.ReviewAttempts > 1,
    firstOpenedAt: r.ReviewFirstStartedAt ?? null,
    openedAt: r.ReviewStartedAt ?? null,
    decidedAt: r.DecidedAt ?? null,
    minutes: r.Minutes == null ? null : round1(Number(r.Minutes)),
    minutesSinceFirstOpen: r.MinutesSinceFirst == null ? null : round1(Number(r.MinutesSinceFirst)),
    decision: r.Decision ?? null,
    comment: r.Comment ?? null,
  }));
}

/** The summary of the measured times: all PRs, and by mode. Interrupted PRs are counted separately so a break cannot hide in the numbers. */
export function buildSummary(rows) {
  const measured = rows.filter((r) => r.finished && r.minutes != null);
  const clean = measured.filter((r) => !r.interrupted);
  const modes = [...new Set(rows.map((r) => r.mode))];
  return {
    pairs: rows.length,
    finished: rows.filter((r) => r.finished).length,
    overall: summarize(measured.map((r) => r.minutes)),
    withoutInterrupted: summarize(clean.map((r) => r.minutes)),
    interrupted: measured.length - clean.length,
    byMode: Object.fromEntries(modes.map((m) => [m, summarize(measured.filter((r) => r.mode === m).map((r) => r.minutes))])),
  };
}

async function loadQueue(req, res) {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return null;
  }
  if (!scopeGuard(req, res, researchId)) return null;
  const sql = getDb();
  const research = (await sql`SELECT "FlowMode" FROM "Research" WHERE "Id" = ${researchId} LIMIT 1`)[0];
  if (!research) {
    res.status(404).json({ error: 'Research not found' });
    return null;
  }
  if (research.FlowMode !== 'PROTOCOL') {
    res.status(400).json({ error: 'NOT_PROTOCOL' });
    return null;
  }
  return buildQueueRows(sql, researchId);
}

// GET /api/admin/review-queue/:researchId  ->  { rows, summary }
router.get('/:researchId', async (req, res) => {
  try {
    const rows = await loadQueue(req, res);
    if (!rows) return;
    res.json({ rows, summary: buildSummary(rows) });
  } catch (err) {
    console.error('[review-queue] error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// GET /api/admin/review-queue/:researchId/export  ->  CSV, one row per participant and PR.
router.get('/:researchId/export', async (req, res) => {
  try {
    const rows = await loadQueue(req, res);
    if (!rows) return;
    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="review-times-${date}.csv"`);
    // A BOM so Excel reads the UTF-8 right.
    res.send('﻿' + toCsv(rows));
  } catch (err) {
    console.error('[review-queue] export error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

export default router;
