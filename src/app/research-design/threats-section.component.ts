import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { ResearchThreatData, ThreatStrategy, ValidityType } from '../services/admin-api.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { ResearchDesignStore } from './research-design-store.service';

const TYPES: ValidityType[] = ['INTERNAL', 'EXTERNAL', 'CONSTRUCT', 'CONCLUSION'];
const STRATEGIES: ThreatStrategy[] = ['RANDOMIZATION', 'BLOCKING', 'CONSTANCY', 'BETWEEN_SUBJECTS', 'ISOLATION', 'BLINDING', 'ACCEPTED'];

/** Examples of the lecture: the threats the TDD and the nudging studies answered through their design, and the usual threats of lecture 8. */
const EXAMPLES: { type: ValidityType; key: string; strategy: ThreatStrategy | null }[] = [
  { type: 'INTERNAL', key: 'SELECTION', strategy: 'RANDOMIZATION' },
  { type: 'INTERNAL', key: 'DIFFICULTY', strategy: 'BLOCKING' },
  { type: 'INTERNAL', key: 'FATIGUE', strategy: 'CONSTANCY' },
  { type: 'INTERNAL', key: 'LEARNING', strategy: 'BETWEEN_SUBJECTS' },
  { type: 'INTERNAL', key: 'DIFFUSION', strategy: 'ISOLATION' },
  { type: 'INTERNAL', key: 'RIVALRY', strategy: 'BLINDING' },
  { type: 'CONSTRUCT', key: 'LANGUAGE', strategy: 'CONSTANCY' },
  { type: 'CONCLUSION', key: 'SAMPLE', strategy: null },
  { type: 'EXTERNAL', key: 'STUDENTS', strategy: 'ACCEPTED' },
  { type: 'CONSTRUCT', key: 'MONO', strategy: null },
];

/**
 * Threats to validity and the design decision that answers each one (ESI lecture, "Pretnje rešene dizajnom"). The strategies are the
 * ones of the lecture: randomization, blocking / balancing, constancy, between-subjects, isolation, blinding, or a threat that is
 * accepted knowingly. The list is a record of the design; nothing here changes how the platform runs the study.
 */
@Component({
  selector: 'app-threats-section',
  standalone: true,
  imports: [FormsModule, TranslateModule, SelectComponent],
  templateUrl: './threats-section.component.html',
  styleUrl: './research-design-sections.scss',
})
export class ThreatsSectionComponent {
  private translate = inject(TranslateService);
  readonly store = inject(ResearchDesignStore);

  private readonly lang = signal(this.translate.currentLang || 'sr');

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
  }

  readonly typeOptions = computed<SelectOption[]>(() => {
    this.lang();
    return TYPES.map((t) => ({ value: t, label: this.translate.instant('RESEARCH_DESIGN.VALIDITY.' + t) }));
  });

  readonly strategyOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('RESEARCH_DESIGN.NOT_SPECIFIED') },
      ...STRATEGIES.map((s) => ({ value: s, label: this.translate.instant('RESEARCH_DESIGN.THREAT_STRATEGY.' + s) })),
    ];
  });

  setType(i: number, v: string | number): void {
    this.store.patchThreat(i, { validityType: v as ValidityType });
  }

  setStrategy(i: number, v: string | number): void {
    this.store.patchThreat(i, { strategy: v === '' ? null : (v as ThreatStrategy) });
  }

  /** Adds the lecture's examples that are not in the list yet (compared by their text in the current language). */
  addExamples(): void {
    const have = new Set(this.store.threats().map((t) => t.threat.trim().toLowerCase()));
    const room = 30 - this.store.threats().length;
    const rows: Partial<ResearchThreatData>[] = EXAMPLES.map((e) => ({
      validityType: e.type,
      threat: this.translate.instant(`RESEARCH_DESIGN.THREAT_EXAMPLE.${e.key}.THREAT`),
      decision: this.translate.instant(`RESEARCH_DESIGN.THREAT_EXAMPLE.${e.key}.DECISION`),
      strategy: e.strategy,
    })).filter((r) => !have.has(String(r.threat).trim().toLowerCase()));
    for (const r of rows.slice(0, Math.max(0, room))) this.store.addThreat(r);
  }
}
