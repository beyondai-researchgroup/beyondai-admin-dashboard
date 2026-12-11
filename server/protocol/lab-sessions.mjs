import { eegConnection } from '../eeg-live/state.mjs';
import { DEFAULT_MIN_GAP_MINUTES, isLabCodeReview, labCodeReviewUrl, missingPrerequisites } from './engine.mjs';

// Laboratory review sessions of a PROTOCOL research (2026-11). The participant sits in the lab with the EEG device; the
// researcher opens each session from the participant page, so a session can never be started from home, and the second
// one only after a minimum gap. Both the admin pages and the Code Review backend read the same fields
// (ParticipantSession.OpenedAt / BaselineDoneAt), this module is the admin side of that.

/** The research's Code Review step when it is configured for the lab design, else null. */
export async function loadLabStep(sql, researchId) {
  const rows = await sql`
    SELECT "Id","StepType","Config" FROM "ResearchProtocolStep"
    WHERE "ResearchId" = ${researchId} AND "StepType" = 'EXPERIMENT' AND "Config"->>'taskKind' = 'CODE_REVIEW'
    ORDER BY "SortOrder","Id" LIMIT 1
  `;
  return rows[0] && isLabCodeReview(rows[0]) ? rows[0] : null;
}

const minGapOf = (step) => {
  const g = Number(step.Config?.minGapMinutes);
  return Number.isFinite(g) && g >= 0 ? g : DEFAULT_MIN_GAP_MINUTES;
};
const needsBaseline = (step) => step.Config?.baseline !== false;

/**
 * Does this lab session start with the headset signal check (two head diagrams on the participant's screen, the researcher presses Continue)?
 * Same rule as the Code Review backend (GetLabGateAsync): the research records EEG, the step has not switched it off, and it is the start of the lab day
 * (the Intro, or session 1 when there is no Intro) or session 2. Session 1 after an Intro has none: the device is already on the head.
 */
export function signalCheckApplies(step, usesEeg, order, hasIntro) {
  if (usesEeg !== true || step?.Config?.signalCheck === false) return false;
  return order === 0 || order === 2 || (order === 1 && !hasIntro);
}

// States of a session in order: READY (can be opened) -> BASELINE (opened, baseline running) -> AWAITING_RELEASE (opened, the baseline is done or not
// needed, the participant waits for the researcher) -> IN_PROGRESS (the researcher released the review) -> FINISHED.

/**
 * The participant's laboratory sessions in their own order, each with a state:
 *  FINISHED; WAITING_PREVIOUS (the session before it is not finished); TOO_SOON (the minimum gap has not passed, unlockAt says when);
 *  READY (can be opened now); BASELINE (opened, the baseline is being recorded); AWAITING_RELEASE (baseline done, the researcher has not
 *  let the participant start the review yet); IN_PROGRESS (released, review can run).
 */
export async function labSessionStates(sql, participantGuid, step, now = new Date()) {
  const intro = await labIntroRow(sql, participantGuid, step);
  const rows = await sql`
    SELECT ps."SessionId", s."Name", ps."SequenceOrder", ps."IsFinished", ps."FinishedAt", ps."OpenedAt", ps."BaselineStartedAt", ps."BaselineDoneAt",
           ps."ReviewReleasedAt", ps."SignalCheckDoneAt", pc."Label" AS "PrLabel"
    FROM "ParticipantSession" ps JOIN "Sessions" s ON s."Id" = ps."SessionId"
    LEFT JOIN "ResearchPrConfig" pc ON pc."Id" = ps."PrConfigId"
    WHERE ps."ParticipantGuid" = ${participantGuid} AND ps."SequenceOrder" IN (1, 2) AND ps."ReviewMode" IS NULL
    ORDER BY ps."SequenceOrder"
  `;
  const usesEeg = (await sql`SELECT r."UsesEeg" FROM "Participant" p JOIN "Research" r ON r."Id" = p."ResearchId" WHERE p."Guid" = ${participantGuid}`)[0]?.UsesEeg === true;
  return computeLabStates(rows, step, now, intro, usesEeg);
}

/**
 * The introduction tutorial of a lab research (SequenceOrder 0, only when the step has labIntro), or null. It is opened by the researcher on its
 * own, before session 1; it has no instrument setup and no release.
 */
export async function labIntroRow(sql, participantGuid, step) {
  if (step?.Config?.labIntro !== true) return null;
  const rows = await sql`
    SELECT ps."SessionId", ps."IsFinished", ps."FinishedAt", ps."OpenedAt", ps."SignalCheckDoneAt"
    FROM "ParticipantSession" ps
    WHERE ps."ParticipantGuid" = ${participantGuid} AND ps."SequenceOrder" = 0 AND ps."ReviewMode" IS NULL LIMIT 1
  `;
  return rows[0] ?? null;
}

