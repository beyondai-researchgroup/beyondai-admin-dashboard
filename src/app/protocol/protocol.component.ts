import { DecimalPipe } from '@angular/common';
import { Component, HostListener, OnDestroy, computed, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { CdkDragDrop, DragDropModule } from '@angular/cdk/drag-drop';
import {
  AdminApiService,
  ProtocolDelivery,
  ProtocolStep,
  ProtocolStepInput,
  ProtocolStepType,
  ProtocolTaskKind,
  PrConfig,
  QuestionnaireSummary,
  ResearchGroupData,
  ReviewMode,
  ReviewQueueItem,
  ReviewSequence,
} from '../services/admin-api.service';
import { AuthService } from '../services/auth.service';
import { ScopeService } from '../services/scope.service';
import { StudyConfigStoreService } from '../services/study-config-store.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { SelectComponent, SelectOption } from '../shared/select/select.component';

/** One step as edited on screen: the saved fields plus a local key for @for tracking. */
interface StepVm extends ProtocolStepInput {
  /** Participants with progress on this step (0 for a not-yet-saved step). */
  participantsStarted: number;
  /** Material step: the uploaded PDF, null when there is none. */
  pdf?: { filename: string; size: number } | null;
  localKey: number;
}

/** Each of these has one result row per participant, so a protocol may contain it only once. */
const SINGLETON_TYPES: ProtocolStepType[] = ['CONSENT', 'DEMOGRAPHIC', 'REI40', 'BIGFIVE', 'NASA_TLX', 'EXPERIMENT'];
const ALL_TYPES: ProtocolStepType[] = [
  'CONSENT', 'DEMOGRAPHIC', 'QUESTIONNAIRE', 'REI40', 'BIGFIVE', 'NASA_TLX', 'MATERIAL', 'EXPERIMENT', 'SLOT_BOOKING', 'EXTERNAL_LINK', 'MESSAGE', 'MANUAL',
];

/** Task kinds an experiment step can wrap. SHEETS and CODE_REVIEW are for the platform owner's own researches only.
 *  Mirrors server/protocol/routes.mjs. */
const TASK_KINDS: ProtocolTaskKind[] = ['GENERIC_TASK', 'GOOGLE_FORM', 'SHEETS', 'CODING', 'CODE_REVIEW', 'OTHER'];
const SUPERADMIN_TASK_KINDS: ProtocolTaskKind[] = ['SHEETS', 'CODING', 'CODE_REVIEW'];
const REVIEW_MODES: ReviewMode[] = ['AI', 'REPORT', 'HYBRID'];

/** Same rules as the server's video-url.mjs: a YouTube link or a direct link to a video file. */
function isSupportedVideoUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  const host = url.hostname.toLowerCase();
  if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be'].includes(host)) {
    const id = host === 'youtu.be' ? url.pathname.slice(1).split('/')[0]
      : url.pathname === '/watch' ? url.searchParams.get('v')
      : url.pathname.match(/^\/(?:embed|shorts|live)\/([^/?]+)/)?.[1] ?? null;
    return !!id && /^[A-Za-z0-9_-]{11}$/.test(id);
  }
  return /\.(mp4|webm|ogv)$/i.test(url.pathname);
}

/** Pause after the last edit before it is saved. */
const AUTOSAVE_DELAY_MS = 800;

// Default internal step names (the researcher can rename them); fixed per language, not tied to the UI language.
const DEFAULT_TITLE_SR: Record<ProtocolStepType, string> = {
  CONSENT: 'Informisani pristanak',
  DEMOGRAPHIC: 'Demografski upitnik',
  QUESTIONNAIRE: 'Upitnik',
  REI40: 'REI-40',
  BIGFIVE: 'Big Five',
  NASA_TLX: 'NASA-TLX',
  EXTERNAL_LINK: 'Spoljni link',
  MESSAGE: 'Poruka',
  MANUAL: 'Korak uživo',
  EXPERIMENT: 'Eksperimentalna sesija',
  SLOT_BOOKING: 'Zakazivanje termina',
  MATERIAL: 'Uvodni materijal',
};
const DEFAULT_TITLE_EN: Record<ProtocolStepType, string> = {
  CONSENT: 'Informed consent',
  DEMOGRAPHIC: 'Demographic questionnaire',
  QUESTIONNAIRE: 'Questionnaire',
  REI40: 'REI-40',
  BIGFIVE: 'Big Five',
  NASA_TLX: 'NASA-TLX',
  EXTERNAL_LINK: 'External link',
  MESSAGE: 'Message',
  MANUAL: 'In-person step',
  EXPERIMENT: 'Experimental session',
  SLOT_BOOKING: 'Time slot booking',
  MATERIAL: 'Introduction material',
};

/**
 * Research protocol editor (2026-10): the researcher defines, per research, the ordered list of
 * steps a participant goes through. The participant never sees this list — they only receive the
 * next step (a link by email, or a lab visit). Only reachable for researches created in
 * "own protocol" mode (the nav entry only exists for them; the API also refuses a CLASSIC research).
 *
 * Steps that participants already have progress on are locked against removal/retyping, and the
 * order up to the last such step is frozen — enforced by the server, mirrored here so the UI never
 * offers an action it would refuse.
 */
@Component({
  selector: 'app-protocol',
  standalone: true,
  imports: [FormsModule, RouterLink, DecimalPipe, TranslateModule, DragDropModule, LoadingSpinnerComponent, SelectComponent],
  templateUrl: './protocol.component.html',
  styleUrl: './protocol.component.scss',
})
export class ProtocolComponent implements OnDestroy {
  /** The study wizard embeds this editor under its own step heading, so it hides the page header. */
  readonly hideHeader = input(false);

  private api = inject(AdminApiService);
  private translate = inject(TranslateService);
  private studyConfigStore = inject(StudyConfigStoreService);
  readonly scope = inject(ScopeService);
  private auth = inject(AuthService);
  private readonly lang = signal(this.translate.currentLang || 'sr');
  private readonly isSuperAdmin = computed(() => this.auth.researcher()?.isSuperAdmin === true);

