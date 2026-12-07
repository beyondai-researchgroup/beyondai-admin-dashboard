import { Router } from 'express';
import multer from 'multer';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { hasMinRole } from '../roles.mjs';
import { seedDefaultsIfEmpty as seedConsentDefaults } from '../consent-sections/routes.mjs';
import { seedDefaultsIfEmpty as seedDemographicDefaults } from '../demographic-questions/routes.mjs';
import { DEFAULT_MIN_GAP_MINUTES } from './engine.mjs';
import { parseVideoUrl } from './video-url.mjs';

// Research protocol (2026-10): the researcher-defined, ordered list of steps a participant goes
// through. Only researches created with FlowMode='PROTOCOL' have one; every CLASSIC research (the
// original BeyondAI flow, incl. the study in progress) is rejected here with NOT_PROTOCOL, so this
// router can never touch it. The participant never sees the protocol — only the researcher does.
const router = Router();
// The stored config comes back from jsonb with its keys reordered, so "unchanged" must not depend on the order of the keys.
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const sameJson = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

router.use(requireAuth);

export const STEP_TYPES = ['CONSENT', 'DEMOGRAPHIC', 'QUESTIONNAIRE', 'REI40', 'BIGFIVE', 'NASA_TLX', 'EXTERNAL_LINK', 'MESSAGE', 'MANUAL', 'EXPERIMENT', 'SLOT_BOOKING', 'MATERIAL'];
// Result tables hold one row per participant for these, so a protocol can contain each only once.
// EXPERIMENT (the "experimental session") is a singleton too: a research has one main task.
const SINGLETON_TYPES = ['CONSENT', 'DEMOGRAPHIC', 'REI40', 'BIGFIVE', 'NASA_TLX', 'EXPERIMENT'];
// Kinds of task an EXPERIMENT step can wrap (stored as Config.taskKind). SHEETS and CODE_REVIEW belong to the
// platform owner's own researches, so only a superadmin may newly choose them.
export const TASK_KINDS = ['GENERIC_TASK', 'GOOGLE_FORM', 'SHEETS', 'CODING', 'CODE_REVIEW', 'OTHER'];
const SUPERADMIN_TASK_KINDS = ['SHEETS', 'CODING', 'CODE_REVIEW'];
const REVIEW_MODES = ['AI', 'REPORT', 'HYBRID'];
// The laboratory design compares TWO conditions of the study (the same two in every sequence): the researcher's pair is usually
// REPORT and HYBRID (shown as "AI mode": documentation in sections + AI chat); the classic AI mode (chat only) can still be one of them.
// A sequence is one session of each condition.
const SEQUENCE_MODES = ['AI', 'REPORT', 'HYBRID'];
const MAX_MIN_GAP_MINUTES = 10080; // one week
// Reference-review queue: one person reviews several PRs one after another, each started by themselves. Each slot is a row of the
// Sessions table (ids 11 to 20, migration 064), so a queue holds at most that many PRs.
export const MAX_REVIEW_QUEUE = 10;
// Steps whose link can be put into one shared e-mail with the next step (module apps and the material page).
export const BUNDLE_TYPES = ['DEMOGRAPHIC', 'REI40', 'BIGFIVE', 'NASA_TLX', 'MATERIAL'];
const MAX_THANKS = 1000;
const DELIVERIES = ['AUTO', 'AFTER_DELAY', 'MANUAL'];
// SLOT_BOOKING: PERSONAL = every participant gets their own link by e-mail (at the step's delivery time); SHARED = one common
// link the researcher hands out (the engine mails nothing and just waits for the booking).
export const BOOKING_DISTRIBUTIONS = ['PERSONAL', 'SHARED'];
const MAX_CANCEL_DEADLINE_HOURS = 720;
const MAX_STEPS = 30;
const MAX_TITLE = 200;
const MAX_MESSAGE = 2000;
const MAX_URL = 1000;
const WRITE_ROLES = ['OWNER', 'COLLABORATOR'];
const MAX_PDF_BYTES = 25 * 1024 * 1024;
const MAX_MATERIAL_INTRO = 2000;
const pdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_PDF_BYTES } });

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

const isText = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const isOptionalText = (v, max) => v == null || v === '' || (typeof v === 'string' && v.length <= max);

function mapStep(r, started, pdfs = new Map()) {
  return {
    // Material step: the uploaded PDF (name and size only, never the bytes).
    pdf: pdfs.get(r.Id) ?? null,
    id: r.Id,
    stepType: r.StepType,
    titleSr: r.TitleSr,
    titleEn: r.TitleEn,
    questionnaireId: r.QuestionnaireId,
    config: r.Config ?? {},
    delivery: r.Delivery,
    delayDays: r.DelayDays,
    emailMessageSr: r.EmailMessageSr,
    emailMessageEn: r.EmailMessageEn,
    // Participants who already have a row for this step: the step is then locked against deletion,
    // retyping and reordering (their progress would otherwise point at the wrong step).
    participantsStarted: started.get(r.Id) ?? 0,
  };
}

async function loadResearch(sql, id) {
  const rows = await sql`SELECT "Id","FlowMode" FROM "Research" WHERE "Id" = ${id} LIMIT 1`;
  return rows[0] ?? null;
}

