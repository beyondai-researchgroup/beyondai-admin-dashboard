import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, LabSession, ProtocolTimeline } from '../../services/admin-api.service';
import { ScopeService } from '../../services/scope.service';
import { LoadingSpinnerComponent } from '../../shared/loading-spinner/loading-spinner.component';
import { SessionResultComponent } from '../../protocol-participants/session-result.component';
import { EegSessionViewComponent } from '../../participants/eeg-session-view/eeg-session-view.component';
import { CONDITION_OF_SESSION } from '../results-sessions/results-sessions.component';

/** The full result of one laboratory session of one participant (decision, times, scales, questionnaire, EEG), with a switch between the sessions. */
@Component({
  selector: 'app-session-details',
  standalone: true,
  imports: [RouterLink, TranslateModule, LoadingSpinnerComponent, SessionResultComponent, EegSessionViewComponent],
  templateUrl: './session-details.component.html',
  styleUrl: './session-details.component.scss',
})
export class SessionDetailsComponent {
  private api = inject(AdminApiService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private translate = inject(TranslateService);
  readonly scope = inject(ScopeService);

  readonly participantId = signal('');
  readonly selectedId = signal<number | null>(null);
  readonly timeline = signal<ProtocolTimeline | null>(null);
  readonly loading = signal(true);
  readonly failed = signal(false);
  private readonly lang = signal(this.translate.currentLang || 'sr');

  /** The review sessions with a real review (the Intro is not a study condition and has no EEG). */
  readonly sessions = computed<LabSession[]>(() => (this.timeline()?.lab?.sessions ?? []).filter((s) => s.sessionId !== 1));
  readonly current = computed(() => {
    const list = this.sessions();
    return list.find((s) => s.sessionId === this.selectedId()) ?? list.find((s) => s.state === 'FINISHED') ?? list[0] ?? null;
  });

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    const pid = this.route.snapshot.paramMap.get('participantId') ?? '';
    this.participantId.set(pid);
    const q = Number(this.route.snapshot.queryParamMap.get('session'));
    if (Number.isInteger(q) && q > 0) this.selectedId.set(q);
    void this.load();
    const timer = setInterval(() => { if (!document.hidden) void this.load(true); }, 15000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  async load(silent = false): Promise<void> {
    const rid = this.scope.selectedResearchId();
    if (rid == null) { this.loading.set(false); return; }
    if (!silent) this.loading.set(true);
    try {
      this.timeline.set(await this.api.getProtocolTimeline(rid, this.participantId()));
      this.failed.set(false);
    } catch {
      if (!silent) this.failed.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  select(sessionId: number): void {
    this.selectedId.set(sessionId);
    void this.router.navigate([], { relativeTo: this.route, queryParams: { session: sessionId }, replaceUrl: true });
  }

  conditionLabel(sessionId: number): string {
    this.lang();
    return this.translate.instant('RESULTS_TLX.CONDITION_' + (CONDITION_OF_SESSION[sessionId] ?? 'AI'));
  }
}
