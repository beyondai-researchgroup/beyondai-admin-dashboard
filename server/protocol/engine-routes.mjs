import crypto from 'node:crypto';
import { Router } from 'express';
import { getDb } from '../db.mjs';
import { advanceParticipant, advanceAllDue, portalStepUrl } from './engine.mjs';
import { drainOutbox } from '../email/outbox.mjs';
import { assignParticipantCodes } from '../participants/code.mjs';
import { planAssignment, applyAssignment } from '../research-design/assign.mjs';
import { eegConnection, ensureMonitoringOn, signalSnapshot, setLastActivity } from '../eeg-live/state.mjs';

// Public-facing entry points of the protocol engine (not under /api/admin: the caller is another
// platform app, not a logged-in researcher). Authenticated with a shared secret header instead.
//
//   POST /api/protocol-engine/advance   { participantGuid }   — a module / the forms app reports that a
//     participant finished something, so their next step can go out right away. Idempotent.
//   POST /api/protocol-engine/enroll    { researchId, email, lang } — the booking app, for a shared link: finds the participant of
//     the research with that email or creates one (code, random group and task like an import would give). Returns their guid.
//   POST /api/protocol-engine/drain-mail — send what is waiting in EmailOutbox now (X-Engine-Secret).
//   GET  /api/cron/protocol-engine      — daily sweep (Vercel Cron, Bearer CRON_SECRET): sends due
//     scheduled steps and reconciles anything a missed notification left behind.
const router = Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function secretMatches(provided, expected) {
  if (typeof provided !== 'string' || !expected) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The Code Review app asks before it lets a baseline start: does this participant's research use the EEG device, and is it connected now?
router.get('/eeg-status', async (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  const participantId = typeof req.query.participantId === 'string' ? req.query.participantId : '';
  if (!participantId || participantId.length > 50) {
    res.status(400).json({ error: 'Invalid participantId' });
    return;
  }
  try {
    const rows = await getDb()`
      SELECT r."UsesEeg" FROM "Participant" p JOIN "Research" r ON r."Id" = p."ResearchId" WHERE p."ParticipantId" = ${participantId} LIMIT 1
    `;
    res.json({ required: rows[0]?.UsesEeg === true, ...eegConnection() });
  } catch (err) {
    console.error('[protocol-engine] eeg-status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// The Code Review app's signal-check page (shown to the participant before the instrument setup) asks for the live quality per electrode.
// Only the sanitised numbers leave: no participant id, no raw frames. On Vercel there is no hub, so `connected` is false.
router.get('/eeg-signal', (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  ensureMonitoringOn();
  res.json(signalSnapshot());
});

// The Code Review backend reports what the participant is doing on screen, so the researcher's "EEG uživo" page can show the last activity next
// to the indices. Fire-and-forget on the lab laptop; on Vercel there is no hub, so the answer is 204 and nothing is kept.
router.post('/live-activity', (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  if (process.env.VERCEL) {
    res.status(204).end();
    return;
  }
  res.status(setLastActivity(req.body) ? 204 : 400).end();
});

router.post('/advance', async (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  const guid = req.body?.participantGuid;
  if (typeof guid !== 'string' || !UUID_RE.test(guid)) {
    res.status(400).json({ error: 'Invalid participantGuid' });
    return;
  }
  try {
    // immediate: the caller is the page a participant just handed in on and can take them to the next step at once.
    const r = await advanceParticipant(getDb(), guid.toLowerCase(), { immediate: req.body?.immediate === true, start: req.body?.start === true });
    // A CLASSIC research (or an unknown participant) is not an error for the caller: nothing to do.
    res.json({ ok: r.ok, reason: r.reason ?? null, finished: !!r.finished, openUrl: r.openUrl ?? null });
  } catch (err) {
    console.error('[protocol-engine] advance error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// The progress page (forms app) opens one of the participant's steps: this gives the live address of a step that is available to them.
router.post('/step-url', async (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  const guid = req.body?.participantGuid;
  const stepId = Number(req.body?.stepId);
  if (typeof guid !== 'string' || !UUID_RE.test(guid) || !Number.isInteger(stepId) || stepId <= 0) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }
  try {
    const r = await portalStepUrl(getDb(), guid.toLowerCase(), stepId);
    res.status(r.ok ? 200 : 409).json({ ok: r.ok, url: r.url ?? null, reason: r.reason ?? null });
  } catch (err) {
    console.error('[protocol-engine] step-url error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// A platform app that queued a message in EmailOutbox itself (the booking app's confirmations) asks for it to be sent right away: the
// admin holds the mail relays' secrets and counts every send against the daily limit, so the apps never send mail on their own.
router.post('/drain-mail', async (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  try {
    res.json({ ok: true, ...(await drainOutbox(getDb(), { budgetMs: 20_000 })) });
  } catch (err) {
    console.error('[protocol-engine] drain-mail error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.post('/enroll', async (req, res) => {
  if (!secretMatches(req.get('x-engine-secret'), process.env.PROTOCOL_ENGINE_SECRET)) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  const researchId = Number(req.body?.researchId);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim() : '';
  const lang = req.body?.lang === 'en' ? 'en' : 'sr';
  if (!Number.isInteger(researchId) || researchId <= 0 || email.length > 255 || !EMAIL_RE.test(email)) {
    res.status(400).json({ error: 'INVALID_INPUT' });
    return;
  }
  try {
    const sql = getDb();
    const research = (await sql`SELECT "FlowMode" FROM "Research" WHERE "Id" = ${researchId}`)[0];
    if (!research || research.FlowMode !== 'PROTOCOL') {
      res.status(404).json({ error: 'NOT_FOUND' });
      return;
    }
    const found = await sql`
      SELECT "Guid","ParticipantId" FROM "Participant"
      WHERE "ResearchId" = ${researchId} AND LOWER("Email") = LOWER(${email})
      ORDER BY "ParticipantId" LIMIT 2
    `;
    if (found.length > 1) {
      res.status(409).json({ error: 'EMAIL_AMBIGUOUS' });
      return;
    }
    if (found.length === 1) {
      await sql`UPDATE "Participant" SET "Language" = COALESCE("Language", ${lang}) WHERE "Guid" = ${found[0].Guid}`;
      res.json({ guid: found[0].Guid, participantId: found[0].ParticipantId, created: false });
      return;
    }
    // A new participant: a generated id (unique inside the research), a code, and the random group / task the design asks for.
    let created = null;
    for (let attempt = 0; attempt < 3 && !created; attempt++) {
      const participantId = `bk-${crypto.randomBytes(4).toString('hex')}`;
      let ins;
      try {
        ins = await sql`
          INSERT INTO "Participant" ("ParticipantId","ResearchId","Email","Language","SelfEnrolledAt")
          VALUES (${participantId}, ${researchId}, ${email}, ${lang}, NOW())
          ON CONFLICT ("ResearchId","ParticipantId") DO NOTHING
          RETURNING "Guid","ParticipantId"
        `;
      } catch (err) {
        // Two requests for the same address at once: the other one created the participant first (UX_Participant_ResearchEmail).
        if (err?.code !== '23505') throw err;
        const again = await sql`SELECT "Guid","ParticipantId" FROM "Participant" WHERE "ResearchId" = ${researchId} AND LOWER(BTRIM("Email")) = LOWER(BTRIM(${email})) LIMIT 1`;
        if (!again.length) throw err;
        res.json({ guid: again[0].Guid, participantId: again[0].ParticipantId, created: false });
        return;
      }
      if (ins.length) created = ins[0];
    }
    if (!created) {
      res.status(500).json({ error: 'Server error' });
      return;
    }
    try {
      await assignParticipantCodes(sql, researchId, [created.Guid]);
      const mode = await sql`SELECT "AssignmentMode" FROM "ResearchDesign" WHERE "ResearchId" = ${researchId}`;
      if (mode[0]?.AssignmentMode === 'RANDOM') {
        const plan = await planAssignment(sql, researchId, { participantIds: [created.ParticipantId] });
        if (!plan.error) await applyAssignment(sql, researchId, plan);
      }
    } catch (err) {
      // The booking itself must not fail over the bookkeeping: the researcher can still assign a group / code afterwards.
      console.error('[protocol-engine] enroll bookkeeping failed:', err?.message ?? err);
    }
    res.status(201).json({ guid: created.Guid, participantId: created.ParticipantId, created: true });
  } catch (err) {
    console.error('[protocol-engine] enroll error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

/** Handler for GET /api/cron/protocol-engine (mounted in server/index.mjs next to the other cron route). */
export async function protocolCronHandler(req, res) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.get('authorization') !== `Bearer ${secret}`) {
    res.status(401).json({ error: 'UNAUTHORIZED' });
    return;
  }
  try {
    const swept = await advanceAllDue(getDb());
    res.json({ ok: true, ...swept, mail: await drainOutbox(getDb(), { budgetMs: 30_000 }) });
  } catch (err) {
    console.error('[protocol-engine] cron error:', err);
    res.status(500).json({ error: 'Server error' });
  }
}

export default router;
