// Which programming-task template a participant gets (2026-11). Same slot logic as the sheet templates: a research has one
// template per (group, task) slot, NULL group / task means "any", the most specific template that fits wins.

/** The templates of a research with the slot each is for. */
export async function loadTemplateSlots(sql, researchId) {
  return sql`
    SELECT "Id","Label","Title","GroupId","ResearchTaskId"
    FROM "CodeTemplate" WHERE "ResearchId" = ${researchId} ORDER BY "Id"
  `;
}

/** Picks the template for a group and a task, or null when none fits. */
export function pickTemplate(templates, groupId, taskId) {
  const g = groupId ?? null;
  const t = taskId ?? null;
  const order = [[g, t], [g, null], [null, t], [null, null]];
  for (const [wantGroup, wantTask] of order) {
    const hit = templates.find((w) => (w.GroupId ?? null) === wantGroup && (w.ResearchTaskId ?? null) === wantTask);
    if (hit) return hit;
  }
  return null;
}

/** The template for one participant (loads their research, group and task). Null when none fits. */
export async function resolveCodeTemplate(sql, participantGuid) {
  const rows = await sql`SELECT "ResearchId","GroupId","ResearchTaskId" FROM "Participant" WHERE "Guid" = ${participantGuid} LIMIT 1`;
  if (!rows.length) return null;
  const templates = await loadTemplateSlots(sql, rows[0].ResearchId);
  return pickTemplate(templates, rows[0].GroupId, rows[0].ResearchTaskId);
}

/**
 * Stores a participant's link: one link per participant, so a new token replaces the old one (and points at the current
 * template). A participant who already started keeps their entry; the template of an entry never changes under them.
 */
export async function upsertCodeLink(sql, { token, templateId, participantGuid, expiresAt }) {
  await sql`
    INSERT INTO "CodeAccessLink" ("Token","TemplateId","ParticipantGuid","ExpiresAt")
    VALUES (${token}, ${templateId}, ${participantGuid}, ${expiresAt.toISOString()})
    ON CONFLICT ("ParticipantGuid") DO UPDATE
      SET "Token" = EXCLUDED."Token", "TemplateId" = EXCLUDED."TemplateId", "ExpiresAt" = EXCLUDED."ExpiresAt", "CreatedAt" = NOW()
  `;
}