async function loadSteps(sql, researchId) {
  const steps = await sql`
    SELECT "Id","StepType","TitleSr","TitleEn","QuestionnaireId","Config","Delivery","DelayDays","EmailMessageSr","EmailMessageEn"
    FROM "ResearchProtocolStep" WHERE "ResearchId" = ${researchId} ORDER BY "SortOrder", "Id"
  `;
  const counts = await sql`
    SELECT s."Id" AS "StepId", COUNT(pp."Id")::int AS "N"
    FROM "ResearchProtocolStep" s
    LEFT JOIN "ParticipantProtocolStep" pp ON pp."StepId" = s."Id" AND pp."Status" <> 'PENDING'
    WHERE s."ResearchId" = ${researchId} GROUP BY s."Id"
  `;
  const files = await sql`
    SELECT f."StepId", f."Filename", f."FileSize" FROM "ProtocolStepFile" f
    JOIN "ResearchProtocolStep" s ON s."Id" = f."StepId" WHERE s."ResearchId" = ${researchId}
  `;
  const pdfs = new Map(files.map((f) => [f.StepId, { filename: f.Filename, size: f.FileSize }]));
  return { steps, started: new Map(counts.map((c) => [c.StepId, c.N])), pdfs };
}

/** Validates one incoming step; returns a normalized copy or { error }. */
function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return { error: 'Invalid step' };
  if (!STEP_TYPES.includes(raw.stepType)) return { error: 'Each step needs a valid stepType' };
  if (!isText(raw.titleSr, MAX_TITLE) || !isText(raw.titleEn, MAX_TITLE)) {
    return { error: `Each step needs titleSr/titleEn (up to ${MAX_TITLE} characters)` };
  }
  if (!isOptionalText(raw.emailMessageSr, MAX_MESSAGE) || !isOptionalText(raw.emailMessageEn, MAX_MESSAGE)) {
    return { error: `emailMessage is up to ${MAX_MESSAGE} characters` };
  }
  const t = raw.stepType;
  const step = {
    id: raw.id != null ? Number(raw.id) : null,
    stepType: t,
    titleSr: raw.titleSr.trim(),
    titleEn: raw.titleEn.trim(),
    questionnaireId: null,
    config: {},
    delivery: 'AUTO',
    delayDays: null,
    emailMessageSr: raw.emailMessageSr && raw.emailMessageSr.trim() ? raw.emailMessageSr.trim() : null,
    emailMessageEn: raw.emailMessageEn && raw.emailMessageEn.trim() ? raw.emailMessageEn.trim() : null,
  };
  if (raw.id != null && !Number.isInteger(step.id)) return { error: 'Invalid step id' };

  if (t === 'QUESTIONNAIRE') {
    const qid = Number(raw.questionnaireId);
    if (!Number.isInteger(qid) || qid <= 0) return { error: 'A questionnaire step needs a questionnaireId' };
    step.questionnaireId = qid;
    // "Open right after the table is handed in": the questionnaire opens on the hand-in page instead of arriving by e-mail.
    if (raw.config && raw.config.openImmediately === true) step.config = { openImmediately: true };
    // "Open on site": the researcher opens the questionnaire from the participant page while the participant is present (nothing is
    // e-mailed, delivery is forced to MANUAL below). It replaces "open immediately".
    if (raw.config && raw.config.onSite === true) step.config = { onSite: true };
    // A different questionnaire per participant group: the step's own questionnaireId is the default, a group listed
    // here gets its own. Groups not listed (and people without a group) get the default.
    const byGroup = Array.isArray(raw.config?.questionnaireByGroup) ? raw.config.questionnaireByGroup : [];
    const seenGroups = new Set();
    const questionnaireByGroup = [];
    for (const m of byGroup) {
      const gid = Number(m?.groupId);
      const qid2 = Number(m?.questionnaireId);
      if (!Number.isInteger(gid) || gid <= 0 || !Number.isInteger(qid2) || qid2 <= 0) return { error: 'Invalid questionnaireByGroup entry' };
      if (seenGroups.has(gid)) return { error: 'Duplicate group in questionnaireByGroup' };
      seenGroups.add(gid);
      // With the explicit per-group switch every group keeps its own entry; without it an entry equal to the default is redundant.
      if (raw.config?.byGroup === true || qid2 !== qid) questionnaireByGroup.push({ groupId: gid, questionnaireId: qid2 });
    }
    questionnaireByGroup.sort((a, b) => a.groupId - b.groupId);
    // Filled right after review session 1 or 2 ends (e.g. the post-experiment questionnaire after the last session).
    // 0 = "before the first session": only an interview can say that (it is dropped from any other questionnaire below).
    const afterRaw = raw.config?.afterReviewSession;
    const afterN = Number(afterRaw);
    if (afterN === 1 || afterN === 2 || afterRaw === 0) step.config = { ...step.config, afterReviewSession: afterN };
    if (raw.config?.byGroup === true) step.config = { ...step.config, byGroup: true };
    if (questionnaireByGroup.length) step.config = { ...step.config, questionnaireByGroup };
  } else if (raw.questionnaireId != null) {
    return { error: 'Only a questionnaire step can reference a questionnaire' };
  }

  const cfg = raw.config && typeof raw.config === 'object' ? raw.config : {};
  if (t === 'EXTERNAL_LINK') {
    const url = typeof cfg.url === 'string' ? cfg.url.trim() : '';
    if (!url || url.length > MAX_URL || !/^https?:\/\/[^\s]+$/i.test(url)) return { error: 'An external link step needs a valid http(s) url' };
    step.config = { url };
  } else if (t === 'EXPERIMENT') {
    const taskKind = typeof cfg.taskKind === 'string' ? cfg.taskKind : '';
    if (!TASK_KINDS.includes(taskKind)) return { error: 'An experiment step needs a valid taskKind' };
    step.config = { taskKind };
    // "Other": a task the platform has no module for. The researcher describes it in words (the step's email text, which
    // is all the participant gets) and marks it done by hand, so the description is required in both languages.
    if (taskKind === 'OTHER' && (!step.emailMessageSr || !step.emailMessageEn)) return { error: 'An "other" task needs a description in both languages' };
    if (taskKind === 'CODE_REVIEW' && Array.isArray(cfg.reviewQueue) && cfg.reviewQueue.length) {
      // Reference-review queue: an ordered list of PRs, each with its own mode. The participant starts them one at a time, in this order;
      // nothing is e-mailed and there is no NASA-TLX. Not combinable with the laboratory design (sequenceByGroup).
      if (Array.isArray(cfg.sequenceByGroup) && cfg.sequenceByGroup.length) return { error: 'A review queue cannot be combined with the laboratory design' };
      if (cfg.reviewQueue.length > MAX_REVIEW_QUEUE) return { error: `A review queue holds at most ${MAX_REVIEW_QUEUE} PRs` };
      const seenPr = new Set();
      const reviewQueue = [];
      for (const q of cfg.reviewQueue) {
        const pr = Number(q?.prConfigId);
        if (!Number.isInteger(pr) || pr <= 0 || !REVIEW_MODES.includes(q?.mode)) return { error: 'Each queue entry needs a PR and a mode (AI, REPORT or HYBRID)' };
        if (seenPr.has(pr)) return { error: 'A PR can be in the review queue only once' };
        seenPr.add(pr);
        reviewQueue.push({ prConfigId: pr, mode: q.mode });
      }
      step.config = { taskKind, reviewQueue, defaultMode: reviewQueue[0].mode, modeByGroup: [], includeIntro: false };
    } else if (taskKind === 'CODE_REVIEW' && cfg.labMode === true && cfg.sequencePool) {
      // Laboratory design without fixed sequences: each participant draws two different PRs and the two modes in a random order,
      // and no combination repeats before all have been used. No groups involved.
      const prConfigIds = [...new Set((Array.isArray(cfg.sequencePool.prConfigIds) ? cfg.sequencePool.prConfigIds : []).map(Number))].sort((a, b) => a - b);
      if (prConfigIds.length < 2 || prConfigIds.some((n) => !Number.isInteger(n) || n <= 0)) return { error: 'A sequence pool needs at least two PRs' };
      const modes = Array.isArray(cfg.sequencePool.modes) ? cfg.sequencePool.modes : [];
      if (modes.length !== 2 || modes[0] === modes[1] || modes.some((m) => !SEQUENCE_MODES.includes(m))) return { error: 'A sequence pool needs two different modes' };
      const gap = cfg.minGapMinutes == null ? DEFAULT_MIN_GAP_MINUTES : Number(cfg.minGapMinutes);
      if (!Number.isInteger(gap) || gap < 0 || gap > MAX_MIN_GAP_MINUTES) return { error: `minGapMinutes must be an integer from 0 to ${MAX_MIN_GAP_MINUTES}` };
      step.config = {
        taskKind, labMode: true, sequencePool: { prConfigIds, modes: [...modes] }, minGapMinutes: gap, baseline: cfg.baseline !== false,
        ...(cfg.sendLinkEmail === true ? { sendLinkEmail: true } : {}),
        ...(cfg.labIntro === true ? { labIntro: true } : {}),
        defaultMode: modes[0], modeByGroup: [], includeIntro: false,
      };
    } else if (taskKind === 'CODE_REVIEW' && Array.isArray(cfg.sequenceByGroup) && cfg.sequenceByGroup.length) {
      // Laboratory design (within-subjects): one two-session sequence per group, each session with its own mode and PR. The
      // researcher opens the sessions in the lab, nobody is e-mailed a link.
      const seen = new Set();
      const sequenceByGroup = [];
      let comparison = null;
      for (const s of cfg.sequenceByGroup) {
        const gid = Number(s?.groupId);
        if (!Number.isInteger(gid) || gid <= 0) return { error: 'Invalid sequenceByGroup entry' };
        if (seen.has(gid)) return { error: 'Duplicate group in sequenceByGroup' };
        seen.add(gid);
        if (!Array.isArray(s.sessions) || s.sessions.length !== 2) return { error: 'Each sequence needs exactly two sessions' };
        const sessions = [];
        for (const x of s.sessions) {
          const pr = Number(x?.prConfigId);
          if (!SEQUENCE_MODES.includes(x?.mode) || !Number.isInteger(pr) || pr <= 0) return { error: 'Each session needs a mode (AI, REPORT or HYBRID) and a PR' };
          sessions.push({ mode: x.mode, prConfigId: pr });
        }
        if (sessions[0].mode === sessions[1].mode) return { error: 'A sequence needs two different conditions, one session of each' };
        const pair = sessions.map((x) => x.mode).sort().join('+');
        comparison ??= pair;
        if (pair !== comparison) return { error: 'Every sequence must compare the same two conditions' };
        if (sessions[0].prConfigId === sessions[1].prConfigId) return { error: 'The two sessions of a sequence need different PRs' };
        sequenceByGroup.push({ groupId: gid, sessions });
      }
      sequenceByGroup.sort((a, b) => a.groupId - b.groupId);
      const gap = cfg.minGapMinutes == null ? DEFAULT_MIN_GAP_MINUTES : Number(cfg.minGapMinutes);
      if (!Number.isInteger(gap) || gap < 0 || gap > MAX_MIN_GAP_MINUTES) return { error: `minGapMinutes must be an integer from 0 to ${MAX_MIN_GAP_MINUTES}` };
      // defaultMode / modeByGroup / includeIntro stay in the config only so older readers of it keep working.
      step.config = {
        taskKind, labMode: true, sequenceByGroup, minGapMinutes: gap, baseline: cfg.baseline !== false,
        ...(cfg.sendLinkEmail === true ? { sendLinkEmail: true } : {}),
        ...(cfg.labIntro === true ? { labIntro: true } : {}),
        defaultMode: sequenceByGroup[0].sessions[0].mode, modeByGroup: [], includeIntro: false,
      };
    } else if (taskKind === 'CODE_REVIEW') {
      // Code Review AI: which review mode a participant gets (a default, optionally overridden per group) and whether
      // an Intro (practice) session comes first. The PR itself is chosen per participant, not here.
      if (!REVIEW_MODES.includes(cfg.defaultMode)) return { error: 'A code review step needs a defaultMode (AI, REPORT or HYBRID)' };
      const byGroup = Array.isArray(cfg.modeByGroup) ? cfg.modeByGroup : [];
      const seen = new Set();
      const modeByGroup = [];
      for (const m of byGroup) {
        const gid = Number(m?.groupId);
        if (!Number.isInteger(gid) || !REVIEW_MODES.includes(m?.mode)) return { error: 'Invalid modeByGroup entry' };
        if (seen.has(gid)) return { error: 'Duplicate group in modeByGroup' };
        seen.add(gid);
        modeByGroup.push({ groupId: gid, mode: m.mode });
      }
      step.config = { taskKind, defaultMode: cfg.defaultMode, modeByGroup, includeIntro: cfg.includeIntro === true };
    }
  } else if (t === 'SLOT_BOOKING') {
    if (!BOOKING_DISTRIBUTIONS.includes(cfg.distribution)) return { error: 'A booking step needs a distribution (PERSONAL or SHARED)' };
    const allowCancel = cfg.allowCancel !== false;
    const hours = cfg.cancelDeadlineHours == null ? 24 : Number(cfg.cancelDeadlineHours);
    if (!Number.isInteger(hours) || hours < 0 || hours > MAX_CANCEL_DEADLINE_HOURS) return { error: `cancelDeadlineHours must be an integer from 0 to ${MAX_CANCEL_DEADLINE_HOURS}` };
    step.config = { distribution: cfg.distribution, allowCancel, cancelDeadlineHours: hours };
    // Two-session studies: a minimum time between the end of the participant's booking in the previous booking step and this one's start.
    // Absent = no rule. (The booking app lists only the slots that keep the gap, and the engine does not send a link while none does.)
    if (cfg.minGapMinutes !== undefined && cfg.minGapMinutes !== null && cfg.minGapMinutes !== '') {
      const gap = Number(cfg.minGapMinutes);
      if (!Number.isInteger(gap) || gap < 0 || gap > MAX_MIN_GAP_MINUTES) return { error: `minGapMinutes must be an integer from 0 to ${MAX_MIN_GAP_MINUTES}` };
      step.config.minGapMinutes = gap;
    }
    // Booked right after a review session ends (the participant is taken to the booking page when the post-session questionnaire is done).
    if (cfg.afterReviewSession !== undefined && cfg.afterReviewSession !== null && cfg.afterReviewSession !== '') {
      const n = Number(cfg.afterReviewSession);
      if (n !== 1 && n !== 2) return { error: 'afterReviewSession must be 1 or 2' };
      step.config.afterReviewSession = n;
    }
    // A short thank-you shown on the confirmation screen and in the confirmation e-mail of this booking.
    for (const k of ['thanksSr', 'thanksEn']) {
      const v = typeof cfg[k] === 'string' ? cfg[k].trim() : '';
      if (v.length > MAX_THANKS) return { error: `${k} is up to ${MAX_THANKS} characters` };
      if (v) step.config[k] = v;
    }
  } else if (t === 'MATERIAL') {
    // Introduction material: a video (YouTube or a direct file link), a PDF (uploaded separately), or both, and a short text above them.
    const videoUrl = typeof cfg.videoUrl === 'string' ? cfg.videoUrl.trim() : '';
    if (videoUrl && (videoUrl.length > MAX_URL || !parseVideoUrl(videoUrl))) return { error: 'INVALID_VIDEO_URL' };
    const introSr = typeof cfg.introSr === 'string' ? cfg.introSr.trim() : '';
    const introEn = typeof cfg.introEn === 'string' ? cfg.introEn.trim() : '';
    if (introSr.length > MAX_MATERIAL_INTRO || introEn.length > MAX_MATERIAL_INTRO) return { error: `intro text is up to ${MAX_MATERIAL_INTRO} characters` };
    step.config = { videoUrl, requireVideoEnd: cfg.requireVideoEnd !== false, introSr, introEn };
    if (cfg.bundleWithNext === true) step.config.bundleWithNext = true;
    if (cfg.doneWithNext === true) step.config.doneWithNext = true;
    if (cfg.optional === true) step.config.optional = true;
    if (cfg.sectionWithPrev === true) step.config.sectionWithPrev = true;
  } else if (BUNDLE_TYPES.includes(t)) {
    // DEMOGRAPHIC / REI40 / BIGFIVE / NASA_TLX have no settings of their own; "send together with the next step" is the only one.
    step.config = {};
    if (cfg.bundleWithNext === true) step.config.bundleWithNext = true;
    if (cfg.optional === true) step.config.optional = true;
    if (cfg.sectionWithPrev === true) step.config.sectionWithPrev = true;
  } else if (t === 'MESSAGE' || t === 'MANUAL') {
    const bodySr = typeof cfg.bodySr === 'string' ? cfg.bodySr.trim() : '';
    const bodyEn = typeof cfg.bodyEn === 'string' ? cfg.bodyEn.trim() : '';
    if (bodySr.length > MAX_MESSAGE || bodyEn.length > MAX_MESSAGE) return { error: `body is up to ${MAX_MESSAGE} characters` };
    // A message is what the participant receives, so it is required; for a manual (in-person) step it is
    // only the researcher's own note.
    if (t === 'MESSAGE' && (!bodySr || !bodyEn)) return { error: 'A message step needs bodySr and bodyEn' };
    step.config = { bodySr, bodyEn };
  }

  // A manual step is, by definition, triggered by the researcher.
  // A shared booking link is handed out by the researcher, so there is no delivery time to choose.
  // A laboratory Code Review step is reached automatically (the session itself is opened by the researcher).
  const delivery = t === 'MANUAL' || (t === 'QUESTIONNAIRE' && step.config.onSite === true) ? 'MANUAL' : t === 'SLOT_BOOKING' && step.config.distribution === 'SHARED' ? 'AUTO' : step.config.labMode === true ? 'AUTO' : (raw.delivery ?? 'AUTO');
  if (!DELIVERIES.includes(delivery)) return { error: 'Invalid delivery' };
  step.delivery = delivery;
  if (delivery === 'AFTER_DELAY') {
    const d = Number(raw.delayDays);
    if (!Number.isInteger(d) || d < 0 || d > 365) return { error: 'delayDays must be an integer from 0 to 365' };
    step.delayDays = d;
  }
  return { step };
}

