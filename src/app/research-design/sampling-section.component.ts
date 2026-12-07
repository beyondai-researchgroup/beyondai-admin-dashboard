import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { SamplingStrategy } from '../services/admin-api.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { ResearchDesignStore } from './research-design-store.service';

const STRATEGIES: SamplingStrategy[] = ['CONVENIENCE', 'SIMPLE_RANDOM', 'STRATIFIED', 'SYSTEMATIC', 'CLUSTER', 'SNOWBALL', 'QUOTA'];

/**
 * Who takes part (ESI lecture 6, "Randomizacija, uzorkovanje i validnost"): the target population, how the sample is chosen
 * (random selection supports generalization, convenience samples such as the students of a course are the usual case in software
 * engineering) and the planned number of participants.
 */
@Component({
  selector: 'app-sampling-section',
  standalone: true,
  imports: [FormsModule, TranslateModule, SelectComponent],
  templateUrl: './sampling-section.component.html',
  styleUrl: './research-design-sections.scss',
})
export class SamplingSectionComponent {
  private translate = inject(TranslateService);
  readonly store = inject(ResearchDesignStore);

  private readonly lang = signal(this.translate.currentLang || 'sr');

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
  }

  readonly options = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('RESEARCH_DESIGN.NOT_SPECIFIED') },
      ...STRATEGIES.map((s) => ({ value: s, label: this.translate.instant('RESEARCH_DESIGN.SAMPLING.' + s) })),
    ];
  });

  setStrategy(v: string | number): void {
    this.store.patchDesign({ samplingStrategy: v === '' ? null : (v as SamplingStrategy) });
  }

  setSize(raw: string | number | null): void {
    const n = raw === null || raw === '' ? null : Math.trunc(Number(raw));
    this.store.patchDesign({ plannedSampleSize: n !== null && Number.isFinite(n) && n >= 1 ? Math.min(n, 100000) : null });
  }
}
