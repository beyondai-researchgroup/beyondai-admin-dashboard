import { Router } from 'express';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { hasMinRole } from '../roles.mjs';
import { syncSlotMembership } from '../session-slots/membership.mjs';
import { dateOnly } from '../date-only.mjs';
import { advanceParticipant, resendStep, markStep, openStepOnSite, DEFAULT_MIN_GAP_MINUTES, ensurePortalToken, portalUrlFor, resendPortalMail } from '../protocol/engine.mjs';
import { loadLabStep, labSessionStates, labSessionRowsOfResearch, labIntroRow, computeIntroState, computeLabStates, computeLabSubSteps, openLabSession, releaseLabSession, closeLabSession } from '../protocol/lab-sessions.mjs';
import { labCodeReviewUrl, labLinkAvailable } from '../protocol/engine.mjs';
import { loadSessionResults, resultOfSession } from '../protocol/session-results.mjs';
import { reviewAssignmentOf, REVIEW_MODES, MODE_ORDER } from '../protocol/review-assignment.mjs';
import { platformUrl } from '../app-urls.mjs';

// Participant progress through a research's protocol (2026-10) — what the researcher sees and does:
// a matrix of every participant x step, one participant's timeline with the live link of the step
// they are on, and the actions: start the protocol, send a step now, resend its link, mark an
// in-person step done, skip a step. The participant never sees any of this.
//
// Own router and base path (route-collision discipline: the participant routes below have a
// different shape from protocol/routes.mjs's `/:researchId`).
const router = Router();
router.use(requireAuth);

const WRITE_ROLES = ['OWNER', 'COLLABORATOR'];
const MAX_START_ALL = 200;
const FORMS_STEP_TYPES = ['QUESTIONNAIRE', 'CONSENT', 'EXTERNAL_LINK', 'MATERIAL'];
const MODULE_TOKEN_TYPES = { REI40: 'REI40', BIGFIVE: 'BIGFIVE', NASA_TLX: 'NASA_TLX', DEMOGRAPHIC: 'DEMOGRAPHIC' };

const urls = () => ({
  FORMS: platformUrl('FORMS_APP_URL'),
  REI40: platformUrl('REI40_APP_URL'),
  BIGFIVE: platformUrl('BIGFIVE_APP_URL'),
  NASA_TLX: platformUrl('NASA_TLX_APP_URL'),
  DEMOGRAPHIC: platformUrl('DEMOGRAPHIC_APP_URL'),
  GENERIC_TASK: platformUrl('TASK_APP_URL'),
  CODE_REVIEW: platformUrl('CODE_REVIEW_APP_URL'),
  SHEETS: platformUrl('SHEETS_APP_URL'),
  get CODING() { return platformUrl('CODE_APP_URL'); },
  BOOKING: platformUrl('BOOKING_APP_URL'),
});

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

function writeGuard(req, res, researchId) {
  if (hasMinRole(req.researcher, researchId, WRITE_ROLES)) return true;
  res.status(403).json({ error: 'INSUFFICIENT_ROLE' });
  return false;
}

/** Validates the research id, scope and PROTOCOL mode. Returns the research row or null (response sent). */
async function protocolResearch(req, res, write) {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return null;
  }
  if (!scopeGuard(req, res, researchId)) return null;
  if (write && !writeGuard(req, res, researchId)) return null;
  const rows = await getDb()`SELECT "Id","FlowMode","UsesEeg" FROM "Research" WHERE "Id" = ${researchId} LIMIT 1`;
  if (!rows.length) {
    res.status(404).json({ error: 'Research not found' });
    return null;
  }
  if (rows[0].FlowMode !== 'PROTOCOL') {
    res.status(400).json({ error: 'NOT_PROTOCOL' });
    return null;
  }
  return rows[0];
}

async function findParticipant(sql, researchId, participantId) {
  const rows = await sql`
    SELECT p."Guid", p."ParticipantId", p."ParticipantCode", p."Email", p."Language", p."GroupId", g."Name" AS "GroupName",
           p."ResearchTaskId", t."Name" AS "TaskName",
           p."CodeReviewPrConfigId", pc."Label" AS "PrLabel", p."ExcludedAt", p."ExclusionReason", p."ResearchId"
    FROM "Participant" p LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId"
    LEFT JOIN "ResearchTask" t ON t."Id" = p."ResearchTaskId"
    LEFT JOIN "ResearchPrConfig" pc ON pc."Id" = p."CodeReviewPrConfigId"
    WHERE p."ResearchId" = ${researchId} AND p."ParticipantId" = ${participantId} LIMIT 1
  `;
  return rows[0] ?? null;
}

/**
 * What each participant is doing in their Sheets task: the link exists (NOT_OPENED), they pressed Start (STARTED), they have rows in the table
 * (WORKING), they handed in (SUBMITTED) or the time ran out (TIMED_OUT). Keyed by participant guid.
 */
async function sheetActivityByGuid(sql, researchId) {
  const rows = await sql`
    SELECT l."ParticipantGuid", MAX(l."RulesAcknowledgedAt") AS "StartedAt",
           COALESCE(bool_or(e."Status" = 'SUBMITTED'), FALSE) AS "Submitted",
           COALESCE(bool_or(e."IsTimedOut"), FALSE) AS "TimedOut",
           COALESCE(bool_or(e."Id" IS NOT NULL AND e."Rows"::text NOT IN ('{}', 'null')), FALSE) AS "HasRows",
           MAX(e."UpdatedAt") AS "UpdatedAt"
    FROM "SheetAccessLink" l
    JOIN "SheetWorkbook" w ON w."Id" = l."WorkbookId"
    LEFT JOIN "SheetEntry" e ON e."WorkbookId" = l."WorkbookId" AND e."ParticipantGuid" = l."ParticipantGuid"
    WHERE w."ResearchId" = ${researchId}
    GROUP BY l."ParticipantGuid"
  `;
  const map = new Map();
  for (const r of rows) {
    const activity = r.Submitted ? (r.TimedOut ? 'TIMED_OUT' : 'SUBMITTED') : r.HasRows ? 'WORKING' : r.StartedAt ? 'STARTED' : 'NOT_OPENED';
    map.set(r.ParticipantGuid, { activity, activityAt: r.UpdatedAt ?? r.StartedAt ?? null, startedAt: r.StartedAt ?? null });
  }
  return map;
}

/**
 * The same for a Generic Task: the link was opened in the task app (STARTED is shown as WORKING: the participant is on the task),
 * the files were handed in (SUBMITTED) or the time ran out (TIMED_OUT). Keyed by participant guid. A participant with no row of
 * either kind has not opened the task yet.
 */
