import { DatePipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { Router } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, CodeEntryView, CodeOverview, CodeParticipantRow, CodeTemplateSummary } from '../services/admin-api.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { ScopeService } from '../services/scope.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { CsharpEditorComponent } from './csharp-editor.component';

type Msg = { text: string; tone: 'ok' | 'error' } | null;

/** The statistics shown for one participant's work, in this order (a stat the server did not count is left out). */
const STAT_KEYS: { key: string; label: string }[] = [
  { key: 'activeSec', label: 'CODE_TASKS.STAT_ACTIVE' },
  { key: 'keystrokes', label: 'CODE_TASKS.STAT_KEYSTROKES' },
  { key: 'runs', label: 'CODE_TASKS.STAT_RUNS' },
  { key: 'runsOk', label: 'CODE_TASKS.STAT_RUNS_OK' },
  { key: 'compileErrors', label: 'CODE_TASKS.STAT_COMPILE_ERRORS' },
  { key: 'timeouts', label: 'CODE_TASKS.STAT_TIMEOUTS' },
  { key: 'pastes', label: 'CODE_TASKS.STAT_PASTES' },
  { key: 'pastedChars', label: 'CODE_TASKS.STAT_PASTED_CHARS' },
  { key: 'pastesBlocked', label: 'CODE_TASKS.STAT_PASTES_BLOCKED' },
  { key: 'blurs', label: 'CODE_TASKS.STAT_BLURS' },
  { key: 'awaySec', label: 'CODE_TASKS.STAT_AWAY' },
  { key: 'firstRunAfterSec', label: 'CODE_TASKS.STAT_FIRST_RUN' },
  { key: 'firstOkRunAfterSec', label: 'CODE_TASKS.STAT_FIRST_OK' },
];

/**
 * "Programerski zadaci" (2026-11): the admin side of the programming-task app. Templates per group x task, who has a link /
 * is working / has handed in, link sending, and a read-only look at one participant's work (code, statistics,
 * the activity timeline and the code at points in time).
 */
@Component({
  selector: 'app-code-tasks',
  standalone: true,
  imports: [TranslateModule, DatePipe, LoadingSpinnerComponent, SelectComponent, CsharpEditorComponent],
  templateUrl: './code-tasks.component.html',
  styleUrl: './code-tasks.component.scss',
})
export class CodeTasksComponent {
  private api = inject(AdminApiService);
  private scope = inject(ScopeService);
  private translate = inject(TranslateService);
  private router = inject(Router);

  readonly overview = signal<CodeOverview | null>(null);
  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly message = signal<Msg>(null);
  readonly busyId = signal<string | null>(null);
  readonly bulkBusy = signal(false);
  readonly copiedId = signal<string | null>(null);

  // new template form
  readonly creating = signal(false);
  readonly newLabel = signal('');
  readonly newGroup = signal('');
  readonly newTask = signal('');
  readonly createError = signal<string | null>(null);

  // one participant's work
  readonly viewing = signal<{ participantId: string; entry: CodeEntryView | null } | null>(null);
  readonly snapshotIndex = signal(0);
  readonly statRows = computed(() => {
    const stats = this.viewing()?.entry?.stats ?? {};
    return STAT_KEYS.filter((s) => stats[s.key] != null).map((s) => ({ label: s.label, value: stats[s.key] as number }));
  });
  readonly snapshot = computed(() => {
    const snaps = this.viewing()?.entry?.snapshots ?? [];
    return snaps.length ? snaps[Math.min(this.snapshotIndex(), snaps.length - 1)] : null;
  });
  readonly exportBusy = signal<'csv' | 'zip' | null>(null);
  readonly zipGroup = signal('all');
  readonly hasGroups = computed(() => (this.overview()?.groups.length ?? 0) > 0);
  readonly zipGroupOptions = computed<SelectOption[]>(() => [
    { value: 'all', label: this.translate.instant('CODE_TASKS.ZIP_ALL_GROUPS') },
    ...(this.overview()?.groups ?? []).map((g) => ({ value: String(g.id), label: g.name })),
  ]);
  /** Events that say something to a reader (the autosave noise of "check" events stays out of the list). */
  readonly timeline = computed(() => (this.viewing()?.entry?.events ?? []).filter((e) => e.type !== 'check'));

