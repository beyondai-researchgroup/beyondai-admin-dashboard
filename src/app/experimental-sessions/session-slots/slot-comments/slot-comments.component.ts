import { Component, OnDestroy, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { DatePipe, NgTemplateOutlet } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, SessionSlotComment } from '../../../services/admin-api.service';

/**
 * The discussion under a termin: comments by the researchers of the research, each of which can be answered (one level of
 * replies). Every member of the research may write, the author edits, the author or an owner deletes. The server decides
 * (canEdit / canDelete); this component only shows and sends.
 */
@Component({
  selector: 'app-slot-comments',
  standalone: true,
  imports: [TranslateModule, FormsModule, DatePipe, NgTemplateOutlet],
  templateUrl: './slot-comments.component.html',
  styleUrl: './slot-comments.component.scss',
})
export class SlotCommentsComponent implements OnDestroy {
  private api = inject(AdminApiService);
  private translate = inject(TranslateService);

  readonly slotId = input.required<number>();
  readonly comments = input.required<SessionSlotComment[]>();
  /** The list changed on the server: the page reloads the termini. */
  readonly changed = output<void>();

  readonly draft = signal('');
  readonly replyFor = signal<number | null>(null);
  readonly replyDraft = signal('');
  readonly editing = signal<number | null>(null);
  readonly editDraft = signal('');
  readonly busy = signal(false);
  readonly error = signal<string | null>(null);
  readonly avatars = signal<Record<number, string | null>>({});
  private requested = new Set<number>();

  readonly roots = computed(() => this.comments().filter((c) => c.parentId === null));
  readonly total = computed(() => this.comments().length);

  constructor() {
    effect(() => {
      const list = this.comments();
      untracked(() => this.loadAvatars(list));
    });
  }

  ngOnDestroy(): void {
    for (const url of Object.values(this.avatars())) if (url) URL.revokeObjectURL(url);
  }

  repliesOf(id: number): SessionSlotComment[] {
    return this.comments().filter((c) => c.parentId === id);
  }

  private loadAvatars(list: SessionSlotComment[]): void {
    for (const c of list) {
      if (c.authorId === null || !c.authorHasAvatar || this.requested.has(c.authorId)) continue;
      const id = c.authorId;
      this.requested.add(id);
      void this.api.fetchAvatarObjectUrl(id).then((url) => this.avatars.update((a) => ({ ...a, [id]: url }))).catch(() => this.avatars.update((a) => ({ ...a, [id]: null })));
    }
  }

  initials(c: SessionSlotComment): string {
    const parts = (c.authorName ?? '').split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }

  private async run(action: () => Promise<{ ok: boolean; error?: string }>): Promise<boolean> {
    if (this.busy()) return false;
    this.busy.set(true);
    this.error.set(null);
    try {
      const res = await action();
      if (!res.ok) {
        this.error.set(res.error === 'INVALID_COMMENT' ? 'SESSION_SLOTS.COMMENT_ERR_INVALID' : 'SESSION_SLOTS.COMMENT_ERR');
        return false;
      }
      this.changed.emit();
      return true;
    } finally {
      this.busy.set(false);
    }
  }

  async post(): Promise<void> {
    const body = this.draft().trim();
    if (!body) return;
    if (await this.run(() => this.api.addSessionSlotComment(this.slotId(), body))) this.draft.set('');
  }

  openReply(c: SessionSlotComment): void {
    this.replyFor.set(this.replyFor() === c.id ? null : c.id);
    this.replyDraft.set('');
    this.editing.set(null);
  }

  async sendReply(parent: SessionSlotComment): Promise<void> {
    const body = this.replyDraft().trim();
    if (!body) return;
    if (await this.run(() => this.api.addSessionSlotComment(this.slotId(), body, parent.id))) {
      this.replyFor.set(null);
      this.replyDraft.set('');
    }
  }

  startEdit(c: SessionSlotComment): void {
    this.editing.set(c.id);
    this.editDraft.set(c.body);
    this.replyFor.set(null);
  }

  async saveEdit(c: SessionSlotComment): Promise<void> {
    const body = this.editDraft().trim();
    if (!body) return;
    if (await this.run(() => this.api.updateSessionSlotComment(c.id, body))) this.editing.set(null);
  }

  async remove(c: SessionSlotComment): Promise<void> {
    if (!confirm(this.translate.instant('SESSION_SLOTS.COMMENT_DELETE_CONFIRM'))) return;
    await this.run(() => this.api.deleteSessionSlotComment(c.id));
  }
}
