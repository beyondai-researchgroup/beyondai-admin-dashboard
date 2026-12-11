import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { AdminApiService, LabSession, LabSubStep, ProtocolEngineResult, ProtocolTimeline, ProtocolTimelineStep } from '../services/admin-api.service';
import { FormsModule } from '@angular/forms';
import { ScopeService } from '../services/scope.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { InterviewPanelComponent } from './interview-panel.component';
import { SessionResultComponent } from './session-result.component';
import { playBaselineSignal } from './baseline-signal';

/** A step of the timeline; the laboratory step is ONE item ('sessions') that opens into its detailed course. */
export type DisplayItem = { kind: 'step'; step: ProtocolTimelineStep } | { kind: 'sessions'; step: ProtocolTimelineStep };

/**
 * One participant's progress through the protocol (2026-10): every step with its status, and the
 * researcher's actions — start the protocol, send a step now / resend its link, copy the live link,
 * mark an in-person step done, skip a step. The participant never sees this page or the protocol.
 */
@Component({
  selector: 'app-protocol-participant-detail',
  standalone: true,
  imports: [RouterLink, FormsModule, TranslateModule, LoadingSpinnerComponent, InterviewPanelComponent, SessionResultComponent],
  templateUrl: './protocol-participant-detail.component.html',
  styleUrl: './protocol-participant-detail.component.scss',
})
export class ProtocolParticipantDetailComponent {
  private api = inject(AdminApiService);
  private route = inject(ActivatedRoute);
  private translate = inject(TranslateService);
  readonly scope = inject(ScopeService);

  readonly participantId = this.route.snapshot.paramMap.get('id') ?? '';
  readonly timeline = signal<ProtocolTimeline | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly busy = signal(false);
  readonly message = signal<{ key: string; tone: 'ok' | 'error' } | null>(null);
  readonly copiedStepId = signal<number | null>(null);
  /** Titles of the steps still missing when the researcher tried to open a session. */
  readonly labMissing = signal<string[]>([]);

  /**
   * The list shown to the researcher. The laboratory Code Review step is ONE item ("experimental sessions"): everything that belongs to it
   * (the intro tutorial, both sessions, the booking of the second one and the closing questionnaire) is inside it, in its detailed course.
   */
  readonly display = computed<DisplayItem[]>(() => {
    const t = this.timeline();
    if (!t) return [];
    const hasLab = t.steps.some((s) => s.labMode);
    const items: DisplayItem[] = [];
    for (const step of t.steps) {
      if (step.afterReviewSession != null && hasLab) continue;
      items.push(step.labMode ? { kind: 'sessions', step } : { kind: 'step', step });
    }
    return items;
  });

  /** Whether the detailed course of the lab step is open: the researcher's own choice, else open while the participant is in it. */
  private readonly labToggle = signal<boolean | null>(null);
  readonly labOpen = computed(() => {
    const own = this.labToggle();
    if (own !== null) return own;
    const lab = this.timeline()?.steps.find((s) => s.labMode);
    return !!lab && (lab.status === 'SENT' || lab.status === 'PENDING');
  });
  toggleLab(): void {
    this.labToggle.set(!this.labOpen());
  }

  /** When the next booked session starts, while it is still ahead and no session is open: the lab item then says "scheduled" instead of "in progress". */
  labScheduled(step: ProtocolTimelineStep | null): string | null {
    if (!step || step.status === 'COMPLETED' || step.status === 'SKIPPED') return null;
    const when = this.timeline()?.lab?.scheduledFor ?? null;
    return when && new Date(when).getTime() > Date.now() ? when : null;
  }

  stepOfLab(): ProtocolTimelineStep | null {
    return this.timeline()?.steps.find((s) => s.labMode) ?? null;
  }

  /** The session a part of the lab course belongs to (for its Open / Release buttons). */
  sessionOf(sub: LabSubStep): LabSession | null {
    return this.timeline()?.lab?.sessions.find((s) => s.sessionId === sub.sessionId) ?? null;
  }

  /** The step a part refers to (the booking of the second session, the closing questionnaire). */
  stepOfSub(sub: LabSubStep): ProtocolTimelineStep | null {
    return sub.stepId != null ? this.timeline()?.steps.find((s) => s.id === sub.stepId) ?? null : null;
  }

  /** The overall state shown on the one "experimental sessions" item. */
  labProgress(step: ProtocolTimelineStep): { done: number; total: number } {
    const subs = this.timeline()?.lab?.subSteps ?? [];
    return { done: subs.filter((s) => s.state === 'DONE').length, total: subs.length };
  }

  /** Exclusion reasons the platform writes itself get a readable name. */
  exclusionText(reason: string | null | undefined): string {
    if (!reason) return '';
    return reason === 'CONSENT_DECLINED' ? this.translate.instant('PROTOCOL_PROGRESS.EXCLUSION_CONSENT_DECLINED') : reason;
  }

