import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { NamedDesign } from '../services/admin-api.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { DesignGuideComponent } from './design-guide.component';
import { NAMED_DESIGNS, NAMED_DESIGN_BY_ID } from './named-designs';
import { ResearchDesignStore } from './research-design-store.service';

type OptionField = 'approach' | 'factorStructure' | 'subjectDesign' | 'timeDimension' | 'controlCondition' | 'blinding';

/** i18n group + allowed values per design field (mirrors server/research-design/routes.mjs DESIGN_FIELDS). */
const FIELDS: Record<OptionField, { group: string; values: string[] }> = {
  approach: { group: 'APPROACH', values: ['EXPERIMENTAL', 'QUASI_EXPERIMENTAL', 'CORRELATIONAL', 'DESCRIPTIVE'] },
  factorStructure: { group: 'FACTOR', values: ['SINGLE_FACTOR', 'FACTORIAL', 'FRACTIONAL', 'NESTED'] },
  subjectDesign: { group: 'SUBJECT', values: ['BETWEEN', 'WITHIN', 'MIXED', 'SINGLE_GROUP'] },
  timeDimension: { group: 'TIME', values: ['CROSS_SECTIONAL', 'PRE_POST', 'REPEATED', 'CROSSOVER'] },
  controlCondition: { group: 'CONTROL', values: ['NONE', 'NO_TREATMENT', 'PLACEBO_ACTIVE', 'TREATMENT_AS_USUAL'] },
  blinding: { group: 'BLINDING', values: ['NONE', 'SINGLE', 'DOUBLE'] },
};

/**
 * "What kind of study is this", in the terms of the ESI lecture: approach (controlled experiment / quasi-experiment ...), the structure of
 * the factors, between / within subjects, the time layout (sessions, crossover), the control condition and blinding, and one of the five
 * designs of the lecture with its verdict. A guide walks the lecture's decision tree. Every field is optional ("not specified").
 */
@Component({
  selector: 'app-design-type-section',
  standalone: true,
  imports: [FormsModule, TranslateModule, SelectComponent, DesignGuideComponent],
  templateUrl: './design-type-section.component.html',
  styleUrl: './research-design-sections.scss',
})
export class DesignTypeSectionComponent {
  private translate = inject(TranslateService);
  readonly store = inject(ResearchDesignStore);

  private readonly lang = signal(this.translate.currentLang || 'sr');

  readonly fieldKeys: OptionField[] = ['approach', 'factorStructure', 'subjectDesign', 'timeDimension', 'controlCondition', 'blinding'];
  readonly designs = NAMED_DESIGNS;

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
  }

  readonly options = computed<Record<OptionField, SelectOption[]>>(() => {
    this.lang();
    const out = {} as Record<OptionField, SelectOption[]>;
    for (const key of this.fieldKeys) {
      const f = FIELDS[key];
      const current = this.store.design()[key] as string | null;
      // A value the lecture does not use (e.g. "waiting list") stays selectable only on a research that already has it.
      const values = current && !f.values.includes(current) ? [...f.values, current] : f.values;
      out[key] = [
        { value: '', label: this.translate.instant('RESEARCH_DESIGN.NOT_SPECIFIED') },
        ...values.map((v) => ({ value: v, label: this.translate.instant(`RESEARCH_DESIGN.${f.group}.${v}`) })),
      ];
    }
    return out;
  });

  readonly namedOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('RESEARCH_DESIGN.NOT_SPECIFIED') },
      ...NAMED_DESIGNS.map((d) => ({ value: d.id, label: this.translate.instant(`RESEARCH_DESIGN.NAMED.${d.id}.NAME`) })),
    ];
  });

  /** The chosen one of the five designs, with its matrix and verdict, or null. */
  readonly named = computed(() => {
    const id = this.store.design().namedDesign;
    return id ? NAMED_DESIGN_BY_ID.get(id) ?? null : null;
  });

  group(key: OptionField): string {
    return FIELDS[key].group;
  }

  hasHint(key: OptionField): boolean {
    const v = this.store.design()[key];
    return !!v;
  }

  value(key: OptionField): string {
    return (this.store.design()[key] as string | null) ?? '';
  }

  set(key: OptionField, v: string | number): void {
    this.store.patchDesign({ [key]: v === '' ? null : v } as never);
  }

  setNamed(v: string | number): void {
    this.store.patchDesign({ namedDesign: v === '' ? null : (v as NamedDesign) });
  }

  /** Fills the layout fields that the chosen design implies (the researcher can still change them). */
  applyLayout(): void {
    const id = this.store.design().namedDesign;
    if (id) this.store.applyNamedDesign(id);
  }
}
