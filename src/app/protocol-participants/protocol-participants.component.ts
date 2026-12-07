import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import {
  AdminApiService,
  MailOutboxStats,
  ProtocolEngineResult,
  ProtocolMatrix,
  ProtocolMatrixParticipant,
  ProtocolMatrixStep,
  ProtocolProgressStatus,
  RandomizeResult,
} from '../services/admin-api.service';
import { ScopeService } from '../services/scope.service';
import { StudyConfigStoreService } from '../services/study-config-store.service';
import { ParticipantCodesActionsComponent } from '../shared/participant-codes-actions/participant-codes-actions.component';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { SelectComponent, SelectOption } from '../shared/select/select.component';

/**
 * Participants of a PROTOCOL research (2026-10): one row per participant, one column per protocol step,
 * showing how far each has got — and the researcher's "start" actions. The participant never sees any
 * of this; they only receive the email for their next step.
 */
@Component({
  selector: 'app-protocol-participants',
  standalone: true,
  imports: [TranslateModule, LoadingSpinnerComponent, SelectComponent, ParticipantCodesActionsComponent],
  templateUrl: './protocol-participants.component.html',
  styleUrl: './protocol-participants.component.scss',
})
export class ProtocolParticipantsComponent {
  private api = inject(AdminApiService);
  private router = inject(Router);
  private translate = inject(TranslateService);
  readonly scope = inject(ScopeService);
  private studyConfig = inject(StudyConfigStoreService);

  readonly matrix = signal<ProtocolMatrix | null>(null);
  /**
   * The columns of the table. The booking that opens between the two laboratory sessions is a part of the "experimental sessions" item
   * (the participant page shows it there), so it is not a column of its own: after the sessions it would only suggest a wrong order.
   */
  readonly columns = computed(() => (this.matrix()?.steps ?? []).filter((s) => !(s.stepType === 'SLOT_BOOKING' && s.afterReviewSession)));
  /** The legend explains the work-state icons only when some Sheets task has them. */
  readonly hasSheetsStep = computed(() => (this.matrix()?.participants ?? []).some((p) => Object.values(p.statuses).some((c) => !!c.activity)));
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly busy = signal(false);
  /** Result of the last start action: translation key + optional detail. */
  readonly message = signal<{ key: string; detail?: string; tone: 'ok' | 'error' } | null>(null);

  readonly notStarted = computed(() => (this.matrix()?.participants ?? []).filter((p) => !p.started));

  // ── participant groups (study design) ──
  private readonly lang = signal(this.translate.currentLang || 'sr');
  readonly hasGroups = computed(() => (this.matrix()?.groups.length ?? 0) > 0);
  /** '' = everyone, 'none' = participants without a group, otherwise a group id. */
  readonly groupFilter = signal<string>('');
  readonly visibleParticipants = computed(() => {
    let ps = this.matrix()?.participants ?? [];
    const f = this.groupFilter();
    if (f === 'none') ps = ps.filter((p) => p.groupId == null);
    else if (f) ps = ps.filter((p) => String(p.groupId) === f);
    const t = this.taskFilter();
    if (t === 'none') ps = ps.filter((p) => p.taskId == null);
    else if (t) ps = ps.filter((p) => String(p.taskId) === t);
    // PR and mode: a participant matches when one of their sessions has that PR and/or that mode (both set = the same session has both).
    const pr = this.reviewPrFilter();
    const mode = this.reviewModeFilter();
    if (pr || mode) {
      ps = ps.filter((p) => (p.review?.sessions ?? []).some((x) => (!pr || String(x.prConfigId) === pr) && (!mode || x.mode === mode)));
    }
    return ps;
  });

