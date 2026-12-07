import crypto from 'node:crypto';
import { enqueueMail, kickOutbox } from '../email/outbox.mjs';
import { buildProtocolStepEmail } from '../email/protocolStepEmail.mjs';
import { resolveBranding } from '../email/branding.mjs';
import { resolveSheetWorkbook, upsertSheetLink, loadSheetsWindow, sheetLinkExpiry } from '../sheets/resolve.mjs';
import { resolveCodeTemplate, upsertCodeLink } from '../code/resolve.mjs';
import { hasPool, pickCombo } from './sequence-pool.mjs';

// Research-protocol engine (2026-10). Decides, for ONE participant of a PROTOCOL research, which step
// is next and delivers it: it detects completed steps, then (for the first step that is not done)
// sends the link by email right away, schedules it for later, or waits for the researcher —
// depending on the step's delivery setting. It is idempotent: calling it again never sends a step
// twice, so every trigger (a finished module reporting in, the daily cron, the researcher's button)
// can call it freely.
//
// The participant never sees the protocol: they only get the email for their next step. Status lives
// in ParticipantProtocolStep; a row only exists once a step has been engaged (a PENDING row for the
// current step when it is waiting on the researcher), so untouched later steps stay editable.

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // matches every other participant link
const DAY_MS = 24 * 60 * 60 * 1000;

const urls = () => ({
  FORMS: process.env.FORMS_APP_URL || 'http://localhost:4306',
  REI40: process.env.REI40_APP_URL || 'http://localhost:4300',
  BIGFIVE: process.env.BIGFIVE_APP_URL || 'http://localhost:4301',
  NASA_TLX: process.env.NASA_TLX_APP_URL || 'http://localhost:4201',
  DEMOGRAPHIC: process.env.DEMOGRAPHIC_APP_URL || 'http://localhost:4305',
  GENERIC_TASK: process.env.TASK_APP_URL || 'http://localhost:4304',
  CODE_REVIEW: process.env.CODE_REVIEW_APP_URL || 'http://localhost:4202',
  // The laboratory laptop's own Code Review app (the sessions run there, next to the EEG device).
  CODE_REVIEW_LAB: process.env.LAB_CODE_REVIEW_URL || process.env.CODE_REVIEW_APP_URL || 'http://localhost:4202',
  SHEETS: process.env.SHEETS_APP_URL || 'http://localhost:4307',
  CODING: process.env.CODE_APP_URL || 'http://localhost:4308',
  BOOKING: process.env.BOOKING_APP_URL || 'http://localhost:4309',
});

const generateToken = () => crypto.randomBytes(24).toString('base64url');

// The personal Code Review link is a participant's way back into the study for every session of the step (an Intro, then
// the main review), so — like the classic study's CODE_REVIEW link — it effectively never expires.
const CODE_REVIEW_TTL_MS = 100 * 365 * DAY_MS;
// Sessions table ids: 1 Intro, 2 AI, 3 Report, 4 Hybrid (the Code Review app derives the review mode from the session).
const REVIEW_SESSION_BY_MODE = { AI: 2, REPORT: 3, HYBRID: 4 };
/** Reference-review queue: slot i of the queue is the Sessions row 11 + i (migration 064). */
export const QUEUE_SESSION_BASE = 11;
/** A Code Review step with a review queue: one person reviews several PRs one after another, each started by themselves. */
export const hasQueue = (cfg) => Array.isArray(cfg?.reviewQueue) && cfg.reviewQueue.length > 0;
export const isReviewQueue = (step) => step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'CODE_REVIEW' && hasQueue(step.Config);
/** A Code Review step configured with one two-session sequence per group (the lab design). */
export const hasSequences = (cfg) => Array.isArray(cfg?.sequenceByGroup) && cfg.sequenceByGroup.length > 0;
/** The lab design: sessions are opened by the researcher in the laboratory and nothing is e-mailed to the participant. */
export const isLabCodeReview = (step) => step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'CODE_REVIEW' && step.Config?.labMode === true;
/** Default minimum time between the end of the first session and the opening of the second. */
export const DEFAULT_MIN_GAP_MINUTES = 120;

const MODE_BY_SESSION = Object.fromEntries(Object.entries(REVIEW_SESSION_BY_MODE).map(([mode, id]) => [id, mode]));

/**
 * The sessions a Code Review step creates for one participant: the review mode comes from their group's override, else the
 * step's default; an optional Intro (practice) session comes first. null when no mode can be resolved.
 */
export function reviewPlan(step, participant) {
  const cfg = step.Config ?? {};
  // Review queue: every PR of the queue is a session of its own (slots 11, 12, ...), in the order the researcher set, each with its own mode.
  // The queue is the same for every participant (no group, no Intro, no gates).
  if (hasQueue(cfg)) {
    return {
      mode: cfg.reviewQueue[0].mode, queue: true,
      sessions: cfg.reviewQueue.map((q, i) => ({ sessionId: QUEUE_SESSION_BASE + i, seq: i + 1, prConfigId: q.prConfigId, mode: q.mode })),
    };
  }
  // Two sessions drawn from every combination of PRs and modes (sequence-pool.mjs): what was drawn is in the participant's session rows
  // (participant.ReviewRows); null until the draw.
  if (hasPool(cfg)) {
    const rows = participant.ReviewRows ?? [];
    if (rows.length < 2) return null;
    const sessions = rows.map((r) => ({ sessionId: r.SessionId, seq: r.SequenceOrder, prConfigId: r.PrConfigId }));
    if (cfg.labIntro === true) sessions.unshift({ sessionId: 1, seq: 0, prConfigId: null });
    return { mode: MODE_BY_SESSION[rows[0].SessionId], sequence: true, sessions };
  }
  // Two-session design (within-subjects): the participant's group IS their sequence, each sequence names the mode and the PR of
  // both sessions. No Intro session (the introduction is a video + PDF step). null when the group has no sequence.
  if (hasSequences(cfg)) {
    const seq = cfg.sequenceByGroup.find((s) => s.groupId === participant.GroupId);
    if (!seq) return null;
    const sessions = seq.sessions.map((s, i) => ({ sessionId: REVIEW_SESSION_BY_MODE[s.mode], seq: i + 1, prConfigId: s.prConfigId }));
    // Config.labIntro: a short tutorial review (session 1, SequenceOrder 0) opens together with the first session and comes before its
    // instrument setup. It has no setup, no release and no recording, and is not one of the two compared sessions (seq > 0).
    if (cfg.labIntro === true) sessions.unshift({ sessionId: 1, seq: 0, prConfigId: null });
    return { mode: seq.sessions[0].mode, sequence: true, sessions };
  }
  const mode = (cfg.modeByGroup ?? []).find((m) => m.groupId === participant.GroupId)?.mode ?? cfg.defaultMode;
  if (!REVIEW_SESSION_BY_MODE[mode]) return null;
  const sessions = [];
  if (cfg.includeIntro) sessions.push({ sessionId: 1, seq: 1 });
  sessions.push({ sessionId: REVIEW_SESSION_BY_MODE[mode], seq: cfg.includeIntro ? 2 : 1 });
  return { mode, sessions };
}

/** Steps whose page the platform renders itself (forms app) get a ProtocolStepLink... */
const FORMS_STEP_TYPES = ['QUESTIONNAIRE', 'CONSENT', 'EXTERNAL_LINK', 'MATERIAL'];

/**
 * An interview step: a questionnaire the researcher fills in during a conversation (Config.interview, set by the protocol save from the
 * questionnaire's kind). The participant never receives or sees it: no mail, no link, nothing on the progress page.
 */
