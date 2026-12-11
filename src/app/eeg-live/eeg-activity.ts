/** The activity kinds of the Code Review backend grouped by the colour the activity has elsewhere (the segments in the session charts). */
export function activityColorVar(kind: string): string {
  if (kind.startsWith('FILE')) return 'var(--color-activity-code)';
  if (kind.startsWith('SECTION')) return 'var(--color-activity-docs)';
  if (kind.startsWith('CHAT')) return 'var(--color-activity-ai-chat)';
  if (kind.startsWith('DESCRIPTION')) return 'var(--color-activity-description)';
  if (kind.startsWith('DECISION')) return 'var(--color-activity-decision)';
  return 'var(--color-border-strong)';
}
