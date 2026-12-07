import { DatePipe } from '@angular/common';
import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { LoadingSpinnerComponent } from '../../shared/loading-spinner/loading-spinner.component';
import { SelectComponent, SelectOption } from '../../shared/select/select.component';
import { AdminApiService, PostSessionResultRow, PostSessionResults } from '../../services/admin-api.service';
import { PostSessionAnswersModalComponent } from '../post-session-answers-modal/post-session-answers-modal.component';

/** The numeric questions in the order shown, with the translation key of their short column title. */
const NUMERIC_COLUMNS = ['q1', 'q2', 'q3', 'q4', 'q4_docs', 'q4_ai', 'q4_prior', 'q6'] as const;

/**
 * Results of the post-session questionnaire (the short one after NASA-TLX), inside "Results of questionnaires" (2026-12). The emphasis is on WHICH PR
 * was reviewed and in WHICH mode: both are the first columns and both can be filtered, each alone or together. The summary above the table always
 * describes exactly the rows that are shown. The filters are applied by the server (the same filters apply to the CSV).
 */
@Component({
  selector: 'app-post-session-results',
  standalone: true,
  imports: [TranslateModule, DatePipe, LoadingSpinnerComponent, SelectComponent, PostSessionAnswersModalComponent],
  templateUrl: './post-session-results.component.html',
  styleUrl: './post-session-results.component.scss',
})
export class PostSessionResultsComponent {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);

  readonly researchId = input<number | null>(null);

  readonly data = signal<PostSessionResults | null>(null);
  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly prFilter = signal<number | null>(null);
  readonly modeFilter = signal<string | null>(null);
  readonly exporting = signal(false);
  readonly exportError = signal(false);
  readonly detail = signal<PostSessionResultRow | null>(null);

  private lang(): 'sr' | 'en' {
    return (this.translate.currentLang || 'sr') === 'en' ? 'en' : 'sr';
  }

  readonly prOptions = computed<SelectOption[]>(() => [
    { value: 0, label: this.lang() === 'en' ? 'All PRs' : 'Svi PR-ovi' },
    ...(this.data()?.prs ?? []).map((p) => ({ value: p.id, label: `${p.label} (${p.count})` })),
  ]);

  readonly modeOptions = computed<SelectOption[]>(() => [
    { value: '', label: this.lang() === 'en' ? 'All modes' : 'Svi režimi' },
    ...(this.data()?.modes ?? []).map((m) => ({ value: m.code, label: `${this.lang() === 'en' ? m.labelEn : m.labelSr} (${m.count})` })),
  ]);

  readonly filtered = computed(() => this.prFilter() != null || this.modeFilter() != null);

  /** Numeric columns that at least one shown row has an answer for. */
  readonly numericColumns = computed(() => {
    const rows = this.data()?.responses ?? [];
    return NUMERIC_COLUMNS.filter((k) => rows.some((r) => r.answers[k] != null));
  });
  readonly hasMain = computed(() => (this.data()?.responses ?? []).some((r) => r.answers['q4_main'] != null));
  readonly hasComment = computed(() => (this.data()?.responses ?? []).some((r) => !!r.answers['q5']));
  readonly hasGroup = computed(() => (this.data()?.responses ?? []).some((r) => !!r.groupName));
  readonly hasCode = computed(() => (this.data()?.responses ?? []).some((r) => !!r.participantCode));

  constructor() {
    effect(() => {
      const id = this.researchId();
      // Only the research is tracked: changing a filter must not reset the filters and reload from here.
      if (id != null) {
        untracked(() => {
          this.prFilter.set(null);
          this.modeFilter.set(null);
          void this.load(id);
        });
      }
    }, { allowSignalWrites: true });
  }

  private async load(researchId: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    try {
      this.data.set(await this.api.getPostSessionResults(researchId, this.prFilter(), this.modeFilter()));
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  onPrChange(value: string | number): void {
    const id = Number(value);
    this.prFilter.set(id > 0 ? id : null);
    this.reload();
  }

  onModeChange(value: string | number): void {
    this.modeFilter.set(value ? String(value) : null);
    this.reload();
  }

  clearFilters(): void {
    this.prFilter.set(null);
    this.modeFilter.set(null);
    this.reload();
  }

  private reload(): void {
    const id = this.researchId();
    if (id != null) void this.load(id);
  }

  modeLabel(r: PostSessionResultRow): string {
    return this.lang() === 'en' ? r.modeLabelEn : r.modeLabelSr;
  }

  /** Title of a question's column / summary row; "q2" means something else in version 1, so the version is part of the key. */
  qTitle(key: string, version: 1 | 2 = 2): string {
    return this.translate.instant(`POST_SESSION_RESULTS.Q_${version === 1 && key === 'q2' ? 'q2_v1' : key}`);
  }

  mainLabel(r: PostSessionResultRow): string {
    const code = String(r.answers['q4_main'] ?? '');
    if (!code) return '-';
    const text = this.translate.instant(`POST_SESSION_RESULTS.MAIN_${code}`);
    return code === 'other' && r.answers['q4_main_other'] ? `${text}: ${r.answers['q4_main_other']}` : text;
  }

  mainLabelOf(code: string): string {
    return this.translate.instant(`POST_SESSION_RESULTS.MAIN_${code}`);
  }

  async exportCsv(): Promise<void> {
    const id = this.researchId();
    if (id == null || this.exporting()) return;
    this.exporting.set(true);
    this.exportError.set(false);
    try {
      await this.api.exportPostSessionResults(id, this.prFilter(), this.modeFilter());
    } catch {
      this.exportError.set(true);
    } finally {
      this.exporting.set(false);
    }
  }
}
