import { Component, DestroyRef, inject, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { AdminApiService, ProtocolMatrix, ProtocolMatrixParticipant, SessionResult } from '../services/admin-api.service';
import { ScopeService } from '../services/scope.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { SessionResultComponent } from '../protocol-participants/session-result.component';
import { LabSyncComponent } from './lab-sync.component';

type LabRow = NonNullable<ProtocolMatrixParticipant['lab']>[number];

/**
 * Control centre for the laboratory sessions (2026-11): every participant with their two review sessions and what the researcher does next
 * (open the session, let the participant start the review after the baseline). The same actions exist on the participant's own page; here they
 * are in one place and the list refreshes by itself, so the researcher always sees which phase each participant is in.
 */
@Component({
  selector: 'app-lab-sessions',
  standalone: true,
  imports: [RouterLink, TranslateModule, LoadingSpinnerComponent, SessionResultComponent, LabSyncComponent],
  templateUrl: './lab-sessions.component.html',
  styleUrl: './lab-sessions.component.scss',
})
export class LabSessionsComponent {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);
  readonly scope = inject(ScopeService);

  readonly matrix = signal<ProtocolMatrix | null>(null);
  readonly loading = signal(false);
  readonly busyKey = signal<string | null>(null);
  /** Is the EEG device connected right now (null until known)? The baseline cannot start without it when the research uses EEG. */
  readonly eegConnected = signal<boolean | null>(null);
  readonly message = signal<{ participantId: string; key: string; missing: string[] } | null>(null);

  constructor() {
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) void this.load(id);
    });
    const timer = setInterval(() => {
      const id = this.scope.selectedResearchId();
      if (id != null && !document.hidden && this.busyKey() == null) void this.load(id, true);
    }, 4000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  /** The lab database was replaced by a fresh copy: read the list again. */
  reload(): void {
    const id = this.scope.selectedResearchId();
    if (id != null) void this.load(id);
  }

  async load(researchId: number, silent = false): Promise<void> {
    if (!silent) this.loading.set(true);
    try {
      this.matrix.set(await this.api.getProtocolMatrix(researchId));
      // cards that are open keep their full result up to date
      for (const key of this.detailsOpen()) void this.loadFull(key.split(':')[0]);
      try {
        const st = await this.api.getEegLiveStatus();
        this.eegConnected.set(st.available ? st.connected === true : false);
      } catch {
        this.eegConnected.set(false);
      }
    } catch {
      /* the next refresh asks again */
    } finally {
      if (!silent) this.loading.set(false);
    }
  }

  // "Details" on a finished session: the full result card (comment, questionnaire answers, EEG table). The list carries only the short form,
  // so the participant's timeline is read the first time a card is opened and kept for the next ones.
  readonly detailsOpen = signal<Set<string>>(new Set());
  readonly fullResults = signal<Record<string, Record<number, SessionResult>>>({});

  detailsKey(p: ProtocolMatrixParticipant, s: { sessionId: number }): string {
    return p.participantId + ':' + s.sessionId;
  }

  isDetailsOpen(p: ProtocolMatrixParticipant, s: { sessionId: number }): boolean {
    return this.detailsOpen().has(this.detailsKey(p, s));
  }

  fullResultOf(p: ProtocolMatrixParticipant, s: { sessionId: number }): SessionResult | null {
    return this.fullResults()[p.participantId]?.[s.sessionId] ?? null;
  }

  async toggleDetails(p: ProtocolMatrixParticipant, s: { sessionId: number }): Promise<void> {
    const key = this.detailsKey(p, s);
    const open = new Set(this.detailsOpen());
    if (open.has(key)) {
      open.delete(key);
      this.detailsOpen.set(open);
      return;
    }
    open.add(key);
    this.detailsOpen.set(open);
    await this.loadFull(p.participantId);
  }

  /** Reads (again) the full results of one participant's sessions; also called while a card is open, so a late NASA-TLX or EEG upload appears. */
  private async loadFull(participantId: string): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null) return;
    try {
      const t = await this.api.getProtocolTimeline(researchId, participantId);
      const by: Record<number, SessionResult> = {};
      for (const ls of t.lab?.sessions ?? []) if (ls.result) by[ls.sessionId] = ls.result;
      this.fullResults.set({ ...this.fullResults(), [participantId]: by });
    } catch {
      /* the next refresh asks again */
    }
  }

  /** Participants that have laboratory sessions (the protocol has reached the Code Review step for them). */
  withSessions(): ProtocolMatrixParticipant[] {
    return (this.matrix()?.participants ?? []).filter((p) => (p.lab?.length ?? 0) > 0);
  }

  waiting(): ProtocolMatrixParticipant[] {
    return (this.matrix()?.participants ?? []).filter((p) => (p.lab?.length ?? 0) === 0);
  }

  canRelease(s: LabRow): boolean {
    return s.state === 'AWAITING_RELEASE';
  }

  canOpen(s: LabRow): boolean {
    return s.state === 'READY';
  }

  /** Opens a session for the participant (the introduction, session 1 or 2). Nothing is opened in a new tab: their own page follows by itself. */
  async open(p: ProtocolMatrixParticipant, s: { sessionId: number }): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busyKey() != null) return;
    this.busyKey.set(p.participantId + ':' + s.sessionId);
    this.message.set(null);
    const r = await this.api.openLabSession(researchId, p.participantId, s.sessionId);
    this.busyKey.set(null);
    if (!r.ok) {
      const en = (this.translate.currentLang || 'sr') === 'en';
      const known = ['TOO_SOON', 'WAITING_PREVIOUS', 'ALREADY_FINISHED', 'PARTICIPANT_EXCLUDED', 'PREREQUISITES_MISSING', 'EEG_NOT_CONNECTED'];
      this.message.set({
        participantId: p.participantId,
        key: known.includes(r.error) ? 'PROTOCOL_PROGRESS.LAB_ERR_' + r.error : 'PROTOCOL_PROGRESS.LAB_ERR_GENERIC',
        missing: (r.missing ?? []).map((m) => (en ? m.titleEn : m.titleSr)),
      });
    }
    await this.load(researchId, true);
  }

  async release(p: ProtocolMatrixParticipant, s: LabRow): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.busyKey() != null) return;
    this.busyKey.set(p.participantId + ':' + s.sessionId);
    this.message.set(null);
    const r = await this.api.releaseLabSession(researchId, p.participantId, s.sessionId);
    this.busyKey.set(null);
    if (!r.ok) {
      const known = ['SIGNAL_CHECK_NOT_DONE', 'BASELINE_NOT_DONE', 'NOT_OPENED', 'ALREADY_FINISHED'];
      this.message.set({ participantId: p.participantId, key: known.includes(r.error) ? 'PROTOCOL_PROGRESS.LAB_ERR_' + r.error : 'PROTOCOL_PROGRESS.LAB_ERR_GENERIC', missing: [] });
    }
    await this.load(researchId, true);
  }

  isBusy(p: ProtocolMatrixParticipant, s: { sessionId: number }): boolean {
    return this.busyKey() === p.participantId + ':' + s.sessionId;
  }
}