/** State of the introduction: FINISHED, SIGNAL_CHECK (opened, the headset signal is being checked), IN_PROGRESS (opened) or READY (can be opened). */
export function computeIntroState(intro, step = null, usesEeg = false) {
  if (!intro) return null;
  const checking = !!intro.OpenedAt && !intro.IsFinished && !intro.SignalCheckDoneAt && signalCheckApplies(step, usesEeg, 0, true);
  return {
    sessionId: intro.SessionId, order: 0,
    state: intro.IsFinished ? 'FINISHED' : checking ? 'SIGNAL_CHECK' : intro.OpenedAt ? 'IN_PROGRESS' : 'READY',
    signalCheckDoneAt: intro.SignalCheckDoneAt ?? null,
    openedAt: intro.OpenedAt ?? null, finishedAt: intro.FinishedAt ?? null,
  };
}

/** Every lab session row of a research (all participants), for the participants matrix; group the result by ParticipantGuid. */
export async function labSessionRowsOfResearch(sql, researchId) {
  return sql`
    SELECT ps."ParticipantGuid", ps."SessionId", s."Name", ps."SequenceOrder", ps."IsFinished", ps."FinishedAt", ps."OpenedAt",
           ps."BaselineStartedAt", ps."BaselineDoneAt", ps."ReviewReleasedAt", ps."SignalCheckDoneAt", pc."Label" AS "PrLabel"
    FROM "ParticipantSession" ps JOIN "Sessions" s ON s."Id" = ps."SessionId"
    LEFT JOIN "ResearchPrConfig" pc ON pc."Id" = ps."PrConfigId"
    WHERE ps."ResearchId" = ${researchId} AND ps."SequenceOrder" IN (1, 2) AND ps."ReviewMode" IS NULL
    ORDER BY ps."ParticipantGuid", ps."SequenceOrder"
  `;
}

/** Pure part of labSessionStates: rows of ONE participant ordered by SequenceOrder. */
export function computeLabStates(rows, step, now = new Date(), intro = null, usesEeg = false) {
  const gapMs = minGapOf(step) * 60 * 1000;
  const baseline = needsBaseline(step);
  return rows.map((r, i) => {
    const prev = i > 0 ? rows[i - 1] : null;
    let state;
    let unlockAt = null;
    if (r.IsFinished) state = 'FINISHED';
    else if (prev && !prev.IsFinished) state = 'WAITING_PREVIOUS';
    // The introduction comes first: session 1 is not opened before it is finished (one that was already opened keeps its state).
    else if (!prev && intro && !intro.IsFinished && !r.OpenedAt) state = 'WAITING_PREVIOUS';
    else {
      unlockAt = prev?.FinishedAt ? new Date(new Date(prev.FinishedAt).getTime() + gapMs) : null;
      if (unlockAt && unlockAt > now && !r.OpenedAt) state = 'TOO_SOON';
      else if (!r.OpenedAt) state = 'READY';
      else if (signalCheckApplies(step, usesEeg, r.SequenceOrder, !!intro) && !r.SignalCheckDoneAt) state = 'SIGNAL_CHECK';
      else if (baseline && !r.BaselineDoneAt) state = 'BASELINE';
      else state = r.ReviewReleasedAt ? 'IN_PROGRESS' : 'AWAITING_RELEASE';
    }
    return {
      sessionId: r.SessionId, name: r.Name, order: r.SequenceOrder, prLabel: r.PrLabel ?? null, state,
      unlockAt: state === 'TOO_SOON' ? unlockAt : null,
      openedAt: r.OpenedAt, signalCheckDoneAt: r.SignalCheckDoneAt ?? null, baselineStartedAt: r.BaselineStartedAt, baselineDoneAt: r.BaselineDoneAt, reviewReleasedAt: r.ReviewReleasedAt ?? null, finishedAt: r.FinishedAt,
    };
  });
}

/**
 * The detailed course of the laboratory step, for the researcher's participant page: every part in order (the intro tutorial and its
 * NASA-TLX, then for each session: opened in the lab, instrument setup, release, review, NASA-TLX, short questionnaire; between the sessions
 * the booking of the second one, and at the end the closing questionnaire). Each part is DONE (with the time), ACTIVE (the first one not done)
 * or WAITING. Pure: everything it needs is passed in.
 *
 * @param {object} a
 *   labStep       the Code Review step (its Config says whether there is an intro tutorial and whether an instrument setup is needed)
 *   usesEeg       the research records EEG (then some sessions start with the signal check)
 *   sessions      computeLabStates() rows of the two sessions, each with decidedAt / tlxAt / postAt
 *   intro         the Intro tutorial row ({ openedAt, decidedAt, tlxAt, finishedAt }) or null
 *   bookingAfter1 the step booked right after the first session ({ stepId, done, at }) or null
 *   interviews    interviews the researcher holds after review session N, 0 = before the first ([{ stepId, after, done, at, draft }])
 *   closing       steps filled in right after the second session ([{ stepId, done, at, onSite }])
 */
