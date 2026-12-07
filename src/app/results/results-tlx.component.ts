import { DecimalPipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { AdminApiService, AggregateResult, TlxConditionsResult } from '../services/admin-api.service';
import { ThemeService } from '../services/theme.service';
import { BarChartComponent, BarChartDataset } from '../shared/bar-chart/bar-chart.component';
import { ScopeService } from '../services/scope.service';
import { RawTableComponent, TableColumn } from './raw-table/raw-table.component';
import { AggregateSummaryComponent, SummaryDimension } from './aggregate-summary/aggregate-summary.component';
import { AnswerDetailModalComponent, AnswerDetailInstrument } from './answer-detail-modal/answer-detail-modal.component';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';

export const COLUMNS: TableColumn[] = [
  { key: 'ParticipantId', label: 'ID' },
  { key: 'SessionId', label: 'Session' },
  { key: 'Language', label: 'Lang' },
  { key: 'MentalDemand', label: 'Mental' },
  { key: 'PhysicalDemand', label: 'Physical' },
  { key: 'TemporalDemand', label: 'Temporal' },
  { key: 'Performance', label: 'Performance' },
  { key: 'Effort', label: 'Effort' },
  { key: 'Frustration', label: 'Frustration' },
  { key: 'RawTLX', label: 'Raw TLX' },
  { key: 'WeightedTLX', label: 'Weighted TLX' },
  { key: 'CompletedAt', label: 'Completed', type: 'date' },
];

export const DIMENSIONS: SummaryDimension[] = [
  { key: 'MentalDemand', label: 'Mental Demand' },
  { key: 'PhysicalDemand', label: 'Physical Demand' },
  { key: 'TemporalDemand', label: 'Temporal Demand' },
  { key: 'Performance', label: 'Performance' },
  { key: 'Effort', label: 'Effort' },
  { key: 'Frustration', label: 'Frustration' },
  { key: 'RawTLX', label: 'Raw TLX' },
  { key: 'WeightedTLX', label: 'Weighted TLX' },
];

@Component({
  selector: 'app-results-tlx',
  standalone: true,
  imports: [DecimalPipe, TranslateModule, RawTableComponent, AggregateSummaryComponent, AnswerDetailModalComponent, LoadingSpinnerComponent, BarChartComponent],
  templateUrl: './results-tlx.component.html',
  styles: `
    .tlx-chart { margin-top: 18px; }
    .tlx-chart__wrap { height: 300px; }
    .row-total td { font-weight: 700; }
    th small, td small { font-weight: 500; color: var(--color-muted); }
    .field-hint { margin: 0 0 12px; }
  `,
})
export class ResultsTlxComponent {
  private api = inject(AdminApiService);
  private scope = inject(ScopeService);
  private translate = inject(TranslateService);
  private theme = inject(ThemeService);
  private readonly lang = signal(this.translate.currentLang || 'sr');

  readonly title = 'NASA-TLX';
  readonly columns = COLUMNS;
  readonly dimensions = DIMENSIONS;
  readonly rows = signal<Record<string, unknown>[]>([]);
  readonly aggregate = signal<AggregateResult | null>(null);
  /** The scores per study condition (Report, AI mode ...); null until read. Empty `conditions` for a research with no laboratory sessions. */
  readonly conditions = signal<TlxConditionsResult | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);

  // NASA-TLX has no per-item raw-answer drill-down (out of scope — only REI-40/Big Five were
  // asked for). These stubs exist only because results-instrument.component.html is shared
  // across all three instrument pages; rowActionLabel staying null means app-raw-table never
  // renders the action column, so this is fully inert here.
  readonly instrument: AnswerDetailInstrument = 'rei40';
  readonly rowActionLabel: string | null = null;
  readonly selectedAnswerRow = signal<Record<string, unknown> | null>(null);
  onRowAction(_row: Record<string, unknown>): void {}

  /** The weighted score exists only when pairwise weights were collected; without them its column and card would be a column of dashes. */
  private readonly hasWeighted = computed(() => {
    const c = this.conditions();
    if (c && c.conditions.length) return c.hasWeighted;
    return this.rows().some((r) => r['WeightedTLX'] !== null && r['WeightedTLX'] !== undefined);
  });
  readonly visibleDimensions = computed(() => (this.hasWeighted() ? DIMENSIONS : DIMENSIONS.filter((d) => d.key !== 'WeightedTLX')));
  readonly visibleColumns = computed(() => {
    const cols = this.hasWeighted() ? COLUMNS : COLUMNS.filter((c) => c.key !== 'WeightedTLX');
    // the study condition next to the session label, once the rows carry it
    return this.rows().some((r) => r['Condition']) ? [...cols.slice(0, 2), { key: 'ConditionLabel', label: 'Condition' }, ...cols.slice(2)] : cols;
  });
  /** Rows with the condition written out in the researcher's language. */
  readonly displayRows = computed(() => {
    this.lang();
    return this.rows().map((r) => ({ ...r, ConditionLabel: r['Condition'] ? this.translate.instant('RESULTS_TLX.CONDITION_' + r['Condition']) : '-' }));
  });

  conditionLabel(g: { labelSr: string; labelEn: string }): string {
    return (this.translate.currentLang || 'sr') === 'en' ? g.labelEn : g.labelSr;
  }

  dimensionLabel(key: string): string {
    return DIMENSIONS.find((d) => d.key === key)?.label ?? key;
  }

  readonly chartLabels = computed(() => {
    this.lang();
    return (this.conditions()?.dimensions ?? []).filter((d) => d !== 'WeightedTLX').map((d) => this.dimensionLabel(d));
  });

  readonly chartDatasets = computed<BarChartDataset[]>(() => {
    this.theme.theme();
    const c = this.conditions();
    if (!c) return [];
    const css = (n: string, f: string) => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || f;
    const color: Record<string, string> = {
      // the theme's own green for Report (the first condition), then clearly different hues for the others
      REPORT: css('--color-accent', '#00ff88'),
      HYBRID: css('--color-band-betah', '#c98500'),
      AI: css('--color-band-gamma', '#d55181'),
      INTRO: css('--color-muted', '#6b7c8c'),
    };
    return c.conditions.map((g) => ({
      label: this.conditionLabel(g),
      data: c.dimensions.filter((d) => d !== 'WeightedTLX').map((d) => g.stats[d]?.mean ?? 0),
      color: color[g.code],
    }));
  });

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.scope.selectedResearchId).subscribe((researchId) => {
      this.load(researchId);
    });
  }

  private async load(researchId: number | null): Promise<void> {
    this.loading.set(true);
    this.error.set(false);
    try {
      const [raw, agg, cond] = await Promise.all([
        this.api.getResults('tlx', researchId, 'raw'),
        this.api.getResults('tlx', researchId, 'aggregate'),
        this.api.getTlxConditions(researchId),
      ]);
      this.rows.set(raw as Record<string, unknown>[]);
      this.aggregate.set(agg as AggregateResult);
      this.conditions.set(cond);
    } catch {
      this.error.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  export(): void {
    this.api.exportCsv('tlx', this.scope.selectedResearchId());
  }
}
