import { Component, DestroyRef, HostListener, computed, inject, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { FormsModule } from '@angular/forms';
import { LoadingSpinnerComponent } from '../../shared/loading-spinner/loading-spinner.component';
import { SelectComponent, SelectOption } from '../../shared/select/select.component';
import { SlotCommentsComponent } from './slot-comments/slot-comments.component';
import {
  AdminApiService,
  ProtocolMatrix,
  SessionSlot,
  SessionSlotAudience,
  SessionSlotCreateInput,
  SessionSlotKind,
  SessionSlotAttendee,
} from '../../services/admin-api.service';
import { PREDEFINED_TAGS, predefinedTagLabel, predefinedTagTone } from '../session-tags';

type Banner = { kind: 'ok' | 'warn'; key: string; params: Record<string, number> } | null;

/**
 * Termini (slots) of an experimental session in a PROTOCOL research. A slot has one time, a type (online with an
 * optional meeting link, or in person with a location) and an audience: one or more chosen participants, a whole
 * group, or every participant. A group / everyone slot follows the group membership by itself; only a hand-picked
 * slot is edited by hand. Each attendee shows what that person did on the task that day, and the researchers
 * discuss the slot in comments.
 */
@Component({
  selector: 'app-session-slots',
  standalone: true,
  imports: [TranslateModule, FormsModule, DatePipe, RouterLink, SelectComponent, LoadingSpinnerComponent, SlotCommentsComponent],
  templateUrl: './session-slots.component.html',
  styleUrl: './session-slots.component.scss',
})
export class SessionSlotsComponent {
  private api = inject(AdminApiService);
  private router = inject(Router);
  private translate = inject(TranslateService);
  private destroyRef = inject(DestroyRef);

  readonly experimentalSessionId = input.required<number>();
  readonly researchId = input.required<number>();

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly slots = signal<SessionSlot[]>([]);
  readonly calendarConnected = signal(true);
  readonly canWrite = signal(false);
  readonly matrix = signal<ProtocolMatrix | null>(null);
  readonly banner = signal<Banner>(null);

  // ── form (create, or edit when editingId is set) ──
  readonly formOpen = signal(false);
  readonly editingId = signal<number | null>(null);
  readonly saving = signal(false);
  readonly formError = signal<string | null>(null);
  readonly conflicts = signal<string[]>([]);
  readonly startTime = signal('10:00');
  readonly duration = signal(45);
  readonly kind = signal<SessionSlotKind>('ONLINE');
  readonly meetingUrl = signal('');
  readonly location = signal('');
  readonly audience = signal<SessionSlotAudience>('PARTICIPANT');
  readonly groupId = signal<number | null>(null);
  readonly pickedIds = signal<string[]>([]);
  readonly stepId = signal<number | null>(null);
  readonly formNotes = signal('');

  // per-slot drafts: the participant being added, the open tag picker and its custom text
  readonly addPick = signal<Record<number, string | null>>({});
  readonly busySlot = signal<number | null>(null);
  readonly tagPickerFor = signal<number | null>(null);
  readonly customTag = signal('');
  readonly predefinedTags = PREDEFINED_TAGS;

  readonly timeOptions: SelectOption[] = Array.from({ length: 14 }, (_, h) => h + 7).flatMap((h) =>
    [0, 15, 30, 45].map((m) => {
      const label = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      return { value: label, label };
    })
  );
  readonly durationOptions: SelectOption[] = [15, 30, 45, 60, 90, 120, 180].map((m) => ({ value: m, label: `${m} min` }));

  readonly participants = computed(() => this.matrix()?.participants ?? []);
  readonly groups = computed(() => this.matrix()?.groups ?? []);
  readonly hasGroups = computed(() => this.groups().length > 0);
  readonly groupOptions = computed<SelectOption[]>(() => this.groups().map((g) => ({ value: g.id, label: g.name })));
  readonly stepOptions = computed<SelectOption[]>(() => {
    const none: SelectOption = { value: '', label: this.translate.instant('SESSION_SLOTS.NO_STEP') };
    const lang = this.translate.currentLang;
    return [none, ...(this.matrix()?.steps ?? []).map((s) => ({ value: s.id, label: lang === 'en' ? s.titleEn : s.titleSr }))];
  });

  /** Who the form would invite right now (the server decides again on save). */
  readonly previewAttendees = computed(() => {
    const all = this.participants();
    if (this.audience() === 'ALL') return all;
    if (this.audience() === 'GROUP') return all.filter((p) => p.groupId === this.groupId());
    const picked = new Set(this.pickedIds());
    return all.filter((p) => picked.has(p.participantId));
  });
  readonly previewWithoutEmail = computed(() => this.previewAttendees().filter((p) => !p.hasEmail).length);

  readonly formValid = computed(() => {
    if (!this.startTime()) return false;
    if (this.kind() === 'IN_PERSON' && !this.location().trim()) return false;
    if (this.editingId() !== null) return true;
    if (this.audience() === 'GROUP' && this.groupId() === null) return false;
    // Group / everyone can be scheduled before anyone has been imported (they are added later); a hand-picked slot needs someone.
    return this.audience() !== 'PARTICIPANT' || this.previewAttendees().length > 0;
  });

  constructor() {
    queueMicrotask(() => this.load());
    // the work of the participants changes while the page is open: refresh quietly every 30 s (not while a dialog is open)
    const timer = setInterval(() => { if (!this.formOpen() && !document.hidden) void this.refreshQuietly(); }, 30_000);
    this.destroyRef.onDestroy(() => clearInterval(timer));
  }

  private async refreshQuietly(): Promise<void> {
    try {
      const res = await this.api.getSessionSlots(this.experimentalSessionId());
      this.slots.set(res.slots);
    } catch {
      /* a failed background refresh is not worth a message */
    }
  }

  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    try {
      const [slotRes, matrix] = await Promise.all([
        this.api.getSessionSlots(this.experimentalSessionId()),
        this.api.getProtocolMatrix(this.researchId()),
      ]);
      this.slots.set(slotRes.slots);
      this.calendarConnected.set(slotRes.calendarConnected);
      this.canWrite.set(slotRes.canWrite);
      this.matrix.set(matrix);
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  /** Fired after the termini of the session were reloaded (added, changed or removed), so the checklist can follow. */
  readonly slotsChanged = output<void>();

  private async reloadSlots(): Promise<void> {
    const res = await this.api.getSessionSlots(this.experimentalSessionId());
    this.slots.set(res.slots);
    this.slotsChanged.emit();
    this.calendarConnected.set(res.calendarConnected);
    this.canWrite.set(res.canWrite);
  }

  /** A comment was added, edited or deleted: only the slots need to be read again. */
  async commentsChanged(): Promise<void> {
    await this.refreshQuietly();
  }

  // ── form ──
  openCreate(): void {
    this.editingId.set(null);
    this.startTime.set('10:00');
    this.duration.set(45);
    this.kind.set('ONLINE');
    this.meetingUrl.set('');
    this.location.set('');
    this.audience.set('PARTICIPANT');
    this.groupId.set(this.groups()[0]?.id ?? null);
    this.pickedIds.set([]);
    this.stepId.set(null);
    this.formNotes.set('');
    this.formError.set(null);
    this.conflicts.set([]);
    this.formOpen.set(true);
  }

  openEdit(s: SessionSlot): void {
    this.editingId.set(s.id);
    this.startTime.set(s.startTime);
    this.duration.set(s.durationMinutes);
    this.kind.set(s.kind);
    this.meetingUrl.set(s.meetingUrl ?? '');
    this.location.set(s.location ?? '');
    this.formError.set(null);
    this.conflicts.set([]);
    this.formOpen.set(true);
  }

  closeForm(): void {
    if (this.saving()) return;
    this.formOpen.set(false);
  }

  setAudience(a: SessionSlotAudience): void {
    this.audience.set(a);
    this.conflicts.set([]);
    this.formError.set(null);
  }

  togglePicked(id: string): void {
    this.pickedIds.update((l) => (l.includes(id) ? l.filter((x) => x !== id) : [...l, id]));
  }

  async save(skipConflicts = false): Promise<void> {
    if (this.saving() || !this.formValid()) return;
    this.saving.set(true);
    this.formError.set(null);
    const editingNow = this.editingId() !== null;
    const base = {
      startTime: this.startTime(),
      durationMinutes: this.duration(),
      kind: this.kind(),
      meetingUrl: this.kind() === 'ONLINE' ? this.meetingUrl().trim() || null : null,
      location: this.kind() === 'IN_PERSON' ? this.location().trim() : null,
      notes: editingNow ? null : this.formNotes().trim() || null,
    };
    try {
      const editing = this.editingId();
      if (editing !== null) {
        const res = await this.api.updateSessionSlot(editing, base);
        if (!res.ok) {
          this.formError.set(res.error);
          return;
        }
        this.formOpen.set(false);
        this.banner.set(null);
        await this.reloadSlots();
        return;
      }
      const body: SessionSlotCreateInput = {
        ...base,
        audienceType: this.audience(),
        groupId: this.audience() === 'GROUP' ? this.groupId() : null,
        participantIds: this.audience() === 'PARTICIPANT' ? this.pickedIds() : undefined,
        protocolStepId: this.stepId(),
        skipConflicts,
      };
      const res = await this.api.createSessionSlot(this.experimentalSessionId(), body);
      if (!res.ok) {
        this.conflicts.set(res.conflicts ?? []);
        this.formError.set(res.error);
        return;
      }
      this.formOpen.set(false);
      this.banner.set({
        kind: res.withoutEmail > 0 ? 'warn' : 'ok',
        key: 'SESSION_SLOTS.CREATED',
        params: { n: res.attendeeCount, m: res.withoutEmail, skipped: res.skipped },
      });
      await this.reloadSlots();
    } finally {
      this.saving.set(false);
    }
  }

  // ── a slot card ──
  audienceLabel(s: SessionSlot): string {
    if (s.audienceType === 'GROUP') {
      return this.translate.instant('SESSION_SLOTS.AUDIENCE_GROUP_LABEL', { name: s.groupName ?? '', n: s.attendees.length });
    }
    if (s.audienceType === 'ALL') return this.translate.instant('SESSION_SLOTS.AUDIENCE_ALL_LABEL', { n: s.attendees.length });
    if (s.bookingSlotId != null) return this.translate.instant('SESSION_SLOTS.AUDIENCE_BOOKING_LABEL', { n: s.attendees.length });
    return this.translate.instant('SESSION_SLOTS.AUDIENCE_PARTICIPANT_LABEL', { n: s.attendees.length });
  }

  stepLabel(s: SessionSlot): string | null {
    return (this.translate.currentLang === 'en' ? s.stepTitleEn : s.stepTitleSr) ?? null;
  }

  /** Only a hand-picked slot lets people be added or removed one by one; a group slot follows the group. */
  isManual(s: SessionSlot): boolean {
    // a slot that participants book themselves is managed on the Booking page: its attendees are the reservations
    return s.audienceType === 'PARTICIPANT' && s.bookingSlotId == null;
  }

  workLabelKey(a: SessionSlotAttendee): string {
    return 'SESSION_SLOTS.WORK_' + (a.work?.status ?? 'NOT_OPENED');
  }

  workSummaryLine(s: SessionSlot): string {
    const w = s.workSummary;
    if (!w.total) return '';
    return this.translate.instant('SESSION_SLOTS.WORK_SUMMARY', {
      started: w.working + w.submitted + w.timedOut, total: w.total, working: w.working, submitted: w.submitted, timedOut: w.timedOut,
    });
  }

  addableOptions(s: SessionSlot): SelectOption[] {
    const inSlot = new Set(s.attendees.map((a) => a.participantId));
    return this.participants()
      .filter((p) => !inSlot.has(p.participantId))
      .map((p) => ({ value: p.participantId, label: p.participantId }));
  }

  setAddPick(s: SessionSlot, v: string | null): void {
    this.addPick.update((d) => ({ ...d, [s.id]: v }));
  }

  private async runOn<T>(s: SessionSlot, fn: () => Promise<T>): Promise<T | undefined> {
    if (this.busySlot() !== null) return undefined;
    this.busySlot.set(s.id);
    try {
      return await fn();
    } finally {
      this.busySlot.set(null);
    }
  }

  async addPicked(s: SessionSlot): Promise<void> {
    const id = this.addPick()[s.id];
    if (!id) return;
    const res = await this.runOn(s, () => this.api.addSessionSlotAttendees(s.id, { participantIds: [id] }));
    if (res && !res.ok) {
      this.banner.set({
        kind: 'warn',
        key: res.error === 'ALREADY_SCHEDULED' ? 'SESSION_SLOTS.ERR_ALREADY_SCHEDULED_SHORT' : 'SESSION_SLOTS.ERR_GENERIC',
        params: {},
      });
      return;
    }
    this.setAddPick(s, null);
    await this.reloadSlots();
  }

  async removeAttendee(s: SessionSlot, guid: string): Promise<void> {
    await this.runOn(s, () => this.api.removeSessionSlotAttendee(s.id, guid));
    await this.reloadSlots();
  }

  tagLabel(id: string): string {
    return predefinedTagLabel(id, this.translate.currentLang);
  }

  tagTone(id: string): string {
    return predefinedTagTone(id) ?? 'neutral';
  }

  tagText(t: { labelSr: string; labelEn: string }): string {
    return this.translate.currentLang === 'en' ? t.labelEn : t.labelSr;
  }

  toggleTagPicker(s: SessionSlot): void {
    this.customTag.set('');
    this.tagPickerFor.set(this.tagPickerFor() === s.id ? null : s.id);
  }

  readonly customTagValid = computed(() => /^[\p{L}\p{N} _-]{1,30}$/u.test(this.customTag().trim()));

  /** One tag per termin: choosing replaces it, null removes it. */
  async setTag(s: SessionSlot, tag: string | null): Promise<void> {
    await this.runOn(s, () => this.api.updateSessionSlotTags(s.id, tag ? [tag] : []));
    this.tagPickerFor.set(null);
    this.customTag.set('');
    await this.refreshQuietly();
  }

  async applyCustomTag(s: SessionSlot): Promise<void> {
    if (!this.customTagValid()) return;
    await this.setTag(s, this.customTag().trim());
  }

  async remove(s: SessionSlot): Promise<void> {
    if (!confirm(this.translate.instant('SESSION_SLOTS.DELETE_CONFIRM'))) return;
    await this.runOn(s, () => this.api.deleteSessionSlot(s.id));
    this.banner.set(null);
    await this.reloadSlots();
  }

  /** A slot for self-booking that nobody took: deleted here the same way as on the Booking page. */
  async removeBooking(s: SessionSlot): Promise<void> {
    if (s.bookingSlotId == null || !confirm(this.translate.instant('SESSION_SLOTS.DELETE_BOOKING_CONFIRM'))) return;
    const res = await this.runOn(s, () => this.api.deleteBookingSlot(this.researchId(), s.bookingSlotId!));
    if (!res) return;
    if (!res.ok) alert(this.translate.instant(res.error === 'HAS_RESERVATIONS' ? 'BOOKING_ADMIN.ERR_HAS_RESERVATIONS' : 'SESSION_SLOTS.ERR_GENERIC'));
    this.banner.set(null);
    try {
      await this.reloadSlots();
    } catch {
      // the day made only for booking slots goes away together with its last one
      await this.router.navigate(['/experimental-sessions']);
    }
  }

  errorKey(code: string | null): string {
    switch (code) {
      case 'INVALID_URL': return 'SESSION_SLOTS.ERR_URL';
      case 'LOCATION_REQUIRED': return 'SESSION_SLOTS.ERR_LOCATION';
      case 'NO_ATTENDEES': return 'SESSION_SLOTS.ERR_NO_ATTENDEES';
      case 'ALREADY_SCHEDULED': return 'SESSION_SLOTS.ERR_ALREADY_SCHEDULED';
      case 'INSUFFICIENT_ROLE': return 'SESSION_SLOTS.ERR_ROLE';
      case 'BOOKING_MANAGED': return 'SESSION_SLOTS.ERR_BOOKING_MANAGED';
      default: return 'SESSION_SLOTS.ERR_GENERIC';
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.closeForm();
  }
}
