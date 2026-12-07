import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { VariableRole, VariableScale, VariableSource } from '../services/admin-api.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { ResearchDesignStore } from './research-design-store.service';

/** The four roles of the lecture ("Tri vrste promenljivih, tri strategije"): factor, response, constant and blocking variable. */
const LECTURE_ROLES: VariableRole[] = ['INDEPENDENT', 'DEPENDENT', 'CONTROL', 'BLOCKING'];
const SCALES: VariableScale[] = ['NOMINAL', 'ORDINAL', 'INTERVAL', 'RATIO'];
const SOURCES: VariableSource[] = ['SUBJECTS', 'OBJECTS', 'ENVIRONMENT', 'TIME'];

/**
 * The variables of the study, in the terms of the ESI lecture: factor (nezavisna) with its treatments, response variable (zavisna) with
 * its scale, parameter held constant, and blocking variable. For a constant or a blocking variable the source of the variation is
 * recorded (subjects, objects, environment, time). Unknown variables are not listed: they are handled by random assignment.
 * MODERATOR / MEDIATOR / COVARIATE variables saved earlier stay visible and editable but are no longer offered for a new variable.
 * The whole step can be skipped.
 */
@Component({
  selector: 'app-variables-section',
  standalone: true,
  imports: [FormsModule, TranslateModule, SelectComponent],
  templateUrl: './variables-section.component.html',
  styleUrl: './research-design-sections.scss',
})
export class VariablesSectionComponent {
  private translate = inject(TranslateService);
  readonly store = inject(ResearchDesignStore);

  private readonly lang = signal(this.translate.currentLang || 'sr');
  readonly newRole = signal<VariableRole>('INDEPENDENT');
  /** Text being typed into each variable's "add level" field, by variable index. */
  readonly levelDraft = signal<Record<number, string | undefined>>({});
  readonly strategyRows = ['FACTOR', 'CONSTANT', 'BLOCK', 'RANDOM'] as const;
  readonly showStrategies = signal(false);

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
  }

  readonly roleOptions = computed<SelectOption[]>(() => {
    this.lang();
    return LECTURE_ROLES.map((r) => ({ value: r, label: this.translate.instant('RESEARCH_DESIGN.VAR_ROLE.' + r) }));
  });

  /** The role dropdown of one variable: the four roles, plus its own role when it is one of the older ones. */
  rolesFor(role: VariableRole): SelectOption[] {
    const base = this.roleOptions();
    return LECTURE_ROLES.includes(role) ? base : [...base, { value: role, label: this.translate.instant('RESEARCH_DESIGN.VAR_ROLE.' + role) }];
  }

  readonly scaleOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('RESEARCH_DESIGN.NOT_SPECIFIED') },
      ...SCALES.map((s) => ({ value: s, label: this.translate.instant('RESEARCH_DESIGN.VAR_SCALE.' + s) })),
    ];
  });

  readonly sourceOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [
      { value: '', label: this.translate.instant('RESEARCH_DESIGN.NOT_SPECIFIED') },
      ...SOURCES.map((s) => ({ value: s, label: this.translate.instant('RESEARCH_DESIGN.VAR_SOURCE.' + s) })),
    ];
  });

  setDraft(i: number, text: string): void {
    this.levelDraft.update((d) => ({ ...d, [i]: text }));
  }

  addLevel(i: number): void {
    const text = (this.levelDraft()[i] ?? '').trim();
    if (!text) return;
    const current = this.store.variables()[i];
    if (!current.levels.some((l) => l.toLowerCase() === text.toLowerCase()) && current.levels.length < 20) {
      this.store.patchVariable(i, { levels: [...current.levels, text.slice(0, 100)] });
    }
    this.setDraft(i, '');
  }

  removeLevel(i: number, level: string): void {
    this.store.patchVariable(i, { levels: this.store.variables()[i].levels.filter((l) => l !== level) });
  }

  onRole(i: number, value: string | number): void {
    this.store.patchVariable(i, { role: value as VariableRole });
  }

  onScale(i: number, value: string | number): void {
    this.store.patchVariable(i, { scale: value === '' ? null : (value as VariableScale) });
  }

  onSource(i: number, value: string | number): void {
    this.store.patchVariable(i, { source: value === '' ? null : (value as VariableSource) });
  }

  /** Whether the "how is it measured" field means: how it is varied / measured / held / measured before assignment. */
  measurementKey(role: VariableRole): string {
    return role === 'INDEPENDENT' ? 'VAR_MEASUREMENT_FACTOR'
      : role === 'DEPENDENT' ? 'VAR_MEASUREMENT_RESPONSE'
      : role === 'CONTROL' ? 'VAR_MEASUREMENT_CONSTANT'
      : role === 'BLOCKING' ? 'VAR_MEASUREMENT_BLOCK'
      : 'VAR_MEASUREMENT';
  }
}