export const isInterview = (step) => step.StepType === 'QUESTIONNAIRE' && step.Config?.interview === true;
/** A step the researcher carries out and completes by hand: the in-person step and the interview. */
const isHandDriven = (step) => step.StepType === 'MANUAL' || isInterview(step);
/** ...the existing module apps keep using their own SurveyAccessToken type. */
const MODULE_TOKEN_TYPES = { REI40: 'REI40', BIGFIVE: 'BIGFIVE', NASA_TLX: 'NASA_TLX', DEMOGRAPHIC: 'DEMOGRAPHIC' };
/** Steps that may share one e-mail with the step after them (Config.bundleWithNext). */
const BUNDLE_STEP_TYPES = ['DEMOGRAPHIC', 'REI40', 'BIGFIVE', 'NASA_TLX', 'MATERIAL'];

function resolveLang(participant, research) {
  if (participant.Language === 'sr' || participant.Language === 'en') return participant.Language;
  if (research.ConsentLanguageSr && !research.ConsentLanguageEn) return 'sr';
  if (research.ConsentLanguageEn && !research.ConsentLanguageSr) return 'en';
  return 'sr';
}

async function loadContext(sql, participantGuid) {
  const prow = await sql`
    SELECT p."Guid", p."ParticipantId", p."Email", p."Language", p."ConsentGivenAt", p."ResearchId", p."GroupId", p."ResearchTaskId", p."GenericTaskId", p."CodeReviewPrConfigId", p."ExcludedAt"
    FROM "Participant" p WHERE p."Guid" = ${participantGuid} LIMIT 1
  `;
  if (!prow.length) return null;
  const participant = prow[0];
  const rrow = await sql`
    SELECT "Id","FlowMode","Name","StudyDisplayName","EmailSenderName","ShowBeyondAiBranding","ConsentLanguageSr","ConsentLanguageEn","GoogleFormsUrl","UseProgressPortal"
    FROM "Research" WHERE "Id" = ${participant.ResearchId} LIMIT 1
  `;
  const research = rrow[0];
  if (!research || research.FlowMode !== 'PROTOCOL') return null;
  const steps = await sql`
    SELECT "Id","StepType","TitleSr","TitleEn","QuestionnaireId","Config","Delivery","DelayDays","EmailMessageSr","EmailMessageEn"
    FROM "ResearchProtocolStep" WHERE "ResearchId" = ${research.Id} ORDER BY "SortOrder","Id"
  `;
  const rows = await sql`
    SELECT "StepId","Status","ScheduledFor","SentAt","CompletedAt","CompletedBy"
    FROM "ParticipantProtocolStep" WHERE "ParticipantGuid" = ${participantGuid}
  `;
  participant.ReviewRows = await labRows(sql, participantGuid);
  return { participant, research, steps, progress: new Map(rows.map((r) => [r.StepId, r])) };
}

/** Has the participant actually completed this step's module / form? (the source of truth is the result) */
async function isDone(sql, step, participant) {
  const guid = participant.Guid;
  switch (step.StepType) {
    case 'CONSENT': return participant.ConsentGivenAt != null;
    case 'DEMOGRAPHIC': return (await sql`SELECT 1 FROM "DemographicResponse" WHERE "ParticipantGuid" = ${guid} LIMIT 1`).length > 0;
    case 'REI40': return (await sql`SELECT 1 FROM "Rei40Result" WHERE "ParticipantGuid" = ${guid} LIMIT 1`).length > 0;
    case 'BIGFIVE': return (await sql`SELECT 1 FROM "BigFiveResult" WHERE "ParticipantGuid" = ${guid} LIMIT 1`).length > 0;
    // The standalone administration is stored under 'Samostalna sesija'; the TLX results of the Code Review sessions ('Sesija 1',
    // 'Sesija 2', ...) belong to those sessions and must not complete this step.
    case 'NASA_TLX': return (await sql`SELECT 1 FROM "TlxResult" WHERE "ParticipantGuid" = ${guid} AND "SessionId" = 'Samostalna sesija' LIMIT 1`).length > 0;
    case 'QUESTIONNAIRE':
      // A draft (an interview the researcher has not finished yet) does not count.
      return (await sql`SELECT 1 FROM "QuestionnaireResponse" WHERE "ParticipantGuid" = ${guid} AND "StepId" = ${step.Id} AND "IsDraft" = FALSE LIMIT 1`).length > 0;
    case 'SLOT_BOOKING':
      // Done as soon as the participant holds a (not cancelled) place in one of the step's slots.
      return (await sql`SELECT 1 FROM "BookingReservation" WHERE "ParticipantGuid" = ${guid} AND "StepId" = ${step.Id} AND "CancelledAt" IS NULL LIMIT 1`).length > 0;
    case 'EXPERIMENT': {
      const kind = step.Config?.taskKind;
      if (kind === 'GENERIC_TASK') {
        return (await sql`SELECT 1 FROM "GenericTaskSubmission" WHERE "ParticipantGuid" = ${guid} LIMIT 1`).length > 0;
      }
      if (kind === 'SHEETS') {
        return (await sql`
          SELECT 1 FROM "SheetEntry" e JOIN "SheetWorkbook" w ON w."Id" = e."WorkbookId"
          WHERE w."ResearchId" = ${participant.ResearchId} AND e."ParticipantGuid" = ${guid} AND e."Status" = 'SUBMITTED' LIMIT 1
        `).length > 0;
      }
      if (kind === 'CODING') {
        return (await sql`SELECT 1 FROM "CodeEntry" WHERE "ParticipantGuid" = ${guid} AND "Status" = 'SUBMITTED' LIMIT 1`).length > 0;
      }
      if (kind === 'CODE_REVIEW') {
        // Done when every planned session is finished (NASA-TLX + the short questionnaire flip the flag at the very end).
        const plan = reviewPlan(step, participant);
        if (!plan) return false;
        const ids = plan.sessions.map((s) => s.sessionId);
        const rows = await sql`SELECT COUNT(*)::int AS n FROM "ParticipantSession" WHERE "ParticipantGuid" = ${guid} AND "SessionId" = ANY(${ids}) AND "IsFinished" = TRUE`;
        return rows[0].n === ids.length;
      }
      return false; // GOOGLE_FORM is confirmed by the participant in the forms app
    }
    default: return false; // EXTERNAL_LINK is completed by the forms app; MESSAGE / MANUAL are not detectable
  }
}

/** True for an EXPERIMENT step whose page is rendered by the forms app (a Google Form shown as an external link). */
const isFormsExperiment = (step) => step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'GOOGLE_FORM';

/** The participant's compared review sessions (not the Intro, not a review queue), in their order. */
const labRows = (sql, guid) => sql`
  SELECT "SessionId","SequenceOrder","PrConfigId" FROM "ParticipantSession"
  WHERE "ParticipantGuid" = ${guid} AND "SequenceOrder" > 0 AND "SessionId" <> 1 AND "ReviewMode" IS NULL ORDER BY "SequenceOrder"
`;

/**
 * The participant's two sessions in the pool design: what they already have, else a new draw. A combination counts as used while somebody
 * who is neither excluded nor a test participant holds it.
 */
async function drawFromPool(sql, ctx, cfg) {
  const own = await labRows(sql, ctx.participant.Guid);
  if (own.length >= 2) return own;
  const taken = await sql`
    SELECT a."PrConfigId" AS "Pr1", a."SessionId" AS "S1", b."PrConfigId" AS "Pr2", b."SessionId" AS "S2"
    FROM "Participant" p
    JOIN "ParticipantSession" a ON a."ParticipantGuid" = p."Guid" AND a."SequenceOrder" = 1 AND a."SessionId" <> 1 AND a."ReviewMode" IS NULL
    JOIN "ParticipantSession" b ON b."ParticipantGuid" = p."Guid" AND b."SequenceOrder" = 2 AND b."ReviewMode" IS NULL
    WHERE p."ResearchId" = ${ctx.research.Id} AND p."ExcludedAt" IS NULL AND p."IsTestParticipant" IS NOT TRUE AND p."Guid" <> ${ctx.participant.Guid}
  `;
  const combo = pickCombo(cfg.sequencePool, taken.map((t) => ({ pr1: t.Pr1, mode1: MODE_BY_SESSION[t.S1], pr2: t.Pr2, mode2: MODE_BY_SESSION[t.S2] })));
  return [
    { SessionId: REVIEW_SESSION_BY_MODE[combo.mode1], SequenceOrder: 1, PrConfigId: combo.pr1 },
    { SessionId: REVIEW_SESSION_BY_MODE[combo.mode2], SequenceOrder: 2, PrConfigId: combo.pr2 },
  ];
}

