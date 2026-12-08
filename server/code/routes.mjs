import { Router } from 'express';
import crypto from 'node:crypto';
import { getDb } from '../db.mjs';
import { requireAuth } from '../auth/middleware.mjs';
import { resolveResearchScope, ScopeForbiddenError } from '../scope.mjs';
import { hasMinRole } from '../roles.mjs';
import { sendMail } from '../email/mailer.mjs';
import { resolveBranding } from '../email/branding.mjs';
import { enqueueMail, kickOutbox } from '../email/outbox.mjs';
import { buildProtocolStepEmail } from '../email/protocolStepEmail.mjs';
import { ZipArchive } from 'archiver';
import { cleanRichText, MAX_RICH_TEXT } from '../rich-text.mjs';
import { loadTemplateSlots, pickTemplate, upsertCodeLink } from './resolve.mjs';
import { platformUrl } from '../app-urls.mjs';

// Admin side of the programming-task app (code-andrejkatin, 2026-11): templates (instructions, starter code, limits)
// per group x task slot, who has a link / is working / handed in, link minting + emailing, and one participant's work
// (code, events, snapshots). Everything is gated by Research.UsesCode and the usual research scope; writing needs
// OWNER/COLLABORATOR. Own router at its own base path, like the sheets one.
const router = Router();
router.use(requireAuth);

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const WRITE_ROLES = ['OWNER', 'COLLABORATOR'];
const MAX_BULK = 200;
const MAX_CODE = 100_000;

// Empty while the app is not published online: the page still opens, but no link can be made (platformUrl throws below).
const appUrl = () => { try { return platformUrl('CODE_APP_URL'); } catch { return ''; } };

function scopeGuard(req, res, id) {
  try {
    resolveResearchScope(req.researcher, id);
    return true;
  } catch (err) {
    if (err instanceof ScopeForbiddenError) {
      res.status(403).json({ error: err.message });
      return false;
    }
    throw err;
  }
}

function parseId(req, res) {
  const id = Number(req.params.researchId);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid research id' });
    return null;
  }
  return scopeGuard(req, res, id) ? id : null;
}

function parseTemplateId(req, res) {
  const id = Number(req.params.templateId);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'Invalid template id' });
    return null;
  }
  return id;
}

function requireWrite(req, res, researchId) {
  if (!hasMinRole(req.researcher, researchId, WRITE_ROLES)) {
    res.status(403).json({ error: 'INSUFFICIENT_ROLE' });
    return false;
  }
  return true;
}

async function loadResearch(sql, researchId) {
  const rows = await sql`SELECT "Id","Name","UsesCode","StudyDisplayName","EmailSenderName","ShowBeyondAiBranding","MailRelayKey" FROM "Research" WHERE "Id" = ${researchId} LIMIT 1`;
  return rows[0] ?? null;
}

async function loadTemplate(sql, researchId, templateId) {
  const rows = await sql`SELECT * FROM "CodeTemplate" WHERE "ResearchId" = ${researchId} AND "Id" = ${templateId} LIMIT 1`;
  return rows[0] ?? null;
}

const entryCount = async (sql, templateId) =>
  (await sql`SELECT COUNT(*)::int AS n FROM "CodeEntry" WHERE "TemplateId" = ${templateId}`)[0].n;

/** The template as the editor sees it. */
function templateJson(w, entries = 0) {
  return {
    id: w.Id, label: w.Label, language: w.Language, title: w.Title ?? '',
    instructionsSr: w.InstructionsSr ?? '', instructionsEn: w.InstructionsEn ?? '',
    starterCode: w.StarterCode ?? '',
    timeLimitSec: w.TimeLimitSec, timerMinutes: w.TimerMinutes ?? null, minSubmitMinutes: w.MinSubmitMinutes ?? null,
    allowPaste: !!w.AllowPaste,
    groupId: w.GroupId ?? null, taskId: w.ResearchTaskId ?? null, updatedAt: w.UpdatedAt,
    entryCount: entries, locked: entries > 0,
  };
}

/** Validates a numeric limit: null (or empty) is allowed when `nullable`. */
function cleanInt(value, { min, max, nullable }) {
  if (value == null || value === '') return nullable ? { value: null } : { error: true };
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) return { error: true };
  return { value: n };
}

