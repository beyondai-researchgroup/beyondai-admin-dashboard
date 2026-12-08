// Time slots participants book themselves (the SLOT_BOOKING protocol step), PROTOCOL researches only.
//
// A booking step owns its slots. A slot has a date and start time (Belgrade time, like every appointment on the platform),
// a duration, a capacity (1 = individual, more = a group slot with that many places), ONLINE / IN_PERSON details and
// optional filters (only participants of one group and / or with one task see it). Participants book in the booking app
// (booking-andrejkatin) through a personal link (PERSONAL steps) or one shared link (SHARED steps); this router is the
// researcher's side: define slots (one by one, or a whole range cut into equal slots), see who booked, cancel a booking,
// copy the shared link.
//
// Own router and base path; nothing here touches the older experimental-session slots (session-slots), which are
// appointments the researcher assigns by hand. Reservations are keyed by Participant.Guid.
import crypto from 'node:crypto';
import { Router } from 'express';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { hasMinRole } from '../roles.mjs';
import { dateOnly } from '../date-only.mjs';
import { reconcileBooking } from './mirror.mjs';
import { platformUrl } from '../app-urls.mjs';

const router = Router();
router.use(requireAuth);

const WRITE_ROLES = ['OWNER', 'COLLABORATOR'];
const MAX_URL = 500;
const MAX_LOCATION = 300;
const MAX_TITLE = 150;
const MAX_NEW_SLOTS = 200;
const MAX_CAPACITY = 500;
const KINDS = ['ONLINE', 'IN_PERSON'];

// After every change the slots' mirror in the experimental sessions is brought up to date at once (best-effort: a failure never fails the change).
const syncMirror = (sql, researchId) => reconcileBooking(sql, researchId, { force: true }).catch((err) => console.error('[booking] mirror sync failed:', err));

const bookingUrl = () => platformUrl('BOOKING_APP_URL');

function scopeGuard(req, res, researchId) {
  try {
    resolveResearchScope(req.researcher, researchId);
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

const isId = (v) => Number.isInteger(v) && v > 0;
const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isDate = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const toMinutes = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const toHm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** Today's date and the time of day in Belgrade, as 'YYYY-MM-DD' and 'HH:MM' (a slot is local time there). */
function belgradeNow() {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Belgrade', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date());
  const g = (t) => parts.find((p) => p.type === t).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, time: `${g('hour')}:${g('minute')}` };
}
const isPast = (date, time) => {
  const now = belgradeNow();
  return date < now.date || (date === now.date && time <= now.time);
};

function cleanText(v, max) {
  if (v === null || v === undefined) return { ok: true, value: null };
  if (typeof v !== 'string' || v.length > max) return { ok: false };
  const t = v.trim();
  return { ok: true, value: t || null };
}

function cleanUrl(v) {
  const t = cleanText(v, MAX_URL);
  if (!t.ok || t.value === null) return t;
  try {
    const u = new URL(t.value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false };
  } catch {
    return { ok: false };
  }
  return t;
}

/** The research (scope-checked, PROTOCOL only) and its booking step; answers and returns null otherwise. */
async function loadStep(req, res, sql, researchId, stepId) {
  if (!isId(researchId) || !isId(stepId)) {
    res.status(400).json({ error: 'Invalid id' });
    return null;
  }
  if (!scopeGuard(req, res, researchId)) return null;
  const rows = await sql`
    SELECT s."Id", s."ResearchId", s."TitleSr", s."TitleEn", s."Config", r."FlowMode"
    FROM "ResearchProtocolStep" s JOIN "Research" r ON r."Id" = s."ResearchId"
    WHERE s."Id" = ${stepId} AND s."ResearchId" = ${researchId} AND s."StepType" = 'SLOT_BOOKING' LIMIT 1
  `;
  if (!rows[0]) {
    res.status(404).json({ error: 'Booking step not found' });
    return null;
  }
  if (rows[0].FlowMode !== 'PROTOCOL') {
    res.status(400).json({ error: 'NOT_PROTOCOL' });
    return null;
  }
  return rows[0];
}

/** Group / task filters must belong to the research. Returns { error } or { groupId, researchTaskId }. */
async function checkFilters(sql, researchId, body) {
  const groupId = body?.groupId == null ? null : body.groupId;
  const researchTaskId = body?.researchTaskId == null ? null : body.researchTaskId;
  if (groupId !== null) {
    if (!isId(groupId)) return { error: 'INVALID_GROUP' };
    if (!(await sql`SELECT 1 FROM "ResearchGroup" WHERE "Id" = ${groupId} AND "ResearchId" = ${researchId}`).length) return { error: 'INVALID_GROUP' };
  }
  if (researchTaskId !== null) {
    if (!isId(researchTaskId)) return { error: 'INVALID_TASK' };
    if (!(await sql`SELECT 1 FROM "ResearchTask" WHERE "Id" = ${researchTaskId} AND "ResearchId" = ${researchId}`).length) return { error: 'INVALID_TASK' };
  }
  return { groupId, researchTaskId };
}

/** The slot's title (it becomes the name of the experimental session of its day). Required when `required`; an absent title on an update keeps the old one. */
function parseTitle(body, { required }) {
  if (!required && body?.title === undefined) return { value: undefined };
  const t = cleanText(body?.title, MAX_TITLE);
  if (!t.ok || !t.value) return { error: 'TITLE_REQUIRED' };
  return { value: t.value };
}

/** Kind, link / location and capacity — the fields shared by create and update. */
function parseCommon(body) {
  const kind = body?.kind;
  if (!KINDS.includes(kind)) return { error: 'INVALID_KIND' };
  const capacity = body?.capacity === undefined ? 1 : body.capacity;
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > MAX_CAPACITY) return { error: 'INVALID_CAPACITY' };
  let meetingUrl = null;
  let location = null;
  if (kind === 'ONLINE') {
    const u = cleanUrl(body?.meetingUrl);
    if (!u.ok) return { error: 'INVALID_URL' };
    meetingUrl = u.value;
  } else {
    const l = cleanText(body?.location, MAX_LOCATION);
    if (!l.ok || !l.value) return { error: 'LOCATION_REQUIRED' };
    location = l.value;
  }
  return { value: { kind, capacity, meetingUrl, location } };
}