/** Creates (or refreshes, while unfinished) the participant's session rows for a Code Review step. */
async function ensureReviewSessions(sql, ctx, step) {
  if (hasPool(step.Config)) ctx.participant.ReviewRows = await drawFromPool(sql, ctx, step.Config);
  const plan = reviewPlan(step, ctx.participant);
  for (const s of plan.sessions) {
    await sql`
      INSERT INTO "ParticipantSession" ("ParticipantId","ParticipantGuid","ResearchId","SessionId","SequenceOrder","PrConfigId","ReviewMode")
      VALUES (${ctx.participant.ParticipantId}, ${ctx.participant.Guid}, ${ctx.research.Id}, ${s.sessionId}, ${s.seq},
              ${s.prConfigId ?? (s.sessionId === 1 ? null : ctx.participant.CodeReviewPrConfigId)}, ${s.mode ?? null})
      ON CONFLICT ("ParticipantGuid","SessionId") DO UPDATE
        SET "SequenceOrder" = EXCLUDED."SequenceOrder", "PrConfigId" = EXCLUDED."PrConfigId", "ReviewMode" = EXCLUDED."ReviewMode"
        WHERE "ParticipantSession"."IsFinished" = FALSE
    `;
  }
}

/** Why an EXPERIMENT step cannot be delivered yet (so a link that would open an empty page is never sent), or null. */
async function experimentBlocker(sql, ctx, step) {
  if (step.StepType === 'SLOT_BOOKING') {
    // A personal link to a page with nothing to pick is never sent: the participant needs at least one free, future slot that fits
    // their group and task.
    // With a gap rule the slot also has to keep the minimum time after the participant's booking in the previous booking step.
    const gap = Number.isInteger(step.Config?.minGapMinutes) ? step.Config.minGapMinutes : null;
    const earlier = gap === null ? [] : await sql`
      SELECT ((s."SlotDate" + s."StartTime") AT TIME ZONE 'Europe/Belgrade') + s."DurationMinutes" * INTERVAL '1 minute' + ${gap} * INTERVAL '1 minute' AS "Earliest"
      FROM "BookingReservation" r JOIN "BookingSlot" s ON s."Id" = r."SlotId"
      JOIN "ResearchProtocolStep" ps ON ps."Id" = r."StepId" JOIN "ResearchProtocolStep" cur ON cur."Id" = ${step.Id}
      WHERE r."ParticipantGuid" = ${ctx.participant.Guid} AND r."CancelledAt" IS NULL
        AND ps."ResearchId" = cur."ResearchId" AND ps."StepType" = 'SLOT_BOOKING' AND ps."SortOrder" < cur."SortOrder"
      ORDER BY ps."SortOrder" DESC LIMIT 1
    `;
    const earliest = earlier[0]?.Earliest ?? null;
    const free = await sql`
      SELECT 1 FROM "BookingSlot"
      WHERE "StepId" = ${step.Id} AND "Active" = TRUE AND "BookedCount" < "Capacity"
        AND (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') > NOW()
        AND ("GroupId" IS NULL OR "GroupId" = ${ctx.participant.GroupId})
        AND ("ResearchTaskId" IS NULL OR "ResearchTaskId" = ${ctx.participant.ResearchTaskId})
        AND (${earliest}::timestamptz IS NULL OR (("SlotDate" + "StartTime") AT TIME ZONE 'Europe/Belgrade') >= ${earliest}::timestamptz)
      LIMIT 1
    `;
    return free.length ? null : 'NO_SLOTS_AVAILABLE';
  }
  if (step.StepType === 'MATERIAL') {
    // The introduction material needs something to show: a video link, a PDF, or both.
    if (step.Config?.videoUrl) return null;
    const pdf = await sql`SELECT 1 FROM "ProtocolStepFile" WHERE "StepId" = ${step.Id} LIMIT 1`;
    return pdf.length ? null : 'NO_MATERIAL';
  }
  if (step.StepType !== 'EXPERIMENT') return null;
  const kind = step.Config?.taskKind;
  if (kind === 'GENERIC_TASK') return ctx.participant.GenericTaskId == null ? 'NO_TASK_ASSIGNED' : null;
  if (kind === 'GOOGLE_FORM') return /^https?:\/\//i.test(ctx.research.GoogleFormsUrl ?? '') ? null : 'NO_FORM_URL';
  if (kind === 'SHEETS') {
    // The participant's own template (by group and task). NO_WORKBOOK: the research has none at all; NO_TEMPLATE: it has some
    // but none fits this participant, so the link must not be sent.
    if (await resolveSheetWorkbook(sql, ctx.participant.Guid)) return null;
    const any = await sql`SELECT 1 FROM "SheetWorkbook" WHERE "ResearchId" = ${ctx.research.Id} LIMIT 1`;
    return any.length ? 'NO_TEMPLATE' : 'NO_WORKBOOK';
  }
  if (kind === 'CODING') {
    // The participant's own template (by group and task). NO_CODE_TEMPLATE: the research has none at all; NO_TEMPLATE: some exist but none fits.
    if (await resolveCodeTemplate(sql, ctx.participant.Guid)) return null;
    const any = await sql`SELECT 1 FROM "CodeTemplate" WHERE "ResearchId" = ${ctx.research.Id} LIMIT 1`;
    return any.length ? 'NO_TEMPLATE' : 'NO_CODE_TEMPLATE';
  }
  if (kind === 'CODE_REVIEW') {
    const plan = reviewPlan(step, ctx.participant);
    // Review queue: the PRs and modes are in the step's config, nothing is needed on the participant.
    if (hasQueue(step.Config)) return plan ? null : 'NO_MODE';
    // Sequence design: the participant's group must have a sequence (its PRs live in the sequence, not on the participant).
    if (hasSequences(step.Config) || hasPool(step.Config)) {
      if (!plan && !hasPool(step.Config)) return 'NO_SEQUENCE';
      if (step.Config?.labIntro === true) {
        const intro = await sql`SELECT 1 FROM "ResearchPrConfig" WHERE "ResearchId" = ${ctx.research.Id} AND "IsIntro" = TRUE LIMIT 1`;
        if (!intro.length) return 'NO_INTRO_PR';
      }
      return null;
    }
    if (!plan) return 'NO_MODE';
    if (ctx.participant.CodeReviewPrConfigId == null) return 'NO_PR_ASSIGNED';
    if (step.Config?.includeIntro) {
      const intro = await sql`SELECT 1 FROM "ResearchPrConfig" WHERE "ResearchId" = ${ctx.research.Id} AND "IsIntro" = TRUE LIMIT 1`;
      if (!intro.length) return 'NO_INTRO_PR';
    }
    return null;
  }
  if (kind === 'OTHER') return null; // nothing to open: the description is the whole task
  return 'TASK_KIND_NOT_AVAILABLE';
}

async function setStatus(sql, guid, stepId, status, { scheduledFor = null, sent = false, completedBy = null } = {}) {
  await sql`
    INSERT INTO "ParticipantProtocolStep" ("ParticipantGuid","StepId","Status","ScheduledFor","SentAt","CompletedAt","CompletedBy")
    VALUES (${guid}, ${stepId}, ${status}, ${scheduledFor},
            ${sent || status === 'COMPLETED' ? new Date() : null}, ${status === 'COMPLETED' ? new Date() : null}, ${completedBy})
    ON CONFLICT ("ParticipantGuid","StepId") DO UPDATE SET
      "Status" = EXCLUDED."Status",
      "ScheduledFor" = EXCLUDED."ScheduledFor",
      "SentAt" = CASE WHEN ${sent} THEN NOW() ELSE COALESCE("ParticipantProtocolStep"."SentAt", EXCLUDED."SentAt") END,
      "CompletedAt" = CASE WHEN EXCLUDED."Status" = 'COMPLETED' THEN NOW() ELSE "ParticipantProtocolStep"."CompletedAt" END,
      "CompletedBy" = COALESCE(EXCLUDED."CompletedBy", "ParticipantProtocolStep"."CompletedBy")
  `;
}

