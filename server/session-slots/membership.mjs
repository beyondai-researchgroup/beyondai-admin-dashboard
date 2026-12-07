// A GROUP slot always contains exactly the participants of its group, an ALL slot everyone of the research;
// PARTICIPANT slots keep the people picked by hand. The attendee rows are kept in step with the group
// membership here (idempotent, two statements), so every reader of SessionSlotAttendee sees the current
// members without knowing about groups. Called before reading slots and right after anything that changes a
// participant's group (import, manual assignment, random draw).
import { syncEvent } from './calendar-sync.mjs';
import { reconcileBooking } from '../booking/mirror.mjs';

/**
 * @param {boolean} calendar  also refresh the Google event of every slot whose attendees changed (best-effort, in the background)
 * @returns ids of the slots that changed
 */
export async function syncSlotMembership(sql, researchId, { calendar = false } = {}) {
  // Slots that participants book themselves are mirrored here as session slots (and their attendees follow the reservations), so every
  // reader that already syncs membership before reading sees them too. Throttled and best-effort: a failure never breaks the read.
  await reconcileBooking(sql, researchId).catch((err) => console.error('[booking] mirror sync failed:', err));
  const added = await sql`
    INSERT INTO "SessionSlotAttendee" ("SlotId","ParticipantGuid")
    SELECT s."Id", p."Guid"
    FROM "SessionSlot" s JOIN "Participant" p ON p."ResearchId" = s."ResearchId"
    WHERE s."ResearchId" = ${researchId}
      AND (s."AudienceType" = 'ALL' OR (s."AudienceType" = 'GROUP' AND p."GroupId" = s."GroupId"))
    ON CONFLICT DO NOTHING
    RETURNING "SlotId"`;
  const removed = await sql`
    DELETE FROM "SessionSlotAttendee" a USING "SessionSlot" s, "Participant" p
    WHERE a."SlotId" = s."Id" AND p."Guid" = a."ParticipantGuid" AND s."ResearchId" = ${researchId}
      AND s."AudienceType" = 'GROUP' AND p."GroupId" IS DISTINCT FROM s."GroupId"
    RETURNING a."SlotId"`;
  const changed = [...new Set([...added, ...removed].map((r) => r.SlotId))];
  if (calendar) for (const id of changed) syncEvent(sql, id);
  return changed;
}
