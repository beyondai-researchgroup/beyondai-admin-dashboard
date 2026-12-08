import { AfterViewInit, Component, DestroyRef, Directive, ElementRef, HostListener, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, InterviewDoc, InterviewItem, InterviewValue } from '../services/admin-api.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';

/** A textarea that grows with what is typed in it, so a long answer never needs an inner scrollbar. */
@Directive({ selector: 'textarea[autoGrow]', standalone: true })
export class AutoGrowDirective implements AfterViewInit {
  private el = inject<ElementRef<HTMLTextAreaElement>>(ElementRef);

  ngAfterViewInit(): void {
    setTimeout(() => this.fit(), 0);
  }

  @HostListener('input')
  fit(): void {
    const ta = this.el.nativeElement;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight + 2}px`;
  }
}

/**
 * The researcher's transcript of an interview with one participant: every question of the interview questionnaire with a text box under
 * it. The text is kept as a draft (on the server every few seconds, and in this browser at once, so a crash or a lost connection
 * does not lose a conversation) until "Finish interview", which completes the protocol step. Afterwards it can still be corrected.
 */
@Component({
  selector: 'app-interview-panel',
  standalone: true,
  imports: [FormsModule, TranslateModule, LoadingSpinnerComponent, AutoGrowDirective],
  templateUrl: './interview-panel.component.html',
  styleUrl: './interview-panel.component.scss',
})
export class InterviewPanelComponent {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);

  readonly researchId = input.required<number>();
  readonly participantId = input.required<string>();
  readonly stepId = input.required<number>();

  /** The server state changed (saved or finished), so the page should reload the timeline. */
  readonly changed = output<void>();
  readonly closed = output<void>();

  readonly doc = signal<InterviewDoc | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly answers = signal<Record<string, InterviewValue>>({});
  readonly saving = signal(false);
  readonly savedAt = signal<Date | null>(null);
  readonly errorKey = signal<string | null>(null);
  /** The text shown came partly from this browser's own unsent copy. */
  readonly restored = signal(false);
  /** Edits not yet sent to the server. */
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    effect(() => {
      // (Re)loads when another participant or step is opened in the same panel.
      this.researchId();
      this.participantId();
      this.stepId();
      untracked(() => void this.load());
    });
    inject(DestroyRef).onDestroy(() => {
      if (this.timer) clearTimeout(this.timer);
      // Leaving the page with unsent text: send it now (a draft), best effort.
      if (this.dirty && this.doc() && this.doc()!.isDraft !== false) void this.save(false);
    });
  }

  get finished(): boolean {
    return this.doc()?.isDraft === false;
  }

  private storageKey(): string {
    return `interview-draft:${this.researchId()}:${this.participantId()}:${this.stepId()}`;
  }

  private readLocal(): { answers: Record<string, InterviewValue>; at: number } | null {
    try {
      const raw = localStorage.getItem(this.storageKey());
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  private writeLocal(): void {
    try {
      localStorage.setItem(this.storageKey(), JSON.stringify({ answers: this.answers(), at: Date.now() }));
    } catch { /* storage unavailable: the server copy still works */ }
  }

  private clearLocal(): void {
    try { localStorage.removeItem(this.storageKey()); } catch { /* ignore */ }
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    this.errorKey.set(null);
    this.restored.set(false);
    this.dirty = false;
    try {
      const doc = await this.api.getInterview(this.researchId(), this.participantId(), this.stepId());
      this.doc.set(doc);
      let answers = { ...doc.answers };
      // A copy left in this browser that is newer than what the server has (a connection that dropped) wins, and is said so.
      const local = this.readLocal();
      const serverAt = doc.savedAt ? new Date(doc.savedAt).getTime() : 0;
      if (local && local.at > serverAt && JSON.stringify(local.answers) !== JSON.stringify(doc.answers)) {
        answers = { ...local.answers };
        this.restored.set(true);
        this.dirty = true;
      }
      this.answers.set(answers);
      this.savedAt.set(doc.savedAt ? new Date(doc.savedAt) : null);
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  prompt(item: { promptSr: string; promptEn: string }): string {
    return (this.translate.currentLang || 'sr') === 'en' ? item.promptEn : item.promptSr;
  }

  stepTitle(): string {
    const d = this.doc();
    if (!d) return '';
    return (this.translate.currentLang || 'sr') === 'en' ? d.titleEn : d.titleSr;
  }

  answerOf(itemKey: string): string {
    const v = this.answers()[itemKey];
    return typeof v === 'string' ? v : '';
  }

  scalePointsOf(item: InterviewItem): number[] {
    return Array.from({ length: item.scalePoints ?? 0 }, (_, i) => i + 1);
  }

  scaleLabel(item: InterviewItem, end: 'min' | 'max'): string {
    const en = (this.translate.currentLang || 'sr') === 'en';
    const l = item.scaleLabels;
    if (!l) return '';
    return (end === 'min' ? (en ? l.minEn : l.minSr) : (en ? l.maxEn : l.maxSr)) ?? '';
  }

  optionLabel(o: { labelSr: string; labelEn: string }): string {
    return (this.translate.currentLang || 'sr') === 'en' ? o.labelEn : o.labelSr;
  }

  chosen(itemKey: string): string | number | null {
    const v = this.answers()[itemKey];
    return v === undefined ? null : typeof v === 'object' ? v.value : v;
  }

  otherText(itemKey: string): string {
    const v = this.answers()[itemKey];
    return typeof v === 'object' ? v.otherText ?? '' : '';
  }

  /** A scale number or an option; clicking the chosen one again takes the answer back. */
  pick(itemKey: string, value: string | number): void {
    this.setAnswer(itemKey, this.chosen(itemKey) === value ? null : value);
  }

  typeOther(itemKey: string, optionKey: string, text: string): void {
    this.setAnswer(itemKey, { value: optionKey, otherText: text });
  }

  onType(itemKey: string, value: string): void {
    this.setAnswer(itemKey, value);
  }

  private setAnswer(itemKey: string, value: InterviewValue | null): void {
    this.answers.update((a) => {
      const next = { ...a };
      if (value === null) delete next[itemKey];
      else next[itemKey] = value;
      return next;
    });
    this.dirty = true;
    this.errorKey.set(null);
    this.writeLocal();
    // A finished interview is saved only on purpose; a draft is sent a few seconds after the last change.
    if (this.finished) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.save(false), 4000);
  }

  /** Sends the text to the server. `complete` finishes the interview (and the protocol step). */
  async save(complete: boolean): Promise<void> {
    if (this.saving()) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.saving.set(true);
    this.errorKey.set(null);
    const r = await this.api.saveInterview(this.researchId(), this.participantId(), this.stepId(), this.answers(), complete);
    this.saving.set(false);
    if (!r.ok) {
      this.errorKey.set(r.error === 'NOT_STARTED' ? 'PROTOCOL_PROGRESS.ERR_NOT_STARTED' : 'PROTOCOL_PROGRESS.INTERVIEW_ERR_SAVE');
      return;
    }
    this.dirty = false;
    this.restored.set(false);
    this.clearLocal();
    this.savedAt.set(new Date());
    const d = this.doc();
    if (d) this.doc.set({ ...d, exists: true, isDraft: complete ? false : d.isDraft ?? true, savedAt: new Date().toISOString() });
    this.changed.emit();
  }

  time(d: Date | null): string {
    return d ? d.toLocaleTimeString() : '';
  }
}