/** Mints (replaces) the token of a step and returns its URL, or null for a step without a link. */
export async function mintStepUrl(sql, participant, step) {
  const participantGuid = participant.Guid;
  const token = generateToken();
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
  const u = urls();
  if (FORMS_STEP_TYPES.includes(step.StepType) || isFormsExperiment(step)) {
    await sql`
      INSERT INTO "ProtocolStepLink" ("Token","ParticipantGuid","StepId","ExpiresAt")
      VALUES (${token}, ${participantGuid}, ${step.Id}, ${expiresAt})
      ON CONFLICT ("ParticipantGuid","StepId") DO UPDATE SET "Token" = EXCLUDED."Token", "ExpiresAt" = EXCLUDED."ExpiresAt", "CreatedAt" = NOW()
    `;
    return `${u.FORMS}/link/${token}`;
  }
  if (step.StepType === 'SLOT_BOOKING') {
    // The booking page is its own app; a link is personal (SHARED steps have one common link instead, see the booking routes).
    await sql`
      INSERT INTO "ProtocolStepLink" ("Token","ParticipantGuid","StepId","ExpiresAt")
      VALUES (${token}, ${participantGuid}, ${step.Id}, ${expiresAt})
      ON CONFLICT ("ParticipantGuid","StepId") DO UPDATE SET "Token" = EXCLUDED."Token", "ExpiresAt" = EXCLUDED."ExpiresAt", "CreatedAt" = NOW()
    `;
    return `${u.BOOKING}/link/${token}`;
  }
  if (step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'CODE_REVIEW') {
    await sql`
      INSERT INTO "SurveyAccessToken" ("ParticipantId","Token","ParticipantGuid","SurveyType","ExpiresAt")
      VALUES (${participant.ParticipantId}, ${token}, ${participantGuid}, 'CODE_REVIEW', ${new Date(Date.now() + CODE_REVIEW_TTL_MS)})
      ON CONFLICT ("ParticipantGuid","SurveyType") DO UPDATE SET "Token" = EXCLUDED."Token", "ExpiresAt" = EXCLUDED."ExpiresAt", "CreatedAt" = NOW()
    `;
    return `${u.CODE_REVIEW.replace(/\/$/, '')}/?link=${token}`;
  }
  if (step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'CODING') {
    const tpl = await resolveCodeTemplate(sql, participantGuid);
    if (!tpl) return null;
    // Somebody who already works keeps the template they started with (the link upsert only repoints a participant without an entry).
    const entry = (await sql`SELECT "TemplateId" FROM "CodeEntry" WHERE "ParticipantGuid" = ${participantGuid}`)[0];
    await upsertCodeLink(sql, { token, templateId: entry?.TemplateId ?? tpl.Id, participantGuid, expiresAt });
    return `${u.CODING}/link/${token}`;
  }
  if (step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'SHEETS') {
    const wb = await resolveSheetWorkbook(sql, participantGuid);
    if (!wb) return null;
    // Same upsert as the admin "Tabele" page: a new token replaces the old one but keeps the rules acknowledgement.
    const window = await loadSheetsWindow(sql, participant.ResearchId);
    await upsertSheetLink(sql, { token, workbookId: wb.Id, participantGuid, expiresAt: sheetLinkExpiry(window, TOKEN_TTL_MS) });
    return `${u.SHEETS}/link/${token}`;
  }
  const type = step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'GENERIC_TASK' ? 'GENERIC_TASK' : MODULE_TOKEN_TYPES[step.StepType];
  if (type) {
    await sql`
      INSERT INTO "SurveyAccessToken" ("ParticipantId","Token","ParticipantGuid","SurveyType","ExpiresAt")
      VALUES (${participant.ParticipantId}, ${token}, ${participantGuid}, ${type}, ${expiresAt})
      ON CONFLICT ("ParticipantGuid","SurveyType") DO UPDATE SET "Token" = EXCLUDED."Token", "ExpiresAt" = EXCLUDED."ExpiresAt", "CreatedAt" = NOW()
    `;
    return `${u[type]}/link/${token}`;
  }
  return null;
}

/**
 * The laboratory link is only given by an admin that runs on the laboratory laptop (or one that was told where the laptop's review app is,
 * LAB_CODE_REVIEW_URL). The hosted admin (Vercel) has no such address: handing out the online review app's link would send the
 * participant to a server without the EEG recorder, so there it gives none and the page says to use the local admin.
 */
export function labLinkAvailable() {
  return !process.env.VERCEL || !!process.env.LAB_CODE_REVIEW_URL;
}

/**
 * The Code Review link a researcher opens in the laboratory for a participant: the participant's valid personal token (a link
 * already opened in a tab keeps working), else a new one. Points at the laboratory laptop's own app (LAB_CODE_REVIEW_URL).
 */
export async function labCodeReviewUrl(sql, participant, base = null) {
  if (base == null && !labLinkAvailable()) return null;
  const rows = await sql`
    SELECT "Token" FROM "SurveyAccessToken"
    WHERE "ParticipantGuid" = ${participant.Guid} AND "SurveyType" = 'CODE_REVIEW' AND "ExpiresAt" > NOW() LIMIT 1
  `;
  let token = rows[0]?.Token;
  if (!token) {
    token = generateToken();
    await sql`
      INSERT INTO "SurveyAccessToken" ("ParticipantId","Token","ParticipantGuid","SurveyType","ExpiresAt")
      VALUES (${participant.ParticipantId}, ${token}, ${participant.Guid}, 'CODE_REVIEW', ${new Date(Date.now() + CODE_REVIEW_TTL_MS)})
      ON CONFLICT ("ParticipantGuid","SurveyType") DO UPDATE SET "Token" = EXCLUDED."Token", "ExpiresAt" = EXCLUDED."ExpiresAt", "CreatedAt" = NOW()
    `;
  }
  return `${(base ?? urls().CODE_REVIEW_LAB).replace(/\/$/, '')}/?link=${token}`;
}

/** The live link of a forms-app step: the one already issued while it is valid, else a new one. */
async function currentStepUrl(sql, participant, step) {
  const rows = await sql`
    SELECT "Token" FROM "ProtocolStepLink"
    WHERE "ParticipantGuid" = ${participant.Guid} AND "StepId" = ${step.Id} AND "ExpiresAt" > NOW() LIMIT 1
  `;
  if (rows.length) return `${urls().FORMS}/link/${rows[0].Token}`;
  return mintStepUrl(sql, participant, step);
}

/** The participant's progress-page token (created on first use; one per participant, it effectively never expires). */
export async function ensurePortalToken(sql, participantGuid) {
  const rows = await sql`SELECT "Token" FROM "ParticipantPortalLink" WHERE "ParticipantGuid" = ${participantGuid} LIMIT 1`;
  if (rows.length) return rows[0].Token;
  const ins = await sql`
    INSERT INTO "ParticipantPortalLink" ("Token","ParticipantGuid") VALUES (${generateToken()}, ${participantGuid})
    ON CONFLICT ("ParticipantGuid") DO NOTHING RETURNING "Token"
  `;
  if (ins.length) return ins[0].Token;
  return (await sql`SELECT "Token" FROM "ParticipantPortalLink" WHERE "ParticipantGuid" = ${participantGuid} LIMIT 1`)[0].Token;
}

/** The address of a participant's progress page. */
export const portalUrlFor = (token) => `${urls().FORMS.replace(/\/$/, '')}/p/${token}`;

/**
 * The live address of a step for the progress page: the token the participant already holds while it is valid (a page opened in another
 * tab keeps working), otherwise a new one. Unlike mintStepUrl it never replaces a working token.
 */
