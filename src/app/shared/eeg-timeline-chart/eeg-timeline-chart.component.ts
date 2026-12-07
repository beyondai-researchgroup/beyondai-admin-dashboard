import { AfterViewInit, Component, ElementRef, NgZone, OnDestroy, ViewChild, effect, inject, input } from '@angular/core';
import { Chart, Plugin, registerables } from 'chart.js';
import { ThemeService } from '../../services/theme.service';

Chart.register(...registerables);

export interface TimelineSeries {
  label: string;
  color: string;
  /** Seconds from the start of the window. */
  x: number[];
  /** null = nothing usable there: the line is broken. */
  y: (number | null)[];
  /** Draw this series against its own (right) axis, for two measures of different size in one chart. */
  rightAxis?: boolean;
}

export interface TimelineLane {
  label: string;
  color: string;
  intervals: { fromSec: number; toSec: number }[];
}

const LANE_HEIGHT = 20;
const LANE_TRACK = 6;

/**
 * A time series over a stretch of a session (x in seconds, linear), optionally with a band per activity above the plot that shows when each
 * activity of the activity log was going on (the bands may overlap, so every activity has its own). Built for the EEG of a session, where a
 * gap in a line means "no usable signal here". The chart is rebuilt when its data or the theme changes (it is static, not live).
 */
@Component({
  selector: 'app-eeg-timeline-chart',
  standalone: true,
  template: `<canvas #canvas></canvas>`,
  styles: `
    :host { display: block; width: 100%; height: 100%; }
    canvas { display: block; }
  `,
})
export class EegTimelineChartComponent implements AfterViewInit, OnDestroy {
  @ViewChild('canvas') canvasRef!: ElementRef<HTMLCanvasElement>;

  readonly series = input.required<TimelineSeries[]>();
  readonly lanes = input<TimelineLane[]>([]);
  /** The x axis runs from 0 to this many seconds. */
  readonly xMax = input<number | null>(null);
  readonly yLabel = input('');
  readonly rightLabel = input('');
  readonly showLegend = input(true);
  /** Logarithmic left axis: band powers differ by orders of magnitude and a single spike would flatten the other bands on a linear one. */
  readonly logY = input(false);

  private zone = inject(NgZone);
  private theme = inject(ThemeService);
  private chart: Chart | null = null;
  private ready = false;

  constructor() {
    effect(() => {
      // every input and the theme are read here, so any change rebuilds the chart
      this.series();
      this.lanes();
      this.xMax();
      this.yLabel();
      this.rightLabel();
      this.showLegend();
      this.logY();
      this.theme.theme();
      if (this.ready) this.build();
    });
  }

  ngAfterViewInit(): void {
    this.ready = true;
    this.build();
  }

  ngOnDestroy(): void {
    this.chart?.destroy();
  }

  private fmt(v: number | string): string {
    const s = Math.round(Number(v));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  private build(): void {
    if (!this.canvasRef) return;
    const styles = getComputedStyle(document.documentElement);
    const textColor = styles.getPropertyValue('--color-chart-text').trim() || '#8ff5c2';
    const gridColor = styles.getPropertyValue('--color-border').trim() || '#1e2d3d';
    const fontFamily = (styles.getPropertyValue('--font-body').trim() || 'Inter').replace(/['"]/g, '');
    const lanes = this.lanes().filter((l) => l.intervals.length);
    const hasRight = this.series().some((s) => s.rightAxis);

    const lanePlugin: Plugin = {
      id: 'activityLanes',
      afterDraw: (chart) => {
        const { ctx, chartArea, scales } = chart;
        const x = scales['x'];
        if (!lanes.length || !x) return;
        ctx.save();
        ctx.font = `10px ${fontFamily}`;
        ctx.textBaseline = 'top';
        lanes.forEach((lane, i) => {
          const top = chartArea.top - lanes.length * LANE_HEIGHT + i * LANE_HEIGHT;
          ctx.fillStyle = textColor;
          ctx.globalAlpha = 0.85;
          ctx.fillText(lane.label, chartArea.left, top + 1);
          const trackTop = top + LANE_HEIGHT - LANE_TRACK - 2;
          ctx.globalAlpha = 0.12;
          ctx.fillStyle = gridColor;
          ctx.fillRect(chartArea.left, trackTop, chartArea.right - chartArea.left, LANE_TRACK);
          ctx.globalAlpha = 0.95;
          ctx.fillStyle = lane.color;
          for (const iv of lane.intervals) {
            const a = Math.max(chartArea.left, x.getPixelForValue(iv.fromSec));
            const b = Math.min(chartArea.right, x.getPixelForValue(iv.toSec));
            if (b > a) ctx.fillRect(a, trackTop, Math.max(1, b - a), LANE_TRACK);
          }
        });
        ctx.restore();
      },
    };

    this.zone.runOutsideAngular(() => {
      this.chart?.destroy();
      this.chart = new Chart(this.canvasRef.nativeElement, {
        type: 'line',
        data: {
          datasets: this.series().map((s) => ({
            label: s.label,
            data: s.x.map((x, i) => ({ x, y: s.y[i] === null ? NaN : (s.y[i] as number) })),
            borderColor: s.color,
            backgroundColor: s.color,
            pointRadius: 0,
            borderWidth: 1.6,
            tension: 0.15,
            spanGaps: false,
            parsing: false as const,
            yAxisID: s.rightAxis ? 'y2' : 'y',
          })) as any,
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          layout: { padding: { top: lanes.length * LANE_HEIGHT } },
          interaction: { mode: 'nearest', axis: 'x', intersect: false },
          plugins: {
            legend: this.showLegend() && this.series().length > 1
              ? { display: true, position: 'bottom', labels: { color: textColor, font: { family: fontFamily, size: 12 }, boxWidth: 10, usePointStyle: true, padding: 14 } }
              : { display: false },
            tooltip: {
              enabled: true,
              callbacks: {
                title: (items) => (items.length ? this.fmt((items[0].raw as { x: number }).x) : ''),
                label: (item) => `${item.dataset.label}: ${Number.isFinite((item.raw as { y: number }).y) ? (item.raw as { y: number }).y.toFixed(2) : '-'}`,
              },
            },
          },
          scales: {
            x: {
              type: 'linear',
              min: 0,
              max: this.xMax() ?? undefined,
              grid: { color: gridColor },
              border: { display: false },
              ticks: { color: textColor, font: { family: fontFamily, size: 10 }, maxTicksLimit: 10, callback: (v) => this.fmt(v) },
            },
            y: {
              type: this.logY() ? 'logarithmic' : 'linear',
              beginAtZero: !this.logY(),
              position: 'left',
              grid: { color: gridColor },
              border: { display: false },
              ticks: { color: textColor, font: { family: fontFamily, size: 11 } },
              title: { display: !!this.yLabel(), text: this.yLabel(), color: textColor, font: { family: fontFamily, size: 11 } },
            },
            ...(hasRight ? {
              y2: {
                beginAtZero: true,
                position: 'right' as const,
                grid: { drawOnChartArea: false },
                border: { display: false },
                ticks: { color: textColor, font: { family: fontFamily, size: 11 } },
                title: { display: !!this.rightLabel(), text: this.rightLabel(), color: textColor, font: { family: fontFamily, size: 11 } },
              },
            } : {}),
          },
        },
        plugins: [lanePlugin],
      });
    });
  }
}