router.get('/:researchId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return;
  }
  if (!scopeGuard(req, res, researchId)) return;
  try {
    const sql = getDb();
    const research = await loadResearch(sql, researchId);
    if (!research) {
      res.status(404).json({ error: 'Research not found' });
      return;
    }
    if (research.FlowMode !== 'PROTOCOL') {
      res.status(400).json({ error: 'NOT_PROTOCOL' });
      return;
    }
    const { steps, started, pdfs } = await loadSteps(sql, researchId);
    res.json({ flowMode: research.FlowMode, steps: steps.map((s) => mapStep(s, started, pdfs)) });
  } catch (err) {
    console.error('[protocol] get error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Replaces the step list as an upsert by id: a step with an id of this research is UPDATEd in place,
// one without an id is INSERTed, an existing one missing from the payload is DELETEd (refused when
// participants already have progress on it).
router.put('/:researchId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  if (!Number.isInteger(researchId) || researchId <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return;
  }
  if (!scopeGuard(req, res, researchId)) return;
  if (!hasMinRole(req.researcher, researchId, WRITE_ROLES)) {
    res.status(403).json({ error: 'INSUFFICIENT_ROLE' });
    return;
  }

  const { steps } = req.body ?? {};
  if (!Array.isArray(steps) || steps.length > MAX_STEPS) {
    res.status(400).json({ error: `steps must be an array (up to ${MAX_STEPS} entries)` });
    return;
  }
  const normalized = [];
  for (const raw of steps) {
    const r = normalizeStep(raw);
    if (r.error) {
      res.status(400).json({ error: r.error });
      return;
    }
    normalized.push(r.step);
  }
  for (const type of SINGLETON_TYPES) {
    if (normalized.filter((s) => s.stepType === type).length > 1) {
      res.status(400).json({ error: 'DUPLICATE_STEP_TYPE', stepType: type });
      return;
    }
  }

  try {
    const sql = getDb();
    const research = await loadResearch(sql, researchId);
    if (!research) {
      res.status(404).json({ error: 'Research not found' });
      return;
    }
    if (research.FlowMode !== 'PROTOCOL') {
      res.status(400).json({ error: 'NOT_PROTOCOL' });
      return;
    }

    const { steps: existing, started } = await loadSteps(sql, researchId);
    const existingById = new Map(existing.map((e) => [e.Id, e]));
    for (const s of normalized) {
      if (s.id != null && !existingById.has(s.id)) {
        res.status(400).json({ error: 'Unknown step id for this research' });
        return;
      }
    }
    const keptIds = normalized.filter((s) => s.id != null).map((s) => s.id);
    if (new Set(keptIds).size !== keptIds.length) {
      res.status(400).json({ error: 'Duplicate step id in payload' });
      return;
    }

    // Questionnaires must belong to this research.
    const qIds = [...new Set(normalized.flatMap((s) => [
      ...(s.questionnaireId != null ? [s.questionnaireId] : []),
      ...(s.config?.questionnaireByGroup ?? []).map((m) => m.questionnaireId),
    ]))];
    if (qIds.length) {
      const own = await sql`SELECT "Id" FROM "Questionnaire" WHERE "ResearchId" = ${researchId} AND "Id" = ANY(${qIds})`;
      if (own.length !== qIds.length) {
        res.status(400).json({ error: 'Unknown questionnaire for this research' });
        return;
      }
      // An interview questionnaire is filled in by the researcher, never by the participant: the step carries `interview: true`,
      // is always delivered by hand (nothing is e-mailed or linked), and cannot open "right away", on site or per group. The only
      // timing it keeps is "after review session N" (e.g. the interview before the second session; N = 0 is before the first one).
      const interviewIds = new Set((await sql`SELECT "Id" FROM "Questionnaire" WHERE "ResearchId" = ${researchId} AND "Kind" = 'INTERVIEW' AND "Id" = ANY(${qIds})`).map((r) => r.Id));
      if (interviewIds.size) {
        for (const s of normalized) {
          if ((s.config?.questionnaireByGroup ?? []).some((m) => interviewIds.has(m.questionnaireId))) {
            res.status(400).json({ error: 'INTERVIEW_NOT_BY_GROUP' });
            return;
          }
          if (s.stepType !== 'QUESTIONNAIRE' || !interviewIds.has(s.questionnaireId)) continue;
          const after = s.config?.afterReviewSession;
          s.config = { interview: true, ...(after != null ? { afterReviewSession: after } : {}) };
          s.delivery = 'MANUAL';
          s.delayDays = null;
        }
      }
    }

    for (const s of normalized) {
      if (s.config?.afterReviewSession === 0 && s.config.interview !== true) delete s.config.afterReviewSession;
    }

    // "Open immediately" only makes sense for a questionnaire that comes right after the task (a table, a programming task or the
    // review sessions) and is delivered automatically.
    for (let i = 0; i < normalized.length; i++) {
      if (normalized[i].config?.openImmediately !== true) continue;
      const prev = normalized[i - 1];
      if (!prev || prev.stepType !== 'EXPERIMENT' || !['SHEETS', 'CODING', 'CODE_REVIEW'].includes(prev.config?.taskKind) || normalized[i].delivery !== 'AUTO') {
        res.status(400).json({ error: 'OPEN_IMMEDIATELY_INVALID' });
        return;
      }
    }

    // "Send together with the next step" needs a next step whose link can share the mail; a booking right after a review session
    // needs the lab Code Review step before it.
    for (let i = 0; i < normalized.length; i++) {
      const s = normalized[i];
      if (s.config?.bundleWithNext === true) {
        const next = normalized[i + 1];
        if (!next || !BUNDLE_TYPES.includes(next.stepType) || next.delivery !== 'AUTO' || s.delivery !== 'AUTO') {
          res.status(400).json({ error: 'BUNDLE_INVALID' });
          return;
        }
      }
      if (s.config?.afterReviewSession != null) {
        const labBefore = normalized.slice(0, i).some((x) => x.stepType === 'EXPERIMENT' && x.config?.labMode === true);
        if (!labBefore || (s.delivery !== 'AUTO' && s.config.interview !== true)) {
          res.status(400).json({ error: 'AFTER_REVIEW_INVALID' });
          return;
        }
      }
    }

    // Group ids named in a code review step must be groups of this research.
    const reviewGroupIds = [...new Set([
      ...normalized.filter((s) => s.config?.taskKind === 'CODE_REVIEW').flatMap((s) => s.config.modeByGroup.map((m) => m.groupId)),
      ...normalized.filter((s) => s.config?.taskKind === 'CODE_REVIEW').flatMap((s) => (s.config.sequenceByGroup ?? []).map((m) => m.groupId)),
      ...normalized.flatMap((s) => (s.config?.questionnaireByGroup ?? []).map((m) => m.groupId)),
    ])];
    if (reviewGroupIds.length) {
      const own = await sql`SELECT "Id" FROM "ResearchGroup" WHERE "ResearchId" = ${researchId} AND "Id" = ANY(${reviewGroupIds})`;
      if (own.length !== reviewGroupIds.length) {
        res.status(400).json({ error: 'Unknown group in modeByGroup or questionnaireByGroup' });
        return;
      }
    }

    // The PRs named in a lab sequence must be (non-intro) PR tasks of this research.
    const sequencePrIds = [...new Set(normalized.flatMap((s) => [...(s.config?.sequenceByGroup ?? []).flatMap((q) => q.sessions.map((x) => x.prConfigId)), ...(s.config?.sequencePool?.prConfigIds ?? [])]))];
    if (sequencePrIds.length) {
      const ownPr = await sql`SELECT "Id" FROM "ResearchPrConfig" WHERE "ResearchId" = ${researchId} AND "IsIntro" = FALSE AND "Id" = ANY(${sequencePrIds})`;
      if (ownPr.length !== sequencePrIds.length) {
        res.status(400).json({ error: 'Unknown PR in sequenceByGroup' });
        return;
      }
    }

    // The PRs of a review queue must be (non-intro) PR tasks of this research too.
    const queuePrIds = [...new Set(normalized.flatMap((s) => (s.config?.reviewQueue ?? []).map((x) => x.prConfigId)))];
    if (queuePrIds.length) {
      const ownQueuePr = await sql`SELECT "Id" FROM "ResearchPrConfig" WHERE "ResearchId" = ${researchId} AND "IsIntro" = FALSE AND "Id" = ANY(${queuePrIds})`;
      if (ownQueuePr.length !== queuePrIds.length) {
        res.status(400).json({ error: 'Unknown PR in reviewQueue' });
        return;
      }
    }

    // A restricted task kind may only be newly chosen (or changed to) by a superadmin; a step that already has
    // that kind can be re-saved by anyone with write access, so an owner can still edit the rest of the protocol.
    for (const s of normalized) {
      if (s.stepType !== 'EXPERIMENT' || !SUPERADMIN_TASK_KINDS.includes(s.config.taskKind)) continue;
      const prevKind = s.id != null ? existingById.get(s.id)?.Config?.taskKind : null;
      if (prevKind !== s.config.taskKind && !req.researcher.isSuperAdmin) {
        res.status(403).json({ error: 'SUPERADMIN_ONLY_TASK_KIND' });
        return;
      }
    }

    // Locking: a step that participants already have progress on can't be removed or retyped, and the
    // order up to and including the last such step is frozen (you can only append / edit after it).
    const isStarted = (id) => (started.get(id) ?? 0) > 0;
    for (const e of existing) {
      if (isStarted(e.Id) && !keptIds.includes(e.Id)) {
        res.status(409).json({ error: 'PROTOCOL_LOCKED', reason: 'STEP_HAS_PROGRESS', stepId: e.Id });
        return;
      }
    }
    for (const s of normalized) {
      if (s.id == null) continue;
      const prev = existingById.get(s.id);
      // Once a participant started, the experiment's kind — and for Code Review its modes and intro setting, which
      // decide which sessions were created for people — can no longer change.
      const kindChanged = s.stepType === 'EXPERIMENT' && prev.StepType === 'EXPERIMENT'
        && (prev.Config?.taskKind !== s.config.taskKind
          || (s.config.taskKind === 'CODE_REVIEW' && !sameJson(prev.Config, s.config)));
      // Same for a questionnaire step: once anyone received it, its default and per-group questionnaires are fixed
      // (a link already sent resolves to the participant's questionnaire when opened, so it must not change underneath them).
      const questionnaireChoiceChanged = s.stepType === 'QUESTIONNAIRE' && prev.StepType === 'QUESTIONNAIRE'
        && !sameJson(prev.Config?.questionnaireByGroup ?? [], s.config?.questionnaireByGroup ?? []);
      // A booking step's distribution decides whether participants were mailed a personal link: fixed once anyone has the step.
      const distributionChanged = s.stepType === 'SLOT_BOOKING' && prev.StepType === 'SLOT_BOOKING'
        && prev.Config?.distribution !== s.config.distribution;
      // The material a participant was shown (video, texts, whether the video has to be watched to the end) is fixed once anyone received it.
      const materialChanged = s.stepType === 'MATERIAL' && prev.StepType === 'MATERIAL'
        && !sameJson(prev.Config, s.config);
      if (isStarted(s.id) && (prev.StepType !== s.stepType || prev.QuestionnaireId !== s.questionnaireId || kindChanged || questionnaireChoiceChanged || distributionChanged || materialChanged)) {
        res.status(409).json({ error: 'PROTOCOL_LOCKED', reason: 'STEP_HAS_PROGRESS', stepId: s.id });
        return;
      }
    }
    const lastStartedIdx = existing.map((e) => isStarted(e.Id)).lastIndexOf(true);
    if (lastStartedIdx >= 0) {
      const frozen = existing.slice(0, lastStartedIdx + 1).map((e) => e.Id);
      const nextHead = normalized.slice(0, frozen.length).map((s) => s.id);
      if (frozen.length !== nextHead.length || frozen.some((id, i) => id !== nextHead[i])) {
        res.status(409).json({ error: 'PROTOCOL_LOCKED', reason: 'ORDER_FROZEN' });
        return;
      }
    }

    for (const e of existing) {
      if (!keptIds.includes(e.Id)) await sql`DELETE FROM "ResearchProtocolStep" WHERE "Id" = ${e.Id}`;
    }
    for (let i = 0; i < normalized.length; i++) {
      const s = normalized[i];
      const cfg = JSON.stringify(s.config);
      if (s.id != null) {
        await sql`
          UPDATE "ResearchProtocolStep"
          SET "SortOrder" = ${i}, "StepType" = ${s.stepType}, "TitleSr" = ${s.titleSr}, "TitleEn" = ${s.titleEn},
              "QuestionnaireId" = ${s.questionnaireId}, "Config" = ${cfg}::jsonb, "Delivery" = ${s.delivery},
              "DelayDays" = ${s.delayDays}, "EmailMessageSr" = ${s.emailMessageSr}, "EmailMessageEn" = ${s.emailMessageEn}
          WHERE "Id" = ${s.id} AND "ResearchId" = ${researchId}
        `;
      } else {
        await sql`
          INSERT INTO "ResearchProtocolStep"
            ("ResearchId","SortOrder","StepType","TitleSr","TitleEn","QuestionnaireId","Config","Delivery","DelayDays","EmailMessageSr","EmailMessageEn")
          VALUES (${researchId}, ${i}, ${s.stepType}, ${s.titleSr}, ${s.titleEn}, ${s.questionnaireId}, ${cfg}::jsonb,
                  ${s.delivery}, ${s.delayDays}, ${s.emailMessageSr}, ${s.emailMessageEn})
        `;
      }
    }
    // A consent / demographic step shows the research's own consent sections / demographic questions
    // (edited on their own pages). Make sure they exist, so a participant never gets an empty page
    // just because the researcher never opened those pages.
    // The experiment step's task kind is the research's task type (the "Zadatak" page shows it, the participant import and the apps follow it):
    // GENERIC_TASK -> GENERIC, GOOGLE_FORM -> GOOGLE_FORMS, SHEETS -> SHEETS, CODING -> CODING, CODE_REVIEW -> PR_REVIEW.
    // The sheets / code module flags follow the type (on only for their own).
    const experiment = normalized.find((s) => s.stepType === 'EXPERIMENT');
    const KIND_TO_TYPE = { GENERIC_TASK: 'GENERIC', GOOGLE_FORM: 'GOOGLE_FORMS', SHEETS: 'SHEETS', CODING: 'CODING', CODE_REVIEW: 'PR_REVIEW' };
    const mirroredType = KIND_TO_TYPE[experiment?.config.taskKind];
    if (mirroredType) {
      await sql`
        UPDATE "Research" SET "TaskType" = ${mirroredType}, "UsesSheets" = ${mirroredType === 'SHEETS'}, "UsesCode" = ${mirroredType === 'CODING'},
               "TracksParticipants" = CASE WHEN ${mirroredType === 'PR_REVIEW'} THEN TRUE ELSE "TracksParticipants" END
        WHERE "Id" = ${researchId}
      `;
    }
    if (normalized.some((s) => s.stepType === 'CONSENT')) await seedConsentDefaults(sql, researchId);
    if (normalized.some((s) => s.stepType === 'DEMOGRAPHIC')) await seedDemographicDefaults(sql, researchId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[protocol] update error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ---- Material step: the PDF -------------------------------------------------------------------------------------------------
// Own paths below `/:researchId/steps/:stepId/pdf` (a different shape from `/:researchId`, so no route is shadowed).

/** Loads a MATERIAL step of a PROTOCOL research the caller may reach, or sends the error answer and returns null. */
async function materialStep(req, res, write) {
  const researchId = Number(req.params.researchId);
  const stepId = Number(req.params.stepId);
  if (!Number.isInteger(researchId) || researchId <= 0 || !Number.isInteger(stepId) || stepId <= 0) {
    res.status(400).json({ error: 'Invalid id' });
    return null;
  }
  if (!scopeGuard(req, res, researchId)) return null;
  if (write && !hasMinRole(req.researcher, researchId, WRITE_ROLES)) {
    res.status(403).json({ error: 'INSUFFICIENT_ROLE' });
    return null;
  }
  const sql = getDb();
  const research = await loadResearch(sql, researchId);
  if (!research) {
    res.status(404).json({ error: 'Research not found' });
    return null;
  }
  if (research.FlowMode !== 'PROTOCOL') {
    res.status(400).json({ error: 'NOT_PROTOCOL' });
    return null;
  }
  const rows = await sql`SELECT "Id","StepType" FROM "ResearchProtocolStep" WHERE "Id" = ${stepId} AND "ResearchId" = ${researchId} LIMIT 1`;
  if (!rows.length || rows[0].StepType !== 'MATERIAL') {
    res.status(404).json({ error: 'Material step not found' });
    return null;
  }
  return { sql, researchId, stepId };
}

function uploadPdf(req, res, next) {
  pdfUpload.single('file')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        res.status(413).json({ error: `File too large (max ${MAX_PDF_BYTES / (1024 * 1024)}MB)` });
        return;
      }
      res.status(400).json({ error: 'Invalid upload' });
      return;
    }
    next();
  });
}