export async function ensureStepUrl(sql, participant, step) {
  const guid = participant.Guid;
  const u = urls();
  if (FORMS_STEP_TYPES.includes(step.StepType) || isFormsExperiment(step) || step.StepType === 'SLOT_BOOKING') {
    const rows = await sql`SELECT "Token" FROM "ProtocolStepLink" WHERE "ParticipantGuid" = ${guid} AND "StepId" = ${step.Id} AND "ExpiresAt" > NOW() LIMIT 1`;
    if (rows.length) return `${step.StepType === 'SLOT_BOOKING' ? u.BOOKING : u.FORMS}/link/${rows[0].Token}`;
  } else {
    const type = step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'GENERIC_TASK' ? 'GENERIC_TASK' : MODULE_TOKEN_TYPES[step.StepType];
    if (type) {
      const rows = await sql`SELECT "Token" FROM "SurveyAccessToken" WHERE "ParticipantGuid" = ${guid} AND "SurveyType" = ${type} AND "ExpiresAt" > NOW() LIMIT 1`;
      if (rows.length) return `${u[type]}/link/${rows[0].Token}`;
    }
  }
  return mintStepUrl(sql, participant, step);
}

/**
 * The one message of a progress-page research, sent once consent is given: a button to the participant's own page of steps. `force` (the
 * researcher's "send again") skips the once-only mark. Returns true when a message was queued.
 */
async function sendPortalMail(sql, ctx, { force = false } = {}) {
  const { participant, research } = ctx;
  if (!research.UseProgressPortal || !participant.Email) return false;
  const token = await ensurePortalToken(sql, participant.Guid);
  if (!force) {
    const claimed = await sql`UPDATE "ParticipantPortalLink" SET "MailedAt" = NOW() WHERE "ParticipantGuid" = ${participant.Guid} AND "MailedAt" IS NULL RETURNING "Token"`;
    if (!claimed.length) return false;
  } else {
    await sql`UPDATE "ParticipantPortalLink" SET "MailedAt" = NOW() WHERE "ParticipantGuid" = ${participant.Guid}`;
  }
  try {
    const lang = resolveLang(participant, research);
    const branding = resolveBranding({ showBranding: research.ShowBeyondAiBranding, emailSenderName: research.EmailSenderName, studyDisplayName: research.StudyDisplayName, name: research.Name });
    const { subject, html } = buildProtocolStepEmail(lang, {
      kind: 'PORTAL', url: portalUrlFor(token), senderName: branding.senderName ?? research.Name, hideContact: branding.hideContact,
    });
    await enqueueMail(sql, {
      researchId: research.Id, participantGuid: participant.Guid, stepId: null, to: participant.Email, subject, html,
      fromName: branding.senderName ?? research.Name,
    });
    await kickOutbox(sql);
    return true;
  } catch (err) {
    // Let the next advance try again rather than lose the only message.
    await sql`UPDATE "ParticipantPortalLink" SET "MailedAt" = NULL WHERE "ParticipantGuid" = ${participant.Guid}`;
    console.error('[protocol-engine] portal mail failed:', err?.message ?? err);
    return false;
  }
}

/** Researcher action: send the progress-page message again (also the first time, when consent was recorded by hand). */
export async function resendPortalMail(sql, participantGuid) {
  const ctx = await loadContext(sql, participantGuid);
  if (!ctx) return { ok: false, reason: 'NOT_PROTOCOL' };
  if (!ctx.research.UseProgressPortal) return { ok: false, reason: 'PORTAL_OFF' };
  if (!ctx.participant.Email) return { ok: false, reason: 'NO_EMAIL' };
  const sent = await sendPortalMail(sql, ctx, { force: true });
  return sent ? { ok: true } : { ok: false, reason: 'EMAIL_FAILED' };
}

async function emailStep(sql, ctx, step, url, window = null) {
  const { participant, research } = ctx;
  const lang = resolveLang(participant, research);
  const message = lang === 'en' ? step.EmailMessageEn : step.EmailMessageSr;
  const body = step.StepType === 'MESSAGE'
    ? (lang === 'en' ? step.Config?.bodyEn : step.Config?.bodySr)
    : message;
  const branding = resolveBranding({ showBranding: research.ShowBeyondAiBranding, emailSenderName: research.EmailSenderName, studyDisplayName: research.StudyDisplayName, name: research.Name });
  // Consent, the task, the researcher's questionnaires and the demographic form are named in the mail; the rest stay generic (anti-priming).
  const kind = { CONSENT: 'CONSENT', EXPERIMENT: 'TASK', QUESTIONNAIRE: 'QUESTIONNAIRE', DEMOGRAPHIC: 'DEMOGRAPHIC', SLOT_BOOKING: 'BOOKING' }[step.StepType] ?? null;
  const { subject, html } = buildProtocolStepEmail(lang, {
    kind,
    url: step.StepType === 'MESSAGE' ? null : url,
    message: body,
    senderName: branding.senderName ?? research.Name,
    hideContact: branding.hideContact,
    window,
  });
  // Written to the outbox and sent by the drain, within the daily limit of the mail relay (a bulk start would otherwise hit
  // the quota or the function's time limit). The step counts as sent once its link exists and the message is queued.
  await enqueueMail(sql, {
    researchId: research.Id, participantGuid: participant.Guid, stepId: step.Id, to: participant.Email, subject, html,
    fromName: branding.senderName ?? research.Name,
  });
  await kickOutbox(sql);
}

/** The step plus the steps right after it that travel in the same e-mail (Config.bundleWithNext chains them). */
function bundleGroup(ctx, step) {
  const out = [step];
  let i = ctx.steps.findIndex((x) => x.Id === step.Id);
  while (out[out.length - 1].Config?.bundleWithNext === true) {
    const next = ctx.steps[++i];
    if (!next || !BUNDLE_STEP_TYPES.includes(next.StepType)) break;
    out.push(next);
  }
  return out;
}

/**
 * One e-mail for several steps. Every step is a section: its own e-mail text above its button; a step with Config.sectionWithPrev joins the
 * section of the step before it (several buttons under one text, e.g. the three questionnaires).
 */
async function emailBundle(sql, ctx, items) {
  const { participant, research } = ctx;
  const lang = resolveLang(participant, research);
  const branding = resolveBranding({ showBranding: research.ShowBeyondAiBranding, emailSenderName: research.EmailSenderName, studyDisplayName: research.StudyDisplayName, name: research.Name });
  const sections = [];
  for (const it of items) {
    const label = lang === 'en' ? it.step.TitleEn : it.step.TitleSr;
    const text = lang === 'en' ? it.step.EmailMessageEn : it.step.EmailMessageSr;
    if (it.step.Config?.sectionWithPrev === true && sections.length) sections[sections.length - 1].buttons.push({ label, url: it.url });
    else sections.push({ text: text?.trim() || null, buttons: [{ label, url: it.url }] });
  }
  const { subject, html } = buildProtocolStepEmail(lang, {
    sections,
    senderName: branding.senderName ?? research.Name,
    hideContact: branding.hideContact,
  });
  await enqueueMail(sql, {
    researchId: research.Id, participantGuid: participant.Guid, stepId: items[0].step.Id, to: participant.Email, subject, html,
    fromName: branding.senderName ?? research.Name,
  });
  await kickOutbox(sql);
}

/** Sends the first step of a bundle together with the steps chained after it that are not done yet. */
async function sendBundle(sql, ctx, group) {
  const guid = ctx.participant.Guid;
  const items = [];
  for (const s of group) {
    if (s !== group[0]) {
      if (isFinishedStatus(ctx.progress.get(s.Id)?.Status) || await isDone(sql, s, ctx.participant)) continue;
      const blocker = await experimentBlocker(sql, ctx, s);
      if (blocker) return { ok: false, reason: blocker };
    }
    items.push({ step: s, url: await mintStepUrl(sql, ctx.participant, s) });
  }
  await emailBundle(sql, ctx, items);
  for (const it of items) await setStatus(sql, guid, it.step.Id, 'SENT', { sent: true });
  return { ok: true, sent: true };
}

