import { Component, DestroyRef, OnInit, computed, inject, signal } from '@angular/core';
import { DecimalPipe, NgTemplateOutlet } from '@angular/common';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { LiveLineChartComponent, LiveSeries } from '../shared/live-line-chart/live-line-chart.component';
import { HeadQualityComponent } from './head-quality.component';
import { EEG_BANDS, EEG_CHANNELS, EegLiveService } from './eeg-live.service';
import { activityColorVar } from './eeg-activity';

type BandChoice = 'total' | (typeof EEG_BANDS)[number];

// One colour per electrode (a fixed order, so a line keeps its colour); the same hues as the band palette, which is validated for both themes.
const ELECTRODE_COLORS = ['var(--color-band-theta)', 'var(--color-band-alpha)', 'var(--color-band-betal)', 'var(--color-band-betah)', 'var(--color-band-gamma)'];
/** Frames come about every 125 ms; a longer silence is a gap. */
const GAP_MS = 1500;
const RING_R = 52;
const RING_LEN = 2 * Math.PI * RING_R;

/**
 * Live EEG (2026-11): contact quality per electrode and the band power moving in real time, for colleagues who open the portal from
 * another laptop on the same network. The data comes from the recorder on the host laptop through the portal's own server
 * (EegLiveService); nothing is stored. Only meaningful when the portal runs on that laptop, otherwise the page says so.
 */
@Component({
  selector: 'app-eeg-live',
  standalone: true,
  imports: [TranslateModule, DecimalPipe, NgTemplateOutlet, SelectComponent, LiveLineChartComponent, HeadQualityComponent],
  providers: [EegLiveService],
  templateUrl: './eeg-live.component.html',
  styleUrl: './eeg-live.component.scss',
})
export class EegLiveComponent implements OnInit {
  readonly svc = inject(EegLiveService);
  private translate = inject(TranslateService);
  private destroyRef = inject(DestroyRef);

  readonly ringLen = RING_LEN;
  readonly ringR = RING_R;

  readonly band = signal<BandChoice>('total');
  readonly windowSec = signal(60);
  readonly windows = [30, 60, 120];
  /** Local clock, once a second, to age the "last data" figure between the server's heartbeats. */
  private readonly now = signal(Date.now());

  readonly bandOptions = computed<SelectOption[]>(() => {
    this.lang();
    return (['total', ...EEG_BANDS] as BandChoice[]).map((b) => ({ value: b, label: this.translate.instant('EEG_LIVE.BAND_' + b.toUpperCase()) }));
  });
  private readonly lang = signal(this.translate.currentLang || 'sr');

  readonly state = this.svc.state;
  /** False while someone has stopped the monitoring. An older server that does not report it counts as on. */
  readonly monitoring = computed(() => this.state()?.monitoring !== false);
  /** Disables the button between the click and the server confirming the change. */
  readonly switching = signal(false);
  readonly quality = computed(() => this.state()?.quality ?? null);
  readonly overall = computed(() => this.quality()?.overall ?? null);
  readonly ringOffset = computed(() => RING_LEN * (1 - Math.min(100, Math.max(0, this.overall() ?? 0)) / 100));
  /** Contact Quality (how well each electrode touches the head) and EEG Quality (how good the recorded signal is), shown side by side. */
  readonly contact = computed(() => this.state()?.contact ?? null);
  readonly eegQuality = computed(() => this.state()?.eegQuality ?? null);
  ringOffsetOf(overall: number | null | undefined): number {
    return RING_LEN * (1 - Math.min(100, Math.max(0, overall ?? 0)) / 100);
  }

  /** Milliseconds since the last frame, kept current between heartbeats. */
  readonly ageMs = computed(() => {
    const s = this.state();
    if (!s || s.lastFrameAgeMs == null) return null;
    return s.lastFrameAgeMs + Math.max(0, this.now() - this.svc.stateAt());
  });
  readonly dataState = computed<'flowing' | 'stale' | 'none' | 'paused'>(() => {
    const age = this.ageMs();
    if (!this.monitoring()) return 'paused';
    if (!this.state()?.recorderConnected) return 'none';
    if (age == null) return 'none';
    return age < 2500 ? 'flowing' : 'stale';
  });