  readonly templates = computed(() => this.overview()?.templates ?? []);
  readonly participants = computed(() => this.overview()?.participants ?? []);
  readonly anyGroup = computed(() => this.participants().some((p) => !!p.groupName));
  readonly anyTask = computed(() => this.participants().some((p) => !!p.taskName));
  readonly withoutTemplate = computed(() => this.participants().filter((p) => p.noTemplate).length);
  readonly bulkTargets = computed(() =>
    this.participants().filter((p) => !p.noTemplate && p.entry?.status !== 'SUBMITTED' && p.hasEmail && (!p.link || p.link.expired)).length);
  readonly groupOptions = computed<SelectOption[]>(() => [
    { value: '', label: this.translate.instant('CODE_TASKS.ANY') },
    ...(this.overview()?.groups ?? []).map((g) => ({ value: String(g.id), label: g.name })),
  ]);
  readonly taskOptions = computed<SelectOption[]>(() => [
    { value: '', label: this.translate.instant('CODE_TASKS.ANY') },
    ...(this.overview()?.tasks ?? []).map((t) => ({ value: String(t.id), label: t.name })),
  ]);
  readonly hasSlots = computed(() => (this.overview()?.groups.length ?? 0) > 0 || (this.overview()?.tasks.length ?? 0) > 0);

  private researchId: number | null = null;

