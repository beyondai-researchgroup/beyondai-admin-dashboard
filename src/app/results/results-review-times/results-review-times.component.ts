import { DatePipe, DecimalPipe } from '@angular/common';
import { Component, OnDestroy, inject, signal } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { LoadingSpinnerComponent } from '../../shared/loading-spinner/loading-spinner.component';
import { AdminApiService, ReviewQueueResult, ReviewTimeSummary } from '../../services/admin-api.service';
import { ScopeService } from '../../services/scope.service';

/**
 * Read-only "Vremena pregleda" results page (2026-12) of a research with a review queue: one person reviews several PRs one after another
 * and the platform measures the time from the moment a PR is shown to the decision. The summary on top (median, mean, 90th percentile,
 * shortest and longest, overall and by mode) is what validates the length of the review timer of the main study; the table below has one row
 * per participant and PR, with interrupted reviews marked so a break cannot hide in the numbers.
 */
@Component({
  selector: 'app-results-review-times',
  standalone: true,
  imports: [TranslateModule, DatePipe, DecimalPipe, LoadingSpinnerComponent],
  templateUrl: './results-review-times.component.html',
  styleUrl: './results-review-times.component.scss',
})
export class ResultsReviewTimesComponent implements OnDestroy {
  private api = inject(AdminApiService);
  private scope = inject(ScopeService);

  readonly data = signal<ReviewQueueResult | null>(null);
  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly exporting = signal(false);

  private researchId: number | null = null;
  /** The quiet refresh that keeps the page current while the person is reviewing (every 15 s, only while the tab is visible). */
  private refresh = setInterval(() => { if (document.visibilityState === 'visible' && this.researchId != null) void this.load(this.researchId, false); }, 15000);

  constructor() {
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      this.researchId = id;
      if (id != null) void this.load(id, true);
    });
  }

  ngOnDestroy(): void {
    clearInterval(this.refresh);
  }

  private async load(researchId: number, first: boolean): Promise<void> {
    if (first) this.loading.set(true);
    this.loadError.set(false);
    try {
      this.data.set(await this.api.getReviewQueue(researchId));
    } catch {
      if (first) this.loadError.set(true);
    } finally {
      if (first) this.loading.set(false);
    }
  }

  modes(): string[] {
    return Object.keys(this.data()?.summary.byMode ?? {});
  }

  modeSummary(mode: string): ReviewTimeSummary | undefined {
    return this.data()?.summary.byMode[mode];
  }

  async exportCsv(): Promise<void> {
    if (this.researchId == null || this.exporting()) return;
    this.exporting.set(true);
    try {
      await this.api.exportReviewQueueCsv(this.researchId);
    } finally {
      this.exporting.set(false);
    }
  }
}
