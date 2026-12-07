import { Router } from 'express';
import express from 'express';
import crypto from 'node:crypto';
import { getDb } from '../db.mjs';
import { resolveParticipantByBareId, AMBIGUOUS_PARTICIPANT } from '../participants/resolve.mjs';
import { parseInsight5Csv, RECOGNIZED_DEVICE } from '../eeg/insight5.mjs';
import * as r2 from '../storage/r2.mjs';

// The EEG recorder on the laboratory laptop uploads the finished CSV of a session by itself (2026-11), as a second copy next to the file it keeps
// locally ("double-check"). It is a machine, not a researcher, so it has no login: it proves itself with a shared secret (EEG_UPLOAD_SECRET, the
// same value is set in the recorder's environment). Without the secret configured the endpoint is switched off. The recorder sends the SHA-256 of
// the local file; the server verifies it over the bytes it received and answers with the hash it stored, so both sides can confirm the copies match.
const router = Router();

const MAX_BYTES = 25 * 1024 * 1024;

function secretOk(req) {
  const expected = process.env.EEG_UPLOAD_SECRET;
  if (!expected) return 'DISABLED';
  const given = String(req.headers['x-eeg-upload-secret'] ?? '');
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? true : false;
}

// Raw body (the recorder gzips it, body-parser inflates it) so the exact bytes can be hashed.
router.post('/upload', express.raw({ type: () => true, limit: MAX_BYTES, inflate: true }), async (req, res) => {
  try {
    const ok = secretOk(req);
    if (ok === 'DISABLED') return res.status(503).json({ error: 'DISABLED' });
    if (!ok) return res.status(401).json({ error: 'BAD_SECRET' });

    const participantId = String(req.headers['x-participant-id'] ?? '').trim();
    const sid = Number(req.headers['x-session-id']);
    const researchHeader = req.headers['x-research-id'];
    const fileName = String(req.headers['x-file-name'] ?? 'recording.csv').replace(/[^\w.\-]/g, '_').slice(0, 200);
    const claimed = String(req.headers['x-sha256'] ?? '').toLowerCase();
    if (!participantId || participantId.length > 50) return res.status(400).json({ error: 'PARTICIPANT_REQUIRED' });
    if (!Number.isInteger(sid) || sid < 2 || sid > 4) return res.status(400).json({ error: 'SESSION_REQUIRED' });
    const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!body.length) return res.status(400).json({ error: 'EMPTY' });

    const sha256 = crypto.createHash('sha256').update(body).digest('hex');
    if (claimed && claimed !== sha256) return res.status(400).json({ error: 'HASH_MISMATCH', sha256 });

    const sql = getDb();
    let participant;
    if (researchHeader != null && researchHeader !== '') {
      const rid = Number(researchHeader);
      const rows = Number.isInteger(rid) ? await sql`SELECT "Guid","ResearchId" FROM "Participant" WHERE "ResearchId" = ${rid} AND "ParticipantId" = ${participantId} LIMIT 1` : [];
      participant = rows[0] ?? null;
    } else {
      participant = await resolveParticipantByBareId(sql, participantId);
      if (participant === AMBIGUOUS_PARTICIPANT) return res.status(409).json({ error: 'AMBIGUOUS_PARTICIPANT_ID' });
    }
    if (!participant) return res.status(404).json({ error: 'PARTICIPANT_NOT_FOUND' });

    const research = (await sql`SELECT "FlowMode","EegDeviceType" FROM "Research" WHERE "Id" = ${participant.ResearchId} LIMIT 1`)[0];
    if (research?.FlowMode !== 'PROTOCOL') return res.status(400).json({ error: 'NOT_PROTOCOL' });

    const rawCsv = body.toString('utf8');
    const lines = rawCsv.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (!lines.length) return res.status(400).json({ error: 'EMPTY' });
    const columns = lines[0].split(',').map((c) => c.trim());
    if (research.EegDeviceType === RECOGNIZED_DEVICE && !parseInsight5Csv(rawCsv).recognized) return res.status(400).json({ error: 'INVALID_FORMAT' });

    let storageKey = null;
    let dbRawCsv = rawCsv;
    if (r2.isConfigured()) {
      storageKey = await r2.putObject(r2.buildKey('eeg', participantId, fileName), body, 'text/csv');
      dbRawCsv = null;
    }
    const existing = await sql`SELECT 1 FROM "EegRecording" WHERE "ParticipantGuid" = ${participant.Guid} AND "SessionId" = ${sid} LIMIT 1`;
    await sql`
      INSERT INTO "EegRecording" ("ParticipantId", "ParticipantGuid", "OriginalFilename", "DeviceType", "RawCsv", "RowCount", "Columns", "StorageKey", "SessionId", "Source", "Sha256")
      VALUES (${participantId}, ${participant.Guid}, ${fileName}, ${research.EegDeviceType ?? null}, ${dbRawCsv}, ${lines.length - 1}, ${JSON.stringify(columns)}, ${storageKey}, ${sid}, 'AUTO', ${sha256})
      ON CONFLICT ("ParticipantGuid", "SessionId") DO UPDATE SET
        "OriginalFilename" = EXCLUDED."OriginalFilename", "DeviceType" = EXCLUDED."DeviceType", "RawCsv" = EXCLUDED."RawCsv", "RowCount" = EXCLUDED."RowCount",
        "Columns" = EXCLUDED."Columns", "StorageKey" = EXCLUDED."StorageKey", "Source" = 'AUTO', "Sha256" = EXCLUDED."Sha256", "UploadedAt" = NOW()
    `;
    res.status(201).json({ ok: true, rowCount: lines.length - 1, bytes: body.length, sha256, replaced: existing.length > 0 });
  } catch (err) {
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'TOO_LARGE' });
    console.error('[eeg-recorder] upload error:', err);
    res.status(500).json({ error: 'SERVER_ERROR' });
  }
});

export default router;
