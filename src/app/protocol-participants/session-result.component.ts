import { DecimalPipe } from '@angular/common';
import { Component, computed, inject, input, signal } from '@angular/core';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { SessionResult } from '../services/admin-api.service';
import { StudyConfigStoreService } from '../services/study-config-store.service';
import { PostSessionAnswersModalComponent } from '../results/post-session-answers-modal/post-session-answers-modal.component';

/**
 * What a laboratory session produced, shown right after it ends: the decision, how long the review took, the NASA-TLX score, the short
 * questionnaire, the messages to the AI assistant and - the quickest check before the participant leaves - whether the EEG recording arrived and
 * how much of it is usable. `compact` is one line of chips (the list of all participants); the full form adds the details and the comment.
 */
@Component({
  selector: 'app-session-result',
  standalone: true,
  imports: [DecimalPipe, TranslateModule, PostSessionAnswersModalComponent],
  templateUrl: './session-result.component.html',
  styleUrl: './session-result.component.scss',
})
export class SessionResultComponent {
  private translate = inject(TranslateService);
  private store = inject(StudyConfigStoreService);

  readonly result = input.required<SessionResult>();
  /** The session is finished (the review is done), so a missing result means something is still to come. */
  readonly finished = input<boolean>(false);
  readonly compact = input<boolean>(false);

  readonly answersOpen = signal(false);
  /** The research records EEG, so a finished session without a recording is worth a warning. */
  readonly expectsEeg = computed(() => this.store.usesEeg());

  readonly hasAnything = computed(() => {
    const r = this.result();
    return !!(r.decision || r.tlx || r.post || r.chat || r.eeg) || this.finished();
  });

  decisionKey(): string {
    const v = this.result().decision?.value;
    return v === 'Accepted' ? 'SESSION_RESULT.DECISION_ACCEPTED' : v === 'Rejected' ? 'SESSION_RESULT.DECISION_REJECTED' : 'SESSION_RESULT.DECISION_TIMED_OUT';
  }

  /** "12.5" minutes as "12 min 30 s". */
  duration(min: number | null): string {
    if (min == null) return '';
    const m = Math.floor(min);
    const s = Math.round((min - m) * 60);
    return s ? `${m} min ${s} s` : `${m} min`;
  }

  seconds(sec: number): string {
    return this.duration(sec / 60);
  }

  /** The short EEG verdict for the chip: what arrived and how much is usable. */
  eegChipKey(): string {
    const e = this.result().eeg;
    if (!e) return this.finished() && this.expectsEeg() ? 'SESSION_RESULT.EEG_MISSING' : 'SESSION_RESULT.EEG_NONE';
    return e.state === 'UNREADABLE' ? 'SESSION_RESULT.EEG_UNREADABLE' : 'SESSION_RESULT.EEG_RECEIVED';
  }

  eegWarn(): boolean {
    const e = this.result().eeg;
    return (!e && this.finished() && this.expectsEeg()) || e?.state === 'UNREADABLE';
  }

  /** The whole EEG check in one line: the weakest baseline activity, the session and the EEG Quality. */
  eegGlance(): string {
    const e = this.result().eeg;
    if (!e || e.state !== 'RECEIVED') return this.translate.instant(this.eegChipKey());
    const parts: string[] = [];
    if (e.baselineWeakest) parts.push(this.translate.instant('SESSION_RESULT.GLANCE_BASELINE', { n: Math.round(e.baselineWeakest.usableShare), phase: this.phaseLabel(e.baselineWeakest.phase) }));
    if (e.task?.usableShare != null) parts.push(this.translate.instant('SESSION_RESULT.GLANCE_SESSION', { n: Math.round(e.task.usableShare) }));
    if (e.task?.avgEegQuality != null) parts.push(this.translate.instant('SESSION_RESULT.GLANCE_EEGQ', { n: Math.round(e.task.avgEegQuality) }));
    return 'EEG: ' + (parts.length ? parts.join(' · ') : this.translate.instant('SESSION_RESULT.EEG_RECEIVED'));
  }

  /** Green from 90% usable, amber below, red below 50%: a display convention for the glance, not a rule of the study. */
  eegTone(): 'ok' | 'warn' | 'bad' | null {
    const e = this.result().eeg;
    if (!e || e.state !== 'RECEIVED') return this.eegWarn() ? 'warn' : null;
    const shares = [e.baselineMinShare, e.task?.usableShare].filter((v): v is number => v != null);
    if (!shares.length) return null;
    const lowest = Math.min(...shares);
    return lowest >= 90 ? 'ok' : lowest >= 50 ? 'warn' : 'bad';
  }

  phaseLabel(phase: string): string {
    return this.translate.instant('PROTOCOL_PROGRESS.LAB_PHASE_' + phase);
  }

  criterionText(): string {
    const e = this.result().eeg;
    if (!e || e.state !== 'RECEIVED') return '';
    return e.criterion === 'EEG_QUALITY'
      ? this.translate.instant('SESSION_RESULT.CRIT_EEG', { n: e.minEegQuality ?? 90 })
      : this.translate.instant('SESSION_RESULT.CRIT_CONTACT', { n: e.minSignalQuality ?? 50 });
  }

  fmt(iso: string | null | undefined): string {
    return iso ? new Date(iso).toLocaleTimeString() : '';
  }
}
