import { Component, OnInit, computed, inject, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { AuthService } from '../services/auth.service';
import { ScopeService } from '../services/scope.service';
import { ResearchesStoreService } from '../services/researches-store.service';
import { StudyConfigStoreService } from '../services/study-config-store.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';

@Component({
  selector: 'app-dashboard-shell',
  standalone: true,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, TranslateModule, SelectComponent],
  templateUrl: './dashboard-shell.component.html',
  styleUrl: './dashboard-shell.component.scss',
})
export class DashboardShellComponent implements OnInit {
  private auth = inject(AuthService);
  private router = inject(Router);
  private translate = inject(TranslateService);
  readonly store = inject(ResearchesStoreService);
  readonly scope = inject(ScopeService);

  // Results menu is configurable per research (2026-08-19) — which instrument items appear, and
  // the REI item's label, depend on that research's Study/Task Configuration. The actual data now
  // lives in the shared StudyConfigStoreService (2026-08-20 bug fix) instead of a private copy
  // here, so a Configuration-page save is reflected immediately without needing a research switch.
  private readonly lang = signal(this.translate.currentLang || 'sr');
  readonly studyConfigStore = inject(StudyConfigStoreService);
  // A PROTOCOL research (researcher-defined step list) shows a module's pages only when its protocol
  // contains that step; a CLASSIC research keeps the original per-switch behavior unchanged.
  readonly isProtocol = this.studyConfigStore.isProtocol;
  // A protocol research has NASA-TLX results when it has a NASA-TLX step, or when its Code Review step runs the scale after every session.
  readonly showTlxResults = computed(() =>
    this.isProtocol() ? this.studyConfigStore.hasStep('NASA_TLX') || this.studyConfigStore.protocolTaskKind() === 'CODE_REVIEW' : this.studyConfigStore.usesTlx());
  // The results of the laboratory sessions (decision, time, NASA-TLX, EEG ...) of every participant: only for the laboratory design.
  readonly showSessionResults = computed(() => this.isProtocol() && this.studyConfigStore.protocolLabMode());
  readonly showReiResults = computed(() =>
    this.isProtocol() ? this.studyConfigStore.hasStep('REI40') : this.studyConfigStore.usesPsychTests());
  readonly showBigFiveResults = computed(() =>
    this.isProtocol() ? this.studyConfigStore.hasStep('BIGFIVE') : this.studyConfigStore.usesPsychTests());
  readonly showConsentNav = computed(() =>
    this.isProtocol() ? this.studyConfigStore.hasStep('CONSENT') : this.studyConfigStore.usesConsentForm());
  // The "Zadatak" page defines / shows the research's task. A PROTOCOL research gets it when its experiment step has a task kind
  // that is configured there (every kind except the free-text "Other").
  readonly showTaskConfigNav = computed(() =>
    !this.isProtocol() || ['GENERIC_TASK', 'GOOGLE_FORM', 'CODE_REVIEW', 'SHEETS', 'CODING'].includes(this.studyConfigStore.protocolTaskKind() ?? ''));
  readonly showRAnalysisResults = this.studyConfigStore.showRAnalysisResults;
  // Task-app submissions (2026-09-14) — download-only Results page, shown for a GENERIC-type
  // research the same way R analiza is shown for a GOOGLE_FORMS one (both derive off taskType).
  readonly showGenericTaskResults = computed(() => this.isProtocol()
    ? this.studyConfigStore.protocolTaskKind() === 'GENERIC_TASK'
    : this.studyConfigStore.taskType() === 'GENERIC');
  // Demographic Questionnaire (2026-10-01) — drives both the config-nav entry and the
  // Results-menu item; same underlying signal, usesDemographics fails closed on a fetch error.
  readonly showDemographicQuestionsNav = computed(() =>
    this.isProtocol() ? this.studyConfigStore.hasStep('DEMOGRAPHIC') : this.studyConfigStore.usesDemographics());
  readonly showDemographicResults = this.showDemographicQuestionsNav;
  /** Researcher-authored questionnaires exist only in a PROTOCOL research that has such a step; a research with a Code Review task also lists its post-session questionnaire here. */
  readonly showQuestionnaireResults = computed(() => this.isProtocol() && (this.studyConfigStore.hasStep('QUESTIONNAIRE') || this.studyConfigStore.protocolTaskKind() === 'CODE_REVIEW'));
  /** Times of a review queue (one person reviews several PRs one after another): only a PROTOCOL research whose Code Review step has a queue. */
  readonly showReviewTimesResults = computed(() => this.isProtocol() && this.studyConfigStore.protocolHasReviewQueue());
  readonly showResultsGroup = computed(() =>
    this.showSessionResults() || this.showReviewTimesResults() || this.showTlxResults() || this.showReiResults() || this.showBigFiveResults() || this.showRAnalysisResults()
    || this.showGenericTaskResults() || this.showDemographicResults() || this.showQuestionnaireResults());