/** Group and task of a slot must belong to the research. */
async function checkSlot(sql, researchId, groupId, taskId) {
  if (groupId != null && !(await sql`SELECT 1 FROM "ResearchGroup" WHERE "Id" = ${groupId} AND "ResearchId" = ${researchId}`).length) return 'UNKNOWN_GROUP';
  if (taskId != null && !(await sql`SELECT 1 FROM "ResearchTask" WHERE "Id" = ${taskId} AND "ResearchId" = ${researchId}`).length) return 'UNKNOWN_TASK';
  return null;
}

const slotId = (v) => (v == null || v === '' ? null : Number(v));

// ── e-mail ──────────────────────────────────────────────────────────────────────────────────────────
function mailParts(research, participant, url) {
  const lang = participant.Language === 'en' ? 'en' : 'sr';
  const branding = resolveBranding({ showBranding: research.ShowBeyondAiBranding, emailSenderName: research.EmailSenderName, studyDisplayName: research.StudyDisplayName, name: research.Name });
  const senderName = branding.senderName ?? research.Name;
  const { subject, html } = buildProtocolStepEmail(lang, { url, message: null, senderName, hideContact: branding.hideContact, window: null, kind: 'TASK' });
  return { subject, html, senderName };
}

async function queueLink(sql, research, participant, url) {
  const { subject, html, senderName } = mailParts(research, participant, url);
  await enqueueMail(sql, { researchId: research.Id, participantGuid: participant.Guid, to: participant.Email, subject, html, fromName: senderName });
}

async function emailLink(research, participant, url) {
  const { subject, html, senderName } = mailParts(research, participant, url);
  await sendMail({ to: participant.Email, subject, html, fromName: senderName, relayKey: research.MailRelayKey ?? undefined });
}

async function mintLink(sql, templateId, participantGuid) {
  const token = crypto.randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + TOKEN_TTL_MS);
  await upsertCodeLink(sql, { token, templateId, participantGuid, expiresAt });
  return { url: `${platformUrl('CODE_APP_URL')}/link/${token}`, expiresAt };
}

