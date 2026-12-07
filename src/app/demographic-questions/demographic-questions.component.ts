import { Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { CdkDragDrop, DragDropModule, moveItemInArray } from '@angular/cdk/drag-drop';
import { AdminApiService, DemographicQuestion as ServerQuestion, DemographicQuestionOption as ServerOption } from '../services/admin-api.service';
import { ScopeService } from '../services/scope.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { SelectComponent, SelectOption } from '../shared/select/select.component';

/** An option while it is being edited: the key identifies it across reordering (a new option has no id yet). */
interface DemographicQuestionOption extends ServerOption { key: string }

/** A condition while editing: shown only when option `optionKey` of the earlier question `questionKey` is picked. */
interface EditCondition { questionKey: string; optionKey: string }

/** A question while it is being edited (keys replace ids for the condition, which must survive dragging and adding). */
interface DemographicQuestion extends Omit<ServerQuestion, 'options' | 'showIf'> {
  key: string;
  options: DemographicQuestionOption[];
  condition: EditCondition | null;
}

/** Demographic Questionnaire (2026-10-01): lets a researcher define their own research's
 *  demographic question set — add/remove/reorder questions (drag-to-reorder via @angular/cdk,
 *  same pattern as the Consent Form page), each bilingual (SR/EN). A SINGLE_CHOICE question gets
 *  its own nested, independently reorderable options list, where one option can be flagged
 *  "Other, please specify" (reveals a free-text field for the participant). Saved as an upsert by
 *  id (not delete-then-reinsert): participants' stored answers reference question and option ids. */
@Component({
  selector: 'app-demographic-questions',
  standalone: true,
  imports: [FormsModule, TranslateModule, DragDropModule, LoadingSpinnerComponent, SelectComponent],
  templateUrl: './demographic-questions.component.html',
  styleUrl: './demographic-questions.component.scss',
})
export class DemographicQuestionsComponent {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);
  readonly scope = inject(ScopeService);

  readonly questions = signal<DemographicQuestion[]>([]);

  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly saving = signal(false);
  readonly saveError = signal(false);
  /** The server refuses to remove/retype a question or option that participants already answered. */
  readonly answeredConflict = signal(false);
  readonly saved = signal(false);
  /** A condition points at something that no longer fits (a later or removed question, a non-choice question, a missing option). */
  readonly conditionError = signal(false);
  private keyCounter = 0;
  private newKey(): string { return `n${++this.keyCounter}`; }
  private newOption(): DemographicQuestionOption { return { key: this.newKey(), labelSr: '', labelEn: '', isOtherSpecify: false }; }

  // ── preview: what a participant would see, built from the current unsaved edits ─────────────────
  readonly previewOpen = signal(false);
  readonly previewLang = signal<'sr' | 'en'>('sr');
  /** Picks made inside the preview only (question index -> option index); never sent anywhere. */
  readonly previewPicks = signal<Record<number, number>>({});

  openPreview(): void {
    this.previewLang.set((this.translate.currentLang || 'sr') === 'en' ? 'en' : 'sr');
    this.previewPicks.set({});
    this.previewOpen.set(true);
  }

  closePreview(): void {
    this.previewOpen.set(false);
  }

  pPrompt(q: DemographicQuestion): string {
    return (this.previewLang() === 'sr' ? q.promptSr : q.promptEn).trim();
  }

  pOption(o: DemographicQuestionOption): string {
    return (this.previewLang() === 'sr' ? o.labelSr : o.labelEn).trim();
  }

  pick(questionIndex: number, optionIndex: number): void {
    this.previewPicks.update((m) => ({ ...m, [questionIndex]: optionIndex }));
  }

  /** In the preview a conditional question appears only while its trigger option is picked, as for a participant. */
  previewVisible(index: number): boolean {
    const c = this.questions()[index]?.condition;
    if (!c) return true;
    const qi = this.questions().findIndex((x) => x.key === c.questionKey);
    if (qi < 0 || qi >= index || !this.previewVisible(qi)) return false;
    const oi = this.questions()[qi].options.findIndex((o) => o.key === c.optionKey);
    return oi >= 0 && this.previewPicks()[qi] === oi;
  }

  // ── conditions ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Earlier single-choice questions a question can depend on, plus "no condition". */
  conditionQuestionOptions(index: number): SelectOption[] {
    const out: SelectOption[] = [{ value: '', label: this.translate.instant('DEMOGRAPHIC_QUESTIONS.SHOW_IF_ALWAYS') }];
    this.questions().slice(0, index).forEach((q, i) => {
      if (q.type === 'SINGLE_CHOICE') out.push({ value: q.key, label: `${i + 1}. ${(q.promptSr || q.promptEn || '').trim().slice(0, 70) || '...'}` });
    });
    return out;
  }

  conditionOptionOptions(index: number): SelectOption[] {
    const c = this.questions()[index]?.condition;
    const trigger = c ? this.questions().find((q) => q.key === c.questionKey) : null;
    return (trigger?.options ?? []).map((o) => ({ value: o.key, label: (o.labelSr || o.labelEn || '').trim() || '...' }));
  }

  setConditionQuestion(index: number, key: string | number): void {
    const arr = [...this.questions()];
    arr[index] = { ...arr[index], condition: key === '' ? null : { questionKey: String(key), optionKey: '' } };
    this.questions.set(arr);
    this.conditionError.set(false);
  }

  setConditionOption(index: number, key: string | number): void {
    const arr = [...this.questions()];
    const c = arr[index].condition;
    if (!c) return;
    arr[index] = { ...arr[index], condition: { ...c, optionKey: String(key) } };
    this.questions.set(arr);
    this.conditionError.set(false);
  }

  /** True when the condition of a question is complete and still points at an option of an earlier single-choice question. */
  conditionValid(index: number): boolean {
    const c = this.questions()[index]?.condition;
    if (!c) return true;
    const qi = this.questions().findIndex((q) => q.key === c.questionKey);
    if (qi < 0 || qi >= index) return false;
    const trigger = this.questions()[qi];
    return trigger.type === 'SINGLE_CHOICE' && trigger.options.some((o) => o.key === c.optionKey);
  }

  /** The free-text field of an "other, please specify" option shows once that option is picked. */
  otherOpen(questionIndex: number, q: DemographicQuestion): boolean {
    const p = this.previewPicks()[questionIndex];
    return p != null && !!q.options[p]?.isOtherSpecify;
  }

  readonly questionTypeOptions: SelectOption[] = [
    { value: 'TEXT', label: this.translate.instant('DEMOGRAPHIC_QUESTIONS.TYPE_TEXT') },
    { value: 'SINGLE_CHOICE', label: this.translate.instant('DEMOGRAPHIC_QUESTIONS.TYPE_SINGLE_CHOICE') },
  ];

  constructor() {
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) this.load(id);
    });
  }

  private async load(researchId: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    this.saved.set(false);
    this.saveError.set(false);
    try {
      const cfg = await this.api.getDemographicQuestions(researchId);
      const questions: DemographicQuestion[] = cfg.questions.map((q) => ({
        ...q,
        key: `q${q.id}`,
        options: q.options.map((o) => ({ ...o, key: `o${o.id}` })),
        condition: q.showIf ? { questionKey: `q${q.showIf.questionId}`, optionKey: `o${q.showIf.optionId}` } : null,
      }));
      this.questions.set(questions);
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  drop(event: CdkDragDrop<DemographicQuestion[]>): void {
    const arr = [...this.questions()];
    moveItemInArray(arr, event.previousIndex, event.currentIndex);
    this.questions.set(arr);
  }

  dropOption(questionIndex: number, event: CdkDragDrop<DemographicQuestionOption[]>): void {
    const questions = [...this.questions()];
    const options = [...questions[questionIndex].options];
    moveItemInArray(options, event.previousIndex, event.currentIndex);
    questions[questionIndex] = { ...questions[questionIndex], options };
    this.questions.set(questions);
  }

  updateQuestion(index: number, field: 'promptSr' | 'promptEn', value: string): void {
    const arr = [...this.questions()];
    arr[index] = { ...arr[index], [field]: value };
    this.questions.set(arr);
  }

  onQuestionTypeChange(index: number, newType: string): void {
    const arr = [...this.questions()];
    const q = arr[index];
    if (newType === 'SINGLE_CHOICE' && q.type !== 'SINGLE_CHOICE') {
      arr[index] = { ...q, type: 'SINGLE_CHOICE', options: [this.newOption(), this.newOption()] };
    } else if (newType === 'TEXT' && q.type !== 'TEXT') {
      arr[index] = { ...q, type: 'TEXT', options: [] };
    }
    this.questions.set(arr);
  }

  addQuestion(): void {
    this.questions.set([
      ...this.questions(),
      { key: this.newKey(), type: 'SINGLE_CHOICE', promptSr: '', promptEn: '', condition: null, options: [this.newOption(), this.newOption()] },
    ]);
  }

  removeQuestion(index: number): void {
    this.questions.set(this.questions().filter((_, i) => i !== index));
  }

  addOption(questionIndex: number): void {
    const arr = [...this.questions()];
    arr[questionIndex] = { ...arr[questionIndex], options: [...arr[questionIndex].options, this.newOption()] };
    this.questions.set(arr);
  }

  removeOption(questionIndex: number, optionIndex: number): void {
    const arr = [...this.questions()];
    arr[questionIndex] = { ...arr[questionIndex], options: arr[questionIndex].options.filter((_, i) => i !== optionIndex) };
    this.questions.set(arr);
  }

  updateOption(questionIndex: number, optionIndex: number, field: 'labelSr' | 'labelEn' | 'isOtherSpecify', value: string | boolean): void {
    const arr = [...this.questions()];
    const options = [...arr[questionIndex].options];
    options[optionIndex] = { ...options[optionIndex], [field]: value };
    arr[questionIndex] = { ...arr[questionIndex], options };
    this.questions.set(arr);
  }

  async submit(): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (this.saving() || researchId == null || !this.questions().length) return;

    // Every condition must still point at an option of an earlier single-choice question (reordering or removing can break it).
    this.conditionError.set(false);
    if (this.questions().some((_, i) => !this.conditionValid(i))) {
      this.conditionError.set(true);
      return;
    }

    this.saving.set(true);
    this.saveError.set(false);
    this.answeredConflict.set(false);
    this.saved.set(false);

    const all = this.questions();
    const result = await this.api
      .updateDemographicQuestions(
        researchId,
        all.map((q) => ({
          showIf: q.condition
            ? (() => {
                const qi = all.findIndex((x) => x.key === q.condition!.questionKey);
                return { questionIndex: qi, optionIndex: all[qi].options.findIndex((o) => o.key === q.condition!.optionKey) };
              })()
            : null,
          // Ids of existing questions/options are sent back so the server updates them in place:
          // stored answers reference these ids (a new id would orphan every given answer).
          id: q.id,
          type: q.type,
          promptSr: q.promptSr.trim(),
          promptEn: q.promptEn.trim(),
          options: q.type === 'SINGLE_CHOICE'
            ? q.options.map((o) => ({ id: o.id, labelSr: o.labelSr.trim(), labelEn: o.labelEn.trim(), isOtherSpecify: o.isOtherSpecify }))
            : [],
        }))
      )
      .then(
        () => ({ ok: true as const }),
        (err: { status?: number }) => ({ ok: false as const, conflict: err?.status === 409 })
      );

    this.saving.set(false);
    if (result.ok) {
      this.saved.set(true);
      await this.load(researchId);
    } else if (result.conflict) {
      this.answeredConflict.set(true);
    } else {
      this.saveError.set(true);
    }
  }
}