  readonly series = computed<LiveSeries[]>(() => {
    this.svc.version();
    const frames = this.svc.frames;
    const choice = this.band();
    const bi = choice === 'total' ? -1 : EEG_BANDS.indexOf(choice);
    const last = frames.length ? frames[frames.length - 1].t : 0;
    const from = last - this.windowSec() * 1000;
    const visible = frames.filter((f) => f.t >= from);
    return EEG_CHANNELS.map((name, ci) => {
      const points: { x: number; y: number }[] = [];
      let prev: number | null = null;
      for (const f of visible) {
        // a pause in the data (recorder stopped or reconnected) breaks the line instead of drawing a straight bridge over it
        if (prev !== null && f.t - prev > GAP_MS) points.push({ x: (prev - last) / 1000 + 0.001, y: NaN });
        points.push({ x: (f.t - last) / 1000, y: bi < 0 ? f.tot[ci] : f.p[ci * EEG_BANDS.length + bi] });
        prev = f.t;
      }
      return { label: name, color: this.cssColor(ELECTRODE_COLORS[ci]), points };
    });
  });

  /** The two index tiles: the value of the last 40 s and where it stands against the participant's own baseline (computed on the server). */
  readonly tiles = computed(() => {
    const idx = this.state()?.indices;
    this.lang();
    return (['engagement', 'cognitiveLoad'] as const).map((key) => {
      const i = idx?.[key];
      const level = i?.level ?? null;
      const status = level ? 'LEVEL_' + level.toUpperCase() : 'REF_' + (idx?.reference === 'ready' ? 'NONE' : (idx?.reference ?? 'none').toUpperCase());
      return {
        key,
        value: i?.value ?? null,
        level,
        word: this.translate.instant('EEG_LIVE.' + status),
        limits: i?.median == null ? '' : this.translate.instant('EEG_LIVE.REF_LINE', { median: this.fmt(i.median), low: this.fmt(i.low), high: this.fmt(i.high) }),
      };
    });
  });

  /** The participant's last activity as one line ("Code: fajl X, pre 12 s"), or null when nothing is known. */
  readonly activity = computed(() => {
    const a = this.state()?.lastActivity;
    this.lang();
    if (!a) return null;
    const label = this.translate.instant('EEG_LIVE.ACT_' + a.kind);
    const secs = Math.max(0, Math.round(a.ageMs / 1000));
    const age = secs < 90 ? this.translate.instant('EEG_LIVE.ACT_AGO_SECONDS', { s: secs }) : this.translate.instant('EEG_LIVE.ACT_AGO_MINUTES', { m: Math.round(secs / 60) });
    return { color: activityColorVar(a.kind), label, detail: a.detail, age };
  });

  ngOnInit(): void {
    void this.svc.start();
    const clock = setInterval(() => this.now.set(Date.now()), 1000);
    const sub = this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    this.destroyRef.onDestroy(() => {
      clearInterval(clock);
      sub.unsubscribe();
    });
  }

  toggleMonitoring(): void {
    this.switching.set(true);
    this.svc.setMonitoring(!this.monitoring());
    // the server confirms with the next state message; this only guards against a double click and a lost message
    setTimeout(() => this.switching.set(false), 1500);
  }

  setBand(v: unknown): void {
    this.band.set(String(v) as BandChoice);
  }

  fmt(n: number | null, digits = 2): string {
    if (n == null) return '-';
    const t = n.toFixed(digits);
    return this.translate.currentLang === 'en' ? t : t.replace('.', ',');
  }

  seconds(ms: number | null): string {
    if (ms == null) return '-';
    const t = (ms / 1000).toFixed(1);
    return this.translate.currentLang === 'en' ? t : t.replace('.', ',');
  }

  /** Chart.js needs a resolved colour, not a var(...) reference. */
  private cssColor(value: string): string {
    const m = /^var\((--[\w-]+)\)$/.exec(value);
    if (!m) return value;
    return getComputedStyle(document.documentElement).getPropertyValue(m[1]).trim() || '#888888';
  }
}
