import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { AdminApiService, ProtocolMatrix, ProtocolMatrixParticipant } from '../../services/admin-api.service';
import { ScopeService } from '../../services/scope.service';
import { LoadingSpinnerComponent } from '../../shared/loading-spinner/loading-spinner.component';
import { SessionResultComponent } from '../../protocol-participants/session-result.component';

/** Which study condition a laboratory session is, from its Sessions.Id (2 classic AI, 3 Report, 4 Hybrid = "AI mode"). */
export const CONDITION_OF_SESSION: Record<number, 'AI' | 'REPORT' | 'HYBRID' | 'INTRO'> = { 1: 'INTRO', 2: 'AI', 3: 'REPORT', 4: 'HYBRID' };

interface SessionRow {
  participantId: string;
  participantCode: string | null;
  groupName: string | null;
  order: number;
  sessionId: number;
  condition: 'AI' | 'REPORT' | 'HYBRID' | 'INTRO';
  prLabel: string | null;
  state: string;
  result: NonNullable<ProtocolMatrixParticipant['lab']>[number]['result'];
}

/**
 * The results of the laboratory sessions of every participant in one table (one row per participant and session): the decision, how long the
 * review took, NASA-TLX, the questionnaire and a glance at the EEG; a click on a row opens the details of that session.
 */
@Component({
  selector: 'app-results-sessions',
  standalone: true,
  imports: [RouterLink, FormsModule, TranslateModule, LoadingSpinnerComponent, SessionResultComponent],
  templateUrl: './results-sessions.component.html',
  styleUrl: './results-sessions.component.scss',
})
export class ResultsSessionsComponent {
  private api = inject(AdminApiService);
  private router = inject(Router);
  private translate = inject(TranslateService);
  readonly scope = inject(ScopeService);

  readonly matrix = signal<ProtocolMatrix | null>(null);
  readonly loading = signal(false);
  readonly failed = signal(false);
  private readonly lang = signal(this.translate.currentLang || 'sr');

  /** all | REPORT | HYBRID | AI */
  readonly conditionFilter = signal<string>('all');
  readonly search = signal('');
  readonly onlyFinished = signal(true);

  readonly allRows = computed<SessionRow[]>(() => {
    const m = this.matrix();
    if (!m) return [];
    const rows: SessionRow[] = [];
    for (const p of m.participants) {
      for (const s of p.lab ?? []) {
        rows.push({
          participantId: p.participantId, participantCode: p.participantCode ?? null, groupName: p.groupName ?? null,
          order: s.order, sessionId: s.sessionId, condition: CONDITION_OF_SESSION[s.sessionId] ?? 'AI',
          prLabel: s.prLabel, state: s.state, result: s.result,
        });
      }
    }
    return rows;
  });

  readonly rows = computed(() => {
    const q = this.search().trim().toLowerCase();
    const cond = this.conditionFilter();
    return this.allRows().filter((r) =>
      (cond === 'all' || r.condition === cond)
      && (!this.onlyFinished() || r.state === 'FINISHED')
      && (!q || r.participantId.toLowerCase().includes(q) || (r.participantCode ?? '').includes(q)));
  });

  /** Conditions that actually occur, for the filter. */
  readonly conditions = computed(() => ['REPORT', 'HYBRID', 'AI'].filter((c) => this.allRows().some((r) => r.condition === c)));

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) void this.load(id);
    });
    // a session ends while the researcher is looking: the table keeps up
    const timer = setInterval(() => {
      const id = this.scope.selectedResearchId();
      if (id != null && !document.hidden) void this.load(id, true);
    }, 10000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  async load(researchId: number, silent = false): Promise<void> {
    if (!silent) this.loading.set(true);
    this.failed.set(false);
    try {
      this.matrix.set(await this.api.getProtocolMatrix(researchId));
    } catch {
      if (!silent) this.failed.set(true);
    } finally {
      if (!silent) this.loading.set(false);
    }
  }

  conditionLabel(code: string): string {
    this.lang();
    return this.translate.instant('RESULTS_TLX.CONDITION_' + code);
  }

  open(r: SessionRow): void {
    void this.router.navigate(['/results/sessions', r.participantId], { queryParams: { session: r.sessionId } });
  }

  trackRow(r: SessionRow): string {
    return r.participantId + ':' + r.sessionId;
  }
}