/**
 * Delivers one step to the participant. Returns { ok: true } or { ok: false, reason }.
 *  - MANUAL step: nothing is sent; it is marked as waiting for the researcher (status SENT).
 *  - MESSAGE step: the message is emailed and the step is complete.
 *  - every other step: a link is minted and emailed; the step is SENT until the participant completes it.
 */
async function sendStep(sql, ctx, step, { immediate = false } = {}) {
  const guid = ctx.participant.Guid;
  if (isHandDriven(step)) {
    await setStatus(sql, guid, step.Id, 'SENT', { sent: true });
    return { ok: true, sent: false };
  }
  if (step.StepType === 'SLOT_BOOKING' && step.Config?.distribution === 'SHARED') {
    // A shared link is handed out by the researcher: nothing is mailed, the step just waits for the participant to book.
    await setStatus(sql, guid, step.Id, 'SENT', { sent: true });
    return { ok: true, sent: false };
  }
  if (isReviewQueue(step)) {
    // Review queue: nothing is mailed (the researcher hands the personal link over). The sessions are created, in the order of the queue,
    // and the step waits until every one of them is finished (the Code Review app reports each decision).
    const queueBlocker = await experimentBlocker(sql, ctx, step);
    if (queueBlocker) return { ok: false, reason: queueBlocker };
    await ensureReviewSessions(sql, ctx, step);
    // The personal link exists from now on (the researcher copies it from the participant page); an existing one is kept.
    await labCodeReviewUrl(sql, ctx.participant, urls().CODE_REVIEW);
    await setStatus(sql, guid, step.Id, 'SENT', { sent: true });
    return { ok: true, sent: false };
  }
  if (isLabCodeReview(step)) {
    // Laboratory sessions: nothing is mailed (the participant has no link to a lab session). The two sessions are created and the
    // step waits; the researcher opens each session from the participant page when the participant is in the lab.
    const labBlocker = await experimentBlocker(sql, ctx, step);
    if (labBlocker) return { ok: false, reason: labBlocker };
    await ensureReviewSessions(sql, ctx, step);
    // Optional (Config.sendLinkEmail): the participant gets their personal Code Review link by e-mail. The app waits on its start screen
    // until the researcher opens the session, so the link is safe to send early.
    let mailed = false;
    if (step.Config?.sendLinkEmail === true && ctx.participant.Email && !ctx.research.UseProgressPortal) {
      try {
        await emailStep(sql, ctx, step, await labCodeReviewUrl(sql, ctx.participant));
        mailed = true;
      } catch (err) {
        console.error('[protocol-engine] email failed:', err?.message ?? err);
        return { ok: false, reason: 'EMAIL_FAILED' };
      }
    }
    await setStatus(sql, guid, step.Id, 'SENT', { sent: true });
    return { ok: true, sent: mailed };
  }
  if (!ctx.participant.Email) return { ok: false, reason: 'NO_EMAIL' };
  const blocker = await experimentBlocker(sql, ctx, step);
  if (blocker) return { ok: false, reason: blocker };
  if (step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'CODE_REVIEW') await ensureReviewSessions(sql, ctx, step);
  // A research with a progress page mails only the consent form and, after it, one message with the link to that page. Every later step is
  // simply made available there (status SENT); only a step the hand-in page opens at once is given a link here, without a message.
  const portal = ctx.research.UseProgressPortal === true && step.StepType !== 'CONSENT';
  const opensAtOnce = immediate && ((step.StepType === 'QUESTIONNAIRE' && step.Config?.openImmediately === true)
    || ((step.StepType === 'SLOT_BOOKING' || step.StepType === 'QUESTIONNAIRE') && step.Config?.afterReviewSession));
  if (portal && !opensAtOnce) {
    await setStatus(sql, guid, step.Id, step.StepType === 'MESSAGE' ? 'COMPLETED' : 'SENT', step.StepType === 'MESSAGE' ? { completedBy: 'AUTO' } : { sent: true });
    return { ok: true, sent: false };
  }
  const group = bundleGroup(ctx, step);
  if (group.length > 1) {
    try {
      return await sendBundle(sql, ctx, group);
    } catch (err) {
      console.error('[protocol-engine] email failed:', err?.message ?? err);
      return { ok: false, reason: 'EMAIL_FAILED' };
    }
  }
  const url = step.StepType === 'MESSAGE' ? null : portal ? await ensureStepUrl(sql, ctx.participant, step) : await mintStepUrl(sql, ctx.participant, step);
  // A questionnaire set to "open right after the table is handed in" is not e-mailed when the hand-in page asks for it: the link is made
  // and returned, and the participant is taken there at once. Any other trigger (the daily sweep, a missed notification) still sends the e-mail.
  if (immediate && url && ((step.StepType === 'QUESTIONNAIRE' && step.Config?.openImmediately === true) || ((step.StepType === 'SLOT_BOOKING' || step.StepType === 'QUESTIONNAIRE') && step.Config?.afterReviewSession))) {
    await setStatus(sql, guid, step.Id, 'SENT', { sent: true });
    return { ok: true, sent: true, openUrl: url };
  }
  try {
    const window = step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'SHEETS' ? await loadSheetsWindow(sql, ctx.participant.ResearchId) : null;
    await emailStep(sql, ctx, step, url, window);
  } catch (err) {
    console.error('[protocol-engine] email failed:', err?.message ?? err);
    return { ok: false, reason: 'EMAIL_FAILED' };
  }
  if (step.StepType === 'MESSAGE') await setStatus(sql, guid, step.Id, 'COMPLETED', { completedBy: 'AUTO' });
  else await setStatus(sql, guid, step.Id, 'SENT', { sent: true });
  return { ok: true, sent: true };
}

const isFinishedStatus = (s) => s === 'COMPLETED' || s === 'SKIPPED';

/**
 * The steps before the laboratory Code Review step that the participant has not finished (optional questionnaires, the introduction, NASA-TLX...).
 * The researcher cannot open a review session while any is missing. Steps that cannot be detected from a result (messages, manual steps,
 * external links) never count.
 * @returns {Promise<{ titleSr: string, titleEn: string, stepType: string }[]>}
 */
export async function missingPrerequisites(sql, participantGuid, { sessionOrdinal = 1 } = {}) {
  const ctx = await loadContext(sql, participantGuid);
  if (!ctx) return [];
  const labIdx = ctx.steps.findIndex(isLabCodeReview);
  if (labIdx < 0) return [];
  const detectable = ['CONSENT', 'DEMOGRAPHIC', 'REI40', 'BIGFIVE', 'NASA_TLX', 'QUESTIONNAIRE', 'SLOT_BOOKING', 'MATERIAL'];
  const missing = [];
  for (const step of ctx.steps.slice(0, labIdx)) {
    if (!detectable.includes(step.StepType)) continue;
    const st = ctx.progress.get(step.Id)?.Status;
    if (isFinishedStatus(st) || await isDone(sql, step, ctx.participant)) continue;
    missing.push({ titleSr: step.TitleSr, titleEn: step.TitleEn, stepType: step.StepType });
  }
  // An interview held "after review session N" (that is, before session N + 1) has to be done before that later session opens.
  // N = 0 is the conversation before the first session: it gates that one only, so it never holds back somebody who is already past it.
  for (const step of ctx.steps.slice(labIdx + 1)) {
    const n = step.Config?.afterReviewSession;
    if (!isInterview(step) || n == null) continue;
    if (n === 0 ? sessionOrdinal !== 1 : n >= sessionOrdinal) continue;
    const st = ctx.progress.get(step.Id)?.Status;
    if (isFinishedStatus(st) || await isDone(sql, step, ctx.participant)) continue;
    missing.push({ titleSr: step.TitleSr, titleEn: step.TitleEn, stepType: step.StepType });
  }
  return missing;
}