// ── overview: templates, and every participant with the template they get, link and work status ─────
router.get('/:researchId', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null) return;
  try {
    const sql = getDb();
    const research = await loadResearch(sql, researchId);
    if (!research) { res.status(404).json({ error: 'Research not found' }); return; }
    const [groups, tasks, templates, people, links, entries] = await Promise.all([
      sql`SELECT "Id","Name" FROM "ResearchGroup" WHERE "ResearchId" = ${researchId} ORDER BY "Id"`,
      sql`SELECT "Id","Name" FROM "ResearchTask" WHERE "ResearchId" = ${researchId} ORDER BY "Id"`,
      sql`
        SELECT w.*, g."Name" AS "GroupName", t."Name" AS "TaskName",
               (SELECT COUNT(*)::int FROM "CodeEntry" e WHERE e."TemplateId" = w."Id") AS "Entries",
               (SELECT COUNT(*)::int FROM "CodeEntry" e WHERE e."TemplateId" = w."Id" AND e."Status" = 'SUBMITTED') AS "Submitted"
        FROM "CodeTemplate" w LEFT JOIN "ResearchGroup" g ON g."Id" = w."GroupId" LEFT JOIN "ResearchTask" t ON t."Id" = w."ResearchTaskId"
        WHERE w."ResearchId" = ${researchId} ORDER BY w."Id"
      `,
      sql`
        SELECT p."Guid", p."ParticipantId", p."Email", p."Language", p."GroupId", p."ResearchTaskId", g."Name" AS "GroupName", t."Name" AS "TaskName"
        FROM "Participant" p LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId" LEFT JOIN "ResearchTask" t ON t."Id" = p."ResearchTaskId"
        WHERE p."ResearchId" = ${researchId} ORDER BY p."ParticipantId"
      `,
      sql`
        SELECT l."ParticipantGuid", l."TemplateId", l."Token", l."ExpiresAt", l."StartedAt" FROM "CodeAccessLink" l
        JOIN "CodeTemplate" w ON w."Id" = l."TemplateId" WHERE w."ResearchId" = ${researchId}
      `,
      sql`
        SELECT e."Id", e."ParticipantGuid", e."TemplateId", e."Status", e."UpdatedAt", e."SubmittedAt", e."IsTimedOut", e."Stats"
        FROM "CodeEntry" e JOIN "CodeTemplate" w ON w."Id" = e."TemplateId" WHERE w."ResearchId" = ${researchId}
      `,
    ]);
    const linkBy = new Map(links.map((l) => [l.ParticipantGuid, l]));
    const entryBy = new Map(entries.map((e) => [e.ParticipantGuid, e]));
    const now = Date.now();
    res.json({
      usesCode: research.UsesCode, appUrl: appUrl(), canWrite: hasMinRole(req.researcher, researchId, WRITE_ROLES),
      groups: groups.map((g) => ({ id: g.Id, name: g.Name })),
      tasks: tasks.map((t) => ({ id: t.Id, name: t.Name })),
      templates: templates.map((w) => ({
        ...templateJson(w, w.Entries), groupName: w.GroupName ?? null, taskName: w.TaskName ?? null, submittedCount: w.Submitted,
      })),
      participants: people.map((r) => {
        const tpl = pickTemplate(templates, r.GroupId, r.ResearchTaskId);
        const l = linkBy.get(r.Guid);
        const e = entryBy.get(r.Guid);
        const started = l?.StartedAt ? new Date(l.StartedAt).getTime() : null;
        // Somebody who already works keeps the template they started with.
        const used = e ? (templates.find((w) => w.Id === e.TemplateId) ?? tpl) : tpl;
        const timerMs = used?.TimerMinutes ? used.TimerMinutes * 60_000 : null;
        const submitted = e?.Status === 'SUBMITTED';
        const timeUp = !!(timerMs && started && !submitted && now > started + timerMs);
        const durationMin = submitted && started && e.SubmittedAt ? Math.max(0, Math.round((new Date(e.SubmittedAt).getTime() - started) / 60_000)) : null;
        return {
          participantId: r.ParticipantId, hasEmail: !!r.Email, language: r.Language,
          groupName: r.GroupName ?? null, taskName: r.TaskName ?? null,
          templateId: used?.Id ?? null, templateLabel: used ? (used.Label || used.Title) : null, noTemplate: !used,
          link: l ? { url: `${appUrl()}/link/${l.Token}`, expiresAt: l.ExpiresAt, expired: new Date(l.ExpiresAt).getTime() <= now } : null,
          startedAt: l?.StartedAt ?? null, timeUp,
          entry: e ? {
            status: e.Status, updatedAt: e.UpdatedAt, submittedAt: e.SubmittedAt, timedOut: !!e.IsTimedOut, durationMin,
            runs: e.Stats?.runs ?? 0, compileErrors: e.Stats?.compileErrors ?? 0,
          } : null,
        };
      }),
    });
  } catch (err) {
    console.error('[code] overview error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── templates ───────────────────────────────────────────────────────────────────────────────────────
router.get('/:researchId/templates/:templateId', async (req, res) => {
  const researchId = parseId(req, res);
  const templateId = researchId == null ? null : parseTemplateId(req, res);
  if (researchId == null || templateId == null) return;
  try {
    const sql = getDb();
    const w = await loadTemplate(sql, researchId, templateId);
    if (!w) { res.status(404).json({ error: 'Template not found' }); return; }
    res.json(templateJson(w, await entryCount(sql, templateId)));
  } catch (err) {
    console.error('[code] template get error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/:researchId/templates', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null || !requireWrite(req, res, researchId)) return;
  try {
    const sql = getDb();
    const research = await loadResearch(sql, researchId);
    if (!research) { res.status(404).json({ error: 'Research not found' }); return; }
    const groupId = slotId(req.body?.groupId);
    const taskId = slotId(req.body?.taskId);
    const label = String(req.body?.label ?? '').trim().slice(0, 150);
    if (!label) { res.status(400).json({ error: 'LABEL_REQUIRED' }); return; }
    const slotError = await checkSlot(sql, researchId, groupId, taskId);
    if (slotError) { res.status(400).json({ error: slotError }); return; }
    const taken = await sql`SELECT 1 FROM "CodeTemplate" WHERE "ResearchId" = ${researchId} AND COALESCE("GroupId",0) = ${groupId ?? 0} AND COALESCE("ResearchTaskId",0) = ${taskId ?? 0}`;
    if (taken.length) { res.status(409).json({ error: 'SLOT_TAKEN' }); return; }
    const starter = 'using System;\n\nclass Program\n{\n    static void Main()\n    {\n        Console.WriteLine("Hello");\n    }\n}\n';
    const row = (await sql`
      INSERT INTO "CodeTemplate" ("ResearchId","GroupId","ResearchTaskId","Label","Title","StarterCode","UpdatedBy")
      VALUES (${researchId}, ${groupId}, ${taskId}, ${label}, ${label}, ${starter}, ${req.researcher.id}) RETURNING *
    `)[0];
    res.status(201).json(templateJson(row, 0));
  } catch (err) {
    console.error('[code] template create error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.put('/:researchId/templates/:templateId', async (req, res) => {
  const researchId = parseId(req, res);
  const templateId = researchId == null ? null : parseTemplateId(req, res);
  if (researchId == null || templateId == null || !requireWrite(req, res, researchId)) return;
  try {
    const sql = getDb();
    const cur = await loadTemplate(sql, researchId, templateId);
    if (!cur) { res.status(404).json({ error: 'Template not found' }); return; }
    const b = req.body ?? {};
    const entries = await entryCount(sql, templateId);

    const label = String(b.label ?? '').trim().slice(0, 150);
    if (!label) { res.status(400).json({ error: 'LABEL_REQUIRED' }); return; }
    const title = String(b.title ?? '').trim().slice(0, 200) || null;
    const instructionsSr = cleanRichText(b.instructionsSr);
    const instructionsEn = cleanRichText(b.instructionsEn);
    if ((instructionsSr?.length ?? 0) > MAX_RICH_TEXT || (instructionsEn?.length ?? 0) > MAX_RICH_TEXT) { res.status(400).json({ error: 'INSTRUCTIONS_TOO_LONG' }); return; }
    const starterCode = String(b.starterCode ?? '');
    if (starterCode.length > MAX_CODE) { res.status(400).json({ error: 'CODE_TOO_LONG' }); return; }
    const timeLimit = cleanInt(b.timeLimitSec, { min: 1, max: 60, nullable: false });
    const timer = cleanInt(b.timerMinutes, { min: 1, max: 480, nullable: true });
    const minSubmit = cleanInt(b.minSubmitMinutes, { min: 1, max: 480, nullable: true });
    if (timeLimit.error) { res.status(400).json({ error: 'INVALID_TIME_LIMIT' }); return; }
    if (timer.error) { res.status(400).json({ error: 'INVALID_TIMER' }); return; }
    if (minSubmit.error) { res.status(400).json({ error: 'INVALID_MIN_SUBMIT' }); return; }
    if (minSubmit.value != null && timer.value != null && minSubmit.value >= timer.value) { res.status(400).json({ error: 'MIN_SUBMIT_AFTER_TIMER' }); return; }

    // The slot decides which template a participant gets, so it stays as it was once somebody has started working.
    const groupId = b.groupId === undefined ? cur.GroupId : slotId(b.groupId);
    const taskId = b.taskId === undefined ? cur.ResearchTaskId : slotId(b.taskId);
    const slotChanged = (groupId ?? null) !== (cur.GroupId ?? null) || (taskId ?? null) !== (cur.ResearchTaskId ?? null);
    if (entries > 0) {
      if (slotChanged) { res.status(409).json({ error: 'TEMPLATE_LOCKED' }); return; }
    }
    if (slotChanged) {
      const slotError = await checkSlot(sql, researchId, groupId, taskId);
      if (slotError) { res.status(400).json({ error: slotError }); return; }
      const taken = await sql`SELECT 1 FROM "CodeTemplate" WHERE "ResearchId" = ${researchId} AND "Id" <> ${templateId} AND COALESCE("GroupId",0) = ${groupId ?? 0} AND COALESCE("ResearchTaskId",0) = ${taskId ?? 0}`;
      if (taken.length) { res.status(409).json({ error: 'SLOT_TAKEN' }); return; }
    }
    const row = (await sql`
      UPDATE "CodeTemplate" SET
        "Label" = ${label}, "Title" = ${title}, "InstructionsSr" = ${instructionsSr}, "InstructionsEn" = ${instructionsEn},
        "StarterCode" = ${starterCode},
        "TimeLimitSec" = ${timeLimit.value}, "TimerMinutes" = ${timer.value}, "MinSubmitMinutes" = ${minSubmit.value},
        "AllowPaste" = ${b.allowPaste !== false},
        "GroupId" = ${groupId}, "ResearchTaskId" = ${taskId}, "UpdatedBy" = ${req.researcher.id}, "UpdatedAt" = NOW()
      WHERE "Id" = ${templateId} RETURNING *
    `)[0];
    res.json(templateJson(row, entries));
  } catch (err) {
    console.error('[code] template update error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.post('/:researchId/templates/:templateId/duplicate', async (req, res) => {
  const researchId = parseId(req, res);
  const templateId = researchId == null ? null : parseTemplateId(req, res);
  if (researchId == null || templateId == null || !requireWrite(req, res, researchId)) return;
  try {
    const sql = getDb();
    const cur = await loadTemplate(sql, researchId, templateId);
    if (!cur) { res.status(404).json({ error: 'Template not found' }); return; }
    const groupId = slotId(req.body?.groupId);
    const taskId = slotId(req.body?.taskId);
    const slotError = await checkSlot(sql, researchId, groupId, taskId);
    if (slotError) { res.status(400).json({ error: slotError }); return; }
    const taken = await sql`SELECT 1 FROM "CodeTemplate" WHERE "ResearchId" = ${researchId} AND COALESCE("GroupId",0) = ${groupId ?? 0} AND COALESCE("ResearchTaskId",0) = ${taskId ?? 0}`;
    if (taken.length) { res.status(409).json({ error: 'SLOT_TAKEN' }); return; }
    const label = String(req.body?.label ?? '').trim().slice(0, 150) || `${cur.Label} (kopija)`.slice(0, 150);
    const row = (await sql`
      INSERT INTO "CodeTemplate" ("ResearchId","GroupId","ResearchTaskId","Label","Language","Title","InstructionsSr","InstructionsEn","StarterCode",
                                  "TimeLimitSec","TimerMinutes","MinSubmitMinutes","AllowPaste","UpdatedBy")
      VALUES (${researchId}, ${groupId}, ${taskId}, ${label}, ${cur.Language}, ${cur.Title}, ${cur.InstructionsSr}, ${cur.InstructionsEn}, ${cur.StarterCode},
              ${cur.TimeLimitSec}, ${cur.TimerMinutes}, ${cur.MinSubmitMinutes}, ${cur.AllowPaste}, ${req.researcher.id})
      RETURNING *
    `)[0];
    res.status(201).json(templateJson(row, 0));
  } catch (err) {
    console.error('[code] template duplicate error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

router.delete('/:researchId/templates/:templateId', async (req, res) => {
  const researchId = parseId(req, res);
  const templateId = researchId == null ? null : parseTemplateId(req, res);
  if (researchId == null || templateId == null || !requireWrite(req, res, researchId)) return;
  try {
    const sql = getDb();
    const cur = await loadTemplate(sql, researchId, templateId);
    if (!cur) { res.status(404).json({ error: 'Template not found' }); return; }
    // Work that was already done must not disappear with the template.
    if (await entryCount(sql, templateId) > 0) { res.status(409).json({ error: 'TEMPLATE_HAS_ENTRIES' }); return; }
    await sql`DELETE FROM "CodeTemplate" WHERE "Id" = ${templateId}`;
    res.json({ ok: true });
  } catch (err) {
    console.error('[code] template delete error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── links ───────────────────────────────────────────────────────────────────────────────────────────
async function prepare(req, res, researchId) {
  if (!requireWrite(req, res, researchId)) return null;
  const sql = getDb();
  const research = await loadResearch(sql, researchId);
  if (!research) { res.status(404).json({ error: 'Research not found' }); return null; }
  if (!research.UsesCode) { res.status(403).json({ error: 'NOT_ENABLED' }); return null; }
  return { sql, research };
}

router.post('/:researchId/participants/:participantId/link', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null) return;
  try {
    const ctx = await prepare(req, res, researchId);
    if (!ctx) return;
    const { sql, research } = ctx;
    const p = (await sql`
      SELECT "Guid","ParticipantId","Email","Language","GroupId","ResearchTaskId" FROM "Participant"
      WHERE "ResearchId" = ${researchId} AND "ParticipantId" = ${String(req.params.participantId)} LIMIT 1
    `)[0];
    if (!p) { res.status(404).json({ error: 'Participant not found' }); return; }
    const entry = (await sql`SELECT "TemplateId","Status" FROM "CodeEntry" WHERE "ParticipantGuid" = ${p.Guid}`)[0];
    if (entry?.Status === 'SUBMITTED') { res.status(409).json({ error: 'ALREADY_SUBMITTED' }); return; }
    // Somebody who already works keeps the template they started with.
    const tpl = entry ? { Id: entry.TemplateId } : pickTemplate(await loadTemplateSlots(sql, researchId), p.GroupId, p.ResearchTaskId);
    if (!tpl) { res.status(400).json({ error: 'NO_TEMPLATE' }); return; }
    const send = req.body?.send === true;
    if (send && !p.Email) { res.status(400).json({ error: 'NO_EMAIL' }); return; }
    const link = await mintLink(sql, tpl.Id, p.Guid);
    if (send) {
      try {
        await emailLink(research, p, link.url);
      } catch (err) {
        console.error('[code] email failed:', err);
        res.status(502).json({ ok: false, error: 'EMAIL_FAILED', url: link.url });
        return;
      }
    }
    res.json({ ok: true, url: link.url, expiresAt: link.expiresAt, sent: send });
  } catch (err) {
    console.error('[code] link error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Bulk: mint + queue a link for every participant that has an email and has not handed in yet.
router.post('/:researchId/links', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null) return;
  try {
    const ctx = await prepare(req, res, researchId);
    if (!ctx) return;
    const { sql, research } = ctx;
    const ids = Array.isArray(req.body?.participantIds) ? req.body.participantIds.map(String) : null;
    if (ids && ids.length > MAX_BULK) { res.status(400).json({ error: `At most ${MAX_BULK} participants at a time` }); return; }
    const templates = await loadTemplateSlots(sql, researchId);
    if (!templates.length) { res.status(400).json({ error: 'NO_TEMPLATE' }); return; }
    const rows = await sql`
      SELECT p."Guid", p."ParticipantId", p."Email", p."Language", p."GroupId", p."ResearchTaskId",
             e."TemplateId" AS "EntryTemplateId", e."Status" AS "EntryStatus"
      FROM "Participant" p LEFT JOIN "CodeEntry" e ON e."ParticipantGuid" = p."Guid"
      WHERE p."ResearchId" = ${researchId} ORDER BY p."ParticipantId"
    `;
    const targets = (ids ? rows.filter((r) => ids.includes(r.ParticipantId)) : rows).slice(0, MAX_BULK);
    const result = { sent: 0, skippedNoEmail: 0, skippedSubmitted: 0, skippedNoTemplate: 0, failed: [] };
    for (const p of targets) {
      if (p.EntryStatus === 'SUBMITTED') { result.skippedSubmitted++; continue; }
      const tplId = p.EntryTemplateId ?? pickTemplate(templates, p.GroupId, p.ResearchTaskId)?.Id ?? null;
      if (tplId == null) { result.skippedNoTemplate++; continue; }
      if (!p.Email) { result.skippedNoEmail++; continue; }
      try {
        const link = await mintLink(sql, tplId, p.Guid);
        await queueLink(sql, research, p, link.url);
        result.sent++;
      } catch (err) {
        console.error('[code] bulk email failed for', p.ParticipantId, err);
        result.failed.push(p.ParticipantId);
      }
    }
    await kickOutbox(sql);
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error('[code] bulk link error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── one participant's work: code, events, snapshots ─────────────────────────────────────────────────
router.get('/:researchId/participants/:participantId/entry', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null) return;
  try {
    const sql = getDb();
    const e = (await sql`
      SELECT e."Id", e."Code", e."Status", e."UpdatedAt", e."SubmittedAt", e."IsTimedOut", e."Stats", e."AiReview", e."TemplateId",
             l."StartedAt", w."Label", w."Title", w."TimeLimitSec"
      FROM "CodeEntry" e JOIN "Participant" p ON p."Guid" = e."ParticipantGuid"
      JOIN "CodeTemplate" w ON w."Id" = e."TemplateId"
      LEFT JOIN "CodeAccessLink" l ON l."ParticipantGuid" = e."ParticipantGuid"
      WHERE w."ResearchId" = ${researchId} AND p."ResearchId" = ${researchId} AND p."ParticipantId" = ${String(req.params.participantId)}
    `)[0];
    if (!e) { res.status(404).json({ error: 'NO_ENTRY' }); return; }
    const [events, snapshots] = await Promise.all([
      sql`SELECT "At","Type","Data" FROM "CodeEvent" WHERE "EntryId" = ${e.Id} ORDER BY "At","Id" LIMIT 5000`,
      sql`SELECT "At", "Code" FROM "CodeSnapshot" WHERE "EntryId" = ${e.Id} ORDER BY "At","Id" LIMIT 600`,
    ]);
    res.json({
      status: e.Status, code: e.Code, startedAt: e.StartedAt, updatedAt: e.UpdatedAt, submittedAt: e.SubmittedAt, timedOut: !!e.IsTimedOut,
      templateId: e.TemplateId, templateLabel: e.Label || e.Title,
      stats: e.Stats ?? {}, aiReview: e.AiReview ?? null, timeLimitSec: e.TimeLimitSec,
      events: events.map((v) => ({ at: v.At, type: v.Type, data: v.Data })),
      snapshots: snapshots.map((s) => ({ at: s.At, code: s.Code })),
    });
  } catch (err) {
    console.error('[code] entry error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// ── exports ─────────────────────────────────────────────────────────────────────────────────────────
const safeName = (s) => String(s ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'x';
const csvCell = (v) => {
  if (v == null) return '';
  const t = String(v);
  // A cell that starts with = + - @ would be read as a formula by a spreadsheet; the apostrophe keeps it text.
  const safe = /^[=+\-@\t\r]/.test(t) ? `'${t}` : t;
  return /[",\r\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

/** Everything an export needs: one row per participant who has an entry. */
async function loadExportRows(sql, researchId) {
  return sql`
    SELECT p."ParticipantId", p."ParticipantCode", g."Name" AS "GroupName", tk."Name" AS "TaskName", w."Label", w."Title",
           e."Code", e."Status", e."IsTimedOut", e."SubmittedAt", e."Stats", e."UpdatedAt", l."StartedAt", p."GroupId"
    FROM "CodeEntry" e
    JOIN "Participant" p ON p."Guid" = e."ParticipantGuid"
    JOIN "CodeTemplate" w ON w."Id" = e."TemplateId"
    LEFT JOIN "CodeAccessLink" l ON l."ParticipantGuid" = e."ParticipantGuid"
    LEFT JOIN "ResearchGroup" g ON g."Id" = p."GroupId"
    LEFT JOIN "ResearchTask" tk ON tk."Id" = p."ResearchTaskId"
    WHERE w."ResearchId" = ${researchId} AND p."ResearchId" = ${researchId}
    ORDER BY p."ParticipantId"
  `;
}

router.get('/:researchId/export', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null) return;
  try {
    const sql = getDb();
    const rows = await loadExportRows(sql, researchId);
    const hasCodes = rows.some((r) => r.ParticipantCode);
    const hasGroups = rows.some((r) => r.GroupName);
    const hasTasks = rows.some((r) => r.TaskName);
    const columns = [
      ['ParticipantId', (r) => r.ParticipantId],
      ...(hasCodes ? [['ParticipantCode', (r) => r.ParticipantCode]] : []),
      ...(hasGroups ? [['Group', (r) => r.GroupName]] : []),
      ...(hasTasks ? [['Task', (r) => r.TaskName]] : []),
      ['Template', (r) => r.Label || r.Title],
      ['Status', (r) => r.Status],
      ['TimedOut', (r) => (r.Status === 'SUBMITTED' ? (r.IsTimedOut ? 1 : 0) : '')],
      ['StartedAt', (r) => r.StartedAt?.toISOString?.() ?? ''],
      ['SubmittedAt', (r) => r.SubmittedAt?.toISOString?.() ?? ''],
      ['DurationMin', (r) => (r.Status === 'SUBMITTED' && r.StartedAt && r.SubmittedAt ? Math.round(((new Date(r.SubmittedAt) - new Date(r.StartedAt)) / 60000) * 10) / 10 : '')],
      ['ActiveSec', (r) => r.Stats?.activeSec],
      ['Keystrokes', (r) => r.Stats?.keystrokes],
      ['Runs', (r) => r.Stats?.runs],
      ['RunsOk', (r) => r.Stats?.runsOk],
      ['CompileErrors', (r) => r.Stats?.compileErrors],
      ['Timeouts', (r) => r.Stats?.timeouts],
      ['RuntimeErrors', (r) => r.Stats?.runtimeErrors],
      ['FirstRunAfterSec', (r) => r.Stats?.firstRunAfterSec],
      ['FirstOkRunAfterSec', (r) => r.Stats?.firstOkRunAfterSec],
      ['Pastes', (r) => r.Stats?.pastes],
      ['PastedChars', (r) => r.Stats?.pastedChars],
      ['PastesBlocked', (r) => r.Stats?.pastesBlocked],
      ['WindowLeft', (r) => r.Stats?.blurs],
      ['AwaySec', (r) => r.Stats?.awaySec],
    ];
    const lines = [columns.map(([h]) => h).join(';')];
    for (const r of rows) lines.push(columns.map(([, f]) => csvCell(f(r))).join(';'));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="programerski-zadaci.csv"');
    res.send('\uFEFF' + lines.join('\r\n') + '\r\n');
  } catch (err) {
    console.error('[code] export error:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// The submitted source of every participant: <group>/<participant>.cs (or just <participant>.cs without groups). Only handed-in work, unless ?drafts=1.
router.get('/:researchId/export-zip', async (req, res) => {
  const researchId = parseId(req, res);
  if (researchId == null) return;
  try {
    const sql = getDb();
    const groupParam = String(req.query.groupId ?? 'all');
    const only = groupParam === 'all' ? null : Number(groupParam);
    if (only != null && !Number.isInteger(only)) { res.status(400).json({ error: 'INVALID_GROUP' }); return; }
    const withDrafts = req.query.drafts === '1';
    const groups = await sql`SELECT "Id","Name" FROM "ResearchGroup" WHERE "ResearchId" = ${researchId}`;
    if (only != null && !groups.some((g) => g.Id === only)) { res.status(400).json({ error: 'UNKNOWN_GROUP' }); return; }
    const rows = (await loadExportRows(sql, researchId))
      .filter((r) => (withDrafts || r.Status === 'SUBMITTED') && (only == null || r.GroupId === only));
    if (!rows.length) { res.status(404).json({ error: 'NO_WORK' }); return; }
    const label = only != null ? safeName(groups.find((g) => g.Id === only).Name).replace(/ /g, '-') : 'sve-grupe';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="programerski-zadaci-${label}.zip"`);
    const archive = new ZipArchive({ zlib: { level: 9 } });
    archive.on('error', (err) => { console.error('[code] zip stream error:', err); res.destroy(err); });
    archive.pipe(res);
    const used = new Set();
    for (const r of rows) {
      const dir = r.GroupName ? `${safeName(r.GroupName)}/` : (only == null && groups.length ? 'bez-grupe/' : '');
      let name = `${dir}${safeName(r.ParticipantCode ? `${r.ParticipantId}-${r.ParticipantCode}` : r.ParticipantId)}`;
      while (used.has(name.toLowerCase())) name += '_';
      used.add(name.toLowerCase());
      archive.append(Buffer.from(r.Code ?? '', 'utf8'), { name: `${name}${r.Status === 'SUBMITTED' ? '' : '-nacrt'}.cs` });
    }
    await archive.finalize();
  } catch (err) {
    console.error('[code] zip export error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Database error' });
  }
});

export default router;
