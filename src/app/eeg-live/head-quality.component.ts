import { Component, computed, input } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { EEG_CHANNELS, EegChannel } from './eeg-live.service';

type Level = 'good' | 'fair' | 'poor' | 'unknown';

/**
 * Three levels, the same colours the Emotiv app uses: green, yellow-orange, red.
 * Cortex reports 0..4 per electrode: 4 is good, 2-3 fair, 0-1 poor (null = not known yet).
 */
function levelOf(q: number | null | undefined): Level {
  if (q == null) return 'unknown';
  if (q >= 4) return 'good';
  if (q >= 2) return 'fair';
  return 'poor';
}

const POSITIONS: Record<EegChannel, { x: number; y: number }> = {
  AF3: { x: 80, y: 66 },
  AF4: { x: 140, y: 66 },
  T7: { x: 34, y: 132 },
  T8: { x: 186, y: 132 },
  Pz: { x: 110, y: 204 },
};

/**
 * Where the five Insight electrodes sit on the head (seen from above, nose up), coloured by contact quality, with the same
 * information as words in a list next to it, so the state never depends on colour alone.
 */
@Component({
  selector: 'app-head-quality',
  standalone: true,
  imports: [TranslateModule],
  template: `
    <div class="hq">
      <svg class="hq__head" viewBox="0 0 220 250" role="img" [attr.aria-label]="'EEG_LIVE.HEAD_LABEL' | translate">
        <ellipse class="hq__skull" cx="110" cy="132" rx="88" ry="98" />
        <path class="hq__skull" d="M92 38 L110 10 L128 38" />
        <ellipse class="hq__ear" cx="20" cy="132" rx="7" ry="20" />
        <ellipse class="hq__ear" cx="200" cy="132" rx="7" ry="20" />
        @for (e of electrodes(); track e.name) {
          <g [attr.transform]="'translate(' + e.x + ',' + e.y + ')'">
            <circle class="hq__node" [class]="'hq__node hq__node--' + e.level" r="19" />
            <text class="hq__name" text-anchor="middle" dy="4">{{ e.name }}</text>
          </g>
        }
      </svg>
      <ul class="hq__list">
        @for (e of electrodes(); track e.name) {
          <li>
            <span class="hq__dot" [class]="'hq__dot hq__dot--' + e.level"></span>
            <strong>{{ e.name }}</strong>
            <span class="hq__word">{{ 'EEG_LIVE.Q_' + e.level.toUpperCase() | translate }}</span>
          </li>
        }
      </ul>
    </div>
  `,
  styles: `
    :host { display: block; }
    .hq { display: flex; align-items: center; gap: 18px; flex-wrap: wrap; }
    .hq__head { width: 200px; max-width: 100%; height: auto; flex-shrink: 0; }
    .hq__skull { fill: var(--color-surface-alt); stroke: var(--color-border-strong); stroke-width: 2; }
    .hq__ear { fill: var(--color-surface-alt); stroke: var(--color-border-strong); stroke-width: 2; }
    .hq__node { stroke-width: 3; transition: fill 0.3s, stroke 0.3s; }
    .hq__node--good { fill: var(--eeg-good); stroke: var(--eeg-good); }
    .hq__node--fair { fill: var(--eeg-fair); stroke: var(--eeg-fair); }
    .hq__node--poor { fill: var(--eeg-poor); stroke: var(--eeg-poor); }
    .hq__node--unknown { fill: var(--color-surface); stroke: var(--color-border-strong); stroke-dasharray: 2 3; }
    .hq__name { font-size: 12px; font-weight: 700; fill: #111; font-family: var(--font-body); pointer-events: none; }
    .hq__node--unknown ~ .hq__name { fill: var(--color-text); }
    .hq__list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 10px; min-width: 150px; flex: 1; }
    .hq__list li { display: flex; align-items: center; gap: 10px; font-size: 14px; color: var(--color-text); }
    .hq__word { color: var(--color-text-secondary); margin-left: auto; }
    .hq__dot { width: 12px; height: 12px; border-radius: 50%; border: 2px solid transparent; flex-shrink: 0; }
    .hq__dot--good { background: var(--eeg-good); }
    .hq__dot--fair { background: var(--eeg-fair); }
    .hq__dot--poor { background: var(--eeg-poor); }
    .hq__dot--unknown { border-color: var(--color-border-strong); border-style: dotted; }
  `,
})
export class HeadQualityComponent {
  /** Contact quality per electrode, 0 to 4 (null = unknown). */
  readonly channels = input<Partial<Record<EegChannel, number | null>> | null>(null);

  /** The colour the server settled on per electrode (hysteresis); without it the colour comes from the value alone. */
  readonly levels = input<Partial<Record<EegChannel, 'good' | 'fair' | 'poor' | null>> | null>(null);

  readonly electrodes = computed(() =>
    EEG_CHANNELS.map((name) => ({ name, ...POSITIONS[name], level: this.levels()?.[name] ?? levelOf(this.channels()?.[name]) }))
  );
}