  // ── Code Review assignment: which PR and which mode every participant gets ──
  readonly hasReview = computed(() => this.matrix()?.reviewDesign === true);
  /** '' = every PR, otherwise a PR id. */
  readonly reviewPrFilter = signal<string>('');
  /** '' = every mode, otherwise REPORT / HYBRID / AI. */
  readonly reviewModeFilter = signal<string>('');
  readonly reviewPrOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.REVIEW_ALL_PRS') },
      ...(this.matrix()?.reviewPrs ?? []).map((p) => ({ value: String(p.id), label: p.label })),
    ];
  });
  readonly reviewModeOptions = computed<SelectOption[]>(() => {
    this.lang();
    const en = (this.translate.currentLang || 'sr') === 'en';
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.REVIEW_ALL_MODES') },
      ...(this.matrix()?.reviewModes ?? []).map((m) => ({ value: m.code, label: en ? m.labelEn : m.labelSr })),
    ];
  });
  /** Participants whose assignment is not known yet (no group). */
  readonly reviewUnknown = computed(() => (this.matrix()?.participants ?? []).filter((p) => !p.review?.sessions?.length).length);
  /** PR x mode: how many sessions are assigned to each combination (all participants), for the balance check. */
  readonly reviewCombos = computed(() => {
    const m = this.matrix();
    if (!m?.reviewDesign) return null;
    const modes = (m.reviewModes ?? []).filter((x) => m.participants.some((p) => p.review?.sessions?.some((s) => s.mode === x.code)));
    const prs = m.reviewPrs ?? [];
    if (!prs.length || !modes.length) return null;
    const rows = prs.map((pr) => ({
      id: pr.id, label: pr.label,
      cells: modes.map((md) => m.participants.filter((p) => p.review?.sessions?.some((s) => s.prConfigId === pr.id && s.mode === md.code)).length),
    }));
    return { modes, rows };
  });
  clearReviewFilters(): void {
    this.reviewPrFilter.set('');
    this.reviewModeFilter.set('');
  }
  modeLabelOf(m: { labelSr: string; labelEn: string }): string {
    return (this.translate.currentLang || 'sr') === 'en' ? m.labelEn : m.labelSr;
  }
  modeLabel(s: { modeLabelSr: string; modeLabelEn: string }): string {
    return (this.translate.currentLang || 'sr') === 'en' ? s.modeLabelEn : s.modeLabelSr;
  }
  readonly withoutGroup = computed(() => (this.matrix()?.participants ?? []).filter((p) => p.groupId == null && !p.started));

  // ── study tasks (A / B ...): the second factor, drawn inside every group ──
  /** Two or more tasks are needed to split anybody. */
  readonly hasTasks = computed(() => (this.matrix()?.tasks?.length ?? 0) >= 2);
  /** '' = everyone, 'none' = participants without a task, otherwise a task id. */
  readonly taskFilter = signal<string>('');
  readonly withoutTask = computed(() => this.hasTasks() ? (this.matrix()?.participants ?? []).filter((p) => p.taskId == null && !p.started) : []);
  /** Participants that can be started right now: not started yet, in a group and with a task when the research has them. */
  readonly startable = computed(() => this.notStarted().filter((p) => (!this.hasGroups() || p.groupId != null) && (!this.hasTasks() || p.taskId != null) && !this.needsPr(p)));
  readonly canRandomize = computed(() => ((this.matrix()?.groups.length ?? 0) >= 2 && this.withoutGroup().length > 0) || (this.hasTasks() && this.withoutTask().length > 0));
  /** Participants that a previous random run placed and that have not started: they can be drawn again. */
  readonly redrawable = computed(() => (this.matrix()?.participants ?? []).filter((p) => !p.started && (p.groupAssignedBy === 'RANDOM' || p.taskAssignedBy === 'RANDOM')));
  readonly canRedraw = computed(() => this.redrawable().length > 0);
  /** True while a previewed draw is a "draw again" one (the confirmation must repeat it with reset). */
  private previewReset = false;

  readonly taskOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.TASK_NONE') },
      ...(this.matrix()?.tasks ?? []).map((t) => ({ value: t.id, label: t.name })),
    ];
  });
  readonly taskFilterOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.FILTER_ALL') },
      { value: 'none', label: this.translate.instant('PROTOCOL_PROGRESS.TASK_NONE') },
      ...(this.matrix()?.tasks ?? []).map((t) => ({ value: String(t.id), label: t.name })),
    ];
  });

  /** The researcher's view of the draw: how many participants are in every group x task cell (and without a group or task). */
  readonly assignmentTable = computed(() => {
    const m = this.matrix();
    if (!m || (!this.hasGroups() && !this.hasTasks())) return null;
    const tasks = this.hasTasks() ? m.tasks! : [];
    const rows = (this.hasGroups() ? m.groups : [{ id: 0, name: '' }]).map((g) => {
      const members = m.participants.filter((p) => (this.hasGroups() ? p.groupId === g.id : true));
      return {
        groupId: g.id,
        name: g.name,
        total: members.length,
        cells: tasks.map((t) => members.filter((p) => p.taskId === t.id).length),
        noTask: this.hasTasks() ? members.filter((p) => p.taskId == null).length : 0,
      };
    });
    const noGroup = this.hasGroups() ? m.participants.filter((p) => p.groupId == null).length : 0;
    return { tasks, rows, noGroup, anyNoTask: rows.some((r) => r.noTask > 0) };
  });

  readonly groupOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.GROUP_NONE') },
      ...(this.matrix()?.groups ?? []).map((g) => ({ value: g.id, label: g.name })),
    ];
  });
  readonly filterOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.FILTER_ALL') },
      { value: 'none', label: this.translate.instant('PROTOCOL_PROGRESS.GROUP_NONE') },
      ...(this.matrix()?.groups ?? []).map((g) => ({ value: String(g.id), label: g.name })),
    ];
  });

  // ── Code Review step: which PR each participant reviews ──
  // In the laboratory design the PRs belong to the group's sequence, so no PR is picked per participant.
  readonly isCodeReview = computed(() => this.studyConfig.protocolTaskKind() === 'CODE_REVIEW' && !this.matrix()?.labDesign);
  readonly prOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL_PROGRESS.PR_NONE') },
      ...(this.matrix()?.prTasks ?? []).map((t) => ({ value: t.id, label: t.label })),
    ];
  });
  /** A participant cannot be started on a Code Review protocol until they have a PR to review. */
  /** Laboratory design: the dataset for the statistical analysis (one row per participant and review session). */
  async downloadDataset(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null) return;
    try {
      await this.api.downloadAnalysisDataset(researchId);
    } catch {
      this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    }
  }

  needsPr(p: ProtocolMatrixParticipant): boolean {
    return this.isCodeReview() && p.prConfigId == null;
  }
  readonly withoutPr = computed(() => this.isCodeReview() ? (this.matrix()?.participants ?? []).filter((p) => p.prConfigId == null && !p.started) : []);

  async setPrTask(p: ProtocolMatrixParticipant, value: string | number): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    const res = await this.api.setParticipantPrTask(researchId, p.participantId, value === '' ? null : Number(value));
    this.busy.set(false);
    if (!res.ok) this.message.set({ key: res.error === 'PR_LOCKED' ? 'PROTOCOL_PROGRESS.ERR_PR_LOCKED' : 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    await this.load(researchId);
  }

  // ── the experimental session (the participants' tables): "send to everybody who is ready" ──
  /** Experiment steps that at least one participant is ready for (earlier steps done) and has not been sent yet. */
  readonly sendableSteps = computed(() => {
    const m = this.matrix();
    if (!m) return [];
    const out: { step: ProtocolMatrixStep; count: number }[] = [];
    m.steps.forEach((step, i) => {
      // The experiment (the participants' task) and a time slot booking step can both be sent to everybody who is ready.
      if (step.stepType !== 'EXPERIMENT' && step.stepType !== 'SLOT_BOOKING') return;
      const earlier = m.steps.slice(0, i);
      const count = m.participants.filter((p) => p.started
        && ['NOT_REACHED', 'PENDING', 'SCHEDULED'].includes(this.statusOf(p, step.id))
        && earlier.every((e) => ['COMPLETED', 'SKIPPED'].includes(this.statusOf(p, e.id)))).length;
      if (count > 0) out.push({ step, count });
    });
    return out;
  });

  async sendStepToAll(step: ProtocolMatrixStep): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    const r = await this.api.sendProtocolStepToAll(researchId, step.id);
    this.busy.set(false);
    if (!r) {
      this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    } else if (r.failed.length) {
      this.message.set({
        key: 'PROTOCOL_PROGRESS.MSG_SEND_ALL_PARTIAL',
        detail: `${r.sent} (${r.failed.map((f) => f.participantId + ': ' + f.reason).join(', ')})`,
        tone: 'error',
      });
    } else {
      this.message.set({ key: 'PROTOCOL_PROGRESS.MSG_SEND_ALL_OK', detail: String(r.sent), tone: 'ok' });
    }
    await this.load(researchId);
  }

  // ── mail queue ──
  readonly outbox = signal<MailOutboxStats | null>(null);
  readonly outboxBusy = signal(false);

  private async loadOutbox(researchId: number): Promise<void> {
    try {
      this.outbox.set(await this.api.getMailOutbox(researchId));
    } catch {
      this.outbox.set(null);
    }
  }

  async drainNow(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.outboxBusy()) return;
    this.outboxBusy.set(true);
    const r = await this.api.drainMailOutbox(researchId);
    this.outboxBusy.set(false);
    if (r) this.message.set({ key: 'PROTOCOL_PROGRESS.MSG_MAIL_SENT', detail: String(r.sent), tone: 'ok' });
    else this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    await this.load(researchId);
  }

  async retryFailed(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.outboxBusy()) return;
    this.outboxBusy.set(true);
    await this.api.retryFailedMail(researchId);
    this.outboxBusy.set(false);
    await this.drainNow();
  }

  /** The previewed random allocation waiting for the researcher's confirmation. */
  readonly randomPreview = signal<RandomizeResult | null>(null);
  readonly stats = computed(() => {
    const ps = this.matrix()?.participants ?? [];
    return {
      total: ps.length,
      started: ps.filter((p) => p.started).length,
      finished: ps.filter((p) => p.finished).length,
      noEmail: ps.filter((p) => !p.hasEmail).length,
    };
  });

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) this.load(id);
    });
    // The matrix follows the participants live: quiet refresh every few seconds while the tab is visible.
    const timer = setInterval(() => {
      const id = this.scope.selectedResearchId();
      if (id != null && !document.hidden) void this.load(id, true);
    }, 5000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  /** How many participants there are and how many already have a code. */
  readonly codeCounts = computed(() => {
    const ps = this.matrix()?.participants ?? [];
    return { total: ps.length, withCode: ps.filter((p) => !!p.participantCode).length };
  });

  async reloadCodes(): Promise<void> {
    const id = this.scope.selectedResearchId();
    if (id != null) await this.load(id);
  }

  async load(researchId: number, silent = false): Promise<void> {
    if (!silent) {
      this.loading.set(true);
      this.error.set(false);
    }
    try {
      this.matrix.set(await this.api.getProtocolMatrix(researchId));
      void this.loadOutbox(researchId);
    } catch {
      if (!silent) this.error.set(true);
    } finally {
      if (!silent) this.loading.set(false);
    }
  }

  titleOf(step: ProtocolMatrixStep): string {
    return (this.translate.currentLang || 'sr') === 'en' ? step.titleEn : step.titleSr;
  }

  statusOf(p: ProtocolMatrixParticipant, stepId: number): ProtocolProgressStatus {
    return p.statuses[stepId]?.status ?? 'NOT_REACHED';
  }

  /** The participant refused to take part at the informed consent: their consent circle turns red. */
  declined(p: ProtocolMatrixParticipant): boolean {
    return p.exclusionReason === 'CONSENT_DECLINED';
  }

  private isDeclinedCell(p: ProtocolMatrixParticipant, stepId: number): boolean {
    return this.declined(p) && this.matrix()?.steps.find((s) => s.id === stepId)?.stepType === 'CONSENT';
  }

  hasDeclined(): boolean {
    return !!this.matrix()?.participants.some((p) => this.declined(p));
  }

  cellClass(p: ProtocolMatrixParticipant, stepId: number): string {
    if (this.isDeclinedCell(p, stepId)) return 'cell cell--DECLINED';
    const a = p.statuses[stepId]?.activity;
    return 'cell cell--' + this.statusOf(p, stepId) + (a ? ' cell--act-' + a : '');
  }

  /** The icon: a sent Sheets task shows whether the participant has started / is working. */
  cellIcon(p: ProtocolMatrixParticipant, stepId: number): string {
    if (this.isDeclinedCell(p, stepId)) return '✕';
    const st = this.statusOf(p, stepId);
    const a = p.statuses[stepId]?.activity;
    if (st === 'SENT' && (a === 'WORKING' || a === 'INTERVIEW_DRAFT')) return '✎';
    if (st === 'SENT' && a === 'STARTED') return '▸';
    return this.statusIcon(st);
  }

  cellTitle(p: ProtocolMatrixParticipant, stepId: number): string {
    if (this.isDeclinedCell(p, stepId)) return this.translate.instant('PROTOCOL_PROGRESS.DECLINED_TITLE');
    const c = p.statuses[stepId];
    // An interview that is waiting is not "sent" to anybody: it waits for the researcher to hold it.
    const isInterview = this.matrix()?.steps.find((s) => s.id === stepId)?.interview === true;
    const base = this.translate.instant(c?.status === 'SENT' && isInterview ? 'PROTOCOL_PROGRESS.STATUS_SENT_INTERVIEW' : 'PROTOCOL_PROGRESS.STATUS_' + (c?.status ?? 'NOT_REACHED'));
    let label = c?.activity ? base + ' - ' + this.translate.instant('PROTOCOL_PROGRESS.ACTIVITY_' + c.activity) : base;
    // Laboratory design: where the participant is in their two review sessions.
    if (p.lab?.length && this.matrix()?.steps.find((s) => s.id === stepId)?.stepType === 'EXPERIMENT') {
      label += ' - ' + p.lab.map((l) => `${l.order}: ${this.translate.instant('PROTOCOL_PROGRESS.LAB_STATE_' + l.state)}`).join(', ');
    }
    const when = c?.completedAt ?? c?.scheduledFor ?? c?.sentAt;
    const started = c?.startedAt ? ` · ${this.translate.instant('PROTOCOL_PROGRESS.STARTED_AT')} ${new Date(c.startedAt).toLocaleString()}` : '';
    // A booked slot: the moment of the slot itself (Belgrade time), not the moment the booking was made.
    const slot = c?.activity === 'BOOKED' && c.activityAt
      ? ` · ${new Intl.DateTimeFormat(this.translate.currentLang === 'en' ? 'en-GB' : 'sr-Latn-RS', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Belgrade' }).format(new Date(c.activityAt))}`
      : '';
    return (when ? `${label} · ${new Date(when).toLocaleString()}` : label) + started + slot;
  }

  statusIcon(status: ProtocolProgressStatus): string {
    switch (status) {
      case 'COMPLETED': return '✓';
      case 'SENT': return '●';
      case 'SCHEDULED': return '◷';
      case 'SKIPPED': return '↷';
      case 'PENDING': return '…';
      default: return '–';
    }
  }

  open(p: ProtocolMatrixParticipant): void {
    this.router.navigate(['/protocol-participants', p.participantId]);
  }

  private show(result: ProtocolEngineResult): void {
    if (result.ok) {
      this.message.set({ key: 'PROTOCOL_PROGRESS.MSG_STARTED', tone: 'ok' });
      return;
    }
    const known = ['NO_EMAIL', 'EMAIL_FAILED', 'EMPTY_PROTOCOL', 'NOT_PROTOCOL', 'GROUP_REQUIRED', 'TASK_REQUIRED', 'NO_TEMPLATE', 'NO_TASK_ASSIGNED', 'NO_FORM_URL', 'NO_WORKBOOK', 'NO_CODE_TEMPLATE', 'TASK_KIND_NOT_AVAILABLE', 'NO_PR_ASSIGNED', 'NO_MODE', 'NO_INTRO_PR', 'NO_SLOTS_AVAILABLE', 'NO_SEQUENCE', 'NO_MATERIAL'];
    this.message.set({
      key: known.includes(result.reason ?? '') ? 'PROTOCOL_PROGRESS.ERR_' + result.reason : 'PROTOCOL_PROGRESS.ERR_GENERIC',
      tone: 'error',
    });
  }

  async start(p: ProtocolMatrixParticipant, event: Event): Promise<void> {
    event.stopPropagation();
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    this.show(await this.api.startProtocolParticipant(researchId, p.participantId));
    this.busy.set(false);
    await this.load(researchId);
  }

  async setGroup(p: ProtocolMatrixParticipant, value: string | number): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    const res = await this.api.setParticipantGroup(researchId, p.participantId, value === '' ? null : Number(value));
    this.busy.set(false);
    if (!res.ok) {
      this.message.set({ key: res.error === 'GROUP_LOCKED' ? 'PROTOCOL_PROGRESS.ERR_GROUP_LOCKED' : 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    }
    await this.load(researchId);
  }

  async setTask(p: ProtocolMatrixParticipant, value: string | number): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    const res = await this.api.setParticipantTask(researchId, p.participantId, value === '' ? null : Number(value));
    this.busy.set(false);
    if (!res.ok) {
      this.message.set({ key: res.error === 'TASK_LOCKED' ? 'PROTOCOL_PROGRESS.ERR_TASK_LOCKED' : 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    }
    await this.load(researchId);
  }

  /** Step 1 of the random assignment: compute it (nothing is written) and show it for confirmation. */
  async previewRandom(reset = false): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    this.previewReset = reset;
    const res = await this.api.randomizeGroups(researchId, { preview: true, reset });
    this.busy.set(false);
    if ('error' in res) {
      this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
      return;
    }
    this.randomPreview.set(res);
  }

  /** Step 2: write exactly the previewed allocation (same seed). */
  async confirmRandom(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    const preview = this.randomPreview();
    if (researchId == null || !preview || this.busy()) return;
    this.busy.set(true);
    const res = await this.api.randomizeGroups(researchId, { preview: false, seed: preview.seed, reset: this.previewReset });
    this.busy.set(false);
    this.randomPreview.set(null);
    if ('error' in res) {
      this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    } else {
      this.message.set({ key: 'PROTOCOL_PROGRESS.MSG_RANDOM_OK', detail: String(res.assignments.length), tone: 'ok' });
    }
    await this.load(researchId);
  }

  cancelRandom(): void {
    this.randomPreview.set(null);
  }

  async startAll(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    const r = await this.api.startProtocolAll(researchId);
    this.busy.set(false);
    if (!r) {
      this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_GENERIC', tone: 'error' });
    } else if (r.failed.length) {
      this.message.set({
        key: 'PROTOCOL_PROGRESS.MSG_START_ALL_PARTIAL',
        detail: `${r.started} / ${r.started + r.failed.length} (${r.failed.map((f) => f.participantId + ': ' + (f.reason ?? '?')).join(', ')})`,
        tone: 'error',
      });
    } else {
      this.message.set({ key: 'PROTOCOL_PROGRESS.MSG_START_ALL_OK', detail: String(r.started), tone: 'ok' });
    }
    await this.load(researchId);
  }
}
