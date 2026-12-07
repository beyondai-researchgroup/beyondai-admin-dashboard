import { Component, DestroyRef, inject, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, LabSyncStatus } from '../services/admin-api.service';

/**
 * Shown only on a lab server (local database): pull the research from the online database before the sessions and push what happened in
 * the lab back when the researcher asks for it. On every other server the status says "not enabled" and nothing is rendered.
 */
@Component({
  selector: 'app-lab-sync',
  standalone: true,
  imports: [TranslateModule, DatePipe],
  template: `
    @if (status()?.enabled) {
      <section class="sync" data-testid="lab-sync">
        <div class="sync-text">
          <strong>{{ 'LAB_SYNC.TITLE' | translate }}</strong>
          @if (status()!.pulledAt) {
            <span class="muted">{{ 'LAB_SYNC.PULLED_AT' | translate }} {{ status()!.pulledAt | date: 'dd.MM.yyyy. HH:mm' }}</span>
          }
          @if (status()!.pending!.total) {
            <ul class="pending" data-testid="lab-sync-pending">
              @for (p of status()!.pending!.participants; track p.participantId) {
                <li><b>{{ p.participantId }}</b>: {{ kinds(p.tables) }}</li>
              }
            </ul>
          } @else {
            <span class="muted" data-testid="lab-sync-clean">{{ 'LAB_SYNC.NOTHING' | translate }}</span>
          }
          <span class="muted">{{ 'LAB_SYNC.NO_MAIL' | translate }}</span>
          @if (message(); as m) {
            <span class="message" [class.message--bad]="m.bad" data-testid="lab-sync-message">{{ m.text }}</span>
          }
        </div>
        <div class="sync-actions">
          <button type="button" class="btn-primary" data-testid="lab-push" [disabled]="busy() || !status()!.pending!.total" (click)="push()">
            {{ (busy() === 'push' ? 'LAB_SYNC.PUSHING' : 'LAB_SYNC.PUSH') | translate }}
          </button>
          <button type="button" class="btn-ghost" data-testid="lab-pull" [disabled]="busy() || !status()!.researchId" (click)="pull(false)">
            {{ (busy() === 'pull' ? 'LAB_SYNC.PULLING' : 'LAB_SYNC.PULL') | translate }}
          </button>
          @if (unpushed()) {
            <button type="button" class="btn-ghost danger" data-testid="lab-discard" [disabled]="busy()" (click)="discard()">{{ 'LAB_SYNC.DISCARD' | translate }}</button>
          }
        </div>
      </section>
    }
  `,
  styles: [`
    .sync { display: flex; flex-wrap: wrap; gap: 16px; justify-content: space-between; align-items: flex-start; padding: 16px 20px; margin-bottom: 18px;
      background: var(--color-surface); border: 1px solid var(--color-accent); border-radius: var(--radius-card, 12px); }
    .sync-text { display: flex; flex-direction: column; gap: 6px; min-width: 260px; flex: 1; }
    .sync-actions { display: flex; flex-wrap: wrap; gap: 10px; }
    .muted { color: var(--color-text-secondary); font-size: 13px; }
    .pending { margin: 0; padding-left: 18px; font-size: 13.5px; line-height: 1.6; }
    .message { font-size: 13.5px; color: var(--color-accent); }
    .message--bad, .danger { color: var(--color-error); }
  `],
})
export class LabSyncComponent {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);

  /** The local data was replaced: the page around should read it again. */
  readonly changed = output<void>();

  readonly status = signal<LabSyncStatus | null>(null);
  readonly busy = signal<'pull' | 'push' | null>(null);
  readonly unpushed = signal(false);
  readonly message = signal<{ text: string; bad: boolean } | null>(null);

  constructor() {
    void this.refresh();
    const timer = setInterval(() => {
      if (!document.hidden && this.status()?.enabled && !this.busy()) void this.refresh();
    }, 8000);
    inject(DestroyRef).onDestroy(() => clearInterval(timer));
  }

  async refresh(): Promise<void> {
    try {
      this.status.set(await this.api.getLabSyncStatus());
    } catch {
      /* not a superadmin, or the server is restarting */
    }
  }

  kinds(tables: Record<string, number>): string {
    const names = Object.keys(tables).map((t) => this.translate.instant('LAB_SYNC.KIND.' + t) as string);
    return [...new Set(names)].join(', ');
  }

  async push(): Promise<void> {
    this.start('push');
    try {
      const r = await this.api.pushLabResults();
      const skipped = r.skipped.length ? ' ' + this.translate.instant('LAB_SYNC.SKIPPED', { n: r.skipped.length }) : '';
      this.unpushed.set(false);
      this.message.set({ text: this.translate.instant('LAB_SYNC.PUSHED', { n: r.pushed }) + skipped, bad: r.skipped.length > 0 });
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy.set(null);
      await this.refresh();
    }
  }

  async pull(discard: boolean): Promise<void> {
    const researchId = this.status()?.researchId;
    if (!researchId) return;
    this.start('pull');
    try {
      const r = await this.api.pullLabResearch(researchId, discard);
      this.unpushed.set(false);
      this.message.set({ text: this.translate.instant('LAB_SYNC.PULLED', { n: r.participants }), bad: false });
      this.changed.emit();
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy.set(null);
      await this.refresh();
    }
  }

  discard(): void {
    if (confirm(this.translate.instant('LAB_SYNC.DISCARD_CONFIRM'))) void this.pull(true);
  }

  private start(what: 'pull' | 'push'): void {
    this.busy.set(what);
    this.message.set(null);
  }

  private fail(e: unknown): void {
    const code = e instanceof HttpErrorResponse ? (e.error?.error as string | undefined) : undefined;
    if (code === 'UNPUSHED') this.unpushed.set(true);
    const known = ['UNPUSHED', 'REMOTE_UNREACHABLE', 'BUSY'];
    this.message.set({ text: this.translate.instant('LAB_SYNC.ERROR_' + (code && known.includes(code) ? code : 'FAILED')), bad: true });
  }
}
