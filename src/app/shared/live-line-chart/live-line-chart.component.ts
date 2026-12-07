import { AfterViewInit, Component, ElementRef, NgZone, OnChanges, OnDestroy, ViewChild, effect, inject, input } from '@angular/core';
import { Chart, registerables } from 'chart.js';
import { ThemeService } from '../../services/theme.service';

Chart.register(...registerables);

export interface LiveSeries {
  label: string;
  color: string;
  /** y = NaN marks a gap, the line is broken there. */
  points: { x: number; y: number }[];
}

/**
 * A time series that moves with the data (2026-11). Unlike LineChartComponent, which destroys and rebuilds the chart on every input
 * change, this one creates the chart once and only replaces the data in place (`update('none')`), so redrawing a few times a second
 * does not flicker. x is seconds relative to "now" (negative, the right edge is 0). The chart is rebuilt only when the theme flips.
 */
@Component({
  selector: 'app-live-line-chart',
  standalone: true,
  template: `<canvas #canvas></canvas>`,
  styles: `
    :host { display: block; width: 100%; height: 100%; }
    canvas { display: block; }
  `,
})
export class LiveLineChartComponent implements AfterViewInit, OnChanges, OnDestroy {
  @ViewChild('canvas') canvasRef!: ElementRef<HTMLCanvasElement>;

  readonly series = input.required<LiveSeries[]>();
  /** Visible window in seconds (the x axis runs from -window to 0). */
  readonly windowSec = input(60);
  readonly yLabel = input('');

  private zone = inject(NgZone);
  private theme = inject(ThemeService);
  private chart: Chart | null = null;

  constructor() {
    // the theme colours are read when the chart is created, so a dark/light toggle rebuilds it
    effect(() => {
      this.theme.theme();
      if (this.chart) this.build();
    });
  }

  ngAfterViewInit(): void {
    this.build();
  }

  ngOnChanges(): void {
    this.update();
  }

  ngOnDestroy(): void {
    this.chart?.destroy();
  }

  private datasets() {
    return this.series().map((s) => ({
      label: s.label,
      data: s.points,
      borderColor: s.color,
      backgroundColor: s.color,
      pointRadius: 0,
      borderWidth: 1.6,
      tension: 0.2,
      spanGaps: false, // a NaN point is a gap in the data (the page inserts one where the recorder paused)
      parsing: false as const,
    }));
  }

  private update(): void {
    if (!this.chart) return;
    const chart = this.chart;
    this.zone.runOutsideAngular(() => {
      chart.data.datasets = this.datasets() as any;
      (chart.options.scales!['x'] as any).min = -this.windowSec();
      chart.update('none');
    });
  }

  private build(): void {
    if (!this.canvasRef) return;
    const styles = getComputedStyle(document.documentElement);
    const textColor = styles.getPropertyValue('--color-chart-text').trim() || '#8ff5c2';
    const gridColor = styles.getPropertyValue('--color-border').trim() || '#1e2d3d';
    const fontFamily = (styles.getPropertyValue('--font-body').trim() || 'Inter').replace(/['"]/g, '');

    this.zone.runOutsideAngular(() => {
      this.chart?.destroy();
      this.chart = new Chart(this.canvasRef.nativeElement, {
        type: 'line',
        data: { datasets: this.datasets() as any },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          animation: false,
          plugins: {
            legend: {
              display: true,
              position: 'bottom',
              labels: { color: textColor, font: { family: fontFamily, size: 12 }, boxWidth: 10, usePointStyle: true, padding: 14 },
            },
            tooltip: { enabled: false },
          },
          scales: {
            x: {
              type: 'linear',
              min: -this.windowSec(),
              max: 0,
              grid: { color: gridColor },
              border: { display: false },
              ticks: { color: textColor, font: { family: fontFamily, size: 10 }, maxTicksLimit: 8, callback: (v) => `${v} s` },
            },
            y: {
              beginAtZero: true,
              grid: { color: gridColor },
              border: { display: false },
              ticks: { color: textColor, font: { family: fontFamily, size: 11 } },
              title: { display: !!this.yLabel(), text: this.yLabel(), color: textColor, font: { family: fontFamily, size: 11 } },
            },
          },
        },
      });
    });
  }
}