/**
 * A booking step set to open after a review session (Config.afterReviewSession) is not reached in step order (the lab step holds both
 * sessions), so it is triggered here: once that session is finished the booking link is sent, or - when the hand-in page asks
 * (`immediate`) - returned so the participant lands on the booking page right after the post-session questionnaire.
 */
async function afterReviewPass(sql, ctx, { immediate }) {
  const lab = ctx.steps.find(isLabCodeReview);
  if (!lab) return null;
  const plan = reviewPlan(lab, ctx.participant);
  for (const step of ctx.steps) {
    const n = step.StepType === 'SLOT_BOOKING' || step.StepType === 'QUESTIONNAIRE' ? step.Config?.afterReviewSession : null;
    if (!n || !plan) continue;
    const row = ctx.progress.get(step.Id);
    if (isFinishedStatus(row?.Status)) continue;
    // afterReviewSession counts the compared review sessions only (the Intro tutorial, seq 0, is not one of them).
    const sessionId = plan.sessions.filter((x) => x.seq > 0)[n - 1]?.sessionId;
    if (!sessionId) continue;
    const fin = await sql`SELECT 1 FROM "ParticipantSession" WHERE "ParticipantGuid" = ${ctx.participant.Guid} AND "SessionId" = ${sessionId} AND "IsFinished" = TRUE LIMIT 1`;
    if (!fin.length) continue;
    if (row?.Status === 'SENT') {
      // The interview is only waiting for the researcher; it has no address to hand to the participant.
      if (isInterview(step)) continue;
      if (!immediate) return null;
      let openUrl;
      if (step.StepType === 'QUESTIONNAIRE') openUrl = await currentStepUrl(sql, ctx.participant, step);
      else {
        const live = await sql`SELECT "Token" FROM "ProtocolStepLink" WHERE "ParticipantGuid" = ${ctx.participant.Guid} AND "StepId" = ${step.Id} AND "ExpiresAt" > NOW() LIMIT 1`;
        openUrl = live.length ? `${urls().BOOKING}/link/${live[0].Token}` : await mintStepUrl(sql, ctx.participant, step);
      }
      return { ok: true, sent: [], current: step.Id, finished: false, openUrl };
    }
    const result = await sendStep(sql, ctx, step, { immediate });
    if (!result.ok) {
      console.warn('[protocol-engine] booking after review session not sent:', result.reason);
      return null;
    }
    return { ok: true, sent: result.sent ? [step.Id] : [], current: step.Id, finished: false, openUrl: result.openUrl ?? null };
  }
  return null;
}

/**
 * Moves one participant forward as far as the protocol allows right now.
 * @param {object} opts
 *   start         — the researcher is starting this participant (creates the first row)
 *   forceStepId   — send this step now regardless of its delivery setting (researcher's "send now")
 * @returns {Promise<{ ok: boolean, reason?: string, sent: number[], current: number|null, finished: boolean }>}
 */
export async function advanceParticipant(sql, participantGuid, { start = false, forceStepId = null, immediate = false } = {}) {
  let ctx = await loadContext(sql, participantGuid);
  if (!ctx) return { ok: false, reason: 'NOT_PROTOCOL', sent: [], current: null, finished: false };
  if (ctx.steps.length === 0) return { ok: false, reason: 'EMPTY_PROTOCOL', sent: [], current: null, finished: false };
  // Somebody the researcher excluded, or who declined to take part, is never written to again.
  if (ctx.participant.ExcludedAt) return { ok: true, reason: 'EXCLUDED', sent: [], current: null, finished: false };
  if (ctx.progress.size === 0 && !start) return { ok: true, reason: 'NOT_STARTED', sent: [], current: null, finished: false };

  // A research that defines groups needs every participant in one before the protocol starts (the
  // group is locked once it has, so an unassigned participant must not slip through). Only checked
  // for the very first step: a participant already in progress is never blocked retroactively.
  if (ctx.progress.size === 0 && ctx.participant.GroupId == null) {
    const g = await sql`SELECT 1 FROM "ResearchGroup" WHERE "ResearchId" = ${ctx.research.Id} LIMIT 1`;
    if (g.length) return { ok: false, reason: 'GROUP_REQUIRED', sent: [], current: null, finished: false };
  }
  // The same for the study task (A / B): when the research has two or more, everybody needs one before the start.
  if (ctx.progress.size === 0 && ctx.participant.ResearchTaskId == null) {
    const t = await sql`SELECT COUNT(*)::int AS n FROM "ResearchTask" WHERE "ResearchId" = ${ctx.research.Id}`;
    if (t[0].n >= 2) return { ok: false, reason: 'TASK_REQUIRED', sent: [], current: null, finished: false };
  }
  // The pool design draws at the start, so the assignment is fixed (and visible to the researcher) long before the lab day.
  if (ctx.progress.size === 0) {
    const pooled = ctx.steps.find((s) => isLabCodeReview(s) && hasPool(s.Config));
    if (pooled) await ensureReviewSessions(sql, ctx, pooled);
  }

  // A participant's language is locked the first time it is known; default it from the research so
  // every app they are sent to (which read Participant.Language) speaks the right language.
  if (!ctx.participant.Language) {
    const lang = resolveLang(ctx.participant, ctx.research);
    await sql`UPDATE "Participant" SET "Language" = COALESCE("Language", ${lang}) WHERE "Guid" = ${participantGuid}`;
  }

  const sent = [];
  let reason;
  for (let guard = 0; guard <= ctx.steps.length + 2; guard++) {
    ctx = await loadContext(sql, participantGuid);

    // Reconcile: a step that was sent and whose result now exists is complete.
    for (let si = 0; si < ctx.steps.length; si++) {
      const step = ctx.steps[si];
      const row = ctx.progress.get(step.Id);
      // An introduction step that travels in one mail with the step after it (Config.doneWithNext) counts as done once that step is done:
      // the participant cannot be held back by a page that only informs.
      const next = step.Config?.doneWithNext === true ? ctx.steps[si + 1] : null;
      const doneWithNext = !!next && row?.Status === 'SENT' && (isFinishedStatus(ctx.progress.get(next.Id)?.Status) || await isDone(sql, next, ctx.participant));
      if (row && (row.Status === 'SENT' || row.Status === 'SCHEDULED') && (doneWithNext || await isDone(sql, step, ctx.participant))) {
        await setStatus(sql, participantGuid, step.Id, 'COMPLETED', { completedBy: 'AUTO' });
        ctx.progress.set(step.Id, { ...row, Status: 'COMPLETED', CompletedAt: new Date() });
      }
    }

    // The progress-page message goes out once the consent is in (or at once when the protocol has no consent step).
    if (ctx.research.UseProgressPortal) {
      const consent = ctx.steps.find((s) => s.StepType === 'CONSENT');
      if (!consent || isFinishedStatus(ctx.progress.get(consent.Id)?.Status)) await sendPortalMail(sql, ctx);
    }

    const triggered = await afterReviewPass(sql, ctx, { immediate });
    if (triggered) return { ...triggered, sent: [...sent, ...triggered.sent] };

    // An optional step (Config.optional) that has been delivered never holds the participant back; it is only required before the
    // laboratory sessions open (see missingPrerequisites).
    const idx = ctx.steps.findIndex((s) => {
      const st = ctx.progress.get(s.Id)?.Status;
      return !isFinishedStatus(st) && !(s.Config?.optional === true && st === 'SENT');
    });
    if (idx === -1) return { ok: true, sent, current: null, finished: true };
    const step = ctx.steps[idx];
    const row = ctx.progress.get(step.Id);
    const force = forceStepId === step.Id;
    const now = new Date();

    if (row?.Status === 'SENT') {
      // A questionnaire set to open straight after the table: whoever asks (the participant coming back to the handed-in table) gets its
      // link again, so handing in can never end without the questionnaire opening.
      const openUrl = immediate && step.StepType === 'QUESTIONNAIRE' && step.Config?.openImmediately === true ? await currentStepUrl(sql, ctx.participant, step) : null;
      return { ok: true, sent, current: step.Id, finished: false, reason, openUrl };
    }

    if (row?.Status === 'SCHEDULED' && !force) {
      if (new Date(row.ScheduledFor) > now) return { ok: true, sent, current: step.Id, finished: false, reason };
    } else if (!force && !isHandDriven(step)) {
      // No row yet (or PENDING): apply the step's delivery setting.
      if (step.Delivery === 'MANUAL') {
        if (!row) await setStatus(sql, participantGuid, step.Id, 'PENDING');
        return { ok: true, sent, current: step.Id, finished: false, reason: 'WAITING_FOR_RESEARCHER' };
      }
      if (step.Delivery === 'AFTER_DELAY') {
        const prev = idx > 0 ? ctx.progress.get(ctx.steps[idx - 1].Id) : null;
        // The delay counts from the previous step's completion; after a skipped previous step, or for
        // the first step, from the moment it is evaluated (the researcher starting / skipping).
        const base = prev?.CompletedAt ? new Date(prev.CompletedAt) : now;
        const due = new Date(base.getTime() + (step.DelayDays ?? 0) * DAY_MS);
        if (due > now) {
          await setStatus(sql, participantGuid, step.Id, 'SCHEDULED', { scheduledFor: due });
          return { ok: true, sent, current: step.Id, finished: false, reason: 'SCHEDULED' };
        }
      }
    }

    // Nothing to do for a step that is already satisfied (e.g. consent given earlier).
    if (step.StepType !== 'MANUAL' && step.StepType !== 'MESSAGE' && await isDone(sql, step, ctx.participant)) {
      await setStatus(sql, participantGuid, step.Id, 'COMPLETED', { completedBy: 'AUTO' });
      continue;
    }

    const result = await sendStep(sql, ctx, step, { immediate });
    if (!result.ok) return { ok: false, reason: result.reason, sent, current: step.Id, finished: false };
    if (result.sent) sent.push(step.Id);
    reason = undefined;
    // A completed message step lets the loop move on to the next step; anything else waits for the participant.
    // (With a progress page the optional steps are all made available together, so the next one is engaged in the same pass.)
    const keepGoing = step.StepType === 'MESSAGE' || (ctx.research.UseProgressPortal === true && step.Config?.optional === true && !result.openUrl);
    if (!keepGoing) return { ok: true, sent, current: step.Id, finished: false, openUrl: result.openUrl ?? null };
  }
  return { ok: true, sent, current: null, finished: false };
}

