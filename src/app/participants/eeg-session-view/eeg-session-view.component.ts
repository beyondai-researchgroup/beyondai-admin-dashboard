import { DecimalPipe } from '@angular/common';
import { Component, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, EegActivityKey, EegBandPoints, EegSessionAnalysis } from '../../services/admin-api.service';
import { ThemeService } from '../../services/theme.service';
import { BarChartComponent, BarChartDataset } from '../../shared/bar-chart/bar-chart.component';
import { EegTimelineChartComponent, TimelineLane, TimelineSeries } from '../../shared/eeg-timeline-chart/eeg-timeline-chart.component';
import { LoadingSpinnerComponent } from '../../shared/loading-spinner/loading-spinner.component';

type Recognized = Extract<EegSessionAnalysis, { recognized: true }>;

const BAND_KEYS = ['theta', 'alpha', 'betaL', 'betaH', 'gamma'] as const;
const BAND_LABEL = { theta: 'THETA', alpha: 'ALPHA', betaL: 'BETA_L', betaH: 'BETA_H', gamma: 'GAMMA' } as const;
const BAND_TOKEN = { theta: '--color-band-theta', alpha: '--color-band-alpha', betaL: '--color-band-betal', betaH: '--color-band-betah', gamma: '--color-band-gamma' } as const;
const ACTIVITY_TOKEN: Record<EegActivityKey, string> = {
  AI_CHAT: '--color-activity-ai-chat', DOCS: '--color-activity-docs', CODE: '--color-activity-code',
  DESCRIPTION: '--color-activity-description', DECISION: '--color-activity-decision',
};

/**
 * The EEG of one study session in two separate parts, although both come from one recording: the baseline (the activities of the instrument
 * setup, each a short stretch of band power over time) and the session (band power and the two indices over time, their averages over the whole
 * session and over the stretches of each activity of the activity log). Only usable samples count (see the hint on the page).
 */
