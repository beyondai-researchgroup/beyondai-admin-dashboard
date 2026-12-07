import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { HypothesisDirection } from '../services/admin-api.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { ResearchDesignStore } from './research-design-store.service';

/**
 * The research question and the formal hypotheses (ESI lecture, 4. Od hipoteze do dizajna): the question turns the goal into something
 * measurable, each hypothesis is a null statement (no difference, no effect) and an alternative one, two-sided unless a direction is
 * argued for. The older free-text "hypotheses" field is shown only when a research already has text in it.
 */
@Component({
  selector: 'app-question-section',
  standalone: true,
  imports: [FormsModule, TranslateModule, SelectComponent],
  templateUrl: './question-section.component.html',
  styleUrl: './research-design-sections.scss',
})
export class QuestionSectionComponent {
  private translate = inject(TranslateService);
  readonly store = inject(ResearchDesignStore);

  private readonly lang = signal(this.translate.currentLang || 'sr');

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
  }

  readonly directionOptions = computed<SelectOption[]>(() => {
    this.lang();
    return (['TWO_SIDED', 'ONE_SIDED'] as HypothesisDirection[]).map((d) => ({
      value: d,
      label: this.translate.instant('RESEARCH_DESIGN.HYP_DIRECTION.' + d),
    }));
  });

  setDirection(i: number, v: string | number): void {
    this.store.patchHypothesis(i, { direction: v as HypothesisDirection });
  }
}