/**
 * The progress page opens a step: the live address of a step that is available (status SENT) to this participant, or { ok: true, url: null }
 * for a step that has nothing to open (a message, an in-person step, the laboratory sessions).
 */
export async function portalStepUrl(sql, participantGuid, stepId) {
  const ctx = await loadContext(sql, participantGuid);
  if (!ctx || !ctx.research.UseProgressPortal) return { ok: false, reason: 'NOT_PORTAL' };
  if (ctx.participant.ExcludedAt) return { ok: false, reason: 'EXCLUDED' };
  const step = ctx.steps.find((s) => s.Id === stepId);
  if (!step) return { ok: false, reason: 'UNKNOWN_STEP' };
  if (ctx.progress.get(step.Id)?.Status !== 'SENT') return { ok: false, reason: 'NOT_AVAILABLE' };
  if (isReviewQueue(step)) return { ok: true, url: await labCodeReviewUrl(sql, ctx.participant, urls().CODE_REVIEW) };
  if (isLabCodeReview(step) || step.StepType === 'MESSAGE' || isHandDriven(step)
      || (step.StepType === 'EXPERIMENT' && step.Config?.taskKind === 'OTHER')
      || (step.StepType === 'SLOT_BOOKING' && step.Config?.distribution === 'SHARED')) return { ok: true, url: null };
  const blocker = await experimentBlocker(sql, ctx, step);
  if (blocker) return { ok: false, reason: blocker };
  return { ok: true, url: await ensureStepUrl(sql, ctx.participant, step) };
}

/** Researcher action: re-send the link of the step that is currently waiting for the participant. */
export async function resendStep(sql, participantGuid, stepId) {
  const ctx = await loadContext(sql, participantGuid);
  if (!ctx) return { ok: false, reason: 'NOT_PROTOCOL' };
  const step = ctx.steps.find((s) => s.Id === stepId);
  const row = ctx.progress.get(stepId);
  if (!step || !row || row.Status !== 'SENT' || isHandDriven(step) || step.StepType === 'MESSAGE'
      || (step.StepType === 'SLOT_BOOKING' && step.Config?.distribution === 'SHARED')) {
    return { ok: false, reason: 'NOT_RESENDABLE' };
  }
  return sendStep(sql, ctx, step);
}

/**
 * Researcher action: open a questionnaire "on site" (Config.onSite): the participant is in the lab, so nothing is e-mailed. The link is made (or
 * the live one reused), the step becomes SENT and the researcher gets the address to open in a new tab. Only for the step the participant is on.
 */
export async function openStepOnSite(sql, participantGuid, stepId) {
  // Reconcile first, so a participant whose last review session just finished is already on the questionnaire.
  await advanceParticipant(sql, participantGuid);
  const ctx = await loadContext(sql, participantGuid);
  if (!ctx) return { ok: false, reason: 'NOT_PROTOCOL' };
  const step = ctx.steps.find((s) => s.Id === stepId);
  if (!step) return { ok: false, reason: 'UNKNOWN_STEP' };
  if (step.StepType !== 'QUESTIONNAIRE' || step.Config?.onSite !== true) return { ok: false, reason: 'NOT_ON_SITE_STEP' };
  const current = ctx.steps.find((s) => !isFinishedStatus(ctx.progress.get(s.Id)?.Status));
  if (!current || current.Id !== stepId) return { ok: false, reason: 'NOT_CURRENT_STEP' };
  const url = await currentStepUrl(sql, ctx.participant, step);
  if (ctx.progress.get(stepId)?.Status !== 'SENT') await setStatus(sql, participantGuid, stepId, 'SENT', { sent: true });
  return { ok: true, url };
}

/** Researcher action: mark a step done by hand (e.g. the in-person step) or skip it, then advance. */
export async function markStep(sql, participantGuid, stepId, status, researcherId) {
  const ctx = await loadContext(sql, participantGuid);
  if (!ctx) return { ok: false, reason: 'NOT_PROTOCOL' };
  if (!ctx.steps.some((s) => s.Id === stepId)) return { ok: false, reason: 'UNKNOWN_STEP' };
  if (status !== 'COMPLETED' && status !== 'SKIPPED') return { ok: false, reason: 'INVALID_STATUS' };
  await setStatus(sql, participantGuid, stepId, status, { completedBy: status === 'COMPLETED' ? String(researcherId) : null });
  // A participant who has just had a step marked is by definition started.
  return advanceParticipant(sql, participantGuid, { start: true });
}

/** Cron / sweep: advance everyone with something in flight (due scheduled steps, sent steps to reconcile). */
export async function advanceAllDue(sql, limit = 500) {
  const rows = await sql`
    SELECT DISTINCT pp."ParticipantGuid"
    FROM "ParticipantProtocolStep" pp
    JOIN "Participant" p ON p."Guid" = pp."ParticipantGuid"
    JOIN "Research" r ON r."Id" = p."ResearchId"
    WHERE r."FlowMode" = 'PROTOCOL' AND pp."Status" IN ('PENDING','SCHEDULED','SENT') AND p."ExcludedAt" IS NULL
    LIMIT ${limit}
  `;
  let advanced = 0;
  for (const r of rows) {
    try {
      await advanceParticipant(sql, r.ParticipantGuid);
      advanced++;
    } catch (err) {
      console.error('[protocol-engine] advance failed for', r.ParticipantGuid, err?.message ?? err);
    }
  }
  return { checked: rows.length, advanced };
}