  constructor() {
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      this.researchId = id;
      this.message.set(null);
      if (id != null) void this.load(id);
    });
  }

  async load(researchId: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    try {
      this.overview.set(await this.api.getCodeOverview(researchId));
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  private say(key: string, tone: 'ok' | 'error', params?: Record<string, unknown>): void {
    this.message.set({ text: this.translate.instant(key, params), tone });
  }

  errorText(code: string): string {
    const key = `CODE_TASKS.ERR_${code}`;
    const text = this.translate.instant(key);
    return text === key ? this.translate.instant('CODE_TASKS.ERR_SERVER_ERROR') : text;
  }

  templateName(t: { label: string; title: string }): string {
    return t.label || t.title;
  }

  slotText(t: CodeTemplateSummary): string {
    return this.translate.instant('CODE_TASKS.SLOT', {
      group: t.groupName ?? this.translate.instant('CODE_TASKS.ANY'),
      task: t.taskName ?? this.translate.instant('CODE_TASKS.ANY'),
    });
  }

  // ── templates ───────────────────────────────────────────────────────────────
  startCreate(): void {
    this.creating.set(true);
    this.newLabel.set('');
    this.newGroup.set('');
    this.newTask.set('');
    this.createError.set(null);
  }

  async create(): Promise<void> {
    if (this.researchId == null) return;
    const res = await this.api.createCodeTemplate(this.researchId, {
      label: this.newLabel().trim(),
      groupId: this.newGroup() ? Number(this.newGroup()) : null,
      taskId: this.newTask() ? Number(this.newTask()) : null,
    });
    if (!res.ok) { this.createError.set(this.errorText(res.error)); return; }
    this.creating.set(false);
    void this.router.navigate(['/code/templates', res.template.id]);
  }

  edit(t: CodeTemplateSummary): void {
    void this.router.navigate(['/code/templates', t.id]);
  }

  async copy(t: CodeTemplateSummary): Promise<void> {
    if (this.researchId == null) return;
    // A copy goes into the first free slot; with no free slot the researcher gets the "taken" message and picks one by editing.
    const o = this.overview();
    if (!o) return;
    const taken = new Set(o.templates.map((x) => `${x.groupId ?? 0}:${x.taskId ?? 0}`));
    const groups: (number | null)[] = [null, ...o.groups.map((g) => g.id)];
    const tasks: (number | null)[] = [null, ...o.tasks.map((x) => x.id)];
    let slot: { g: number | null; k: number | null } | null = null;
    for (const g of groups) { for (const k of tasks) { if (!slot && !taken.has(`${g ?? 0}:${k ?? 0}`)) slot = { g, k }; } }
    if (!slot) { this.say('CODE_TASKS.ERR_SLOT_TAKEN', 'error'); return; }
    const res = await this.api.duplicateCodeTemplate(this.researchId, t.id, { label: `${this.templateName(t)} ${this.translate.instant('CODE_TASKS.COPY_LABEL_SUFFIX')}`, groupId: slot.g, taskId: slot.k });
    if (!res.ok) { this.say(`CODE_TASKS.ERR_${res.error}`, 'error'); return; }
    void this.router.navigate(['/code/templates', res.template.id]);
  }

  async remove(t: CodeTemplateSummary): Promise<void> {
    if (this.researchId == null) return;
    if (!window.confirm(this.translate.instant('CODE_TASKS.CONFIRM_DELETE', { name: this.templateName(t) }))) return;
    const res = await this.api.deleteCodeTemplate(this.researchId, t.id);
    if (!res.ok) { this.message.set({ text: this.errorText(res.error), tone: 'error' }); return; }
    await this.load(this.researchId);
  }

  // ── links ───────────────────────────────────────────────────────────────────
  async sendLink(p: CodeParticipantRow): Promise<void> {
    if (this.researchId == null || this.busyId()) return;
    this.busyId.set(p.participantId);
    this.message.set(null);
    const r = await this.api.codeLink(this.researchId, p.participantId, true);
    this.busyId.set(null);
    if (r.ok) this.say('CODE_TASKS.SENT_ONE', 'ok');
    else this.message.set({ text: this.errorText(r.error ?? 'SERVER_ERROR'), tone: 'error' });
    await this.load(this.researchId);
  }

  async copyLink(p: CodeParticipantRow): Promise<void> {
    if (this.researchId == null) return;
    let url = p.link && !p.link.expired ? p.link.url : null;
    if (!url) {
      // No usable link yet: make one without emailing it, then copy it.
      const r = await this.api.codeLink(this.researchId, p.participantId, false);
      url = r.ok ? r.url ?? null : null;
      await this.load(this.researchId);
    }
    if (!url) { this.say('CODE_TASKS.ERR_SERVER_ERROR', 'error'); return; }
    try {
      await navigator.clipboard.writeText(url);
      this.copiedId.set(p.participantId);
      setTimeout(() => { if (this.copiedId() === p.participantId) this.copiedId.set(null); }, 2000);
    } catch {
      window.prompt(this.translate.instant('CODE_TASKS.COPY_LINK'), url);
    }
  }

  async sendAll(): Promise<void> {
    if (this.researchId == null || this.bulkBusy()) return;
    this.bulkBusy.set(true);
    this.message.set(null);
    try {
      const r = await this.api.codeSendAll(this.researchId);
      this.say('CODE_TASKS.BULK_RESULT', 'ok', { sent: r.sent, noEmail: r.skippedNoEmail, submitted: r.skippedSubmitted, noTemplate: r.skippedNoTemplate });
    } catch {
      this.say('CODE_TASKS.ERR_SERVER_ERROR', 'error');
    }
    this.bulkBusy.set(false);
    await this.load(this.researchId);
  }

  // ── status text ─────────────────────────────────────────────────────────────
  workKey(p: CodeParticipantRow): string {
    const e = p.entry;
    if (e?.status === 'SUBMITTED') return e.timedOut ? 'CODE_TASKS.WORK_TIMED_OUT' : 'CODE_TASKS.WORK_SUBMITTED';
    if (p.timeUp) return 'CODE_TASKS.WORK_TIME_UP';
    if (e || p.startedAt) return 'CODE_TASKS.WORK_WORKING';
    if (p.link) return 'CODE_TASKS.WORK_NOT_STARTED';
    return 'CODE_TASKS.WORK_NOT_STARTED';
  }

  workClass(p: CodeParticipantRow): string {
    const e = p.entry;
    if (e?.status === 'SUBMITTED') return e.timedOut ? 'pill--warn' : 'pill--done';
    if (p.timeUp) return 'pill--warn';
    if (e || p.startedAt) return 'pill--draft';
    return '';
  }

  // ── one participant's work ─────────────────────────────────────────────────
  async openWork(p: CodeParticipantRow): Promise<void> {
    if (this.researchId == null) return;
    this.viewing.set({ participantId: p.participantId, entry: null });
    this.snapshotIndex.set(0);
    try {
      const entry = await this.api.getCodeEntry(this.researchId, p.participantId);
      this.viewing.set({ participantId: p.participantId, entry });
      this.snapshotIndex.set(Math.max(0, entry.snapshots.length - 1));
    } catch {
      // 404: the participant has not started, the dialog says so
      this.viewing.set({ participantId: p.participantId, entry: null });
    }
  }

  closeWork(): void {
    this.viewing.set(null);
  }

  async exportFile(kind: 'csv' | 'zip'): Promise<void> {
    if (this.researchId == null || this.exportBusy()) return;
    this.exportBusy.set(kind);
    this.message.set(null);
    const r = await this.api.exportCode(this.researchId, kind, this.zipGroup());
    this.exportBusy.set(null);
    if (!r.ok) this.message.set({ text: this.translate.instant(r.error === 'NO_WORK' ? 'CODE_TASKS.ERR_NO_WORK' : 'CODE_TASKS.ERR_SERVER_ERROR'), tone: 'error' });
  }

  eventLabel(type: string): string {
    const key = `CODE_TASKS.EVENT_${type}`;
    const text = this.translate.instant(key);
    return text === key ? type : text;
  }

  /** A short plain description of an event's data (what it says about the run or the paste). */
  eventDetail(e: { type: string; data: Record<string, unknown> | null }): string {
    const d = e.data ?? {};
    if (e.type === 'run') return [d['kind'], d['durationMs'] != null ? `${d['durationMs']} ms` : null].filter(Boolean).join(', ');
    if (e.type === 'paste') return `${d['chars'] ?? 0}${d['blocked'] ? ' (blocked)' : ''}`;
    if (e.type === 'focus' && d['awayMs'] != null) return `${Math.round(Number(d['awayMs']) / 1000)} s`;
    return '';
  }

  setSnapshot(v: string): void {
    this.snapshotIndex.set(Number(v));
  }
}