  // ---- The participant's own page of steps -----------------------------------------------------------------------------
  readonly portalCopied = signal(false);
  async copyPortal(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    const r = await this.api.participantPortal(researchId, this.participantId);
    if (!r.ok || !r.url) { this.message.set({ key: 'PROTOCOL_PROGRESS.PORTAL_ERROR', tone: 'error' }); return; }
    try {
      await navigator.clipboard.writeText(r.url);
      this.portalCopied.set(true);
      setTimeout(() => this.portalCopied.set(false), 2000);
    } catch { /* the address is shown in the field next to the button */ }
    await this.load(researchId, true);
  }

  async sendPortalAgain(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    const r = await this.api.participantPortal(researchId, this.participantId, true);
    this.busy.set(false);
    this.message.set(r.ok ? { key: 'PROTOCOL_PROGRESS.PORTAL_SENT', tone: 'ok' } : { key: r.reason === 'NO_EMAIL' ? 'PROTOCOL_PROGRESS.ERR_NO_EMAIL' : 'PROTOCOL_PROGRESS.PORTAL_ERROR', tone: 'error' });
    await this.load(researchId, true);
  }

  constructor() {
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) this.load(id);
    });
    // The participant moves on their own (a link opened, a form handed in): refresh quietly every few seconds while this tab is visible.
    const timer = setInterval(() => {
      const id = this.scope.selectedResearchId();
      if (id != null && !document.hidden && !this.busy()) void this.load(id, true);
    }, 5000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  async load(researchId: number, silent = false): Promise<void> {
    if (!silent) {
      this.loading.set(true);
      this.error.set(false);
    }
    try {
      this.timeline.set(await this.api.getProtocolTimeline(researchId, this.participantId));
    } catch {
      if (!silent) this.error.set(true);
    } finally {
      if (!silent) this.loading.set(false);
    }
  }

  titleOf(step: ProtocolTimelineStep): string {
    return (this.translate.currentLang || 'sr') === 'en' ? step.titleEn : step.titleSr;
  }

  fmt(iso: string | null): string {
    return iso ? new Date(iso).toLocaleString() : '';
  }

  /** The first step that is not completed or skipped: the one the participant is on. */
  currentStepId(): number | null {
    const t = this.timeline();
    return t?.steps.find((s) => s.status !== 'COMPLETED' && s.status !== 'SKIPPED' && !(s.optional && s.status === 'SENT'))?.id ?? null;
  }

  isManual(step: ProtocolTimelineStep): boolean {
    return step.stepType === 'MANUAL';
  }

  canSendNow(step: ProtocolTimelineStep): boolean {
    return step.id === this.currentStepId() && (step.status === 'NOT_REACHED' || step.status === 'PENDING' || step.status === 'SCHEDULED') && !this.isManual(step) && !this.isOnSite(step) && !step.interview;
  }

  canResend(step: ProtocolTimelineStep): boolean {
    return step.status === 'SENT' && !this.isManual(step) && step.stepType !== 'MESSAGE' && !this.isOnSite(step) && !step.interview;
  }

  // ---- Interview: the researcher types the participant's answers in ------------------------------------------------------
  /** The interview step whose panel is open (one at a time). */
  readonly openInterviewId = signal<number | null>(null);

  canFillInterview(step: ProtocolTimelineStep): boolean {
    return step.interview === true && !!this.timeline()?.started && step.status !== 'SKIPPED';
  }

  /** Marks an interview done only by finishing it in the panel; here the researcher opens it. */
  toggleInterview(stepId: number): void {
    this.openInterviewId.set(this.openInterviewId() === stepId ? null : stepId);
  }

  interviewButtonKey(step: ProtocolTimelineStep): string {
    if (step.status === 'COMPLETED') return 'PROTOCOL_PROGRESS.EDIT_INTERVIEW';
    return step.activity === 'INTERVIEW_DRAFT' ? 'PROTOCOL_PROGRESS.CONTINUE_INTERVIEW' : 'PROTOCOL_PROGRESS.FILL_INTERVIEW';
  }

  canTickInterview(step: ProtocolTimelineStep): boolean {
    return step.interview === true && !!this.timeline()?.started && step.status !== 'COMPLETED' && step.status !== 'SKIPPED';
  }

  /** The conversation took place but the notes are not (all) typed in: the step counts as done and no session waits for it. */
  tickInterview(step: ProtocolTimelineStep): Promise<void> {
    if (!confirm(this.translate.instant('PROTOCOL_PROGRESS.CONFIRM_TICK_INTERVIEW', { title: this.titleOf(step) }))) return Promise.resolve();
    return this.markDone(step);
  }

  /** An interview that is not wanted any more (it only needs to be finished or skipped before the next lab session opens). */
  skipInterview(step: ProtocolTimelineStep): Promise<void> {
    return this.skip(step);
  }

  async interviewChanged(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId != null) await this.load(researchId, true);
  }

  canMarkDone(step: ProtocolTimelineStep): boolean {
    return step.id === this.currentStepId() && (step.status === 'SENT' || step.status === 'PENDING' || step.status === 'SCHEDULED' || step.status === 'NOT_REACHED');
  }

  canSkip(step: ProtocolTimelineStep): boolean {
    return step.id === this.currentStepId();
  }

  // ---- Laboratory sessions ---------------------------------------------------------------------------------------------
  readonly labMessage = signal<{ key: string; params?: Record<string, string>; tone: 'ok' | 'error' } | null>(null);
  readonly excludeReason = signal('');
  readonly excludeOpen = signal(false);

  /**
   * Opens one session (the introduction, session 1 or session 2) for the participant. Nothing is opened in a new tab: the participant already has
   * their own link open on their screen and that page follows by itself, so this only changes the state and refreshes the page.
   */
  async openById(sessionId: number): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.labMessage.set(null);
    this.labMissing.set([]);
    const r = await this.api.openLabSession(researchId, this.participantId, sessionId);
    this.busy.set(false);
    if (!r.ok) {
      if (r.error === 'PREREQUISITES_MISSING') {
        const en = (this.translate.currentLang || 'sr') === 'en';
        this.labMissing.set((r.missing ?? []).map((m) => (en ? m.titleEn : m.titleSr)));
      }
      const known = ['TOO_SOON', 'WAITING_PREVIOUS', 'ALREADY_FINISHED', 'PARTICIPANT_EXCLUDED', 'PREREQUISITES_MISSING', 'EEG_NOT_CONNECTED'];
      this.labMessage.set({ key: known.includes(r.error) ? 'PROTOCOL_PROGRESS.LAB_ERR_' + r.error : 'PROTOCOL_PROGRESS.LAB_ERR_GENERIC', tone: 'error' });
    }
    await this.load(researchId);
  }

  async takeBackById(sessionId: number): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    const r = await this.api.closeLabSession(researchId, this.participantId, sessionId);
    this.busy.set(false);
    this.labMessage.set(r.ok ? null : { key: 'PROTOCOL_PROGRESS.LAB_ERR_CANNOT_CLOSE', tone: 'error' });
    await this.load(researchId);
  }

  /** Only in between: the first session is open and its instrument setup has not started yet, so the participant can hear the signal first. */
  canPlaySignal(sub: LabSubStep): boolean {
    if (sub.key !== 'OPEN' || sub.order !== 1 || sub.state !== 'DONE') return false;
    const s = this.sessionOf(sub);
    return !!s && (s.state === 'SIGNAL_CHECK' || s.state === 'BASELINE') && !s.baselineStartedAt;
  }

  readonly signalFailed = signal(false);
  async playSignal(): Promise<void> {
    this.signalFailed.set(!(await playBaselineSignal()));
  }

  /** The introduction can be taken back until it is finished; a session until its baseline recording started. */
  canTakeBackSub(sub: LabSubStep): boolean {
    if (sub.key === 'INTRO_OPEN') return ['IN_PROGRESS', 'SIGNAL_CHECK'].includes(this.timeline()?.lab?.intro?.state ?? '');
    const s = this.sessionOf(sub);
    return !!s && this.canTakeBack(s);
  }

  // The one address of the participant for the whole day (their page follows the researcher's clicks by itself).
  readonly labLinkCopied = signal(false);
  async copyLabLink(): Promise<void> {
    const link = this.timeline()?.lab?.link;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      this.labLinkCopied.set(true);
      setTimeout(() => this.labLinkCopied.set(false), 2000);
    } catch { /* the address is shown in the field next to the button */ }
  }

  /** The baseline is done: the participant waits on their screen until the researcher lets them start. */
  canRelease(s: LabSession): boolean {
    return s.state === 'AWAITING_RELEASE';
  }

  async releaseSession(session: LabSession): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.labMessage.set(null);
    const r = await this.api.releaseLabSession(researchId, this.participantId, session.sessionId);
    this.busy.set(false);
    if (!r.ok) {
      const known = ['SIGNAL_CHECK_NOT_DONE', 'BASELINE_NOT_DONE', 'NOT_OPENED', 'ALREADY_FINISHED'];
      this.labMessage.set({ key: known.includes(r.error) ? 'PROTOCOL_PROGRESS.LAB_ERR_' + r.error : 'PROTOCOL_PROGRESS.LAB_ERR_GENERIC', tone: 'error' });
    }
    await this.load(researchId);
  }

  /** A questionnaire step with "open on site" is opened by the researcher while the participant is present. */
  isOnSite(step: ProtocolTimelineStep): boolean {
    return step.onSite === true;
  }

  canOpenOnSite(step: ProtocolTimelineStep): boolean {
    return this.isOnSite(step) && step.id === this.currentStepId() && step.status !== 'COMPLETED' && step.status !== 'SKIPPED';
  }

  async openOnSite(step: ProtocolTimelineStep): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    const tab = window.open('', '_blank');
    const r = await this.api.openStepOnSite(researchId, this.participantId, step.id);
    this.busy.set(false);
    if (r.ok) {
      if (tab) tab.location.href = r.url;
      else window.location.href = r.url;
    } else {
      tab?.close();
      this.message.set({ key: 'PROTOCOL_PROGRESS.ERR_ON_SITE', tone: 'error' });
    }
    await this.load(researchId);
  }

  /** An opened session can be taken back until its baseline recording started. */
  canTakeBack(s: LabSession): boolean {
    return (s.state === 'SIGNAL_CHECK' || s.state === 'BASELINE' || s.state === 'AWAITING_RELEASE' || s.state === 'IN_PROGRESS') && !s.baselineStartedAt;
  }

  /** Tooltip of a baseline phase: when it ran and for how long (the EEG measures of the phases are on the participant page, EEG). */
  phaseTitle(ph: { startedAt: string; endedAt: string | null }): string {
    const start = new Date(ph.startedAt);
    if (!ph.endedAt) return start.toLocaleTimeString();
    const end = new Date(ph.endedAt);
    return start.toLocaleTimeString() + ' - ' + end.toLocaleTimeString() + ' (' + Math.round((end.getTime() - start.getTime()) / 1000) + ' s)';
  }

  unlockTime(s: LabSession): string {
    return s.unlockAt ? new Date(s.unlockAt).toLocaleString() : '';
  }

  async toggleExclusion(excluded: boolean): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    await this.api.setParticipantExclusion(researchId, this.participantId, excluded, this.excludeReason());
    this.busy.set(false);
    this.excludeOpen.set(false);
    this.excludeReason.set('');
    await this.load(researchId);
  }

  private report(result: ProtocolEngineResult): void {
    if (result.ok) {
      this.message.set({ key: result.reason === 'WAITING_FOR_RESEARCHER' ? 'PROTOCOL_PROGRESS.MSG_WAITING' : 'PROTOCOL_PROGRESS.MSG_DONE', tone: 'ok' });
      return;
    }
    const known = ['NO_EMAIL', 'EMAIL_FAILED', 'EMPTY_PROTOCOL', 'NOT_PROTOCOL', 'NOT_RESENDABLE', 'NO_TASK_ASSIGNED', 'NO_FORM_URL', 'NO_WORKBOOK', 'NO_CODE_TEMPLATE', 'NO_TEMPLATE', 'TASK_REQUIRED', 'TASK_KIND_NOT_AVAILABLE', 'GROUP_REQUIRED', 'NO_SLOTS_AVAILABLE', 'NO_SEQUENCE', 'NO_MODE', 'NO_PR_ASSIGNED', 'NO_INTRO_PR', 'NO_MATERIAL'];
    this.message.set({
      key: known.includes(result.reason ?? '') ? 'PROTOCOL_PROGRESS.ERR_' + result.reason : 'PROTOCOL_PROGRESS.ERR_GENERIC',
      tone: 'error',
    });
  }

  private async run(action: (researchId: number) => Promise<ProtocolEngineResult>): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busy()) return;
    this.busy.set(true);
    this.message.set(null);
    this.report(await action(researchId));
    this.busy.set(false);
    await this.load(researchId);
  }

  start(): Promise<void> {
    return this.run((rid) => this.api.startProtocolParticipant(rid, this.participantId));
  }

  send(step: ProtocolTimelineStep): Promise<void> {
    return this.run((rid) => this.api.sendProtocolStep(rid, this.participantId, step.id));
  }

  markDone(step: ProtocolTimelineStep): Promise<void> {
    return this.run((rid) => this.api.completeProtocolStep(rid, this.participantId, step.id));
  }

  skip(step: ProtocolTimelineStep): Promise<void> {
    if (!confirm(this.translate.instant('PROTOCOL_PROGRESS.CONFIRM_SKIP', { title: this.titleOf(step) }))) return Promise.resolve();
    return this.run((rid) => this.api.skipProtocolStep(rid, this.participantId, step.id));
  }

  async copyLink(step: ProtocolTimelineStep): Promise<void> {
    if (!step.linkUrl) return;
    try {
      await navigator.clipboard.writeText(step.linkUrl);
      this.copiedStepId.set(step.id);
      setTimeout(() => this.copiedStepId.set(null), 2000);
    } catch {
      /* clipboard unavailable — the link is also visible in the row */
    }
  }
}
