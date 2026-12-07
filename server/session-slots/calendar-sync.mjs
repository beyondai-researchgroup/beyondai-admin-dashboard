// Google Calendar projection of an existing slot (time, place, guests), shared by the slot routes and by
// everything that changes who belongs to a slot (group membership sync). Best-effort: a Calendar failure is
// logged and never blocks the change that triggered it.
import { runInBackground } from '../background.mjs';
import { dateOnly } from '../date-only.mjs';
import { updateEvent } from '../calendar/googleCalendar.mjs';
import { decrypt } from '../calendar/tokenCrypto.mjs';
import { buildSlotEvent } from './slot-calendar.mjs';

export async function getResearcherRefreshToken(sql, researcherId) {
  if (!researcherId) return null;
  try {
    const rows = await sql`SELECT "GoogleCalendarRefreshTokenEnc" FROM "Researcher" WHERE "Id" = ${researcherId} LIMIT 1`;
    const enc = rows[0]?.GoogleCalendarRefreshTokenEnc;
    return enc ? decrypt(enc) : null;
  } catch (err) {
    console.error('[session-slots] failed to resolve researcher calendar token:', err);
    return null;
  }
}

export async function attendeeEmails(sql, slotId) {
  return sql`
    SELECT p."Email" AS email FROM "SessionSlotAttendee" a JOIN "Participant" p ON p."Guid" = a."ParticipantGuid"
    WHERE a."SlotId" = ${slotId}`;
}

/** Re-projects an existing slot onto its Google event (time, place, guests). Best-effort. */
export function syncEvent(sql, slotId) {
  runInBackground(async () => {
    const rows = await sql`
      SELECT s.*, es."SessionDate", es."Label" AS "SessionLabel", TO_CHAR(s."StartTime", 'HH24:MI') AS "StartHm"
      FROM "SessionSlot" s JOIN "ExperimentalSession" es ON es."Id" = s."ExperimentalSessionId"
      WHERE s."Id" = ${slotId} LIMIT 1`;
    const s = rows[0];
    if (!s?.GoogleCalendarEventId) return;
    const refreshToken = await getResearcherRefreshToken(sql, s.GoogleCalendarResearcherId);
    if (!refreshToken) return;
    const ev = buildSlotEvent(
      { kind: s.Kind, meetingUrl: s.MeetingUrl, location: s.Location, durationMinutes: s.DurationMinutes },
      { label: s.SessionLabel }, await attendeeEmails(sql, slotId),
    );
    await updateEvent({
      refreshToken, eventId: s.GoogleCalendarEventId, date: dateOnly(s.SessionDate), time: s.StartHm,
      durationMinutes: ev.durationMinutes, summary: ev.summary, description: ev.description, location: ev.location, attendeeEmails: ev.attendeeEmails,
    });
  }, 'session-slots calendar sync (update)');
}
