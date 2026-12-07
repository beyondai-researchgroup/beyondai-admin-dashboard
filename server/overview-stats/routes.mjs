import { Router } from 'express';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { loadWorkEvents } from '../experimental-sessions/members.mjs';
import { questionnaireSubscaleSummary } from '../questionnaire-results/routes.mjs';

// Numbers for the Overview page of a PROTOCOL research (2026-11). Own router and base path, read-only.
// Task work is read from what the participants actually did (loadWorkEvents: Sheets "Start", generic task opened /
// submitted), the funnel from ParticipantProtocolStep, the rest from the result tables. Everything is computed in JS
// from a few small queries; "currently working" is started, not submitted, and not past the timer.
const router = Router();
router.use(requireAuth);

const MAX_QUESTIONNAIRES = 3;

const round = (n, d = 1) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d);
const mean = (v) => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : null);
function median(v) {
  if (!v.length) return null;
  const s = [...v].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/** status counts + duration stats of a list of participants' work events (or null for "has not opened it") */
function summarize(entries) {
  let working = 0;
  let submitted = 0;
  let timedOut = 0;
  const durations = [];
  for (const e of entries) {
    if (!e) continue;
    if (e.status === 'WORKING') working++;
    else if (e.status === 'TIMED_OUT') timedOut++;
    else submitted++;
    if (e.status === 'SUBMITTED' && e.durationMin != null) durations.push(e.durationMin);
  }
  const started = working + submitted + timedOut;
  return {
    total: entries.length, notOpened: entries.length - started, working, submitted, timedOut,
    avgDurationMin: round(mean(durations)), medianDurationMin: round(median(durations)),
    minDurationMin: durations.length ? Math.min(...durations) : null, maxDurationMin: durations.length ? Math.max(...durations) : null,
  };
}

/** Number of filled rows of one sheet entry: Rows is { sheetId: { rowNumber: { column: value } } }. */
function countRows(rows) {
  let n = 0;
  for (const sheet of Object.values(rows ?? {})) if (sheet && typeof sheet === 'object') n += Object.keys(sheet).length;
  return n;
}

router.get('/:researchId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) return void res.status(400).json({ error: 'Invalid research id' });
  try {
    resolveResearchScope(req.researcher, researchId);
  } catch (err) {
    if (err instanceof ScopeForbiddenError) return void res.status(403).json({ error: err.message });
    throw err;
  }
  try {
    const sql = getDb();
    const research = (await sql`SELECT "Id","FlowMode","SheetsTimerMinutes" FROM "Research" WHERE "Id" = ${researchId}`)[0];
    if (!research) return void res.status(404).json({ error: 'Research not found' });
    if (research.FlowMode !== 'PROTOCOL') return void res.status(400).json({ error: 'NOT_PROTOCOL' });

    const steps = await sql`
      SELECT "Id","StepType","TitleSr","TitleEn" FROM "ResearchProtocolStep" WHERE "ResearchId" = ${researchId} ORDER BY "SortOrder","Id"`;
    const people = await sql`
      SELECT p."Guid", p."GroupId", g."Name" AS "GroupName", p."ResearchTaskId", t."Name" AS "TaskName"
      FROM "Participant" p LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId" LEFT JOIN "ResearchTask" t ON t."Id" = p."ResearchTaskId"
      WHERE p."ResearchId" = ${researchId}`;
    const progress = await sql`
      SELECT pp."ParticipantGuid", pp."StepId", pp."Status"
      FROM "ParticipantProtocolStep" pp JOIN "ResearchProtocolStep" st ON st."Id" = pp."StepId" WHERE st."ResearchId" = ${researchId}`;

    // ── participants and funnel ──
    const byGuid = new Map();
    for (const r of progress) {
      const m = byGuid.get(r.ParticipantGuid) ?? new Map();
      m.set(r.StepId, r.Status);
      byGuid.set(r.ParticipantGuid, m);
    }
    const isDone = (s) => s === 'COMPLETED' || s === 'SKIPPED';
    let started = 0;
    let finished = 0;
    for (const p of people) {
      const m = byGuid.get(p.Guid);
      if (m && m.size) started++;
      if (steps.length && m && steps.every((st) => isDone(m.get(st.Id)))) finished++;
    }
    const countBy = (key, nameKey) => {
      const out = new Map();
      for (const p of people) {
        const id = p[key] ?? null;
        const e = out.get(id) ?? { id, name: id == null ? null : p[nameKey], count: 0 };
        e.count++;
        out.set(id, e);
      }
      return [...out.values()];
    };
    const funnel = steps.map((st) => {
      let sent = 0;
      let completed = 0;
      let skipped = 0;
      for (const p of people) {
        const s = byGuid.get(p.Guid)?.get(st.Id);
        if (s === 'SENT' || s === 'COMPLETED') sent++;
        if (s === 'COMPLETED') completed++;
        if (s === 'SKIPPED') skipped++;
      }
      return { stepId: st.Id, stepType: st.StepType, titleSr: st.TitleSr, titleEn: st.TitleEn, sent, completed, skipped };
    });

    // ── task work ──
    let work = null;
    if (steps.some((s) => s.StepType === 'EXPERIMENT')) {
      const events = await loadWorkEvents(sql, researchId);
      const latest = new Map(); // one entry per participant: the task started last
      for (const e of events) {
        const prev = latest.get(e.guid);
        if (!prev || new Date(e.startedAt).getTime() > new Date(prev.startedAt).getTime()) latest.set(e.guid, e);
      }
      const entryOf = (p) => latest.get(p.Guid) ?? null;
      const group = (key, nameKey) => countBy(key, nameKey).map((g) => ({
        id: g.id, name: g.name, ...summarize(people.filter((p) => (p[key] ?? null) === g.id).map(entryOf)),
      }));

      // Sheets: how much was typed in
      const entries = await sql`
        SELECT e."ParticipantGuid", e."WorkbookId", e."Rows", w."Label"
        FROM "SheetEntry" e JOIN "SheetWorkbook" w ON w."Id" = e."WorkbookId" WHERE w."ResearchId" = ${researchId}`;
      let sheets = null;
      if (entries.length) {
        const counts = entries.map((e) => ({ guid: e.ParticipantGuid, label: e.Label, n: countRows(e.Rows) }));
        const filled = counts.filter((c) => c.n > 0);
        const perTemplate = new Map();
        for (const c of filled) perTemplate.set(c.label, [...(perTemplate.get(c.label) ?? []), c.n]);
        sheets = {
          entries: entries.length, withRows: filled.length,
          avgRows: round(mean(filled.map((c) => c.n))), medianRows: round(median(filled.map((c) => c.n))),
          maxRows: filled.length ? Math.max(...filled.map((c) => c.n)) : null,
          byTemplate: [...perTemplate].map(([label, v]) => ({ label, participants: v.length, avgRows: round(mean(v)) })),
        };
      }
      // Programming tasks: what the participants did in the editor (Stats come from the code app)
      let coding = null;
      const codeRows = await sql`
        SELECT e."ParticipantGuid", e."Status", e."Stats", p."GroupId", p."ResearchTaskId"
        FROM "CodeEntry" e JOIN "CodeTemplate" w ON w."Id" = e."TemplateId" JOIN "Participant" p ON p."Guid" = e."ParticipantGuid"
        WHERE w."ResearchId" = ${researchId}`.catch((err) => { if (err?.code === '42P01') return []; throw err; });
      if (codeRows.length) {
        const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        const rowsOf = codeRows.map((e) => {
          const st = e.Stats ?? {};
          return {
            groupId: e.GroupId ?? null, taskId: e.ResearchTaskId ?? null, submitted: e.Status === 'SUBMITTED',
            runs: num(st.runs), compileErrors: num(st.compileErrors), pastes: num(st.pastes), firstOk: num(st.firstOkRunAfterSec),
          };
        });
        const avg = (list, key) => round(mean(list.map((r) => r[key]).filter((v) => v != null)));
        const sum = (list) => ({
          entries: list.length,
          avgRuns: avg(list, 'runs'), avgCompileErrors: avg(list, 'compileErrors'), avgPastes: avg(list, 'pastes'),
          avgFirstOkSec: avg(list.filter((r) => r.submitted), 'firstOk'),
        });
        const by = (key, nameKey) => countBy(key, nameKey).map((g) => ({
          id: g.id, name: g.name, ...sum(rowsOf.filter((r) => (key === 'GroupId' ? r.groupId : r.taskId) === g.id)),
        })).filter((g) => g.entries > 0);
        coding = {
          ...sum(rowsOf),
          submitted: rowsOf.filter((r) => r.submitted).length,
          byGroup: by('GroupId', 'GroupName'),
          byTask: by('ResearchTaskId', 'TaskName'),
        };
      }
      work = {
        ...summarize(people.map(entryOf)),
        timerMinutes: research.SheetsTimerMinutes ?? null,
        byGroup: group('GroupId', 'GroupName'),
        byTask: group('ResearchTaskId', 'TaskName'),
        sheets,
        coding,
      };
    }

    // ── questionnaires and demographics ──
    const qrows = await sql`
      SELECT q."Id", COUNT(r."ParticipantGuid")::int AS "N"
      FROM "Questionnaire" q JOIN "QuestionnaireResponse" r ON r."QuestionnaireId" = q."Id"
      WHERE q."ResearchId" = ${researchId} AND q."Kind" <> 'INTERVIEW' AND r."IsDraft" = FALSE
      GROUP BY q."Id" ORDER BY "N" DESC, q."Id" LIMIT ${MAX_QUESTIONNAIRES}`;
    const questionnaires = [];
    for (const q of qrows) {
      const summary = await questionnaireSubscaleSummary(sql, researchId, q.Id);
      if (summary) questionnaires.push(summary);
    }
    let demographics = null;
    if (steps.some((s) => s.StepType === 'DEMOGRAPHIC')) {
      const d = await sql`
        SELECT COUNT(*)::int AS n FROM "DemographicResponse" dr JOIN "Participant" p ON p."Guid" = dr."ParticipantGuid" WHERE p."ResearchId" = ${researchId}`;
      demographics = { completed: d[0].n };
    }

    res.json({
      participants: { total: people.length, started, finished, byGroup: countBy('GroupId', 'GroupName'), byTask: countBy('ResearchTaskId', 'TaskName') },
      funnel, work, questionnaires, demographics, generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[overview-stats] error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

export default router;