@Component({
  selector: 'app-eeg-session-view',
  standalone: true,
  imports: [DecimalPipe, TranslateModule, BarChartComponent, EegTimelineChartComponent, LoadingSpinnerComponent],
  templateUrl: './eeg-session-view.component.html',
  styleUrl: './eeg-session-view.component.scss',
})
export class EegSessionViewComponent {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);
  private theme = inject(ThemeService);

  readonly participantId = input.required<string>();
  readonly sessionId = input.required<number>();
  /** Bumped by the page after an upload or delete, so the analysis is read again. */
  readonly reloadKey = input(0);

  readonly data = signal<Recognized | null>(null);
  readonly loading = signal(true);
  readonly failed = signal(false);
  private readonly lang = signal(this.translate.currentLang || 'sr');

  readonly BAND_KEYS = BAND_KEYS;

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    effect(() => {
      this.participantId();
      this.sessionId();
      this.reloadKey();
      untracked(() => void this.load());
    });
  }

  private async load(): Promise<void> {
    this.loading.set(true);
    this.failed.set(false);
    try {
      const r = await this.api.getEegSessionAnalysis(this.participantId(), this.sessionId());
      this.data.set(r.recognized ? r : null);
    } catch {
      this.data.set(null);
      this.failed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  private css(name: string, fallback: string): string {
    this.theme.theme(); // re-evaluated when the theme flips
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
  }

  private t(key: string, params?: object): string {
    this.lang();
    return this.translate.instant(key, params);
  }

  /** "m:ss" for a number of seconds. */
  mmss(sec: number | null | undefined): string {
    if (sec === null || sec === undefined) return '-';
    const s = Math.round(sec);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  phaseLabel(phase: string): string {
    return this.t('PARTICIPANT_DETAIL.EEG_PHASE.' + phase);
  }

  activityLabel(key: EegActivityKey): string {
    return this.t('PARTICIPANT_DETAIL.EEG_ACTIVITY.' + key);
  }

  criterionText = computed(() => {
    const d = this.data();
    if (!d) return '';
    return d.criterion === 'EEG_QUALITY'
      ? this.t('PARTICIPANT_DETAIL.EEG_CRIT_EEG', { n: d.minEegQuality })
      : this.t('PARTICIPANT_DETAIL.EEG_CRIT_CONTACT', { n: d.minSignalQuality });
  });

  bandSeries(points: EegBandPoints): TimelineSeries[] {
    return BAND_KEYS.map((b) => ({
      label: this.t('PARTICIPANT_DETAIL.EEG_BAND.' + BAND_LABEL[b]),
      color: this.css(BAND_TOKEN[b], '#3987e5'),
      x: points.t,
      y: points[b],
    }));
  }

  /** The baseline activities with their chart series, built once per data / language / theme (a function call in the template would hand the chart a new array on every change detection and rebuild it each time). */
  readonly baselineCards = computed(() => {
    const d = this.data();
    if (!d) return [];
    return d.baseline.phases.map((ph) => ({ ph, label: this.phaseLabel(ph.phase), chart: this.bandSeries(ph.series) }));
  });

  readonly bandLegend = computed(() => BAND_KEYS.map((b) => ({ label: this.t('PARTICIPANT_DETAIL.EEG_BAND.' + BAND_LABEL[b]), color: this.css(BAND_TOKEN[b], '#3987e5') })));

  readonly sessionBandSeries = computed(() => {
    const s = this.data()?.session;
    return s ? this.bandSeries(s.series) : [];
  });

  readonly sessionIndexSeries = computed<TimelineSeries[]>(() => {
    const s = this.data()?.session;
    if (!s) return [];
    return [
      { label: this.t('PARTICIPANT_DETAIL.EEG_CLI'), color: this.css('--color-accent', '#00ff88'), x: s.series.t, y: s.series.cli },
      { label: this.t('PARTICIPANT_DETAIL.EEG_EI'), color: this.css('--color-band-betah', '#c98500'), x: s.series.t, y: s.series.ei, rightAxis: true },
    ];
  });

  readonly lanes = computed<TimelineLane[]>(() => {
    const s = this.data()?.session;
    if (!s) return [];
    return s.segments.filter((g) => g.intervals.length).map((g) => ({
      label: this.activityLabel(g.key),
      color: this.css(ACTIVITY_TOKEN[g.key], '#888'),
      intervals: g.intervals,
    }));
  });

  /** The whole session first, then every activity that took place. */
  readonly rows = computed(() => {
    const s = this.data()?.session;
    if (!s) return [];
    return [
      { key: 'ALL', label: this.t('PARTICIPANT_DETAIL.EEG_WHOLE_SESSION'), totalSec: s.durationSec, intervals: 0, color: null as string | null, stats: s.overall },
      ...s.segments.map((g) => ({ key: g.key as string, label: this.activityLabel(g.key), totalSec: g.totalSec, intervals: g.intervals.length, color: this.css(ACTIVITY_TOKEN[g.key], '#888') as string | null, stats: g })),
    ];
  });

  private barLabels = computed(() => this.rows().filter((r) => r.key === 'ALL' || r.stats.samples > 0).map((r) => r.label));
  readonly cliBar = computed<BarChartDataset[]>(() => [{
    label: this.t('PARTICIPANT_DETAIL.EEG_CLI'),
    data: this.rows().filter((r) => r.key === 'ALL' || r.stats.samples > 0).map((r) => r.stats.cli ?? 0),
    color: this.css('--color-accent', '#00ff88'),
  }]);
  readonly eiBar = computed<BarChartDataset[]>(() => [{
    label: this.t('PARTICIPANT_DETAIL.EEG_EI'),
    data: this.rows().filter((r) => r.key === 'ALL' || r.stats.samples > 0).map((r) => r.stats.ei ?? 0),
    color: this.css('--color-band-betah', '#c98500'),
  }]);
  readonly barLabelList = computed(() => this.barLabels());
}