export function computeLabSubSteps({ labStep, usesEeg = false, sessions, intro, bookingAfter1, interviews = [], closing }) {
  const out = [];
  const add = (key, done, at, extra = {}) => out.push({ key, state: done ? 'DONE' : 'WAITING', at: done ? at ?? null : null, ...extra });
  const baseline = needsBaseline(labStep);
  const addInterviews = (after) => {
    for (const iv of interviews.filter((x) => x.after === after)) add('INTERVIEW', iv.done, iv.at, { stepId: iv.stepId, draft: iv.draft === true });
  };
  addInterviews(0);
  if (labStep.Config?.labIntro === true) {
    add('INTRO_OPEN', !!intro?.openedAt, intro?.openedAt, { sessionId: intro?.sessionId ?? null, action: intro && !intro.openedAt && !intro.isFinished && intro.sessionId != null ? 'OPEN' : null });
    if (signalCheckApplies(labStep, usesEeg, 0, true)) add('SIGNAL', !!intro?.signalCheckDoneAt, intro?.signalCheckDoneAt, { order: 0, sessionId: intro?.sessionId ?? null });
    add('INTRO', !!intro?.decidedAt, intro?.decidedAt);
    add('INTRO_TLX', !!intro?.tlxAt, intro?.tlxAt);
  }
  sessions.forEach((s, i) => {
    const order = s.order;
    const opened = !!s.openedAt;
    add('OPEN', opened, s.openedAt, { order, sessionId: s.sessionId, action: !opened && s.state === 'READY' && s.sessionId != null ? 'OPEN' : null, unlockAt: s.state === 'TOO_SOON' ? s.unlockAt : null, blockedBy: s.state === 'WAITING_PREVIOUS' ? 'PREVIOUS' : null });
    if (signalCheckApplies(labStep, usesEeg, order, !!intro || labStep.Config?.labIntro === true)) add('SIGNAL', !!s.signalCheckDoneAt, s.signalCheckDoneAt, { order, sessionId: s.sessionId });
    if (baseline) add('SETUP', !!s.baselineDoneAt, s.baselineDoneAt, { order, sessionId: s.sessionId, phases: s.baselinePhases ?? [] });
    add('RELEASE', !!s.reviewReleasedAt, s.reviewReleasedAt, { order, sessionId: s.sessionId, action: s.state === 'AWAITING_RELEASE' && s.sessionId != null ? 'RELEASE' : null });
    add('REVIEW', !!s.decidedAt, s.decidedAt, { order, sessionId: s.sessionId });
    add('TLX', !!s.tlxAt, s.tlxAt, { order, sessionId: s.sessionId });
    add('POST', !!s.postAt, s.postAt, { order, sessionId: s.sessionId });
    if (i === 0 && bookingAfter1) add('BOOKING', bookingAfter1.done, bookingAfter1.at, { stepId: bookingAfter1.stepId, slotAt: bookingAfter1.slotAt ?? null });
    addInterviews(i + 1);
  });
  for (const c of closing ?? []) add('FINAL', c.done, c.at, { stepId: c.stepId, onSite: c.onSite === true });
  // The first part that is not done is where the participant is now; the rest still wait.
  const firstOpen = out.findIndex((x) => x.state !== 'DONE');
  if (firstOpen >= 0) out[firstOpen].state = 'ACTIVE';
  return out;
}

/**
 * Researcher opens one laboratory session. Idempotent for a session that is already open. Refused while the previous session
 * is not finished (WAITING_PREVIOUS) or the minimum gap has not passed (TOO_SOON, with unlockAt).
 * @returns {Promise<{ ok: boolean, reason?: string, unlockAt?: Date, labUrl?: string }>}
 */