  readonly steps = signal<StepVm[]>([]);
  readonly questionnaires = signal<QuestionnaireSummary[]>([]);
  /** The research's participant groups, for the Code Review per-group review mode. */
  readonly groups = signal<ResearchGroupData[]>([]);
  /** The research's PR tasks, for the Code Review sequences. */
  readonly prConfigs = signal<PrConfig[]>([]);
  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly notProtocol = signal(false);
  readonly saving = signal(false);
  readonly saved = signal(false);
  /** Translation key of the validation / server error currently shown (null = none). */
  readonly errorKey = signal<string | null>(null);
  readonly errorDetail = signal<string>('');
  readonly orderHint = signal(false);
  /** Validation problem that stops the latest edit from being saved yet (translation key), null = nothing waiting. */
  readonly incompleteKey = signal<string | null>(null);

  /** Type chosen in the "add step" picker. */
  readonly newType = signal<ProtocolStepType | null>(null);

  private nextKey = 1;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while there are edits the server has not accepted yet. */
  private dirty = false;

  /** Steps [0, frozenCount) have participant progress at or after them: their order is fixed. */
  readonly frozenCount = computed(() => {
    const list = this.steps();
    let last = -1;
    list.forEach((s, i) => { if (s.participantsStarted > 0) last = i; });
    return last + 1;
  });

  readonly availableTypes = computed(() => {
    const used = new Set(this.steps().map((s) => s.stepType));
    return ALL_TYPES.filter((t) => !SINGLETON_TYPES.includes(t) || !used.has(t));
  });

  readonly typeOptions = computed<SelectOption[]>(() => {
    this.lang();
    return this.availableTypes().map((t) => ({ value: t, label: this.translate.instant('PROTOCOL.TYPE_' + t) }));
  });

  /** Kinds this researcher may newly pick: a restricted kind is only offered to a superadmin (or kept if the step already has it). */
  taskKindOptions(step: StepVm): SelectOption[] {
    this.lang();
    return TASK_KINDS
      .filter((k) => !SUPERADMIN_TASK_KINDS.includes(k) || this.isSuperAdmin() || step.config.taskKind === k)
      .map((k) => ({ value: k, label: this.translate.instant('PROTOCOL.TASK_KIND.' + k) }));
  }

  readonly reviewModeOptions = computed<SelectOption[]>(() => {
    this.lang();
    return REVIEW_MODES.map((m) => ({ value: m, label: this.translate.instant('PROTOCOL.REVIEW_MODE.' + m) }));
  });

