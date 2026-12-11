// Lab day on a local database: pull one research from the online database before the sessions, push what happened in the lab back on demand.
//
// The lab database is a throw-away mirror with the SAME ids as the online one. A pull replaces its whole content, so it is only allowed for
// a database whose name ends in "_lab". Right after a pull the participant rows are remembered in "_LabBaseline"; a push sends only what
// changed against that memory, column by column, so nothing done online in the meantime is overwritten. Nothing is ever deleted online.
import pg from 'pg';
import ws from 'ws';
import { Client as NeonClient, neonConfig } from '@neondatabase/serverless';

/** Ids created in the lab database start here, so they can never collide with a pulled row. */
const LOCAL_ID_BASE = 1_000_000;

export class LabSyncError extends Error {
  constructor(code, status, details) {
    super(code);
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

/** The two connection strings, or null when this server is not a lab server. */
export function labSyncConfig() {
  const remote = process.env.LAB_SYNC_REMOTE_URL;
  const local = process.env.LOCAL_DATABASE_URL;
  if (process.env.VERCEL || process.env.DB_MODE !== 'local' || !remote || !local) return null;
  try {
    // A pull empties the local database: never the development database.
    if (!new URL(local).pathname.endsWith('_lab')) return null;
  } catch {
    return null;
  }
  return { remote, local };
}

async function connect(url) {
  const local = ['localhost', '127.0.0.1'].includes(new URL(url).hostname);
  let client;
  if (local) {
    client = new pg.Client({ connectionString: url });
  } else {
    // WebSocket on port 443: works on networks that block the Postgres port, and still gives real transactions.
    neonConfig.webSocketConstructor = ws;
    client = new NeonClient(url);
  }
  client.on('error', (err) => console.error('[lab-sync] connection error:', err.message));
  try {
    await client.connect();
  } catch (err) {
    console.error('[lab-sync] cannot connect:', err.message);
    throw new LabSyncError(local ? 'LOCAL_UNREACHABLE' : 'REMOTE_UNREACHABLE', 502);
  }
  return client;
}

// ── What a pull copies: everything that belongs to the research ($1). The mail queue and notifications are left out on purpose. ──
const GUIDS = '(SELECT "Guid" FROM "Participant" WHERE "ResearchId" = $1)';
const STEPS = '(SELECT "Id" FROM "ResearchProtocolStep" WHERE "ResearchId" = $1)';
const SLOTS = '(SELECT "Id" FROM "SessionSlot" WHERE "ResearchId" = $1)';
const own = (t) => [t, '"ResearchId" = $1'];
const ofParticipants = (t) => [t, `"ParticipantGuid" IN ${GUIDS}`];

const PULL_TABLES = [
  ['Sessions', '$1::int IS NOT NULL'],
  ['Researcher', '$1::int IS NOT NULL'],
  own('ResearcherResearch'),
  ['Research', '"Id" = $1'],
  own('ResearchDesign'), own('ResearchGroup'), own('ResearchTask'), own('ResearchVariable'), own('ResearchHypothesis'), own('ResearchThreat'),
  own('ResearchPrConfig'), own('ResearchProtocolStep'), own('GroupAssignmentRun'), own('ConsentSection'),
  own('Questionnaire'),
  ['QuestionnaireItem', '"QuestionnaireId" IN (SELECT "Id" FROM "Questionnaire" WHERE "ResearchId" = $1)'],
  own('DemographicQuestion'),
  ['DemographicQuestionOption', '"QuestionId" IN (SELECT "Id" FROM "DemographicQuestion" WHERE "ResearchId" = $1)'],
  ['ProtocolStepFile', `"StepId" IN ${STEPS}`],
  ['BookingStepLink', `"StepId" IN ${STEPS}`],
  own('BookingSlot'),
  ['BookingReservation', `"StepId" IN ${STEPS}`],
  own('ExperimentalSession'),
  ['ExperimentalSessionChecklistItem', '"ExperimentalSessionId" IN (SELECT "Id" FROM "ExperimentalSession" WHERE "ResearchId" = $1)'],
  own('SessionSlot'),
  ['SessionSlotAttendee', `"SlotId" IN ${SLOTS}`],
  ['SessionSlotComment', `"SlotId" IN ${SLOTS}`],
  ['SessionSlotChecklist', `"SlotId" IN ${SLOTS}`],
  ['SessionSlotChecklistItem', `"ChecklistId" IN (SELECT "Id" FROM "SessionSlotChecklist" WHERE "SlotId" IN ${SLOTS})`],
  own('Participant'),
  ofParticipants('ParticipantSession'), ofParticipants('ParticipantProtocolStep'), ofParticipants('ParticipantPortalLink'),
  ofParticipants('ProtocolStepLink'), ofParticipants('SurveyAccessToken'), ofParticipants('SessionBaselinePhase'),
  ofParticipants('ReviewDecision'), ofParticipants('ChatMessage'), ofParticipants('HybridSectionEngagement'), ofParticipants('ActivityLog'),
  ofParticipants('EegRecording'), ofParticipants('TlxResult'), ofParticipants('PostSessionResponse'), ofParticipants('QuestionnaireResponse'),
  ofParticipants('MaterialProgress'), ofParticipants('DemographicResponse'), ofParticipants('Rei40Result'), ofParticipants('BigFiveResult'),
];

// ── What a push sends back: participant data produced during a session. `key` identifies a row on both sides. ──
const PUSH_TABLES = [
  { table: 'Participant', key: ['Guid'], neverInsert: true },
  { table: 'ParticipantSession', key: ['ParticipantGuid', 'SessionId'] },
  { table: 'SessionBaselinePhase', key: ['ParticipantGuid', 'SessionId', 'Phase'] },
  { table: 'ReviewDecision', key: ['ParticipantGuid', 'SessionId'] },
  { table: 'ChatMessage', key: ['ParticipantGuid', 'SessionId', 'CreatedAt', 'Role'] },
  { table: 'HybridSectionEngagement', key: ['ParticipantGuid', 'SessionId', 'SectionId', 'Action', 'CreatedAt'] },
  { table: 'ActivityLog', key: ['ParticipantGuid', 'SessionId'], big: ['RawCsv'] },
  { table: 'EegRecording', key: ['ParticipantGuid', 'SessionId'], big: ['RawCsv'] },
  { table: 'TlxResult', key: ['ParticipantGuid', 'SessionId'] },
  { table: 'PostSessionResponse', key: ['ParticipantGuid', 'SessionId'] },
  { table: 'QuestionnaireResponse', key: ['ParticipantGuid', 'StepId'] },
  { table: 'MaterialProgress', key: ['ParticipantGuid', 'StepId'] },
  { table: 'DemographicResponse', key: ['ParticipantGuid'] },
  { table: 'Rei40Result', key: ['ParticipantGuid'] },
  { table: 'BigFiveResult', key: ['ParticipantGuid'] },
  // "Sent" in the lab means nothing: no e-mail leaves this server. Only finished or skipped steps travel, the online engine does the rest.
  // A step finished online stays as it is: a step skipped in the lab (to get a session going) may be filled in online in the meantime.
  { table: 'ParticipantProtocolStep', key: ['ParticipantGuid', 'StepId'], only: `t."Status" IN ('COMPLETED', 'SKIPPED')`, final: `t."Status" = 'COMPLETED'` },
];

const keyExpr = (spec) => `jsonb_build_array(${spec.key.map((k) => `t."${k}"`).join(', ')})::text`;
const rowExpr = (spec) => {
  const base = `to_jsonb(t) - 'Id'`;
  return spec.big ? `(${base}) || jsonb_build_object(${spec.big.map((c) => `'${c}', md5(t."${c}")`).join(', ')})` : base;
};

async function ensureMeta(local) {
  await local.query('CREATE TABLE IF NOT EXISTS "_LabBaseline" (tbl text NOT NULL, key text NOT NULL, row jsonb NOT NULL, PRIMARY KEY (tbl, key))');
  await local.query('CREATE TABLE IF NOT EXISTS "_LabSync" (id int PRIMARY KEY, "ResearchId" int NOT NULL, "PulledAt" timestamptz NOT NULL, "PushedAt" timestamptz)');
}

/** Rows that differ from what was pulled, with the columns that differ. */
async function pendingChanges(local) {
  const changes = [];
  for (const spec of PUSH_TABLES) {
    const { rows } = await local.query(
      `SELECT l.key, l.row, b.row AS base
         FROM (SELECT ${keyExpr(spec)} AS key, ${rowExpr(spec)} AS row FROM "${spec.table}" t ${spec.only ? `WHERE ${spec.only}` : ''}) l
         LEFT JOIN "_LabBaseline" b ON b.tbl = $1 AND b.key = l.key
        WHERE b.row IS DISTINCT FROM l.row`,
      [spec.table],
    );
    for (const r of rows) {
      const columns = Object.keys(r.row).filter((c) => !r.base || JSON.stringify(r.row[c]) !== JSON.stringify(r.base[c]));
      changes.push({ spec, key: r.key, row: r.row, isNew: !r.base, columns });
    }
  }
  return changes;
}

async function summarize(local, changes) {
  const { rows } = await local.query('SELECT "Guid", "ParticipantId" FROM "Participant"');
  const names = new Map(rows.map((r) => [r.Guid, r.ParticipantId]));
  const people = new Map();
  for (const c of changes) {
    const id = names.get(c.row.ParticipantGuid ?? c.row.Guid) ?? c.row.ParticipantId ?? '?';
    const tables = people.get(id) ?? {};
    tables[c.spec.table] = (tables[c.spec.table] ?? 0) + 1;
    people.set(id, tables);
  }
  return { total: changes.length, participants: [...people].map(([participantId, tables]) => ({ participantId, tables })) };
}

export async function labStatus(cfg) {
  const local = await connect(cfg.local);
  try {
    await ensureMeta(local);
    const meta = (await local.query('SELECT * FROM "_LabSync" WHERE id = 1')).rows[0];
    return {
      enabled: true,
      researchId: meta?.ResearchId ?? null,
      pulledAt: meta?.PulledAt ?? null,
      pushedAt: meta?.PushedAt ?? null,
      pending: meta ? await summarize(local, await pendingChanges(local)) : { total: 0, participants: [] },
    };
  } finally {
    await local.end();
  }
}

/** Replaces the lab database with the online state of one research. Refused while lab results are not pushed yet (unless `discard`). */
export async function pullResearch(cfg, researchId, { discard = false } = {}) {
  const local = await connect(cfg.local);
  let remote;
  try {
    await ensureMeta(local);
    const meta = (await local.query('SELECT * FROM "_LabSync" WHERE id = 1')).rows[0];
    if (meta && !discard) {
      const changes = await pendingChanges(local);
      if (changes.length) throw new LabSyncError('UNPUSHED', 409, await summarize(local, changes));
    }

    remote = await connect(cfg.remote);
    await remote.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const found = await remote.query('SELECT 1 FROM "Research" WHERE "Id" = $1', [researchId]);
    if (!found.rows.length) throw new LabSyncError('RESEARCH_NOT_ONLINE', 404);
    const data = [];
    for (const [table, where] of PULL_TABLES) {
      // JSON text straight from the server to the server: no JavaScript type conversions on the way.
      const { rows } = await remote.query(`SELECT COALESCE(json_agg(t), '[]'::json)::text AS j FROM "${table}" t WHERE ${where}`, [researchId]);
      data.push([table, rows[0].j]);
    }
    await remote.query('COMMIT');

    await local.query('BEGIN');
    try {
      await local.query('SET LOCAL session_replication_role = replica'); // no triggers or foreign key checks while the rows go in
      const all = await local.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename NOT LIKE '\\_Lab%'`);
      for (const { tablename } of all.rows) await local.query(`DELETE FROM "${tablename}"`);
      for (const [table, json] of data) await local.query(`INSERT INTO "${table}" SELECT * FROM json_populate_recordset(NULL::"${table}", $1::json)`, [json]);

      const sequences = await local.query(
        `SELECT table_name, column_name, pg_get_serial_sequence(format('%I', table_name), column_name) AS seq
           FROM information_schema.columns WHERE table_schema = 'public' AND column_default LIKE 'nextval%'`,
      );
      for (const s of sequences.rows) {
        if (s.seq) await local.query(`SELECT setval($1, (SELECT COALESCE(MAX("${s.column_name}"), 0) FROM "${s.table_name}") + ${LOCAL_ID_BASE})`, [s.seq]);
      }

      await local.query('DELETE FROM "_LabBaseline"');
      for (const spec of PUSH_TABLES) {
        await local.query(
          `INSERT INTO "_LabBaseline" (tbl, key, row) SELECT $1, ${keyExpr(spec)}, ${rowExpr(spec)} FROM "${spec.table}" t ON CONFLICT (tbl, key) DO NOTHING`,
          [spec.table],
        );
      }
      await local.query(
        `INSERT INTO "_LabSync" (id, "ResearchId", "PulledAt") VALUES (1, $1, NOW())
         ON CONFLICT (id) DO UPDATE SET "ResearchId" = EXCLUDED."ResearchId", "PulledAt" = EXCLUDED."PulledAt", "PushedAt" = NULL`,
        [researchId],
      );
      await local.query('COMMIT');
    } catch (err) {
      await local.query('ROLLBACK').catch(() => {});
      throw err;
    }
    const participants = (await local.query('SELECT count(*)::int AS n FROM "Participant"')).rows[0].n;
    return { ok: true, researchId, participants };
  } finally {
    await remote?.end().catch(() => {});
    await local.end();
  }
}

/** Writes the lab's changes online in one transaction. */
export async function pushChanges(cfg) {
  const local = await connect(cfg.local);
  let remote;
  try {
    await ensureMeta(local);
    const meta = (await local.query('SELECT * FROM "_LabSync" WHERE id = 1')).rows[0];
    if (!meta) throw new LabSyncError('NOTHING_PULLED', 409);
    const changes = await pendingChanges(local);
    if (!changes.length) return { ok: true, pushed: 0, skipped: [] };
    const summary = await summarize(local, changes);

    remote = await connect(cfg.remote);
    await remote.query('BEGIN');
    const online = await remote.query('SELECT "Guid" FROM "Participant" WHERE "ResearchId" = $1', [meta.ResearchId]);
    const onlineGuids = new Set(online.rows.map((r) => r.Guid));
    const skipped = [];
    const done = [];
    for (const c of changes) {
      const { spec } = c;
      const guid = c.row.ParticipantGuid ?? c.row.Guid;
      if (!onlineGuids.has(guid)) {
        // Added in the lab only: participants are created in the online portal.
        skipped.push({ table: spec.table, reason: 'PARTICIPANT_NOT_ONLINE', participantId: c.row.ParticipantId ?? null });
        continue;
      }
      const full = (await local.query(`SELECT to_json(t)::text AS j FROM "${spec.table}" t WHERE ${keyExpr(spec)} = $1 LIMIT 1`, [c.key])).rows[0]?.j;
      if (!full) continue;
      const source = `json_populate_record(NULL::"${spec.table}", $1::json) s`;
      const match = spec.key.map((k) => `t."${k}" IS NOT DISTINCT FROM s."${k}"`).join(' AND ');
      const target = (await remote.query(`SELECT ${spec.final ?? 'false'} AS final FROM "${spec.table}" t, ${source} WHERE ${match} LIMIT 1`, [full])).rows[0];
      if (target?.final) {
        done.push(c);
        continue;
      }
      const exists = !!target;
      const values = JSON.parse(full);

      let columns;
      if (!exists) {
        if (spec.neverInsert) continue;
        columns = Object.keys(values).filter((k) => k !== 'Id');
      } else {
        // A row that is new here but already exists online only fills in what we have; it never empties an online value.
        columns = (c.isNew ? c.columns.filter((k) => values[k] !== null) : c.columns).filter((k) => !spec.key.includes(k) && k !== 'Id');
      }
      // An experimental session made inside the lab database does not exist online.
      columns = columns.filter((k) => !(k === 'ExperimentalSessionId' && values[k] >= LOCAL_ID_BASE));
      if (!columns.length) {
        done.push(c);
        continue;
      }
      const list = columns.map((k) => `"${k}"`);
      if (exists) {
        await remote.query(`UPDATE "${spec.table}" t SET ${list.map((k) => `${k} = s.${k}`).join(', ')} FROM ${source} WHERE ${match}`, [full]);
      } else {
        await remote.query(`INSERT INTO "${spec.table}" (${list.join(', ')}) SELECT ${list.map((k) => `s.${k}`).join(', ')} FROM ${source}`, [full]);
      }
      done.push(c);
    }
    await remote.query('COMMIT');

    for (const c of done) {
      await local.query(
        `INSERT INTO "_LabBaseline" (tbl, key, row) VALUES ($1, $2, $3) ON CONFLICT (tbl, key) DO UPDATE SET row = EXCLUDED.row`,
        [c.spec.table, c.key, JSON.stringify(c.row)],
      );
    }
    await local.query('UPDATE "_LabSync" SET "PushedAt" = NOW() WHERE id = 1');
    return { ok: true, pushed: done.length, skipped, summary };
  } catch (err) {
    await remote?.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await remote?.end().catch(() => {});
    await local.end();
  }
}
