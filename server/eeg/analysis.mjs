import { parseInsight5Csv, buildProtocolAnalysis } from './insight5.mjs';
import * as r2 from '../storage/r2.mjs';

// Shared by the EEG routes and the analysis export: read one stored recording and compute its baseline / task measures.

/** The stored CSV text of a recording row: from R2 when the row has a StorageKey, else the "RawCsv" column. */
export async function readRecordingText(row) {
  if (row.StorageKey) return r2.getObjectText(row.StorageKey);
  return row.RawCsv;
}

/**
 * The laboratory-design analysis of one participant's recording of one study session, or null when there is no recording or it is not in
 * the recognized Insight 5 format.
 */
export async function analyzeSessionRecording(sql, participantGuid, sessionId) {
  const rows = await sql`
    SELECT "RawCsv", "StorageKey" FROM "EegRecording" WHERE "ParticipantGuid" = ${participantGuid} AND "SessionId" = ${sessionId} LIMIT 1
  `;
  if (!rows.length) return null;
  const parsed = parseInsight5Csv(await readRecordingText(rows[0]));
  if (!parsed.recognized) return null;
  return buildProtocolAnalysis(parsed.markers, parsed.dataRows);
}
