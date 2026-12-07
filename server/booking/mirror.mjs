// Termini za slobodno upisivanje <-> eksperimentalne sesije (2026-11).
//
// Svaki BookingSlot ima "ogledalo": SessionSlot (publika PARTICIPANT, BookingSlotId postavljen) u eksperimentalnoj sesiji tog dana, a njegovi
// prisutni (SessionSlotAttendee) su ispitanici sa aktivnom rezervacijom. Rezervacije su jedini izvor istine; ovde se ogledalo samo usklađuje,
// skupnim idempotentnim SQL izrazima (isti obrazac kao syncSlotMembership), pa se aplikacija za zakazivanje ne menja i atomsko rezervisanje
// se ne dira. Neon HTTP nema transakcije: svaki izraz je zaseban i sam po sebi bezbedan za ponavljanje; ako ga istovremeno pokrenu dva
// zahteva, jedinstveni indeks (UX_ExperimentalSession_BookingDay, UX_SessionSlot_BookingSlot) sprečava duplikate, a sledeći poziv dovrši posao.
//
// Dan (ExperimentalSession): postojeća sesija istog datuma i iste grupe (grupa = filter termina, ili bez grupe) se koristi, i ručna; ako je
// nema, pravi se automatska (CreatedFromBooking) sa naslovom termina kao nazivom (ili nazivom koraka za stare termine) direktnim INSERT-om, ne preko rute, da ne šalje obaveštenje o novoj sesiji.
// Zatvoren termin bez rezervacija nema ogledalo (vraća se kad se ponovo otvori); sa rezervacijama ostaje.

const THROTTLE_MS = 2000;
const lastDone = new Map(); // researchId -> ms of the last finished run
const inFlight = new Map(); // researchId -> Promise

/**
 * Usklađuje ogledala termina za upis jednog istraživanja. Bezbedno za učestalo pozivanje: isti poziv koji je već u toku se deli, a
 * poziv odmah posle prethodnog (< 2 s) se preskače. Posle izmene podataka pozivati sa { force: true }.
 */
export function reconcileBooking(sql, researchId, { force = false } = {}) {
  if (!Number.isInteger(researchId)) return Promise.resolve(false);
  const running = inFlight.get(researchId);
  if (running) return running;
  if (!force && Date.now() - (lastDone.get(researchId) ?? 0) < THROTTLE_MS) return Promise.resolve(false);
  const run = doReconcile(sql, researchId)
    .then(() => true)
    .finally(() => {
      lastDone.set(researchId, Date.now());
      inFlight.delete(researchId);
    });
  inFlight.set(researchId, run);
  return run;
}

/** For tests: forget the throttle so the next call really runs. */
export function resetReconcileThrottle() {
  lastDone.clear();
}