  readonly rei40NavLabel = computed(() => {
    this.lang();
    return this.studyConfigStore.rei40Variant() === 'short'
      ? this.translate.instant('NAV.RESULTS_REI40_SHORT')
      : this.translate.instant('NAV.RESULTS_REI40');
  });

  readonly researcher = this.auth.researcher;
  readonly isSuperAdmin = computed(() => this.researcher()?.isSuperAdmin ?? false);
  readonly researches = this.store.researches;

  // Superadmin picks from every research; a scoped researcher assigned to more than one picks
  // from just their own set (Phase B, 2026-08-18 — was always a single locked research before).
  readonly researchOptions = computed<SelectOption[]>(() => {
    if (this.isSuperAdmin()) {
      return this.researches().map((r) => ({ value: r.id, label: r.name }));
    }
    return (this.researcher()?.researches ?? []).map((r) => ({ value: r.id, label: r.name }));
  });

  readonly showPicker = computed(() => this.isSuperAdmin() || (this.researcher()?.researches.length ?? 0) > 1);

  /**
   * The menu is grouped (Preparation, Running, Results, Administration) and only one group is open at a time. The group of the page the
   * researcher is on opens by itself, so the current page is always visible in the menu.
   */
  readonly openGroup = signal<string | null>(null);

  /** The left menu can be pulled in so the page gets the whole width (small laptop screens). The choice is remembered in this browser. */
  readonly navHidden = signal(DashboardShellComponent.readNavHidden());
  toggleNav(): void {
    const next = !this.navHidden();
    this.navHidden.set(next);
    try { localStorage.setItem('admin-nav-hidden', next ? '1' : '0'); } catch { /* the choice just is not remembered */ }
  }
  private static readNavHidden(): boolean {
    try { return localStorage.getItem('admin-nav-hidden') === '1'; } catch { return false; }
  }

  toggleGroup(key: string): void {
    this.openGroup.set(this.openGroup() === key ? null : key);
  }

  private static groupOf(url: string): string | null {
    const path = url.split('?')[0].replace(/^\//, '').split('/')[0];
    if (['design', 'protocol', 'questionnaires', 'task-config', 'consent-form', 'demographic-questions', 'configuration', 'study-wizard'].includes(path)) return 'setup';
    if (['protocol-participants', 'participants', 'import', 'lab-sessions', 'sheets', 'booking', 'code', 'experimental-sessions', 'eeg-live', 'calendar'].includes(path)) return 'run';
    if (path === 'results') return 'results';
    if (['researches', 'researchers'].includes(path)) return 'admin';
    return null;
  }

  constructor() {
    const open = DashboardShellComponent.groupOf(this.router.url);
    if (open) this.openGroup.set(open);
    this.router.events.pipe(filter((e): e is NavigationEnd => e instanceof NavigationEnd)).subscribe((e) => {
      const g = DashboardShellComponent.groupOf(e.urlAfterRedirects);
      if (g) this.openGroup.set(g);
    });
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) this.studyConfigStore.load(id);
    });
  }

  async ngOnInit(): Promise<void> {
    const r = this.researcher();
    if (!r) return;

    if (r.isSuperAdmin) {
      await this.store.ensureLoaded();
      const list = this.store.researches();
      // Also when the remembered research is not in this database (e.g. the lab database holds a single one).
      if (list.length && !list.some((res) => res.id === this.scope.selectedResearchId())) {
        this.scope.select(list[0].id);
      }
    } else if (r.researches.length === 1) {
      // Exactly one assignment — same auto-select convenience as before Phase B, no picker
      // needed.
      this.scope.select(r.researches[0].id);
    } else if (r.researches.length > 1) {
      // Several assignments — default to the first, but let the picker below switch it.
      const current = this.scope.selectedResearchId();
      const stillValid = current != null && r.researches.some((res) => res.id === current);
      if (!stillValid) this.scope.select(r.researches[0].id);
    } else {
      this.scope.select(null);
    }
  }

  onResearchChange(value: string | number): void {
    this.scope.select(Number(value));
  }

  logout(): void {
    this.auth.logout();
    this.router.navigate(['/login']);
  }
}