// Whether anybody already received the step: its material is then fixed (a participant's view must not change underneath them).
async function materialLocked(sql, stepId) {
  const rows = await sql`SELECT 1 FROM "ParticipantProtocolStep" WHERE "StepId" = ${stepId} AND "Status" <> 'PENDING' LIMIT 1`;
  return rows.length > 0;
}

router.put('/:researchId/steps/:stepId/pdf', uploadPdf, async (req, res) => {
  try {
    const ctx = await materialStep(req, res, true);
    if (!ctx) return;
    if (!req.file) {
      res.status(400).json({ error: 'A PDF file is required (field name "file")' });
      return;
    }
    // A real PDF starts with "%PDF-"; the name or the declared type alone proves nothing.
    if (req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      res.status(400).json({ error: 'NOT_A_PDF' });
      return;
    }
    if (await materialLocked(ctx.sql, ctx.stepId)) {
      res.status(409).json({ error: 'PROTOCOL_LOCKED', reason: 'STEP_HAS_PROGRESS' });
      return;
    }
    const filename = String(req.file.originalname || 'material.pdf').slice(0, 255);
    await ctx.sql`
      INSERT INTO "ProtocolStepFile" ("StepId","Filename","FileContent","FileSize")
      VALUES (${ctx.stepId}, ${filename}, ${req.file.buffer}, ${req.file.size})
      ON CONFLICT ("StepId") DO UPDATE SET "Filename" = EXCLUDED."Filename", "FileContent" = EXCLUDED."FileContent",
        "FileSize" = EXCLUDED."FileSize", "UpdatedAt" = NOW()
    `;
    res.status(201).json({ ok: true, filename, size: req.file.size });
  } catch (err) {
    console.error('[protocol] material pdf upload error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.get('/:researchId/steps/:stepId/pdf', async (req, res) => {
  try {
    const ctx = await materialStep(req, res, false);
    if (!ctx) return;
    const rows = await ctx.sql`SELECT "Filename","FileContent" FROM "ProtocolStepFile" WHERE "StepId" = ${ctx.stepId} LIMIT 1`;
    if (!rows.length) {
      res.status(404).json({ error: 'No PDF' });
      return;
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Disposition', 'inline; filename="material.pdf"');
    res.send(Buffer.from(rows[0].FileContent));
  } catch (err) {
    console.error('[protocol] material pdf read error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.delete('/:researchId/steps/:stepId/pdf', async (req, res) => {
  try {
    const ctx = await materialStep(req, res, true);
    if (!ctx) return;
    if (await materialLocked(ctx.sql, ctx.stepId)) {
      res.status(409).json({ error: 'PROTOCOL_LOCKED', reason: 'STEP_HAS_PROGRESS' });
      return;
    }
    await ctx.sql`DELETE FROM "ProtocolStepFile" WHERE "StepId" = ${ctx.stepId}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('[protocol] material pdf delete error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

export default router;
