import { Component, computed, inject, signal } from '@angular/core';
import { TranslateModule } from '@ngx-translate/core';
import { ResearchDesignStore } from './research-design-store.service';

type Question = 'factors' | 'combos' | 'random' | 'each' | 'strong' | 'objects' | 'order';
type Outcome = 'FACTORIAL' | 'FRACTIONAL' | 'QUASI' | 'RBD' | 'D1' | 'D2' | 'D4' | 'D5';

interface Step {
  question: Question;
  answer: boolean;
}

/** The decision tree of the lecture ("Vodič za izbor eksperimentalnog dizajna", slide 43), as a few yes/no questions. */
const NEXT: Record<Question, { yes: Question | Outcome; no: Question | Outcome }> = {
  factors: { yes: 'combos', no: 'random' }, // yes = two or more factors
  combos: { yes: 'FACTORIAL', no: 'FRACTIONAL' },
  random: { yes: 'each', no: 'QUASI' },
  each: { yes: 'objects', no: 'strong' },
  strong: { yes: 'RBD', no: 'D1' },
  objects: { yes: 'order', no: 'D2' },
  order: { yes: 'D4', no: 'D5' },
};

const QUESTIONS: Question[] = ['factors', 'combos', 'random', 'each', 'strong', 'objects', 'order'];
const isQuestion = (v: string): v is Question => QUESTIONS.includes(v as Question);

/**
 * "Help me choose a design": walks the lecture's decision tree and, at the end, recommends a design and can write the matching
 * choices (approach, factor structure, layout, named design, random assignment) into the design. Nothing is saved until the
 * researcher saves the design; every field can still be changed by hand.
 */
@Component({
  selector: 'app-design-guide',
  standalone: true,
  imports: [TranslateModule],
  templateUrl: './design-guide.component.html',
  styleUrl: './research-design-sections.scss',
})
export class DesignGuideComponent {
  private readonly store = inject(ResearchDesignStore);

  readonly open = signal(false);
  readonly steps = signal<Step[]>([]);
  readonly applied = signal(false);

  /** The question being asked, or the outcome once the tree ends. */
  private readonly position = computed<Question | Outcome>(() => {
    let at: Question | Outcome = 'factors';
    for (const s of this.steps()) {
      if (!isQuestion(at)) break;
      at = s.answer ? NEXT[at].yes : NEXT[at].no;
    }
    return at;
  });

  readonly question = computed<Question | null>(() => {
    const p = this.position();
    return isQuestion(p) ? p : null;
  });

  readonly outcome = computed<Outcome | null>(() => {
    const p = this.position();
    return isQuestion(p) ? null : p;
  });

  toggle(): void {
    this.open.update((o) => !o);
    if (!this.open()) this.restart();
  }

  answer(value: boolean): void {
    const q = this.question();
    if (!q) return;
    this.steps.update((s) => [...s, { question: q, answer: value }]);
    this.applied.set(false);
  }

  back(): void {
    this.steps.update((s) => s.slice(0, -1));
    this.applied.set(false);
  }

  restart(): void {
    this.steps.set([]);
    this.applied.set(false);
  }

  /** Writes the recommended choices into the design (not saved yet). */
  apply(): void {
    const o = this.outcome();
    if (!o) return;
    const s = this.store;
    switch (o) {
      case 'FACTORIAL':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'FACTORIAL', assignmentMode: 'RANDOM' });
        break;
      case 'FRACTIONAL':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'FRACTIONAL', assignmentMode: 'RANDOM' });
        break;
      case 'QUASI':
        s.patchDesign({ approach: 'QUASI_EXPERIMENTAL', assignmentMode: 'MANUAL' });
        break;
      case 'RBD':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'SINGLE_FACTOR', subjectDesign: 'BETWEEN', timeDimension: 'CROSS_SECTIONAL', namedDesign: null, assignmentMode: 'RANDOM' });
        break;
      case 'D1':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'SINGLE_FACTOR', assignmentMode: 'RANDOM' });
        s.applyNamedDesign('D1_BETWEEN_ONE_OBJECT');
        break;
      case 'D2':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'SINGLE_FACTOR', assignmentMode: 'RANDOM' });
        s.applyNamedDesign('D2_WITHIN_ONE_OBJECT');
        break;
      case 'D4':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'SINGLE_FACTOR', assignmentMode: 'RANDOM' });
        s.applyNamedDesign('D4_AB_BLOCKED');
        break;
      case 'D5':
        s.patchDesign({ approach: 'EXPERIMENTAL', factorStructure: 'SINGLE_FACTOR', assignmentMode: 'RANDOM' });
        s.applyNamedDesign('D5_CROSSOVER');
        break;
    }
    this.applied.set(true);
  }
}