export async function openLabSession(sql, { participant, step, sessionId, researcherId }) {
  // The introduction tutorial is opened on its own (it needs neither the EEG device nor a minimum gap).
  const introRow = await labIntroRow(sql, participant.Guid, step);
  if (introRow && introRow.SessionId === sessionId) {
    if (introRow.IsFinished) return { ok: false, reason: 'ALREADY_FINISHED' };
    if (!introRow.OpenedAt) {
      const missing = await missingPrerequisites(sql, participant.Guid);
      if (missing.length) return { ok: false, reason: 'PREREQUISITES_MISSING', missing };
      await sql`
        UPDATE "ParticipantSession" SET "OpenedAt" = NOW(), "OpenedBy" = ${researcherId}
        WHERE "ParticipantGuid" = ${participant.Guid} AND "SequenceOrder" = 0 AND "IsFinished" = FALSE
      `;
    }
    return { ok: true, labUrl: await labCodeReviewUrl(sql, participant) };
  }
  const states = await labSessionStates(sql, participant.Guid, step);
  const target = states.find((s) => s.sessionId === sessionId);
  if (!target) return { ok: false, reason: 'SESSION_NOT_FOUND' };
  if (target.state === 'FINISHED') return { ok: false, reason: 'ALREADY_FINISHED' };
  if (!target.openedAt) {
    // Everything the participant had to do before the sessions (questionnaires, the introduction, NASA-TLX) has to be finished.
    const missing = await missingPrerequisites(sql, participant.Guid, { sessionOrdinal: target.order > 0 ? target.order : 1 });
    if (missing.length) return { ok: false, reason: 'PREREQUISITES_MISSING', missing };
    // A research that uses the EEG device cannot start its baseline without the device, so the session is not opened until it is connected.
    if (needsBaseline(step)) {
      const uses = (await sql`SELECT "UsesEeg" FROM "Research" WHERE "Id" = ${participant.ResearchId}`)[0]?.UsesEeg === true;
      if (uses && !eegConnection().connected) return { ok: false, reason: 'EEG_NOT_CONNECTED' };
    }
  }
  if (target.state === 'WAITING_PREVIOUS') return { ok: false, reason: 'WAITING_PREVIOUS' };
  if (target.state === 'TOO_SOON') return { ok: false, reason: 'TOO_SOON', unlockAt: target.unlockAt };
  if (!target.openedAt) {
    await sql`
      UPDATE "ParticipantSession" SET "OpenedAt" = NOW(), "OpenedBy" = ${researcherId}
      WHERE "ParticipantGuid" = ${participant.Guid} AND "SessionId" = ${sessionId} AND "IsFinished" = FALSE
    `;
  }
  return { ok: true, labUrl: await labCodeReviewUrl(sql, participant) };
}

/**
 * Researcher lets the participant start the review (after the baseline). Idempotent for a session that is already released. Refused when
 * the session is not open (NOT_OPENED), the baseline is still being recorded (BASELINE_NOT_DONE) or the session is finished.
 */
export async function releaseLabSession(sql, { participant, step, sessionId, researcherId }) {
  const states = await labSessionStates(sql, participant.Guid, step);
  const target = states.find((s) => s.sessionId === sessionId);
  if (!target) return { ok: false, reason: 'SESSION_NOT_FOUND' };
  if (target.state === 'FINISHED') return { ok: false, reason: 'ALREADY_FINISHED' };
  if (target.state === 'IN_PROGRESS') return { ok: true, already: true };
  if (target.state === 'SIGNAL_CHECK') return { ok: false, reason: 'SIGNAL_CHECK_NOT_DONE' };
  if (target.state === 'BASELINE') return { ok: false, reason: 'BASELINE_NOT_DONE' };
  if (target.state !== 'AWAITING_RELEASE') return { ok: false, reason: 'NOT_OPENED' };
  await sql`
    UPDATE "ParticipantSession" SET "ReviewReleasedAt" = NOW(), "ReviewReleasedBy" = ${researcherId}
    WHERE "ParticipantGuid" = ${participant.Guid} AND "SessionId" = ${sessionId} AND "IsFinished" = FALSE
  `;
  return { ok: true };
}

/**
 * Researcher takes an opened session back (opened by mistake). Only before the review started: once the baseline has begun
 * (EEG recording running) it can no longer be taken back.
 */
export async function closeLabSession(sql, { participant, sessionId, step }) {
  // The introduction can be taken back until it is finished.
  const introRow = step ? await labIntroRow(sql, participant.Guid, step) : null;
  if (introRow && introRow.SessionId === sessionId) {
    const done = await sql`
      UPDATE "ParticipantSession" SET "OpenedAt" = NULL, "OpenedBy" = NULL, "SignalCheckDoneAt" = NULL
      WHERE "ParticipantGuid" = ${participant.Guid} AND "SequenceOrder" = 0 AND "IsFinished" = FALSE AND "OpenedAt" IS NOT NULL
      RETURNING "Id"
    `;
    return done.length ? { ok: true } : { ok: false, reason: 'CANNOT_CLOSE' };
  }
  const rows = await sql`
    UPDATE "ParticipantSession" SET "OpenedAt" = NULL, "OpenedBy" = NULL, "ReviewReleasedAt" = NULL, "ReviewReleasedBy" = NULL, "SignalCheckDoneAt" = NULL
    WHERE "ParticipantGuid" = ${participant.Guid} AND "SessionId" = ${sessionId} AND "IsFinished" = FALSE AND "BaselineStartedAt" IS NULL
    RETURNING "Id", "SequenceOrder"
  `;
  if (!rows.length) return { ok: false, reason: 'CANNOT_CLOSE' };
  return { ok: true };
}