const mapSlot = (r, reservations) => ({
  id: r.Id,
  stepId: r.StepId,
  date: dateOnly(r.SlotDate),
  startTime: r.StartHm,
  durationMinutes: r.DurationMinutes,
  capacity: r.Capacity,
  bookedCount: r.BookedCount,
  kind: r.Kind,
  meetingUrl: r.MeetingUrl,
  location: r.Location,
  groupId: r.GroupId ?? null,
  groupName: r.GroupName ?? null,
  title: r.Title ?? null,
  experimentalSessionId: r.ExperimentalSessionId ?? null,
  researchTaskId: r.ResearchTaskId ?? null,
  taskName: r.TaskName ?? null,
  active: r.Active,
  past: isPast(dateOnly(r.SlotDate), r.StartHm),
  reservations: reservations.get(r.Id) ?? [],
});

// The booking steps of a research with their slot counts.
router.get('/:researchId/steps', async (req, res) => {
  const researchId = Number(req.params.researchId);
  if (!isId(researchId)) return res.status(400).json({ error: 'Invalid id' });
  if (!scopeGuard(req, res, researchId)) return;
  try {
    const sql = getDb();
    const research = (await sql`SELECT "FlowMode" FROM "Research" WHERE "Id" = ${researchId}`)[0];
    if (!research) return res.status(404).json({ error: 'Research not found' });
    if (research.FlowMode !== 'PROTOCOL') return res.status(400).json({ error: 'NOT_PROTOCOL' });
    const rows = await sql`
      SELECT s."Id", s."TitleSr", s."TitleEn", s."Config", s."SortOrder",
             (SELECT COUNT(*)::int FROM "BookingSlot" b WHERE b."StepId" = s."Id") AS "SlotCount",
             (SELECT COALESCE(SUM(b."BookedCount"), 0)::int FROM "BookingSlot" b WHERE b."StepId" = s."Id") AS "BookedCount"
      FROM "ResearchProtocolStep" s WHERE s."ResearchId" = ${researchId} AND s."StepType" = 'SLOT_BOOKING' ORDER BY s."SortOrder", s."Id"
    `;
    res.json({
      steps: rows.map((r) => ({ id: r.Id, titleSr: r.TitleSr, titleEn: r.TitleEn, config: r.Config ?? {}, slotCount: r.SlotCount, bookedCount: r.BookedCount })),
    });
  } catch (err) {
    console.error('[booking] steps error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Slots of a step with who booked them.
router.get('/:researchId/steps/:stepId/slots', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const stepId = Number(req.params.stepId);
  try {
    const sql = getDb();
    const step = await loadStep(req, res, sql, researchId, stepId);
    if (!step) return;
    await reconcileBooking(sql, researchId).catch((err) => console.error('[booking] mirror sync failed:', err));
    const slots = await sql`
      SELECT b."Id", b."StepId", b."SlotDate", TO_CHAR(b."StartTime", 'HH24:MI') AS "StartHm", b."DurationMinutes", b."Capacity", b."BookedCount",
             b."Kind", b."MeetingUrl", b."Location", b."GroupId", b."ResearchTaskId", b."Active", b."Title", g."Name" AS "GroupName", t."Name" AS "TaskName",
             sl."ExperimentalSessionId"
      FROM "BookingSlot" b LEFT JOIN "ResearchGroup" g ON g."Id" = b."GroupId" LEFT JOIN "ResearchTask" t ON t."Id" = b."ResearchTaskId"
      LEFT JOIN "SessionSlot" sl ON sl."BookingSlotId" = b."Id"
      WHERE b."StepId" = ${stepId} ORDER BY b."SlotDate", b."StartTime", b."Id"
    `;
    const resv = await sql`
      SELECT r."Id", r."SlotId", r."BookedAt", p."ParticipantId", p."ParticipantCode", p."Email", p."Language", g."Name" AS "GroupName"
      FROM "BookingReservation" r JOIN "Participant" p ON p."Guid" = r."ParticipantGuid" LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId"
      WHERE r."StepId" = ${stepId} AND r."CancelledAt" IS NULL ORDER BY r."BookedAt"
    `;
    const bySlot = new Map();
    for (const r of resv) {
      const list = bySlot.get(r.SlotId) ?? [];
      list.push({ id: r.Id, participantId: r.ParticipantId, participantCode: r.ParticipantCode ?? null, email: r.Email, groupName: r.GroupName ?? null, bookedAt: r.BookedAt });
      bySlot.set(r.SlotId, list);
    }
    res.json({ step: { id: step.Id, titleSr: step.TitleSr, titleEn: step.TitleEn, config: step.Config ?? {} }, slots: slots.map((r) => mapSlot(r, bySlot)) });
  } catch (err) {
    console.error('[booking] slots error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Creates slots: mode 'single' (one slot) or 'range' (dates + from–to cut into slots of `durationMinutes`, optionally with a gap).
router.post('/:researchId/steps/:stepId/slots', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const stepId = Number(req.params.stepId);
  try {
    const sql = getDb();
    const step = await loadStep(req, res, sql, researchId, stepId);
    if (!step) return;
    if (!writeGuard(req, res, researchId)) return;

    const body = req.body ?? {};
    const title = parseTitle(body, { required: true });
    if (title.error) return res.status(400).json({ error: title.error });
    const common = parseCommon(body);
    if (common.error) return res.status(400).json({ error: common.error });
    const filters = await checkFilters(sql, researchId, body);
    if (filters.error) return res.status(400).json({ error: filters.error });
    const durationMinutes = body.durationMinutes;
    if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 480) return res.status(400).json({ error: 'INVALID_DURATION' });

    // The (date, start) pairs to create.
    const starts = [];
    if (body.mode === 'range') {
      const dates = Array.isArray(body.dates) ? [...new Set(body.dates)] : [];
      if (!dates.length || dates.length > 60 || !dates.every(isDate)) return res.status(400).json({ error: 'INVALID_DATES' });
      if (!isTime(body.from) || !isTime(body.to) || toMinutes(body.to) <= toMinutes(body.from)) return res.status(400).json({ error: 'INVALID_RANGE' });
      const gap = body.gapMinutes === undefined ? 0 : body.gapMinutes;
      if (!Number.isInteger(gap) || gap < 0 || gap > 240) return res.status(400).json({ error: 'INVALID_GAP' });
      for (const date of dates.sort()) {
        for (let m = toMinutes(body.from); m + durationMinutes <= toMinutes(body.to); m += durationMinutes + gap) starts.push({ date, time: toHm(m) });
      }
      if (!starts.length) return res.status(400).json({ error: 'RANGE_TOO_SHORT' });
    } else if (body.mode === 'single') {
      if (!isDate(body.date) || !isTime(body.startTime)) return res.status(400).json({ error: 'INVALID_TIME' });
      starts.push({ date: body.date, time: body.startTime });
    } else {
      return res.status(400).json({ error: 'INVALID_MODE' });
    }
    if (starts.length > MAX_NEW_SLOTS) return res.status(400).json({ error: 'TOO_MANY_SLOTS', max: MAX_NEW_SLOTS });
    if (starts.some((s) => isPast(s.date, s.time))) return res.status(400).json({ error: 'PAST_SLOT' });

    for (const s of starts) {
      await sql`
        INSERT INTO "BookingSlot" ("ResearchId","StepId","SlotDate","StartTime","DurationMinutes","Capacity","Kind","MeetingUrl","Location","GroupId","ResearchTaskId","CreatedByResearcherId","Title")
        VALUES (${researchId}, ${stepId}, ${s.date}, ${s.time}, ${durationMinutes}, ${common.value.capacity}, ${common.value.kind},
                ${common.value.meetingUrl}, ${common.value.location}, ${filters.groupId}, ${filters.researchTaskId}, ${req.researcher.id ?? null}, ${title.value})
      `;
    }
    await syncMirror(sql, researchId);
    res.status(201).json({ ok: true, created: starts.length });
  } catch (err) {
    console.error('[booking] create error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

async function loadSlot(req, res, sql, researchId, slotId) {
  if (!isId(researchId) || !isId(slotId)) {
    res.status(400).json({ error: 'Invalid id' });
    return null;
  }
  if (!scopeGuard(req, res, researchId)) return null;
  const rows = await sql`
    SELECT b."Id", b."StepId", b."ResearchId", b."BookedCount", b."Capacity", b."Title", st."TitleSr" AS "StepTitle"
    FROM "BookingSlot" b JOIN "ResearchProtocolStep" st ON st."Id" = b."StepId"
    WHERE b."Id" = ${slotId} AND b."ResearchId" = ${researchId} LIMIT 1`;
  if (!rows[0]) {
    res.status(404).json({ error: 'Slot not found' });
    return null;
  }
  return rows[0];
}

// Edits one slot (date, time, duration, capacity — never below the places already taken —, details, filters, open / closed).
router.put('/:researchId/slots/:slotId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const slotId = Number(req.params.slotId);
  try {
    const sql = getDb();
    const slot = await loadSlot(req, res, sql, researchId, slotId);
    if (!slot) return;
    if (!writeGuard(req, res, researchId)) return;
    const body = req.body ?? {};
    const title = parseTitle(body, { required: false });
    if (title.error) return res.status(400).json({ error: title.error });
    const common = parseCommon(body);
    if (common.error) return res.status(400).json({ error: common.error });
    const filters = await checkFilters(sql, researchId, body);
    if (filters.error) return res.status(400).json({ error: filters.error });
    if (!isDate(body.date) || !isTime(body.startTime)) return res.status(400).json({ error: 'INVALID_TIME' });
    if (!Number.isInteger(body.durationMinutes) || body.durationMinutes < 5 || body.durationMinutes > 480) return res.status(400).json({ error: 'INVALID_DURATION' });
    if (typeof body.active !== 'boolean') return res.status(400).json({ error: 'INVALID_ACTIVE' });
    if (common.value.capacity < slot.BookedCount) return res.status(409).json({ error: 'CAPACITY_BELOW_BOOKED', booked: slot.BookedCount });
    await sql`
      UPDATE "BookingSlot"
      SET "SlotDate" = ${body.date}, "StartTime" = ${body.startTime}, "DurationMinutes" = ${body.durationMinutes}, "Capacity" = ${common.value.capacity},
          "Kind" = ${common.value.kind}, "MeetingUrl" = ${common.value.meetingUrl}, "Location" = ${common.value.location},
          "GroupId" = ${filters.groupId}, "ResearchTaskId" = ${filters.researchTaskId}, "Active" = ${body.active},
          "Title" = COALESCE(${title.value ?? null}, "Title")
      WHERE "Id" = ${slotId}
    `;
    await syncMirror(sql, researchId);
    // The day made for this slot carries its title; when the title is renamed the day follows (a day somebody renamed by hand keeps its name).
    if (title.value !== undefined) {
      const oldTitle = slot.Title || slot.StepTitle || 'Zakazivanje';
      if (oldTitle !== title.value) {
        await sql`
          UPDATE "ExperimentalSession" es SET "Label" = ${title.value}
          FROM "SessionSlot" sl
          WHERE sl."BookingSlotId" = ${slotId} AND sl."ExperimentalSessionId" = es."Id" AND es."CreatedFromBooking" AND es."Label" = ${oldTitle}`;
      }
    }
    res.json({ ok: true, affectedBookings: slot.BookedCount });
  } catch (err) {
    console.error('[booking] update error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Deletes a slot nobody booked (close it instead when it has bookings).
router.delete('/:researchId/slots/:slotId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const slotId = Number(req.params.slotId);
  try {
    const sql = getDb();
    const slot = await loadSlot(req, res, sql, researchId, slotId);
    if (!slot) return;
    if (!writeGuard(req, res, researchId)) return;
    if (slot.BookedCount > 0) return res.status(409).json({ error: 'HAS_RESERVATIONS' });
    await sql`DELETE FROM "BookingSlot" WHERE "Id" = ${slotId} AND "BookedCount" = 0`;
    await syncMirror(sql, researchId); // the mirror goes with the slot (ON DELETE CASCADE); an empty day made for it goes too
    res.json({ ok: true });
  } catch (err) {
    console.error('[booking] delete error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// The researcher cancels one booking (frees the place; the participant can book again).
router.delete('/:researchId/reservations/:reservationId', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const reservationId = Number(req.params.reservationId);
  if (!isId(researchId) || !isId(reservationId)) return res.status(400).json({ error: 'Invalid id' });
  if (!scopeGuard(req, res, researchId)) return;
  if (!writeGuard(req, res, researchId)) return;
  try {
    const sql = getDb();
    const rows = await sql`
      WITH c AS (
        UPDATE "BookingReservation" r SET "CancelledAt" = NOW(), "CancelledBy" = 'RESEARCHER'
        FROM "BookingSlot" s
        WHERE r."Id" = ${reservationId} AND r."CancelledAt" IS NULL AND s."Id" = r."SlotId" AND s."ResearchId" = ${researchId}
        RETURNING r."SlotId", r."StepId", r."ParticipantGuid"
      ), d AS (
        UPDATE "BookingSlot" SET "BookedCount" = "BookedCount" - 1 WHERE "Id" IN (SELECT "SlotId" FROM c)
      )
      SELECT "StepId", "ParticipantGuid" FROM c
    `;
    if (!rows.length) return res.status(404).json({ error: 'Reservation not found' });
    // The booking step is open again for this participant, unless a later step has already started for them.
    await sql`
      UPDATE "ParticipantProtocolStep" pp SET "Status" = 'SENT', "CompletedAt" = NULL, "CompletedBy" = NULL
      WHERE pp."ParticipantGuid" = ${rows[0].ParticipantGuid} AND pp."StepId" = ${rows[0].StepId} AND pp."Status" = 'COMPLETED'
        AND NOT EXISTS (
          SELECT 1 FROM "ParticipantProtocolStep" later
          JOIN "ResearchProtocolStep" ls ON ls."Id" = later."StepId"
          JOIN "ResearchProtocolStep" cs ON cs."Id" = ${rows[0].StepId}
          WHERE later."ParticipantGuid" = pp."ParticipantGuid" AND ls."ResearchId" = cs."ResearchId" AND ls."SortOrder" > cs."SortOrder" AND later."Status" <> 'PENDING'
        )
    `;
    await syncMirror(sql, researchId);
    res.json({ ok: true });
  } catch (err) {
    console.error('[booking] cancel error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

/** The shared link of a booking step (made on first use). */
async function sharedLink(sql, stepId, { regenerate = false } = {}) {
  let token = regenerate ? null : (await sql`SELECT "SharedToken" FROM "BookingStepLink" WHERE "StepId" = ${stepId}`)[0]?.SharedToken;
  if (!token) {
    token = crypto.randomBytes(24).toString('base64url');
    await sql`
      INSERT INTO "BookingStepLink" ("StepId","SharedToken") VALUES (${stepId}, ${token})
      ON CONFLICT ("StepId") DO UPDATE SET "SharedToken" = EXCLUDED."SharedToken", "CreatedAt" = NOW()
    `;
  }
  return `${bookingUrl()}/s/${token}`;
}

router.get('/:researchId/steps/:stepId/shared-link', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const stepId = Number(req.params.stepId);
  try {
    const sql = getDb();
    const step = await loadStep(req, res, sql, researchId, stepId);
    if (!step) return;
    if (!writeGuard(req, res, researchId)) return;
    res.json({ url: await sharedLink(sql, stepId) });
  } catch (err) {
    console.error('[booking] shared link error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// A new shared link: the old one stops working at once (use it when the link leaked).
router.post('/:researchId/steps/:stepId/shared-link/regenerate', async (req, res) => {
  const researchId = Number(req.params.researchId);
  const stepId = Number(req.params.stepId);
  try {
    const sql = getDb();
    const step = await loadStep(req, res, sql, researchId, stepId);
    if (!step) return;
    if (!writeGuard(req, res, researchId)) return;
    res.json({ url: await sharedLink(sql, stepId, { regenerate: true }) });
  } catch (err) {
    console.error('[booking] shared link regenerate error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

export default router;