async function doReconcile(sql, researchId) {
  // Nothing to do for a research that never had a booking slot (the common case) or has no mirror left to clean.
  const any = await sql`
    SELECT 1 FROM "BookingSlot" WHERE "ResearchId" = ${researchId}
    UNION ALL SELECT 1 FROM "SessionSlot" WHERE "ResearchId" = ${researchId} AND "BookingSlotId" IS NOT NULL
    UNION ALL SELECT 1 FROM "ExperimentalSession" WHERE "ResearchId" = ${researchId} AND "CreatedFromBooking"
    LIMIT 1`;
  if (!any.length) return;

  // 1. Days that are missing: one per (date, group filter) that no session covers yet.
  await sql`
    INSERT INTO "ExperimentalSession" ("ResearchId", "SessionDate", "Label", "GroupId", "CreatedFromBooking", "CreatedByResearcherId")
    SELECT DISTINCT ON (b."SlotDate", COALESCE(b."GroupId", 0))
           b."ResearchId", b."SlotDate", COALESCE(NULLIF(b."Title", ''), NULLIF(st."TitleSr", ''), 'Zakazivanje'), b."GroupId", TRUE, b."CreatedByResearcherId"
    FROM "BookingSlot" b JOIN "ResearchProtocolStep" st ON st."Id" = b."StepId"
    WHERE b."ResearchId" = ${researchId} AND (b."Active" OR b."BookedCount" > 0)
      AND NOT EXISTS (
        SELECT 1 FROM "ExperimentalSession" es
        WHERE es."ResearchId" = b."ResearchId" AND es."SessionDate" = b."SlotDate" AND es."GroupId" IS NOT DISTINCT FROM b."GroupId")
    ORDER BY b."SlotDate", COALESCE(b."GroupId", 0), b."Id"
    ON CONFLICT DO NOTHING`;

  // 2. Mirrors that are missing.
  await sql`
    INSERT INTO "SessionSlot" ("ExperimentalSessionId", "ResearchId", "StartTime", "DurationMinutes", "Kind", "MeetingUrl", "Location",
                               "AudienceType", "GroupId", "ProtocolStepId", "CreatedByResearcherId", "BookingSlotId")
    SELECT es."Id", b."ResearchId", b."StartTime", b."DurationMinutes", b."Kind", b."MeetingUrl", b."Location",
           'PARTICIPANT', NULL, b."StepId", b."CreatedByResearcherId", b."Id"
    FROM "BookingSlot" b
    JOIN LATERAL (
      SELECT e."Id" FROM "ExperimentalSession" e
      WHERE e."ResearchId" = b."ResearchId" AND e."SessionDate" = b."SlotDate" AND e."GroupId" IS NOT DISTINCT FROM b."GroupId"
      ORDER BY e."Id" LIMIT 1) es ON TRUE
    WHERE b."ResearchId" = ${researchId} AND (b."Active" OR b."BookedCount" > 0)
      AND NOT EXISTS (SELECT 1 FROM "SessionSlot" sl WHERE sl."BookingSlotId" = b."Id")
    ON CONFLICT DO NOTHING`;

  // 3. Mirrors whose slot moved to another day or group go to the session that covers the new day (a mirror that is still on a
  //    matching session is left where it is, so a newly added manual session never makes slots jump).
  await sql`
    UPDATE "SessionSlot" sl SET "ExperimentalSessionId" = tgt."Id"
    FROM "BookingSlot" b
    JOIN LATERAL (
      SELECT e."Id" FROM "ExperimentalSession" e
      WHERE e."ResearchId" = b."ResearchId" AND e."SessionDate" = b."SlotDate" AND e."GroupId" IS NOT DISTINCT FROM b."GroupId"
      ORDER BY e."Id" LIMIT 1) tgt ON TRUE
    WHERE sl."BookingSlotId" = b."Id" AND b."ResearchId" = ${researchId}
      AND NOT EXISTS (
        SELECT 1 FROM "ExperimentalSession" cur
        WHERE cur."Id" = sl."ExperimentalSessionId" AND cur."SessionDate" = b."SlotDate" AND cur."GroupId" IS NOT DISTINCT FROM b."GroupId")`;

  // 4. Fields that follow the booking slot 1:1.
  await sql`
    UPDATE "SessionSlot" sl
    SET "StartTime" = b."StartTime", "DurationMinutes" = b."DurationMinutes", "Kind" = b."Kind",
        "MeetingUrl" = b."MeetingUrl", "Location" = b."Location", "ProtocolStepId" = b."StepId"
    FROM "BookingSlot" b
    WHERE sl."BookingSlotId" = b."Id" AND b."ResearchId" = ${researchId}
      AND (sl."StartTime" <> b."StartTime" OR sl."DurationMinutes" <> b."DurationMinutes" OR sl."Kind" <> b."Kind"
           OR sl."MeetingUrl" IS DISTINCT FROM b."MeetingUrl" OR sl."Location" IS DISTINCT FROM b."Location"
           OR sl."ProtocolStepId" IS DISTINCT FROM b."StepId")`;

  // 5. A closed slot nobody booked has no mirror.
  await sql`
    DELETE FROM "SessionSlot" sl USING "BookingSlot" b
    WHERE sl."BookingSlotId" = b."Id" AND b."ResearchId" = ${researchId} AND NOT (b."Active" OR b."BookedCount" > 0)`;

  // 6. Attendees = active reservations (only for mirrors; slots picked by hand are never touched).
  await sql`
    INSERT INTO "SessionSlotAttendee" ("SlotId", "ParticipantGuid")
    SELECT sl."Id", r."ParticipantGuid"
    FROM "BookingReservation" r JOIN "SessionSlot" sl ON sl."BookingSlotId" = r."SlotId"
    WHERE sl."ResearchId" = ${researchId} AND r."CancelledAt" IS NULL
    ON CONFLICT DO NOTHING`;
  await sql`
    DELETE FROM "SessionSlotAttendee" a USING "SessionSlot" sl
    WHERE a."SlotId" = sl."Id" AND sl."ResearchId" = ${researchId} AND sl."BookingSlotId" IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM "BookingReservation" r
        WHERE r."SlotId" = sl."BookingSlotId" AND r."ParticipantGuid" = a."ParticipantGuid" AND r."CancelledAt" IS NULL)`;

  // 7. Days the platform made itself that no longer hold anything (and nobody wrote on) disappear again.
  await sql`
    DELETE FROM "ExperimentalSession" es
    WHERE es."ResearchId" = ${researchId} AND es."CreatedFromBooking"
      AND COALESCE(es."Notes", '') = ''
      AND NOT EXISTS (SELECT 1 FROM "SessionSlot" sl WHERE sl."ExperimentalSessionId" = es."Id")
      AND NOT EXISTS (SELECT 1 FROM "ParticipantSession" ps WHERE ps."ExperimentalSessionId" = es."Id")
      AND NOT EXISTS (SELECT 1 FROM "ExperimentalSessionChecklistItem" ci WHERE ci."ExperimentalSessionId" = es."Id")`;
}