async function genericTaskActivityByGuid(sql, researchId) {
  const rows = await sql`
    SELECT p."Guid" AS "ParticipantGuid", st."StartedAt", sub."SubmittedAt", sub."IsTimedOut", (sub."ParticipantGuid" IS NOT NULL) AS "Submitted"
    FROM "Participant" p
    LEFT JOIN "GenericTaskStart" st ON st."ParticipantGuid" = p."Guid"
    LEFT JOIN "GenericTaskSubmission" sub ON sub."ParticipantGuid" = p."Guid"
    WHERE p."ResearchId" = ${researchId}
  `;
  const map = new Map();
  for (const r of rows) {
    const activity = r.Submitted ? (r.IsTimedOut ? 'TIMED_OUT' : 'SUBMITTED') : r.StartedAt ? 'WORKING' : 'NOT_OPENED';
    map.set(r.ParticipantGuid, { activity, activityAt: r.SubmittedAt ?? r.StartedAt ?? null, startedAt: r.StartedAt ?? null });
  }
  return map;
}
/** The same for a programming task: the link exists (NOT_OPENED), the participant pressed Start (WORKING), handed in or ran out of time. */
async function codeActivityByGuid(sql, researchId) {
  const rows = await sql`
    SELECT l."ParticipantGuid", l."StartedAt", e."SubmittedAt", e."UpdatedAt", COALESCE(e."IsTimedOut", FALSE) AS "TimedOut", (e."Status" = 'SUBMITTED') AS "Submitted"
    FROM "CodeAccessLink" l
    JOIN "CodeTemplate" t ON t."Id" = l."TemplateId"
    LEFT JOIN "CodeEntry" e ON e."ParticipantGuid" = l."ParticipantGuid"
    WHERE t."ResearchId" = ${researchId}
  `;
  const map = new Map();
  for (const r of rows) {
    const activity = r.Submitted ? (r.TimedOut ? 'TIMED_OUT' : 'SUBMITTED') : r.StartedAt ? 'WORKING' : 'NOT_OPENED';
    map.set(r.ParticipantGuid, { activity, activityAt: r.SubmittedAt ?? r.UpdatedAt ?? r.StartedAt ?? null, startedAt: r.StartedAt ?? null });
  }
  return map;
}
/**
 * Who holds a place in which booking step, and when: keyed `${stepId}:${participantGuid}`. activityAt is the start of the booked slot
 * (a real moment, not a date string), so the page can show "Termin: 3. 12. u 10:00" in the participant's language.
 */
async function bookingActivityByKey(sql, researchId) {
  const rows = await sql`
    SELECT r."StepId", r."ParticipantGuid", (s."SlotDate" + s."StartTime") AT TIME ZONE 'Europe/Belgrade' AS "StartsAt"
    FROM "BookingReservation" r JOIN "BookingSlot" s ON s."Id" = r."SlotId"
    WHERE s."ResearchId" = ${researchId} AND r."CancelledAt" IS NULL
  `;
  return new Map(rows.map((r) => [`${r.StepId}:${r.ParticipantGuid}`, { activity: 'BOOKED', activityAt: r.StartsAt, startedAt: null }]));
}
/**
 * Where each interview stands: keyed `${stepId}:${participantGuid}`. A saved but unfinished transcript is a draft (INTERVIEW_DRAFT),
 * a finished one is INTERVIEWED; activityAt is the time of the last save.
 */
async function interviewActivityByKey(sql, researchId) {
  const rows = await sql`
    SELECT r."StepId", r."ParticipantGuid", r."IsDraft", r."SubmittedAt"
    FROM "QuestionnaireResponse" r JOIN "ResearchProtocolStep" s ON s."Id" = r."StepId"
    WHERE s."ResearchId" = ${researchId} AND s."Config" @> '{"interview": true}'::jsonb
  `;
  return new Map(rows.map((r) => [`${r.StepId}:${r.ParticipantGuid}`, { activity: r.IsDraft ? 'INTERVIEW_DRAFT' : 'INTERVIEWED', activityAt: r.SubmittedAt, startedAt: null }]));
}
const isBookingStep = (s) => s.StepType === 'SLOT_BOOKING';
const isInterviewStep = (s) => s.StepType === 'QUESTIONNAIRE' && s.Config?.interview === true;
const isCodingStep = (s) => s.StepType === 'EXPERIMENT' && s.Config?.taskKind === 'CODING';
const isSheetsStep = (s) => s.StepType === 'EXPERIMENT' && s.Config?.taskKind === 'SHEETS';
const isGenericTaskStep = (s) => s.StepType === 'EXPERIMENT' && s.Config?.taskKind === 'GENERIC_TASK';
/** Steps whose work state (and start time) the platform can follow. */
const tracksActivity = (s) => isSheetsStep(s) || isGenericTaskStep(s) || isCodingStep(s) || isBookingStep(s) || isInterviewStep(s);
/** The activity maps of a research, one per kind of task its protocol has. */
async function activityMaps(sql, researchId, steps) {
  return {
    sheets: steps.some(isSheetsStep) ? await sheetActivityByGuid(sql, researchId) : new Map(),
    generic: steps.some(isGenericTaskStep) ? await genericTaskActivityByGuid(sql, researchId) : new Map(),
    coding: steps.some(isCodingStep) ? await codeActivityByGuid(sql, researchId) : new Map(),
    booking: steps.some(isBookingStep) ? await bookingActivityByKey(sql, researchId) : new Map(),
    interview: steps.some(isInterviewStep) ? await interviewActivityByKey(sql, researchId) : new Map(),
  };
}
const activityOf = (maps, step, guid) => (isSheetsStep(step) ? maps.sheets.get(guid) : isGenericTaskStep(step) ? maps.generic.get(guid) : isCodingStep(step) ? maps.coding.get(guid) : isBookingStep(step) ? maps.booking.get(`${step.Id}:${guid}`) : isInterviewStep(step) ? maps.interview.get(`${step.Id}:${guid}`) : null) ?? null;

const mapEngine = (r) => ({
  ok: r.ok, reason: r.reason ?? null, sentStepIds: r.sent ?? [], currentStepId: r.current ?? null, finished: !!r.finished,
});

