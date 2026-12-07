import { reviewPlan } from './engine.mjs';
import { hasPool } from './sequence-pool.mjs';

// What each participant of a PROTOCOL research with a Code Review step is assigned: for every review session the PR and the mode. It is known as soon as the
// participant has a group (the lab design keys the sequence by group; the simple design takes the mode from the group or the default and the PR from the
// participant), so the researcher sees it right after the import, long before the protocol creates the sessions. Once the session rows exist they win over
// the plan (a PR changed in the step afterwards does not rewrite what a started participant was given). Pure: everything it needs is passed in.

export const REVIEW_MODES = {
  REPORT: { sr: 'Report', en: 'Report' },
  HYBRID: { sr: 'AI mode', en: 'AI mode' },
  AI: { sr: 'AI klasični', en: 'Classic AI' },
};
const MODE_BY_SESSION = { 2: 'AI', 3: 'REPORT', 4: 'HYBRID' };
export const MODE_ORDER = ['REPORT', 'HYBRID', 'AI'];

/**
 * @param {object} a
 *   step        the Code Review step ({ Config })
 *   participant { GroupId, CodeReviewPrConfigId }
 *   existing    the participant's ParticipantSession rows ({ SessionId, SequenceOrder, PrConfigId, ReviewMode, IsFinished })
 *   prLabel     Map(prConfigId -> label)
 *   labState    Map(sessionId -> lab state) for the lab design, else empty
 * @returns {{ sessions: object[]|null, reason: string|null }} reason is NO_GROUP / NO_SEQUENCE / NO_PR when nothing can be shown
 */
export function reviewAssignmentOf({ step, participant, existing, prLabel, labState }) {
  const cfg = step.Config ?? {};
  const row = (order, sessionId, mode, prConfigId, actual) => ({
    order, sessionId, mode, modeLabelSr: REVIEW_MODES[mode].sr, modeLabelEn: REVIEW_MODES[mode].en,
    prConfigId: prConfigId ?? null, prLabel: prConfigId != null ? prLabel.get(prConfigId) ?? null : null,
    created: !!actual, finished: actual?.IsFinished === true, state: labState.get(sessionId) ?? null,
  });
  const plan = reviewPlan(step, participant);
  const planned = [];
  if (plan) {
    for (const s of plan.sessions) {
      // The introduction tutorial is not one of the compared sessions.
      if (s.sessionId === 1 || s.seq === 0) continue;
      const mode = s.mode ?? MODE_BY_SESSION[s.sessionId] ?? plan.mode;
      if (!REVIEW_MODES[mode]) continue;
      planned.push({ order: planned.length + 1, sessionId: s.sessionId, mode, prConfigId: s.prConfigId ?? participant.CodeReviewPrConfigId ?? null });
    }
  }
  const actualByOrder = [...existing].filter((r) => r.SessionId !== 1 && (r.SequenceOrder ?? 1) > 0).sort((x, y) => (x.SequenceOrder ?? 0) - (y.SequenceOrder ?? 0));
  if (actualByOrder.length) {
    const sessions = actualByOrder.map((r, i) => {
      const mode = r.ReviewMode && REVIEW_MODES[r.ReviewMode] ? r.ReviewMode : MODE_BY_SESSION[r.SessionId] ?? planned[i]?.mode;
      return REVIEW_MODES[mode] ? row(i + 1, r.SessionId, mode, r.PrConfigId ?? planned[i]?.prConfigId, r) : null;
    }).filter(Boolean);
    if (sessions.length) return { sessions, reason: null };
  }
  // Pool design: nothing is known until the protocol is started (the draw happens then).
  if (!plan && hasPool(cfg)) return { sessions: null, reason: 'NOT_DRAWN' };
  if (!plan) {
    const seqDesign = Array.isArray(cfg.sequenceByGroup) && cfg.sequenceByGroup.length > 0;
    if (participant.GroupId == null && (seqDesign || (cfg.modeByGroup ?? []).length)) return { sessions: null, reason: 'NO_GROUP' };
    return { sessions: null, reason: seqDesign ? 'NO_SEQUENCE' : 'NO_MODE' };
  }
  if (!planned.length) return { sessions: null, reason: 'NO_MODE' };
  if (planned.some((s) => s.prConfigId == null)) return { sessions: planned.map((s) => row(s.order, s.sessionId, s.mode, s.prConfigId, null)), reason: 'NO_PR' };
  return { sessions: planned.map((s) => row(s.order, s.sessionId, s.mode, s.prConfigId, null)), reason: null };
}