  /** Per-group review mode choices: "same as the default" plus every mode. */
  readonly groupModeOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [{ value: '', label: this.translate.instant('PROTOCOL.REVIEW_MODE_DEFAULT') }, ...this.reviewModeOptions()];
  });

  groupMode(step: StepVm, groupId: number | undefined): string {
    return step.config.modeByGroup?.find((m) => m.groupId === groupId)?.mode ?? '';
  }

  // ---- Code Review, laboratory design: one two-session sequence per group ------------------------------------------------

  /** The research's PR tasks (the introduction is a video + PDF step now, so the practice PR is never offered here). */
  readonly prOptions = computed<SelectOption[]>(() =>
    this.prConfigs().filter((p) => !p.isIntro).map((p) => ({ value: p.id, label: p.label || `${p.owner}/${p.repo}#${p.prNumber}` })));
  /**
   * The two conditions the study compares (the same two in every sequence). The usual pair is documentation (REPORT) against the
   * "AI mode" (HYBRID: documentation in sections + AI chat); the classic AI mode (chat only) is still offered but not used for now.
   */
  readonly labPairs: ReviewMode[][] = [['REPORT', 'HYBRID'], ['AI', 'HYBRID'], ['AI', 'REPORT']];
  private pairKey(p: ReviewMode[]): string { return p.join('+'); }

  readonly comparisonOptions = computed<SelectOption[]>(() => {
    this.lang();
    const short = (m: ReviewMode) => this.translate.instant('PROTOCOL.REVIEW_MODE_SHORT.' + m);
    return this.labPairs.map((p) => ({ value: this.pairKey(p), label: p.map(short).join(' / ') }));
  });

  /** The pair of conditions of this step: the one its sequences already use, otherwise the default (REPORT + HYBRID). */
  labPair(step: StepVm): ReviewMode[] {
    const used = new Set<ReviewMode>();
    for (const s of step.config.sequenceByGroup ?? []) for (const x of s.sessions) used.add(x.mode);
    return this.labPairs.find((p) => used.size > 0 && [...used].every((m) => p.includes(m))) ?? this.labPairs[0];
  }

  labComparison(step: StepVm): string {
    return this.pairKey(this.labPair(step));
  }

  /** Options of a group's "first condition" dropdown: the two conditions of the pair. */
  sequenceModeOptionsFor(step: StepVm): SelectOption[] {
    this.lang();
    return this.labPair(step).map((m) => ({ value: m, label: this.translate.instant('PROTOCOL.REVIEW_MODE.' + m) }));
  }

  private otherMode(step: StepVm, mode: ReviewMode): ReviewMode {
    const pair = this.labPair(step);
    return pair[0] === mode ? pair[1] : pair[0];
  }

  /** Changes the study's pair of conditions in every sequence at once (each session keeps its place: first stays first). */
  setComparison(index: number, value: string | number): void {
    const step = this.steps()[index];
    const old = this.labPair(step);
    const next = this.labPairs.find((p) => this.pairKey(p) === value) ?? this.labPairs[0];
    const sequenceByGroup = (step.config.sequenceByGroup ?? []).map((s) => ({
      ...s, sessions: s.sessions.map((x) => ({ ...x, mode: next[Math.max(0, old.indexOf(x.mode))] })),
    }));
    this.setReviewConfig(index, { sequenceByGroup });
  }
  // ---- Code Review, review queue: an ordered list of PRs, each with its own mode, reviewed one at a time by one person ----------

  /** Modes offered for a queue PR: Report, the AI mode (documentation + AI chat, code HYBRID) and the classic AI mode (chat only, not used for now). */
  readonly queueModeOptions = computed<SelectOption[]>(() => {
    this.lang();
    return (['REPORT', 'HYBRID', 'AI'] as ReviewMode[]).map((m) => ({ value: m, label: this.translate.instant('PROTOCOL.REVIEW_MODE.' + m) }));
  });

  isQueue(step: StepVm): boolean {
    return Array.isArray(step.config.reviewQueue);
  }

  queueOf(step: StepVm): ReviewQueueItem[] {
    return step.config.reviewQueue ?? [];
  }

  /** Switching the queue on or off starts the review settings from scratch (it cannot be combined with the laboratory design). */
  setQueueMode(index: number, on: boolean): void {
    const arr = [...this.steps()];
    arr[index] = {
      ...arr[index],
      config: on
        ? { taskKind: 'CODE_REVIEW', reviewQueue: [], defaultMode: 'REPORT', modeByGroup: [], includeIntro: false }
        : { taskKind: 'CODE_REVIEW', defaultMode: 'AI', modeByGroup: [], includeIntro: false },
    };
    this.steps.set(arr);
    this.markDirty();
  }

  private setQueue(index: number, queue: ReviewQueueItem[]): void {
    this.setReviewConfig(index, { reviewQueue: queue, defaultMode: queue[0]?.mode ?? 'REPORT' });
  }

  /** Adds every PR task of the research that is not in the queue yet, in the order of the PR number, with the mode pattern applied afterwards. */
  addAllQueuePrs(index: number): void {
    const step = this.steps()[index];
    const have = new Set(this.queueOf(step).map((q) => q.prConfigId));
    const add = this.prConfigs().filter((p) => !p.isIntro && !have.has(p.id)).sort((a, b) => a.prNumber - b.prNumber)
      .map((p) => ({ prConfigId: p.id, mode: 'REPORT' as ReviewMode }));
    this.setQueue(index, [...this.queueOf(step), ...add].slice(0, 10));
    this.alternateQueueModes(index);
  }

  addQueueItem(index: number): void {
    const step = this.steps()[index];
    const have = new Set(this.queueOf(step).map((q) => q.prConfigId));
    const next = this.prConfigs().filter((p) => !p.isIntro && !have.has(p.id)).sort((a, b) => a.prNumber - b.prNumber)[0];
    if (!next || this.queueOf(step).length >= 10) return;
    this.setQueue(index, [...this.queueOf(step), { prConfigId: next.id, mode: 'REPORT' }]);
  }

  removeQueueItem(index: number, k: number): void {
    this.setQueue(index, this.queueOf(this.steps()[index]).filter((_, i) => i !== k));
  }

  moveQueueItem(index: number, k: number, dir: -1 | 1): void {
    const q = [...this.queueOf(this.steps()[index])];
    const to = k + dir;
    if (to < 0 || to >= q.length) return;
    [q[k], q[to]] = [q[to], q[k]];
    this.setQueue(index, q);
  }

  setQueuePr(index: number, k: number, value: string | number): void {
    this.setQueue(index, this.queueOf(this.steps()[index]).map((q, i) => (i === k ? { ...q, prConfigId: +value } : q)));
  }

  setQueueItemMode(index: number, k: number, value: string | number): void {
    this.setQueue(index, this.queueOf(this.steps()[index]).map((q, i) => (i === k ? { ...q, mode: value as ReviewMode } : q)));
  }

  /**
   * Gives the modes in the pattern Report, AI mode, AI mode, Report, Report, AI mode, ... (ABBA): the same number of each, and in every pair of
   * neighbouring PRs (the A/B variants of one topic) one of each, so the mode does not follow the variant of a topic.
   */
  alternateQueueModes(index: number): void {
    const pattern: ReviewMode[] = ['REPORT', 'HYBRID', 'HYBRID', 'REPORT'];
    this.setQueue(index, this.queueOf(this.steps()[index]).map((q, i) => ({ ...q, mode: pattern[i % 4] })));
  }

  /** PR A and PR B used by the "fill the Latin square" helper. */
  readonly latinPrA = signal<number | null>(null);
  readonly latinPrB = signal<number | null>(null);

  /** Numbers for the pool design: every participant draws two different PRs, the two modes in a random order. */
  poolInfo(step: StepVm): { prs: string; count: number; combos: number } {
    const ids = step.config.sequencePool?.prConfigIds ?? [];
    const label = new Map(this.prOptions().map((o) => [Number(o.value), o.label]));
    return { prs: ids.map((id) => label.get(id) ?? '#' + id).join(', '), count: ids.length, combos: ids.length * (ids.length - 1) * 2 };
  }

  isLab(step: StepVm): boolean {
    return step.config.labMode === true;
  }

  private sequenceOf(step: StepVm, groupId: number | undefined): ReviewSequence | undefined {
    return step.config.sequenceByGroup?.find((s) => s.groupId === groupId);
  }

  /** What the group does first: its mode, the PR of the first and of the second session (null while not chosen). */
  seq(step: StepVm, groupId: number | undefined): { mode: ReviewMode | ''; pr1: number | null; pr2: number | null; mode2: ReviewMode | '' } {
    const s = this.sequenceOf(step, groupId);
    const mode = s?.sessions[0]?.mode ?? '';
    return {
      mode, mode2: mode ? this.otherMode(step, mode as ReviewMode) : '',
      pr1: s?.sessions[0]?.prConfigId ?? null, pr2: s?.sessions[1]?.prConfigId ?? null,
    };
  }

  /** Sets one part of a group's sequence; the second session's mode is always the other condition. */
  setSeq(index: number, groupId: number | undefined, patch: { mode?: ReviewMode; pr1?: number | null; pr2?: number | null }): void {
    if (groupId == null) return;
    const step = this.steps()[index];
    const cur = this.seq(step, groupId);
    const mode = (patch.mode ?? (cur.mode || this.labPair(step)[0])) as ReviewMode;
    const pr1 = patch.pr1 !== undefined ? patch.pr1 : cur.pr1;
    const pr2 = patch.pr2 !== undefined ? patch.pr2 : cur.pr2;
    const next: ReviewSequence = {
      groupId,
      sessions: [{ mode, prConfigId: pr1 ?? 0 }, { mode: this.otherMode(step, mode), prConfigId: pr2 ?? 0 }],
    };
    const rest = (step.config.sequenceByGroup ?? []).filter((s) => s.groupId !== groupId);
    this.setReviewConfig(index, { sequenceByGroup: [...rest, next].sort((a, b) => a.groupId - b.groupId) });
  }

  /**
   * Fills every group with a Latin-square sequence from PR A and PR B: the two conditions and the two PRs are crossed, so with four
   * groups each condition comes first once with each PR first (X/A then Y/B, Y/A then X/B, X/B then Y/A, Y/B then X/A).
   */
  fillLatinSquare(index: number): void {
    const a = this.latinPrA();
    const b = this.latinPrB();
    if (a == null || b == null || a === b) return;
    const [x, y] = this.labPair(this.steps()[index]);
    const pattern: { mode: ReviewMode; other: ReviewMode; first: number; second: number }[] = [
      { mode: x, other: y, first: a, second: b },
      { mode: y, other: x, first: a, second: b },
      { mode: x, other: y, first: b, second: a },
      { mode: y, other: x, first: b, second: a },
    ];
    const sequenceByGroup: ReviewSequence[] = this.groups().filter((g) => g.id != null).map((g, i) => {
      const p = pattern[i % pattern.length];
      return {
        groupId: g.id!,
        sessions: [{ mode: p.mode, prConfigId: p.first }, { mode: p.other, prConfigId: p.second }],
      };
    });
    this.setReviewConfig(index, { sequenceByGroup });
  }

  /** Switching the laboratory design on or off starts that design's own settings from scratch. */
  setLabMode(index: number, on: boolean): void {
    const arr = [...this.steps()];
    arr[index] = {
      ...arr[index],
      config: on
        ? { taskKind: 'CODE_REVIEW', labMode: true, sequenceByGroup: [], minGapMinutes: 120, baseline: true, defaultMode: 'AI', modeByGroup: [], includeIntro: false }
        : { taskKind: 'CODE_REVIEW', defaultMode: 'AI', modeByGroup: [], includeIntro: false },
    };
    this.steps.set(arr);
    this.markDirty();
  }

  setMinGap(index: number, value: unknown): void {
    const n = value === null || value === '' ? null : Number(value);
    this.setReviewConfig(index, { minGapMinutes: n === null || !Number.isFinite(n) ? undefined : Math.trunc(n) });
  }

  setReviewConfig(index: number, patch: Partial<StepVm['config']>): void {
    const arr = [...this.steps()];
    arr[index] = { ...arr[index], config: { ...arr[index].config, ...patch } };
    this.steps.set(arr);
    this.markDirty();
  }

  setGroupMode(index: number, groupId: number | undefined, value: string | number): void {
    if (groupId == null) return;
    const rest = (this.steps()[index].config.modeByGroup ?? []).filter((m) => m.groupId !== groupId);
    this.setReviewConfig(index, { modeByGroup: value === '' ? rest : [...rest, { groupId, mode: String(value) as ReviewMode }] });
  }

  /** Per-group questionnaire choices: "same as the default" plus every questionnaire of the research. */
  readonly groupQuestionnaireOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [{ value: '', label: this.translate.instant('PROTOCOL.QUESTIONNAIRE_DEFAULT') }, ...this.questionnaireOptions()];
  });

  /** "A different questionnaire per group" is on (also for a choice saved before the switch existed). */
  byGroupMode(step: StepVm): boolean {
    if (this.isInterviewStep(step)) return false;
    return step.config.byGroup === true || (step.config.questionnaireByGroup?.length ?? 0) > 0;
  }

  /** The questionnaire a group gets: its own choice, else the step's questionnaire. */
  groupQuestionnaire(step: StepVm, groupId: number | undefined): number | null {
    return step.config.questionnaireByGroup?.find((m) => m.groupId === groupId)?.questionnaireId ?? step.questionnaireId;
  }

  /** Switching on starts every group on the questionnaire already chosen; switching off goes back to the single questionnaire. */
  setByGroup(index: number, on: boolean): void {
    const step = this.steps()[index];
    if (!on) {
      this.setReviewConfig(index, { byGroup: undefined, questionnaireByGroup: undefined });
      return;
    }
    const current = step.questionnaireId;
    if (current == null) return;
    this.setReviewConfig(index, { byGroup: true, questionnaireByGroup: this.groups().map((g) => ({ groupId: g.id!, questionnaireId: current })) });
  }

  setGroupQuestionnaire(index: number, groupId: number | undefined, value: string | number): void {
    if (groupId == null) return;
    const step = this.steps()[index];
    const next = this.groups().map((g) => ({
      groupId: g.id!,
      questionnaireId: g.id === groupId ? Number(value) : (this.groupQuestionnaire(step, g.id) ?? Number(value)),
    }));
    // The step's own questionnaire follows the first group's, so it never names a questionnaire nobody gets.
    this.patch(index, { questionnaireId: next[0]?.questionnaireId ?? step.questionnaireId, config: { ...step.config, byGroup: true, questionnaireByGroup: next } });
  }

  onTaskKindChange(index: number, value: string | number): void {
    const kind = String(value) as ProtocolTaskKind;
    const arr = [...this.steps()];
    // A kind switch starts that kind's own settings from scratch (Code Review needs a default mode and an intro choice).
    arr[index] = {
      ...arr[index],
      // Code Review starts in the laboratory design (two sessions per group, opened by the researcher in the lab).
      config: kind === 'CODE_REVIEW'
        ? { taskKind: kind, labMode: true, sequenceByGroup: [], minGapMinutes: 120, baseline: true, defaultMode: 'AI', modeByGroup: [], includeIntro: false }
        : { taskKind: kind },
    };
    this.steps.set(arr);
    this.markDirty();
  }

  /** Where the researcher configures the chosen task (in this dashboard), or null. */
  taskSetupLink(step: StepVm): string | null {
    const kind = step.config.taskKind;
    if (kind === 'GENERIC_TASK' || kind === 'GOOGLE_FORM') return '/task-config';
    if (kind === 'SHEETS') return '/sheets';
    if (kind === 'CODING') return '/code';
    if (kind === 'CODE_REVIEW') return '/task-config';
    return null;
  }

  readonly deliveryOptions = computed<SelectOption[]>(() => {
    this.lang();
    return (['AUTO', 'AFTER_DELAY', 'MANUAL'] as ProtocolDelivery[]).map((d) => ({
      value: d,
      label: this.translate.instant('PROTOCOL.DELIVERY_' + d),
    }));
  });

  readonly questionnaireOptions = computed<SelectOption[]>(() => {
    this.lang();
    const sr = (this.translate.currentLang || 'sr') === 'sr';
    const interview = this.translate.instant('QUESTIONNAIRES.KIND_INTERVIEW');
    return this.questionnaires().map((q) => ({ value: q.id, label: (sr ? q.titleSr : q.titleEn) + (q.kind === 'INTERVIEW' ? ` (${interview})` : '') }));
  });

  /** The questionnaire of this step is an interview: the researcher fills it in, nothing is e-mailed or linked. */
  isInterviewStep(step: StepVm): boolean {
    return step.stepType === 'QUESTIONNAIRE' && this.questionnaires().find((q) => q.id === step.questionnaireId)?.kind === 'INTERVIEW';
  }

  /** A laboratory Code Review step comes before this step, so "after session N" can be chosen. */
  hasLabBefore(index: number): boolean {
    return this.steps().slice(0, index).some((x) => x.stepType === 'EXPERIMENT' && x.config.labMode === true);
  }

  /** When an interview takes place: in the protocol's order, or before, between or after the two lab sessions. */
  readonly interviewWhenOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('PROTOCOL.INTERVIEW_WHEN_ORDER') },
      { value: 0, label: this.translate.instant('PROTOCOL.INTERVIEW_WHEN_BEFORE_1') },
      { value: 1, label: this.translate.instant('PROTOCOL.INTERVIEW_WHEN_AFTER_1') },
      { value: 2, label: this.translate.instant('PROTOCOL.INTERVIEW_WHEN_AFTER_2') },
    ];
  });

  setInterviewWhen(index: number, value: string | number): void {
    const arr = [...this.steps()];
    const { afterReviewSession: _drop, ...rest } = arr[index].config;
    arr[index] = { ...arr[index], config: value === '' ? rest : { ...rest, afterReviewSession: Number(value) } };
    this.steps.set(arr);
    this.markDirty();
  }

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) this.load(id);
    });
  }

  private toVm(s: ProtocolStep): StepVm {
    return {
      id: s.id,
      stepType: s.stepType,
      titleSr: s.titleSr,
      titleEn: s.titleEn,
      questionnaireId: s.questionnaireId,
      config: { ...s.config },
      delivery: s.delivery,
      delayDays: s.delayDays,
      emailMessageSr: s.emailMessageSr,
      emailMessageEn: s.emailMessageEn,
      participantsStarted: s.participantsStarted,
      pdf: s.pdf ?? null,
      localKey: this.nextKey++,
    };
  }

  private async load(researchId: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    this.notProtocol.set(false);
    this.cancelPendingSave();
    this.saved.set(false);
    this.errorKey.set(null);
    this.incompleteKey.set(null);
    try {
      const [protocol, qs, design, prs] = await Promise.all([
        this.api.getProtocol(researchId),
        this.api.getQuestionnaires(researchId),
        this.api.getResearchDesign(researchId).catch(() => null),
        this.api.getPrConfigs(researchId).catch(() => [] as PrConfig[]),
      ]);
      this.steps.set(protocol.steps.map((s) => this.toVm(s)));
      this.questionnaires.set(qs.questionnaires);
      this.groups.set(design?.groups ?? []);
      this.prConfigs.set(prs);
    } catch (err: any) {
      if (err?.error?.error === 'NOT_PROTOCOL') this.notProtocol.set(true);
      else this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  isLocked(step: StepVm): boolean {
    return step.participantsStarted > 0;
  }

  drop(event: CdkDragDrop<StepVm[]>): void {
    const from = event.previousIndex;
    const to = event.currentIndex;
    if (from === to) return;
    // Frozen head: a started step can't move, and nothing may be dropped in front of/into it.
    if (from < this.frozenCount() || to < this.frozenCount()) {
      this.orderHint.set(true);
      return;
    }
    this.orderHint.set(false);
    const arr = [...this.steps()];
    const [moved] = arr.splice(from, 1);
    arr.splice(to, 0, moved);
    this.steps.set(arr);
    this.markDirty();
  }

  addStep(): void {
    const type = this.newType();
    if (!type) return;
    const isManual = type === 'MANUAL';
    const step: StepVm = {
      stepType: type,
      titleSr: DEFAULT_TITLE_SR[type],
      titleEn: DEFAULT_TITLE_EN[type],
      questionnaireId: null,
      config: type === 'EXTERNAL_LINK' ? { url: '' } : (type === 'MESSAGE' || type === 'MANUAL' ? { bodySr: '', bodyEn: '' } : (type === 'EXPERIMENT' ? { taskKind: 'GENERIC_TASK' } : (type === 'MATERIAL' ? { videoUrl: '', requireVideoEnd: true, introSr: '', introEn: '' } : type === 'SLOT_BOOKING' ? { distribution: 'PERSONAL', allowCancel: true, cancelDeadlineHours: 24 } : {}))),
      delivery: isManual ? 'MANUAL' : 'AUTO',
      delayDays: null,
      emailMessageSr: null,
      emailMessageEn: null,
      participantsStarted: 0,
      localKey: this.nextKey++,
    };
    this.steps.set([...this.steps(), step]);
    this.newType.set(null);
    this.markDirty();
  }

  removeStep(index: number): void {
    if (this.isLocked(this.steps()[index])) return;
    this.steps.set(this.steps().filter((_, i) => i !== index));
    this.markDirty();
  }

  patch(index: number, changes: Partial<StepVm>): void {
    const arr = [...this.steps()];
    arr[index] = { ...arr[index], ...changes };
    this.steps.set(arr);
    this.markDirty();
  }

  /** A questionnaire placed right after the Sheets task and delivered automatically can open on the hand-in page. */
  followsSheets(index: number): boolean {
    const arr = this.steps();
    const prev = arr[index - 1];
    return !!prev && prev.stepType === 'EXPERIMENT' && (prev.config.taskKind === 'SHEETS' || prev.config.taskKind === 'CODING' || (prev.config.taskKind === 'CODE_REVIEW' && prev.config.labMode !== true)) && arr[index]?.delivery === 'AUTO';
  }

  /** A questionnaire straight after the laboratory review sessions can be opened by the researcher while the participant is present. */
  followsLabReview(index: number): boolean {
    const prev = this.steps()[index - 1];
    return !!prev && prev.stepType === 'EXPERIMENT' && prev.config.taskKind === 'CODE_REVIEW' && prev.config.labMode === true;
  }

  setOnSite(index: number, checked: boolean): void {
    const arr = [...this.steps()];
    const { openImmediately: _drop, ...rest } = arr[index].config;
    arr[index] = { ...arr[index], delivery: checked ? 'MANUAL' : 'AUTO', config: { ...rest, onSite: checked } };
    this.steps.set(arr);
    this.markDirty();
  }

  setOpenImmediately(index: number, checked: boolean): void {
    const arr = [...this.steps()];
    arr[index] = { ...arr[index], config: { ...arr[index].config, openImmediately: checked } };
    this.steps.set(arr);
    this.markDirty();
  }

  patchConfig(index: number, key: 'url' | 'bodySr' | 'bodyEn' | 'videoUrl' | 'introSr' | 'introEn', value: string): void {
    const arr = [...this.steps()];
    arr[index] = { ...arr[index], config: { ...arr[index].config, [key]: value } };
    this.steps.set(arr);
    this.markDirty();
  }

  onDeliveryChange(index: number, value: string | number): void {
    const delivery = String(value) as ProtocolDelivery;
    this.patch(index, { delivery, delayDays: delivery === 'AFTER_DELAY' ? (this.steps()[index].delayDays ?? 1) : null });
  }

  onQuestionnaireChange(index: number, value: string | number): void {
    const id = Number(value);
    const q = this.questionnaires().find((x) => x.id === id);
    const step = this.steps()[index];
    // An interview is carried out by the researcher: always delivered by hand, never on site / right away / per group.
    const interview = q?.kind === 'INTERVIEW';
    const { openImmediately: _o, onSite: _s, byGroup: _b, questionnaireByGroup: _g, ...kept } = step.config;
    this.patch(index, {
      ...(interview ? { delivery: 'MANUAL' as ProtocolDelivery, delayDays: null, config: kept } : {}),
      questionnaireId: id,
      // Pre-fill the internal step name from the questionnaire while the researcher hasn't typed one.
      titleSr: q && (!step.titleSr || step.titleSr === DEFAULT_TITLE_SR.QUESTIONNAIRE) ? q.titleSr : step.titleSr,
      titleEn: q && (!step.titleEn || step.titleEn === DEFAULT_TITLE_EN.QUESTIONNAIRE) ? q.titleEn : step.titleEn,
    });
  }

  hasEmail(step: StepVm): boolean {
    // A manual step sends nothing, and neither does a booking step with one shared link (the researcher hands it out).
    return step.stepType !== 'MANUAL' && !this.isInterviewStep(step) && !this.isSharedBooking(step);
  }

  /** A booking step whose participants all use one shared link: no e-mail and no delivery time to choose. */
  isSharedBooking(step: StepVm): boolean {
    return step.stepType === 'SLOT_BOOKING' && step.config.distribution === 'SHARED';
  }

  readonly bookingDistributionOptions = computed<SelectOption[]>(() => {
    this.lang();
    return (['PERSONAL', 'SHARED'] as const).map((v) => ({ value: v, label: this.translate.instant('PROTOCOL.BOOKING_DIST_' + v) }));
  });

  setBookingDeadline(index: number, value: unknown): void {
    const n = value === null || value === '' ? null : Number(value);
    this.setReviewConfig(index, { cancelDeadlineHours: n === null || !Number.isFinite(n) ? undefined : Math.trunc(n) });
  }

  // ---- Material step: the PDF ----------------------------------------------------------------------------------------------------
  readonly pdfBusyKey = signal<number | null>(null);
  readonly pdfErrorKey = signal<string | null>(null);

  /** The step has to be saved (it needs an id) before a PDF can be attached to it. */
  async onMaterialPdfSelected(index: number, event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    const step = this.steps()[index];
    const researchId = this.scope.selectedResearchId();
    if (!file || step.id == null || researchId == null) return;
    this.pdfBusyKey.set(step.localKey);
    this.pdfErrorKey.set(null);
    const r = await this.api.uploadProtocolStepPdf(researchId, step.id, file);
    this.pdfBusyKey.set(null);
    if (r.ok) this.patchLocal(step.localKey, { pdf: { filename: r.filename, size: r.size } });
    else this.pdfErrorKey.set(r.error === 'NOT_A_PDF' ? 'PROTOCOL.ERR_PDF_NOT_PDF' : r.error === 'PROTOCOL_LOCKED' ? 'PROTOCOL.ERR_PDF_LOCKED' : 'PROTOCOL.ERR_PDF_UPLOAD');
  }

  async removeMaterialPdf(index: number): Promise<void> {
    const step = this.steps()[index];
    const researchId = this.scope.selectedResearchId();
    if (step.id == null || researchId == null) return;
    this.pdfBusyKey.set(step.localKey);
    this.pdfErrorKey.set(null);
    const r = await this.api.deleteProtocolStepPdf(researchId, step.id);
    this.pdfBusyKey.set(null);
    if (r.ok) this.patchLocal(step.localKey, { pdf: null });
    else this.pdfErrorKey.set(r.error === 'PROTOCOL_LOCKED' ? 'PROTOCOL.ERR_PDF_LOCKED' : 'PROTOCOL.ERR_PDF_UPLOAD');
  }

  async previewMaterialPdf(index: number): Promise<void> {
    const step = this.steps()[index];
    const researchId = this.scope.selectedResearchId();
    if (step.id == null || researchId == null) return;
    try {
      await this.api.openProtocolStepPdf(researchId, step.id);
    } catch {
      this.pdfErrorKey.set('PROTOCOL.ERR_PDF_UPLOAD');
    }
  }

  /** Changes a step on screen without marking the protocol dirty (the PDF is stored by its own call, not by the autosave). */
  private patchLocal(localKey: number, changes: Partial<StepVm>): void {
    this.steps.set(this.steps().map((s) => (s.localKey === localKey ? { ...s, ...changes } : s)));
  }

  /** Booking step: a minimum time after the participant's booking in the previous booking step (empty = no rule). */
  setBookingGap(index: number, value: unknown): void {
    const n = value === null || value === '' ? null : Number(value);
    this.setReviewConfig(index, { minGapMinutes: n === null || !Number.isFinite(n) ? undefined : Math.trunc(n) });
  }

  usesBuiltInPage(step: StepVm): string | null {
    if (step.stepType === 'CONSENT') return '/consent-form';
    if (step.stepType === 'DEMOGRAPHIC') return '/demographic-questions';
    return null;
  }

  /** First problem found, as a translation key, or null. */
  private validate(): string | null {
    for (const s of this.steps()) {
      if (!s.titleSr.trim() || !s.titleEn.trim()) return 'PROTOCOL.ERR_TITLE';
      if (s.stepType === 'QUESTIONNAIRE' && !s.questionnaireId) return 'PROTOCOL.ERR_QUESTIONNAIRE';
      if (s.stepType === 'EXTERNAL_LINK' && !/^https?:\/\/\S+$/i.test((s.config.url ?? '').trim())) return 'PROTOCOL.ERR_URL';
      if (s.stepType === 'MESSAGE' && (!(s.config.bodySr ?? '').trim() || !(s.config.bodyEn ?? '').trim())) return 'PROTOCOL.ERR_MESSAGE';
      if (s.stepType === 'MATERIAL' && (s.config.videoUrl ?? '').trim() && !isSupportedVideoUrl(s.config.videoUrl!)) return 'PROTOCOL.ERR_VIDEO_URL';
      if (s.stepType === 'SLOT_BOOKING' && s.config.distribution !== 'PERSONAL' && s.config.distribution !== 'SHARED') return 'PROTOCOL.ERR_BOOKING_DISTRIBUTION';
      if (s.stepType === 'SLOT_BOOKING' && s.config.minGapMinutes !== undefined && !(Number.isInteger(s.config.minGapMinutes) && s.config.minGapMinutes >= 0 && s.config.minGapMinutes <= 10080)) return 'PROTOCOL.ERR_MIN_GAP';
      if (s.stepType === 'SLOT_BOOKING' && s.config.allowCancel !== false
          && !(Number.isInteger(s.config.cancelDeadlineHours) && s.config.cancelDeadlineHours! >= 0 && s.config.cancelDeadlineHours! <= 720)) return 'PROTOCOL.ERR_BOOKING_DEADLINE';
      if (s.stepType === 'EXPERIMENT' && !(s.config.taskKind && TASK_KINDS.includes(s.config.taskKind))) return 'PROTOCOL.ERR_TASK_KIND';
      if (s.stepType === 'EXPERIMENT' && s.config.taskKind === 'OTHER' && (!(s.emailMessageSr ?? '').trim() || !(s.emailMessageEn ?? '').trim())) return 'PROTOCOL.ERR_OTHER_DESCRIPTION';
      if (s.stepType === 'EXPERIMENT' && s.config.taskKind === 'CODE_REVIEW' && Array.isArray(s.config.reviewQueue)) {
        const queue = s.config.reviewQueue;
        if (!queue.length) return 'PROTOCOL.ERR_QUEUE_EMPTY';
        if (queue.some((q) => !q.prConfigId || !q.mode) || new Set(queue.map((q) => q.prConfigId)).size !== queue.length) return 'PROTOCOL.ERR_QUEUE';
      } else if (s.stepType === 'EXPERIMENT' && s.config.taskKind === 'CODE_REVIEW' && s.config.labMode === true) {
        // Every group needs a sequence with two different PRs; the gap is a whole number of minutes.
        const needed = s.config.sequencePool ? [] : this.groups().filter((g) => g.id != null);
        if (!needed.length && !s.config.sequencePool) return 'PROTOCOL.ERR_SEQUENCE_NO_GROUPS';
        for (const g of needed) {
          const q = this.seq(s, g.id);
          if (!q.mode || !q.pr1 || !q.pr2 || q.pr1 === q.pr2) return 'PROTOCOL.ERR_SEQUENCE';
        }
        const gap = s.config.minGapMinutes;
        if (!(Number.isInteger(gap) && gap! >= 0 && gap! <= 10080)) return 'PROTOCOL.ERR_MIN_GAP';
      } else if (s.stepType === 'EXPERIMENT' && s.config.taskKind === 'CODE_REVIEW' && !(s.config.defaultMode && REVIEW_MODES.includes(s.config.defaultMode))) return 'PROTOCOL.ERR_REVIEW_MODE';
      if (s.delivery === 'AFTER_DELAY' && !(Number.isInteger(s.delayDays) && s.delayDays! >= 0 && s.delayDays! <= 365)) return 'PROTOCOL.ERR_DELAY';
    }
    return null;
  }

  // ---- Autosave ----------------------------------------------------------------------------------------------------
  // There is no save button: every edit is sent after a short pause. An edit that is not valid yet (a link step
  // without an address, an empty message ...) just waits and the editor says what is missing; the next edit retries.

  private markDirty(): void {
    this.saved.set(false);
    this.dirty = true;
    this.errorKey.set(null);
    this.scheduleSave(AUTOSAVE_DELAY_MS);
  }

  private scheduleSave(delay: number): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; void this.autosave(); }, delay);
  }

  private cancelPendingSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.dirty = false;
  }

  /** Saves right away if something is waiting; the study wizard calls this before it reads the protocol back. */
  async flush(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    while (this.saving()) await new Promise((r) => setTimeout(r, 50));
    await this.autosave();
  }

  /** Closing or reloading the tab inside the pause (or while a save runs) would lose the edit, so the browser asks first. */
  @HostListener('window:beforeunload', ['$event'])
  onBeforeUnload(event: BeforeUnloadEvent): void {
    if (this.dirty || this.saving()) {
      event.preventDefault();
      event.returnValue = '';
    }
  }

  ngOnDestroy(): void {
    // Leaving the page inside the pause must not lose the last edit.
    if (this.dirty && !this.saving()) {
      if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
      void this.autosave();
    } else if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
  }

  /** What an interview step sends: only its timing relative to the lab sessions (and only while a lab step is before it). */
  private interviewConfig(s: StepVm, idx: number): StepVm['config'] {
    const after = s.config.afterReviewSession;
    return after != null && this.hasLabBefore(idx) ? { afterReviewSession: after } : {};
  }

  private async autosave(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || !this.dirty || this.saving()) return;
    const problem = this.validate();
    this.incompleteKey.set(problem);
    if (problem) return; // stays dirty: the next edit tries again

    this.dirty = false;
    this.saving.set(true);
    this.errorKey.set(null);

    const snapshot = this.steps();
    const payload: ProtocolStepInput[] = snapshot.map((s, idx) => ({
      id: s.id,
      stepType: s.stepType,
      titleSr: s.titleSr.trim(),
      titleEn: s.titleEn.trim(),
      questionnaireId: s.stepType === 'QUESTIONNAIRE' ? s.questionnaireId : null,
      // The "open immediately" switch only counts while the step still follows the Sheets task (moving it away drops the switch).
      config: this.isInterviewStep(s) ? this.interviewConfig(s, idx)
        : s.stepType === 'QUESTIONNAIRE' && s.config.onSite && !this.followsLabReview(idx) ? { ...s.config, onSite: false }
        : s.stepType === 'QUESTIONNAIRE' && s.config.openImmediately && !this.followsSheets(idx) ? { ...s.config, openImmediately: false } : s.config,
      delivery: s.delivery,
      delayDays: s.delivery === 'AFTER_DELAY' ? s.delayDays : null,
      emailMessageSr: s.emailMessageSr?.trim() || null,
      emailMessageEn: s.emailMessageEn?.trim() || null,
    }));
    const result = await this.api.updateProtocol(researchId, payload);

    if (result.ok) {
      await this.adoptSavedIds(researchId, snapshot);
      // The Results/Consent/Demographic nav entries follow the protocol's steps.
      await this.studyConfigStore.refresh(researchId);
      this.saving.set(false);
      if (this.dirty) this.scheduleSave(0);
      else this.saved.set(true);
      return;
    }

    this.saving.set(false);
    this.dirty = true; // not accepted: keep it for the next attempt
    this.errorDetail.set('');
    if (result.error === 'PROTOCOL_LOCKED') {
      this.errorKey.set(result.reason === 'ORDER_FROZEN' ? 'PROTOCOL.ERR_ORDER_FROZEN' : 'PROTOCOL.ERR_STEP_HAS_PROGRESS');
    } else if (result.error === 'SUPERADMIN_ONLY_TASK_KIND') {
      this.errorKey.set('PROTOCOL.ERR_SUPERADMIN_ONLY');
    } else if (result.error === 'OPEN_IMMEDIATELY_INVALID') {
      this.errorKey.set('PROTOCOL.ERR_OPEN_IMMEDIATELY');
    } else if (result.error === 'DUPLICATE_STEP_TYPE') {
      this.errorKey.set('PROTOCOL.ERR_DUPLICATE');
      this.errorDetail.set(result.stepType ? this.translate.instant('PROTOCOL.TYPE_' + result.stepType) : '');
    } else {
      this.errorKey.set('PROTOCOL.ERR_SAVE');
    }
  }

  /**
   * After a save the server owns the ids of new steps. Copy them (and the participant counts) onto the steps on
   * screen WITHOUT replacing the rest — the researcher may already be typing the next change.
   */
  private async adoptSavedIds(researchId: number, saved: StepVm[]): Promise<void> {
    try {
      const protocol = await this.api.getProtocol(researchId);
      if (this.scope.selectedResearchId() !== researchId || protocol.steps.length !== saved.length) return;
      const byKey = new Map(saved.map((s, i) => [s.localKey, protocol.steps[i]]));
      this.steps.set(this.steps().map((s) => {
        const server = byKey.get(s.localKey);
        return server ? { ...s, id: server.id, participantsStarted: server.participantsStarted } : s;
      }));
    } catch {
      // The save itself worked; ids are picked up on the next load. A second save before that would duplicate
      // a new step, so reload the whole list instead of leaving id-less steps behind.
      await this.load(researchId);
    }
  }
}