// Matrix: every participant of the research x every step.
router.get('/:researchId/participants', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, false);
    if (!research) return;
    const sql = getDb();
    await syncSlotMembership(sql, research.Id);
    const steps = await sql`
      SELECT "Id","StepType","TitleSr","TitleEn","Delivery","Config" FROM "ResearchProtocolStep" WHERE "ResearchId" = ${research.Id} ORDER BY "SortOrder","Id"
    `;
    const activitySteps = steps.filter(tracksActivity);
    const maps = await activityMaps(sql, research.Id, steps);
    const participants = await sql`
      SELECT p."Guid", p."ParticipantId", p."ParticipantCode", p."Email", p."Language", p."GroupId", g."Name" AS "GroupName",
             p."ResearchTaskId", t."Name" AS "TaskName", p."GroupAssignedBy", p."TaskAssignedBy",
             p."CodeReviewPrConfigId", pc."Label" AS "PrLabel", p."ExcludedAt", p."ExclusionReason",
             (SELECT COUNT(*)::int FROM "EmailOutbox" o WHERE o."ParticipantGuid" = p."Guid" AND o."Status" IN ('PENDING','SENDING')) AS "MailPending",
             (SELECT COUNT(*)::int FROM "EmailOutbox" o WHERE o."ParticipantGuid" = p."Guid" AND o."Status" = 'FAILED') AS "MailFailed",
             (SELECT TO_CHAR(es."SessionDate", 'YYYY-MM-DD') || ' ' || TO_CHAR(sl."StartTime", 'HH24:MI')
              FROM "SessionSlotAttendee" at JOIN "SessionSlot" sl ON sl."Id" = at."SlotId"
              JOIN "ExperimentalSession" es ON es."Id" = sl."ExperimentalSessionId"
              WHERE at."ParticipantGuid" = p."Guid" AND es."SessionDate" >= CURRENT_DATE
              ORDER BY es."SessionDate", sl."StartTime" LIMIT 1) AS "NextSlot"
      FROM "Participant" p LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId"
      LEFT JOIN "ResearchTask" t ON t."Id" = p."ResearchTaskId"
      LEFT JOIN "ResearchPrConfig" pc ON pc."Id" = p."CodeReviewPrConfigId"
      WHERE p."ResearchId" = ${research.Id}
      ORDER BY p."ParticipantId" LIMIT 2000
    `;
    const prTasks = await sql`
      SELECT "Id","Label" FROM "ResearchPrConfig" WHERE "ResearchId" = ${research.Id} AND "IsIntro" = FALSE ORDER BY "Label"
    `;
    const groups = await sql`
      SELECT "Id","Name","Weight","IsControl" FROM "ResearchGroup" WHERE "ResearchId" = ${research.Id} ORDER BY "SortOrder","Id"
    `;
    const tasks = await sql`
      SELECT "Id","Name","Weight" FROM "ResearchTask" WHERE "ResearchId" = ${research.Id} ORDER BY "SortOrder","Id"
    `;
    const rows = await sql`
      SELECT pp."ParticipantGuid", pp."StepId", pp."Status", pp."ScheduledFor", pp."SentAt", pp."CompletedAt"
      FROM "ParticipantProtocolStep" pp JOIN "Participant" p ON p."Guid" = pp."ParticipantGuid"
      WHERE p."ResearchId" = ${research.Id}
    `;
    const byGuid = new Map();
    for (const r of rows) {
      const m = byGuid.get(r.ParticipantGuid) ?? {};
      m[r.StepId] = { status: r.Status, scheduledFor: r.ScheduledFor, sentAt: r.SentAt, completedAt: r.CompletedAt };
      byGuid.set(r.ParticipantGuid, m);
    }
    // Laboratory design: the state of each participant's two review sessions (locked / ready / baseline / in progress / finished).
    const labStep = await loadLabStep(sql, research.Id);
    const labByGuid = new Map();
    const introByGuid = new Map();
    if (labStep) {
      const labRows = new Map();
      for (const r of await labSessionRowsOfResearch(sql, research.Id)) {
        const list = labRows.get(r.ParticipantGuid) ?? [];
        list.push(r);
        labRows.set(r.ParticipantGuid, list);
      }
      // The introduction rows (labIntro) so that session 1 shows as waiting until the introduction is finished.
      if (labStep.Config?.labIntro === true) {
        for (const r of await sql`SELECT "ParticipantGuid","SessionId","IsFinished","FinishedAt","OpenedAt","SignalCheckDoneAt" FROM "ParticipantSession" WHERE "ResearchId" = ${research.Id} AND "SequenceOrder" = 0 AND "ReviewMode" IS NULL`) introByGuid.set(r.ParticipantGuid, r);
      }
      for (const [guid, list] of labRows) labByGuid.set(guid, computeLabStates(list, labStep, new Date(), introByGuid.get(guid) ?? null, research.UsesEeg === true));
    }
    // The results of the sessions (decision, NASA-TLX, EEG check ...), shown right next to each session without opening the participant.
    const sessionResults = labStep ? await loadSessionResults(sql, research.Id, { light: true }) : new Map();
    // What every participant is assigned (PR and mode of each review session), from the group right after the import and from the real sessions later.
    const reviewStep = steps.find((s) => s.StepType === 'EXPERIMENT' && s.Config?.taskKind === 'CODE_REVIEW') ?? null;
    const reviewByGuid = new Map();
    const reviewPrs = new Map();
    if (reviewStep) {
      const prLabel = new Map((await sql`SELECT "Id","Label" FROM "ResearchPrConfig" WHERE "ResearchId" = ${research.Id}`).map((r) => [r.Id, r.Label]));
      const sessionRows = new Map();
      for (const r of await sql`SELECT "ParticipantGuid","SessionId","SequenceOrder","PrConfigId","ReviewMode","IsFinished" FROM "ParticipantSession" WHERE "ResearchId" = ${research.Id}`) {
        const list = sessionRows.get(r.ParticipantGuid) ?? [];
        list.push(r);
        sessionRows.set(r.ParticipantGuid, list);
      }
      for (const p of participants) {
        const labState = new Map((labByGuid.get(p.Guid) ?? []).map((x) => [x.sessionId, x.state]));
        const a = reviewAssignmentOf({ step: reviewStep, participant: { GroupId: p.GroupId, CodeReviewPrConfigId: p.CodeReviewPrConfigId }, existing: sessionRows.get(p.Guid) ?? [], prLabel, labState });
        reviewByGuid.set(p.Guid, a);
        for (const x of a.sessions ?? []) if (x.prConfigId != null) reviewPrs.set(x.prConfigId, { id: x.prConfigId, label: x.prLabel });
      }
    }
    res.json({
      reviewDesign: !!reviewStep,
      reviewPrs: [...reviewPrs.values()].sort((a, b) => String(a.label).localeCompare(String(b.label), undefined, { numeric: true })),
      reviewModes: MODE_ORDER.map((m) => ({ code: m, labelSr: REVIEW_MODES[m].sr, labelEn: REVIEW_MODES[m].en })),
      labDesign: !!labStep,
      groups: groups.map((g) => ({ id: g.Id, name: g.Name, weight: g.Weight, isControl: g.IsControl })),
      tasks: tasks.map((t) => ({ id: t.Id, name: t.Name, weight: t.Weight })),
      prTasks: prTasks.map((t) => ({ id: t.Id, label: t.Label })),
      steps: steps.map((s) => ({ id: s.Id, stepType: s.StepType, titleSr: s.TitleSr, titleEn: s.TitleEn, delivery: s.Delivery, afterReviewSession: s.Config?.afterReviewSession ?? null, interview: s.Config?.interview === true })),
      participants: participants.map((p) => {
        const statuses = byGuid.get(p.Guid) ?? {};
        for (const s of activitySteps) {
          const act = activityOf(maps, s, p.Guid);
          const cell = statuses[s.Id];
          if (act && cell && (cell.status === 'SENT' || cell.status === 'COMPLETED')) { cell.activity = act.activity; cell.activityAt = act.activityAt; cell.startedAt = act.startedAt; }
        }
        const started = Object.keys(statuses).length > 0;
        const finished = started && steps.length > 0 && steps.every((s) => ['COMPLETED', 'SKIPPED'].includes(statuses[s.Id]?.status));
        return {
          participantId: p.ParticipantId, hasEmail: !!p.Email, language: p.Language, started, finished, statuses,
          participantCode: p.ParticipantCode ?? null,
          groupId: p.GroupId ?? null, groupName: p.GroupName ?? null, groupAssignedBy: p.GroupAssignedBy ?? null,
          taskId: p.ResearchTaskId ?? null, taskName: p.TaskName ?? null, taskAssignedBy: p.TaskAssignedBy ?? null,
          mailPending: p.MailPending, mailFailed: p.MailFailed, nextSlot: p.NextSlot ?? null,
          prConfigId: p.CodeReviewPrConfigId ?? null, prLabel: p.PrLabel ?? null,
          excluded: p.ExcludedAt != null, exclusionReason: p.ExclusionReason ?? null,
          ...(reviewStep ? { review: reviewByGuid.get(p.Guid) ?? { sessions: null, reason: 'NO_MODE' } } : {}),
          ...(labStep ? { lab: (labByGuid.get(p.Guid) ?? []).map((s) => ({ sessionId: s.sessionId, name: s.name, order: s.order, state: s.state, unlockAt: s.unlockAt, prLabel: s.prLabel, result: resultOfSession(sessionResults, p.Guid, s) })), labIntro: computeIntroState(introByGuid.get(p.Guid) ?? null, labStep, research.UsesEeg === true) } : {}),
        };
      }),
    });
  } catch (err) {
    console.error('[protocol-progress] matrix error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// One participant's timeline, with the live link of the step they are on.
router.get('/:researchId/participants/:participantId', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, false);
    if (!research) return;
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const steps = await sql`
      SELECT "Id","StepType","TitleSr","TitleEn","Delivery","DelayDays","Config" FROM "ResearchProtocolStep"
      WHERE "ResearchId" = ${research.Id} ORDER BY "SortOrder","Id"
    `;
    const rows = await sql`
      SELECT "StepId","Status","ScheduledFor","SentAt","CompletedAt","CompletedBy" FROM "ParticipantProtocolStep" WHERE "ParticipantGuid" = ${p.Guid}
    `;
    const stepLinks = await sql`SELECT "StepId","Token","ExpiresAt" FROM "ProtocolStepLink" WHERE "ParticipantGuid" = ${p.Guid}`;
    const moduleLinks = await sql`
      SELECT "SurveyType","Token","ExpiresAt" FROM "SurveyAccessToken"
      WHERE "ParticipantGuid" = ${p.Guid} AND "SurveyType" IN ('REI40','BIGFIVE','NASA_TLX','DEMOGRAPHIC','GENERIC_TASK','CODE_REVIEW')
    `;
    const sheetLink = (await sql`
      SELECT l."Token", l."ExpiresAt" FROM "SheetAccessLink" l JOIN "SheetWorkbook" w ON w."Id" = l."WorkbookId"
      WHERE l."ParticipantGuid" = ${p.Guid} AND w."ResearchId" = ${research.Id} ORDER BY l."CreatedAt" DESC LIMIT 1
    `)[0] ?? null;
    const codeLink = (await sql`
      SELECT l."Token", l."ExpiresAt" FROM "CodeAccessLink" l JOIN "CodeTemplate" t ON t."Id" = l."TemplateId"
      WHERE l."ParticipantGuid" = ${p.Guid} AND t."ResearchId" = ${research.Id} LIMIT 1
    `)[0] ?? null;
    const progress = new Map(rows.map((r) => [r.StepId, r]));
    const maps = await activityMaps(sql, research.Id, steps);
    const stepLinkById = new Map(stepLinks.map((l) => [l.StepId, l]));
    const moduleLinkByType = new Map(moduleLinks.map((l) => [l.SurveyType, l]));
    const u = urls();
    const linkFor = (s) => {
      // An interview is filled in by the researcher: there is nothing to open for the participant.
      if (isInterviewStep(s)) return { linkUrl: null, linkExpired: false };
      let link = null;
      let base = null;
      const kind = s.StepType === 'EXPERIMENT' ? s.Config?.taskKind : null;
      if (FORMS_STEP_TYPES.includes(s.StepType) || kind === 'GOOGLE_FORM') { link = stepLinkById.get(s.Id); base = u.FORMS; }
      else if (s.StepType === 'SLOT_BOOKING') { link = stepLinkById.get(s.Id); base = u.BOOKING; }
      else if (kind === 'SHEETS') { link = sheetLink; base = u.SHEETS; }
      else if (kind === 'CODING') { link = codeLink; base = u.CODING; }
      else if (kind === 'GENERIC_TASK') { link = moduleLinkByType.get('GENERIC_TASK'); base = u.GENERIC_TASK; }
      else if (kind === 'CODE_REVIEW') {
        // Lab design: nobody is sent a link, the researcher opens each session with its own button.
        if (s.Config?.labMode === true) return { linkUrl: null, linkExpired: false };
        const l = moduleLinkByType.get('CODE_REVIEW');
        if (!l) return { linkUrl: null, linkExpired: false };
        return { linkUrl: `${u.CODE_REVIEW.replace(/\/$/, '')}/?link=${l.Token}`, linkExpired: new Date(l.ExpiresAt) < new Date() };
      }
      else if (MODULE_TOKEN_TYPES[s.StepType]) { link = moduleLinkByType.get(MODULE_TOKEN_TYPES[s.StepType]); base = u[MODULE_TOKEN_TYPES[s.StepType]]; }
      if (!link) return { linkUrl: null, linkExpired: false };
      return { linkUrl: `${base}/link/${link.Token}`, linkExpired: new Date(link.ExpiresAt) < new Date() };
    };
    const reviewSessions = await sql`
      SELECT ps."SessionId", s."Name", ps."IsFinished", ps."FinishedAt"
      FROM "ParticipantSession" ps JOIN "Sessions" s ON s."Id" = ps."SessionId"
      WHERE ps."ParticipantGuid" = ${p.Guid} ORDER BY COALESCE(ps."SequenceOrder", ps."SessionId")
    `;
    const labStep = await loadLabStep(sql, research.Id);
    const labStates = labStep ? await labSessionStates(sql, p.Guid, labStep) : [];
    const sessionResults = labStep ? await loadSessionResults(sql, research.Id, { guid: p.Guid }) : new Map();
    const introState = labStep ? computeIntroState(await labIntroRow(sql, p.Guid, labStep), labStep, research.UsesEeg === true) : null;
    // What each lab session is made of besides the baseline: the decision, NASA-TLX and the short post-session questionnaire.
    const decisionAt = new Map((await sql`SELECT "SessionId","DecidedAt" FROM "ReviewDecision" WHERE "ParticipantGuid" = ${p.Guid}`).map((x) => [x.SessionId, x.DecidedAt]));
    const postAt = new Map((await sql`SELECT "SessionId","CompletedAt" FROM "PostSessionResponse" WHERE "ParticipantGuid" = ${p.Guid}`).map((x) => [x.SessionId, x.CompletedAt]));
    const tlxAt = new Map((await sql`SELECT "SessionId","CompletedAt" FROM "TlxResult" WHERE "ParticipantGuid" = ${p.Guid}`).map((x) => [x.SessionId, x.CompletedAt]));
    const decisionIds = { has: (id) => decisionAt.has(id) };
    const postIds = { has: (id) => postAt.has(id) };
    const tlxLabels = { has: (id) => tlxAt.has(id) };
    const TLX_LABEL = { 1: 'Uvodna sesija', 2: 'Sesija 1', 3: 'Sesija 2', 4: 'Hibridna sesija' };
    const baselineByGuidSession = new Map();
    if (labStep) {
      const phases = await sql`
        SELECT "SessionId","Phase","StartedAt","EndedAt","TypedChars" FROM "SessionBaselinePhase"
        WHERE "ParticipantGuid" = ${p.Guid} ORDER BY "SessionId","StartedAt"
      `;
      for (const ph of phases) {
        const list = baselineByGuidSession.get(ph.SessionId) ?? [];
        list.push({ phase: ph.Phase, startedAt: ph.StartedAt, endedAt: ph.EndedAt, typedChars: ph.TypedChars });
        baselineByGuidSession.set(ph.SessionId, list);
      }
    }
    const slots = await sql`
      SELECT sl."Id", es."SessionDate", TO_CHAR(sl."StartTime", 'HH24:MI') AS "StartHm", sl."DurationMinutes", sl."Kind",
             sl."MeetingUrl", sl."Location", sl."ProtocolStepId", sl."GoogleCalendarEventUrl"
      FROM "SessionSlotAttendee" a JOIN "SessionSlot" sl ON sl."Id" = a."SlotId"
      JOIN "ExperimentalSession" es ON es."Id" = sl."ExperimentalSessionId"
      WHERE a."ParticipantGuid" = ${p.Guid} ORDER BY es."SessionDate", sl."StartTime"
    `;
    // The participant's own page of steps (opt-in per research): whether it is on, and its address once it exists.
    const portalOn = (await sql`SELECT "UseProgressPortal" FROM "Research" WHERE "Id" = ${research.Id}`)[0]?.UseProgressPortal === true;
    const portalToken = portalOn ? (await sql`SELECT "Token" FROM "ParticipantPortalLink" WHERE "ParticipantGuid" = ${p.Guid}`)[0]?.Token ?? null : null;
    // The detailed course of the laboratory step (shown inside its one timeline item).
    let labSubSteps = [];
    let labScheduledFor = null;
    if (labStep) {
      const introRow = (await sql`
        SELECT "SessionId","OpenedAt","IsFinished","FinishedAt","SignalCheckDoneAt" FROM "ParticipantSession" WHERE "ParticipantGuid" = ${p.Guid} AND "SequenceOrder" = 0 LIMIT 1
      `)[0] ?? null;
      const stepById = new Map(steps.map((s) => [s.Id, s]));
      const doneOf = (s) => ['COMPLETED', 'SKIPPED'].includes(progress.get(s.Id)?.Status ?? '');
      const atOf = (s) => progress.get(s.Id)?.CompletedAt ?? null;
      const after1 = steps.find((s) => s.Config?.afterReviewSession === 1 && !isInterviewStep(s));
      const after1Act = after1 ? activityOf(maps, after1, p.Guid) : null;
      // Before the sessions exist (the step has not been reached yet) the two planned sessions are shown as waiting.
      const plannedSessions = [1, 2].map((order) => ({ sessionId: null, order, state: 'WAITING_PREVIOUS', openedAt: null, baselineDoneAt: null, reviewReleasedAt: null, unlockAt: null }));
      // The next booked session while its time is still ahead and no session is open right now (then the item is "scheduled", not "in progress").
      const nowMs = Date.now();
      const upcoming = steps.filter(isBookingStep)
        .map((s) => activityOf(maps, s, p.Guid)?.activityAt).filter(Boolean)
        .map((d) => new Date(d)).filter((d) => d.getTime() > nowMs).sort((a, b) => a - b)[0] ?? null;
      const sessionOpen = labStates.some((s) => s.openedAt && s.state !== 'FINISHED') || (introRow?.OpenedAt && !introRow.IsFinished);
      labScheduledFor = upcoming && !sessionOpen ? upcoming.toISOString() : null;
      labSubSteps = computeLabSubSteps({
        labStep, usesEeg: research.UsesEeg === true,
        sessions: (labStates.length ? labStates : plannedSessions).map((s) => ({ ...s, decidedAt: decisionAt.get(s.sessionId) ?? null, tlxAt: tlxAt.get(TLX_LABEL[s.sessionId]) ?? null, postAt: postAt.get(s.sessionId) ?? null, baselinePhases: baselineByGuidSession.get(s.sessionId) ?? [] })),
        intro: introRow ? { sessionId: introRow.SessionId, isFinished: introRow.IsFinished === true, openedAt: introRow.OpenedAt, signalCheckDoneAt: introRow.SignalCheckDoneAt ?? null, decidedAt: decisionAt.get(1) ?? null, tlxAt: tlxAt.get(TLX_LABEL[1]) ?? null } : null,
        bookingAfter1: after1 ? { stepId: after1.Id, done: doneOf(after1), at: atOf(after1), slotAt: after1Act?.activityAt ?? null } : null,
        interviews: steps.filter((s) => isInterviewStep(s) && s.Config?.afterReviewSession != null).map((s) => ({
          stepId: s.Id, after: s.Config.afterReviewSession, done: doneOf(s), at: atOf(s), draft: activityOf(maps, s, p.Guid)?.activity === 'INTERVIEW_DRAFT',
        })),
        closing: steps.filter((s) => s.Config?.afterReviewSession === 2 && !isInterviewStep(s)).map((s) => ({ stepId: s.Id, done: doneOf(s), at: atOf(s), onSite: stepById.get(s.Id)?.Config?.onSite === true })),
      });
    }
    res.json({
      slots: slots.map((x) => ({
        id: x.Id, date: dateOnly(x.SessionDate), time: x.StartHm, durationMinutes: x.DurationMinutes, kind: x.Kind,
        meetingUrl: x.MeetingUrl, location: x.Location, stepId: x.ProtocolStepId ?? null, calendarUrl: x.GoogleCalendarEventUrl ?? null,
      })),
      reviewSessions: reviewSessions.map((r) => ({ sessionId: r.SessionId, name: r.Name, finished: r.IsFinished, finishedAt: r.FinishedAt })),
      // Laboratory design: the two review sessions with their state and what the researcher may do with them.
      lab: labStep ? {
        minGapMinutes: labStep.Config?.minGapMinutes ?? DEFAULT_MIN_GAP_MINUTES,
        baseline: labStep.Config?.baseline !== false,
        subSteps: labSubSteps,
        scheduledFor: labScheduledFor,
        // The one address of the participant for the whole day: the researcher opens each part and the participant's page follows by itself.
        link: labStates.length || introState ? await labCodeReviewUrl(sql, p) : null,
        // true on the hosted admin: the link to the session is only shown by the admin that runs on the laboratory laptop
        linkLocalOnly: (labStates.length || introState) ? !labLinkAvailable() : false,
        intro: introState,
        sessions: labStates.map((s) => ({ ...s, result: resultOfSession(sessionResults, p.Guid, s), unlockAt: s.unlockAt, baselinePhases: baselineByGuidSession.get(s.sessionId) ?? [], decisionDone: decisionIds.has(s.sessionId), tlxDone: tlxLabels.has(TLX_LABEL[s.sessionId]), postSessionDone: postIds.has(s.sessionId) })),
      } : null,
      excluded: p.ExcludedAt != null,
      exclusionReason: p.ExclusionReason ?? null,
      portal: portalOn ? { url: portalToken ? portalUrlFor(portalToken) : null } : null,
      participantId: p.ParticipantId,
      email: p.Email,
      language: p.Language,
      groupId: p.GroupId ?? null,
      groupName: p.GroupName ?? null,
      participantCode: p.ParticipantCode ?? null,
      prConfigId: p.CodeReviewPrConfigId ?? null,
      prLabel: p.PrLabel ?? null,
      started: progress.size > 0,
      steps: steps.map((s) => {
        const r = progress.get(s.Id);
        const status = r?.Status ?? 'NOT_REACHED';
        const act = (status === 'SENT' || status === 'COMPLETED') ? activityOf(maps, s, p.Guid) : null;
        return {
          activity: act?.activity ?? null, activityAt: act?.activityAt ?? null, startedAt: act?.startedAt ?? null,
          id: s.Id, stepType: s.StepType, titleSr: s.TitleSr, titleEn: s.TitleEn, delivery: s.Delivery, delayDays: s.DelayDays,
          onSite: s.StepType === 'QUESTIONNAIRE' && s.Config?.onSite === true,
          interview: isInterviewStep(s),
          labMode: s.StepType === 'EXPERIMENT' && s.Config?.labMode === true,
          afterReviewSession: s.Config?.afterReviewSession ?? null,
          optional: s.Config?.optional === true,
          status, scheduledFor: r?.ScheduledFor ?? null, sentAt: r?.SentAt ?? null,
          completedAt: r?.CompletedAt ?? null, completedBy: r?.CompletedBy ?? null,
          // The live link is only useful while the step is waiting for the participant.
          ...(status === 'SENT' || status === 'SCHEDULED' ? linkFor(s) : { linkUrl: null, linkExpired: false }),
        };
      }),
    });
  } catch (err) {
    console.error('[protocol-progress] timeline error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Which pull request a participant reviews in the Code Review step. Locked once that step has been delivered to them.
router.put('/:researchId/participants/:participantId/pr-task', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const { prConfigId } = req.body ?? {};
    if (prConfigId != null && !Number.isInteger(Number(prConfigId))) {
      res.status(400).json({ error: 'Invalid prConfigId' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const target = prConfigId == null ? null : Number(prConfigId);
    if (target != null) {
      const own = await sql`SELECT 1 FROM "ResearchPrConfig" WHERE "Id" = ${target} AND "ResearchId" = ${research.Id} AND "IsIntro" = FALSE LIMIT 1`;
      if (!own.length) {
        res.status(400).json({ error: 'Unknown PR task for this research' });
        return;
      }
    }
    const delivered = await sql`
      SELECT 1 FROM "ParticipantProtocolStep" pp JOIN "ResearchProtocolStep" s ON s."Id" = pp."StepId"
      WHERE pp."ParticipantGuid" = ${p.Guid} AND s."Config"->>'taskKind' = 'CODE_REVIEW' AND pp."Status" <> 'PENDING' LIMIT 1
    `;
    if (delivered.length && p.CodeReviewPrConfigId !== target) {
      res.status(409).json({ error: 'PR_LOCKED' });
      return;
    }
    await sql`UPDATE "Participant" SET "CodeReviewPrConfigId" = ${target} WHERE "Guid" = ${p.Guid}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('[protocol-progress] pr-task error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Start the protocol for one participant (sends / schedules the first step).
router.post('/:researchId/participants/:participantId/start', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    res.json(mapEngine(await advanceParticipant(sql, p.Guid, { start: true })));
  } catch (err) {
    console.error('[protocol-progress] start error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Start the protocol for every participant that has not been started yet (a bounded batch).
router.post('/:researchId/start-all', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const sql = getDb();
    const pending = await sql`
      SELECT p."Guid", p."ParticipantId" FROM "Participant" p
      WHERE p."ResearchId" = ${research.Id} AND p."ExcludedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "ParticipantProtocolStep" pp WHERE pp."ParticipantGuid" = p."Guid")
      ORDER BY p."ParticipantId" LIMIT ${MAX_START_ALL}
    `;
    const results = [];
    for (const p of pending) {
      const r = await advanceParticipant(sql, p.Guid, { start: true });
      results.push({ participantId: p.ParticipantId, ok: r.ok, reason: r.reason ?? null });
    }
    res.json({
      started: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok),
      limited: pending.length === MAX_START_ALL,
    });
  } catch (err) {
    console.error('[protocol-progress] start-all error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Send a step now (ignoring its delivery setting), or resend the link if it was already sent.
router.post('/:researchId/participants/:participantId/steps/:stepId/send', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const stepId = Number(req.params.stepId);
    if (!Number.isInteger(stepId) || stepId <= 0) {
      res.status(400).json({ error: 'Invalid step id' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const status = (await sql`SELECT "Status" FROM "ParticipantProtocolStep" WHERE "ParticipantGuid" = ${p.Guid} AND "StepId" = ${stepId} LIMIT 1`)[0]?.Status;
    if (status === 'SENT') {
      const r = await resendStep(sql, p.Guid, stepId);
      res.json({ ok: r.ok, reason: r.reason ?? null, sentStepIds: r.ok ? [stepId] : [], currentStepId: stepId, finished: false });
      return;
    }
    res.json(mapEngine(await advanceParticipant(sql, p.Guid, { start: true, forceStepId: stepId })));
  } catch (err) {
    console.error('[protocol-progress] send error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Send one step (typically the experimental session with the participant's table) to everybody who is ready for it:
// the participants whose earlier steps are all done (so nobody gets the table before the consent) and who have not
// been sent it yet. body.participantIds narrows it down; body.force also sends to those whose earlier steps are not
// finished. Goes through the same engine call as the single send, so statuses stay correct. A bounded batch.
router.post('/:researchId/steps/:stepId/send-all', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const stepId = Number(req.params.stepId);
    if (!Number.isInteger(stepId) || stepId <= 0) {
      res.status(400).json({ error: 'Invalid step id' });
      return;
    }
    const sql = getDb();
    const steps = await sql`SELECT "Id" FROM "ResearchProtocolStep" WHERE "ResearchId" = ${research.Id} ORDER BY "SortOrder","Id"`;
    const at = steps.findIndex((s) => s.Id === stepId);
    if (at < 0) {
      res.status(404).json({ error: 'Step not found' });
      return;
    }
    const earlier = steps.slice(0, at).map((s) => s.Id);
    const ids = Array.isArray(req.body?.participantIds) ? new Set(req.body.participantIds.map(String)) : null;
    const force = req.body?.force === true;
    const people = await sql`
      SELECT p."Guid", p."ParticipantId" FROM "Participant" p
      WHERE p."ResearchId" = ${research.Id}
        AND EXISTS (SELECT 1 FROM "ParticipantProtocolStep" pp WHERE pp."ParticipantGuid" = p."Guid")
      ORDER BY p."ParticipantId"
    `;
    const rows = await sql`
      SELECT pp."ParticipantGuid", pp."StepId", pp."Status" FROM "ParticipantProtocolStep" pp
      JOIN "Participant" p ON p."Guid" = pp."ParticipantGuid" WHERE p."ResearchId" = ${research.Id}
    `;
    const statusBy = new Map(rows.map((r) => [`${r.ParticipantGuid}:${r.StepId}`, r.Status]));
    const result = { sent: 0, failed: [], skippedNotReady: 0, skippedAlready: 0, limited: false };
    let handled = 0;
    for (const p of people) {
      if (ids && !ids.has(p.ParticipantId)) continue;
      const own = statusBy.get(`${p.Guid}:${stepId}`);
      if (own === 'SENT' || own === 'COMPLETED' || own === 'SKIPPED') { result.skippedAlready++; continue; }
      const ready = earlier.every((id) => ['COMPLETED', 'SKIPPED'].includes(statusBy.get(`${p.Guid}:${id}`)));
      if (!ready && !force) { result.skippedNotReady++; continue; }
      if (handled >= MAX_START_ALL) { result.limited = true; break; }
      handled++;
      const r = await advanceParticipant(sql, p.Guid, { start: true, forceStepId: stepId });
      if (r.ok && (r.sent ?? []).includes(stepId)) result.sent++;
      else result.failed.push({ participantId: p.ParticipantId, reason: r.reason ?? 'NOT_SENT' });
    }
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[protocol-progress] send-all error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Laboratory design: the researcher opens one of the participant's two review sessions (the participant is in the lab). Answers with the
// laptop-local Code Review link to open. 409 TOO_SOON (with unlockAt) before the minimum gap has passed, 409 WAITING_PREVIOUS while the
// session before it is not finished.
router.post('/:researchId/participants/:participantId/review-sessions/:sessionId/open', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const step = await loadLabStep(sql, research.Id);
    if (!step) {
      res.status(400).json({ error: 'NOT_LAB_DESIGN' });
      return;
    }
    if (p.ExcludedAt) {
      res.status(409).json({ error: 'PARTICIPANT_EXCLUDED' });
      return;
    }
    const r = await openLabSession(sql, { participant: p, step, sessionId, researcherId: req.researcher.id });
    if (!r.ok) {
      res.status(r.reason === 'SESSION_NOT_FOUND' ? 404 : 409).json({ error: r.reason, unlockAt: r.unlockAt ?? null, missing: r.missing ?? null });
      return;
    }
    res.json({ ok: true, labUrl: r.labUrl });
  } catch (err) {
    console.error('[protocol-progress] open session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Laboratory design: after the baseline the participant waits; the researcher lets them start the review. 409 BASELINE_NOT_DONE while the
// baseline is still running, 409 NOT_OPENED when the session was never opened.
router.post('/:researchId/participants/:participantId/review-sessions/:sessionId/release', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const step = await loadLabStep(sql, research.Id);
    if (!step) {
      res.status(400).json({ error: 'NOT_LAB_DESIGN' });
      return;
    }
    const r = await releaseLabSession(sql, { participant: p, step, sessionId, researcherId: req.researcher.id });
    if (!r.ok) {
      res.status(r.reason === 'SESSION_NOT_FOUND' ? 404 : 409).json({ error: r.reason });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[protocol-progress] release session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// A questionnaire step with "open on site": the researcher opens it for a participant who is present (nothing is e-mailed). Answers with the
// link to open in a new tab. Only the step the participant is currently on, and only after every earlier step is done.
router.post('/:researchId/participants/:participantId/steps/:stepId/open-on-site', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const stepId = Number(req.params.stepId);
    if (!Number.isInteger(stepId) || stepId <= 0) {
      res.status(400).json({ error: 'Invalid step id' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const r = await openStepOnSite(sql, p.Guid, stepId);
    if (!r.ok) {
      res.status(r.reason === 'UNKNOWN_STEP' ? 404 : 409).json({ error: r.reason });
      return;
    }
    res.json({ ok: true, url: r.url });
  } catch (err) {
    console.error('[protocol-progress] open-on-site error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Take an opened session back (opened by mistake). Refused once the baseline recording has started.
router.delete('/:researchId/participants/:participantId/review-sessions/:sessionId/open', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId) || sessionId <= 0) {
      res.status(400).json({ error: 'Invalid session id' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const r = await closeLabSession(sql, { participant: p, sessionId, step: await loadLabStep(sql, research.Id) });
    if (!r.ok) {
      res.status(409).json({ error: r.reason });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[protocol-progress] close session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Exclude a participant from the study (poor EEG, technical failure, withdrawal) or take the exclusion back. An excluded participant is
// not counted when groups are filled, cannot have a session opened and is left out of the analysis export.
// The participant's progress page (opt-in per research): its address to copy, and "send the message again" (body { send: true }).
router.post('/:researchId/participants/:participantId/portal', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const sql = getDb();
    const on = (await sql`SELECT "UseProgressPortal" FROM "Research" WHERE "Id" = ${research.Id}`)[0]?.UseProgressPortal === true;
    if (!on) {
      res.status(400).json({ error: 'PORTAL_OFF' });
      return;
    }
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    const url = portalUrlFor(await ensurePortalToken(sql, p.Guid));
    if (req.body?.send === true) {
      const r = await resendPortalMail(sql, p.Guid);
      res.status(r.ok ? 200 : 409).json({ ok: r.ok, reason: r.reason ?? null, url });
      return;
    }
    res.json({ ok: true, url });
  } catch (err) {
    console.error('[protocol-progress] portal error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/:researchId/participants/:participantId/exclusion', async (req, res) => {
  try {
    const research = await protocolResearch(req, res, true);
    if (!research) return;
    const { excluded, reason } = req.body ?? {};
    if (typeof excluded !== 'boolean') {
      res.status(400).json({ error: 'excluded must be true or false' });
      return;
    }
    const why = typeof reason === 'string' ? reason.trim() : '';
    if (why.length > 300) {
      res.status(400).json({ error: 'reason is up to 300 characters' });
      return;
    }
    const sql = getDb();
    const p = await findParticipant(sql, research.Id, String(req.params.participantId));
    if (!p) {
      res.status(404).json({ error: 'Participant not found' });
      return;
    }
    if (excluded) {
      await sql`UPDATE "Participant" SET "ExcludedAt" = COALESCE("ExcludedAt", NOW()), "ExclusionReason" = ${why || null} WHERE "Guid" = ${p.Guid}`;
    } else {
      await sql`UPDATE "Participant" SET "ExcludedAt" = NULL, "ExclusionReason" = NULL WHERE "Guid" = ${p.Guid}`;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[protocol-progress] exclusion error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Mark a step done by hand (e.g. the in-person step) / skip it.
for (const [action, status] of [['complete', 'COMPLETED'], ['skip', 'SKIPPED']]) {
  router.post(`/:researchId/participants/:participantId/steps/:stepId/${action}`, async (req, res) => {
    try {
      const research = await protocolResearch(req, res, true);
      if (!research) return;
      const stepId = Number(req.params.stepId);
      if (!Number.isInteger(stepId) || stepId <= 0) {
        res.status(400).json({ error: 'Invalid step id' });
        return;
      }
      const sql = getDb();
      const p = await findParticipant(sql, research.Id, String(req.params.participantId));
      if (!p) {
        res.status(404).json({ error: 'Participant not found' });
        return;
      }
      // The step must belong to this research.
      const own = await sql`SELECT 1 FROM "ResearchProtocolStep" WHERE "Id" = ${stepId} AND "ResearchId" = ${research.Id} LIMIT 1`;
      if (!own.length) {
        res.status(404).json({ error: 'Step not found' });
        return;
      }
      res.json(mapEngine(await markStep(sql, p.Guid, stepId, status, req.researcher.id)));
    } catch (err) {
      console.error(`[protocol-progress] ${action} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });
}

// ---- Interview: the researcher types the participant's answers in during a conversation ---------------------------------------
// The step is a QUESTIONNAIRE step whose questionnaire has Kind = INTERVIEW (Config.interview). The answers are stored like any
// questionnaire response, keyed by the item's stable ItemKey; IsDraft stays TRUE until the researcher finishes the interview.
const MAX_INTERVIEW_ANSWER = 20000;
const MAX_INTERVIEW_OTHER = 500;

/**
 * One typed-in answer, checked against its question: { skip } for nothing entered, { stored } in the same shape a filled-in
 * questionnaire has ({ value } or { value, otherText }), or { error }. In the request an answer is the value itself (text, scale number,
 * option key); an "other" option comes as { value, otherText }.
 */
function interviewAnswer(item, raw) {
  if (raw === null || raw === '') return { skip: true };
  if (item.ItemType === 'LIKERT') {
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > item.ScalePoints) return { error: 'INVALID_ANSWER' };
    return { stored: { value: raw } };
  }
  if (item.ItemType === 'SINGLE_CHOICE') {
    const key = typeof raw === 'object' ? raw?.value : raw;
    const option = (item.Options ?? []).find((o) => o.key === key);
    if (!option) return { error: 'INVALID_ANSWER' };
    const other = typeof raw === 'object' && typeof raw.otherText === 'string' ? raw.otherText.trim() : '';
    if (other.length > MAX_INTERVIEW_OTHER) return { error: 'ANSWER_TOO_LONG' };
    return { stored: option.isOther && other ? { value: key, otherText: other } : { value: key } };
  }
  if (typeof raw !== 'string') return { error: 'INVALID_ANSWER' };
  if (raw.length > MAX_INTERVIEW_ANSWER) return { error: 'ANSWER_TOO_LONG' };
  // Whitespace-only is the same as no answer; the text itself is kept exactly as typed (line breaks matter in a transcript).
  return raw.trim() ? { stored: { value: raw } } : { skip: true };
}

/** Loads the interview step, its questions and the participant; sends the error answer and returns null when something is off. */
async function loadInterview(req, res, write) {
  const research = await protocolResearch(req, res, write);
  if (!research) return null;
  const stepId = Number(req.params.stepId);
  if (!Number.isInteger(stepId) || stepId <= 0) {
    res.status(400).json({ error: 'Invalid step id' });
    return null;
  }
  const sql = getDb();
  const p = await findParticipant(sql, research.Id, String(req.params.participantId));
  if (!p) {
    res.status(404).json({ error: 'Participant not found' });
    return null;
  }
  const step = (await sql`
    SELECT "Id","TitleSr","TitleEn","QuestionnaireId","Config" FROM "ResearchProtocolStep"
    WHERE "Id" = ${stepId} AND "ResearchId" = ${research.Id} LIMIT 1`)[0];
  if (!step) {
    res.status(404).json({ error: 'Step not found' });
    return null;
  }
  if (step.Config?.interview !== true || step.QuestionnaireId == null) {
    res.status(400).json({ error: 'NOT_INTERVIEW_STEP' });
    return null;
  }
  const questionnaire = (await sql`SELECT "Id","TitleSr","TitleEn" FROM "Questionnaire" WHERE "Id" = ${step.QuestionnaireId} LIMIT 1`)[0];
  const items = await sql`
    SELECT "ItemKey","ItemType","PromptSr","PromptEn","ScalePoints","ScaleLabels","Options" FROM "QuestionnaireItem"
    WHERE "QuestionnaireId" = ${step.QuestionnaireId} ORDER BY "SortOrder"`;
  return { sql, research, participant: p, step, questionnaire, items };
}

router.get('/:researchId/participants/:participantId/steps/:stepId/interview', async (req, res) => {
  try {
    const ctx = await loadInterview(req, res, false);
    if (!ctx) return;
    const { sql, participant: p, step } = ctx;
    const response = (await sql`
      SELECT "Answers","IsDraft","SubmittedAt" FROM "QuestionnaireResponse" WHERE "ParticipantGuid" = ${p.Guid} AND "StepId" = ${step.Id} LIMIT 1`)[0];
    const progress = (await sql`SELECT "Status" FROM "ParticipantProtocolStep" WHERE "ParticipantGuid" = ${p.Guid} AND "StepId" = ${step.Id} LIMIT 1`)[0];
    const answers = {};
    for (const [key, a] of Object.entries(response?.Answers ?? {})) {
      if (a?.value === undefined || a.value === null) continue;
      answers[key] = a.otherText ? { value: a.value, otherText: a.otherText } : a.value;
    }
    res.json({
      stepId: step.Id, stepTitleSr: step.TitleSr, stepTitleEn: step.TitleEn,
      titleSr: ctx.questionnaire.TitleSr, titleEn: ctx.questionnaire.TitleEn,
      items: ctx.items.map((i) => ({
        itemKey: i.ItemKey, itemType: i.ItemType, promptSr: i.PromptSr, promptEn: i.PromptEn,
        scalePoints: i.ScalePoints ?? null, scaleLabels: i.ScaleLabels ?? null, options: i.Options ?? [],
      })),
      answers,
      exists: !!response,
      isDraft: response ? response.IsDraft === true : null,
      savedAt: response?.SubmittedAt ?? null,
      status: progress?.Status ?? 'NOT_REACHED',
    });
  } catch (err) {
    console.error('[protocol-progress] interview get error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/:researchId/participants/:participantId/steps/:stepId/interview', async (req, res) => {
  try {
    const ctx = await loadInterview(req, res, true);
    if (!ctx) return;
    const { sql, participant: p, step } = ctx;
    if (p.ExcludedAt) {
      res.status(409).json({ error: 'EXCLUDED' });
      return;
    }
    const started = await sql`SELECT 1 FROM "ParticipantProtocolStep" WHERE "ParticipantGuid" = ${p.Guid} LIMIT 1`;
    if (!started.length) {
      res.status(409).json({ error: 'NOT_STARTED' });
      return;
    }
    const raw = req.body?.answers;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      res.status(400).json({ error: 'answers must be an object' });
      return;
    }
    const questions = new Map(ctx.items.filter((i) => i.ItemType !== 'HEADING').map((i) => [i.ItemKey, i]));
    const answers = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!questions.has(key)) {
        res.status(400).json({ error: 'UNKNOWN_ITEM', itemKey: key });
        return;
      }
      const checked = interviewAnswer(questions.get(key), value);
      if (checked.error) {
        res.status(400).json({ error: checked.error, itemKey: key });
        return;
      }
      if (checked.stored) answers[key] = checked.stored;
    }
    const complete = req.body?.complete === true;
    const language = p.Language === 'en' ? 'en' : 'sr';
    // Once an interview is finished it stays finished (editing the transcript afterwards does not turn it back into a draft).
    await sql`
      INSERT INTO "QuestionnaireResponse" ("ParticipantGuid","StepId","QuestionnaireId","Language","Answers","IsDraft","SubmittedAt")
      VALUES (${p.Guid}, ${step.Id}, ${step.QuestionnaireId}, ${language}, ${JSON.stringify(answers)}::jsonb, ${!complete}, NOW())
      ON CONFLICT ("ParticipantGuid","StepId") DO UPDATE
        SET "Answers" = EXCLUDED."Answers", "IsDraft" = "QuestionnaireResponse"."IsDraft" AND EXCLUDED."IsDraft", "SubmittedAt" = NOW()
    `;
    let engine = null;
    if (complete) {
      const status = (await sql`SELECT "Status" FROM "ParticipantProtocolStep" WHERE "ParticipantGuid" = ${p.Guid} AND "StepId" = ${step.Id} LIMIT 1`)[0]?.Status;
      if (status !== 'COMPLETED') engine = mapEngine(await markStep(sql, p.Guid, step.Id, 'COMPLETED', req.researcher.id));
    }
    res.json({ ok: true, complete, engine });
  } catch (err) {
    console.error('[protocol-progress] interview save error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
