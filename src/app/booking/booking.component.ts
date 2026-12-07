import { Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { toObservable } from '@angular/core/rxjs-interop';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import {
  AdminApiService, BookingCreateInput, BookingSlotRow, BookingSlotsResponse, BookingStepSummary, BookingSlotUpdate,
} from '../services/admin-api.service';
import { ScopeService } from '../services/scope.service';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { SelectComponent, SelectOption } from '../shared/select/select.component';

/** The fields of the create / edit dialog. */
interface SlotForm {
  /** Required; becomes the name of the experimental session of the day. */
  title: string;
  /** create only: one slot, or a time range cut into equal slots over one or more days. */
  mode: 'single' | 'range';
  date: string;
  dates: string[];
  startTime: string;
  from: string;
  to: string;
  gapMinutes: number;
  durationMinutes: number;
  /** 'individual' = capacity 1; 'group' = the places below. */
  audience: 'individual' | 'group';
  capacity: number;
  kind: 'ONLINE' | 'IN_PERSON';
  meetingUrl: string;
  location: string;
  groupId: string;
  researchTaskId: string;
  active: boolean;
}

const emptyForm = (): SlotForm => ({
  title: '',
  mode: 'range', date: '', dates: [], startTime: '10:00', from: '10:00', to: '13:00', gapMinutes: 0, durationMinutes: 60,
  audience: 'individual', capacity: 2, kind: 'IN_PERSON', meetingUrl: '', location: '', groupId: '', researchTaskId: '', active: true,
});

const toMinutes = (hm: string) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
const toHm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/**
 * "Zakazivanje termina": the researcher's side of a SLOT_BOOKING protocol step. Define the slots participants can pick (one by one, or
 * a time range cut into equal slots over several days; individual or group with a number of places; optionally only for one group /
 * task), see who booked which, cancel a booking, and copy the shared link of the step.
 */
@Component({
  selector: 'app-booking',
  standalone: true,
  imports: [TranslateModule, FormsModule, RouterLink, LoadingSpinnerComponent, SelectComponent],
  templateUrl: './booking.component.html',
  styleUrl: './booking.component.scss',
})
export class BookingComponent {
  private api = inject(AdminApiService);
  private scope = inject(ScopeService);
  private translate = inject(TranslateService);

  readonly lang = signal(this.translate.currentLang || 'sr');
  readonly researchId = this.scope.selectedResearchId;

  readonly steps = signal<BookingStepSummary[]>([]);
  readonly stepId = signal<number | null>(null);
  readonly data = signal<BookingSlotsResponse | null>(null);
  readonly loading = signal(false);
  readonly error = signal(false);
  readonly showPast = signal(false);
  readonly groups = signal<{ id: number; name: string }[]>([]);
  readonly tasks = signal<{ id: number; name: string }[]>([]);

  // dialog
  readonly dialog = signal<'create' | 'edit' | null>(null);
  readonly editingId = signal<number | null>(null);
  readonly form = signal<SlotForm>(emptyForm());
  readonly dateDraft = signal('');
  readonly saving = signal(false);
  readonly formError = signal<string | null>(null);
  readonly resultNote = signal<string | null>(null);

  // shared link
  readonly sharedUrl = signal<string | null>(null);
  readonly copied = signal(false);
  readonly confirmRegenerate = signal(false);

  readonly stepOptions = computed<SelectOption[]>(() => {
    this.lang();
    return this.steps().map((s) => ({ value: s.id, label: this.stepTitle(s) }));
  });

  readonly currentStep = computed(() => this.steps().find((s) => s.id === this.stepId()) ?? null);
  readonly canEdit = computed(() => true);

  readonly groupOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [{ value: '', label: this.translate.instant('BOOKING_ADMIN.FILTER_ALL') }, ...this.groups().map((g) => ({ value: String(g.id), label: g.name }))];
  });
  readonly taskOptions = computed<SelectOption[]>(() => {
    this.lang();
    return [{ value: '', label: this.translate.instant('BOOKING_ADMIN.FILTER_ALL') }, ...this.tasks().map((t) => ({ value: String(t.id), label: t.name }))];
  });

  /** What the page lists and counts: past slots only when asked for. */
  private readonly visibleSlots = computed(() => (this.data()?.slots ?? []).filter((s) => this.showPast() || !s.past));

  /** Slots grouped by day. */
  readonly days = computed(() => {
    const slots = this.visibleSlots();
    const byDate = new Map<string, BookingSlotRow[]>();
    for (const s of slots) {
      const list = byDate.get(s.date) ?? [];
      list.push(s);
      byDate.set(s.date, list);
    }
    return [...byDate.entries()].map(([date, list]) => ({ date, slots: list, sessionId: list.find((s) => s.experimentalSessionId != null)?.experimentalSessionId ?? null }));
  });

  readonly totals = computed(() => {
    const slots = this.visibleSlots();
    return {
      slots: slots.length,
      places: slots.reduce((n, s) => n + s.capacity, 0),
      booked: slots.reduce((n, s) => n + s.bookedCount, 0),
    };
  });

  /** How many slots the create dialog would make (shown before saving). */
  /** Chosen days plus a date typed into the field but not yet added with the button: the researcher expects it to count. */
  readonly effectiveDates = computed(() => {
    const dates = this.form().dates;
    const draft = this.dateDraft();
    return draft && !dates.includes(draft) ? [...dates, draft].sort() : dates;
  });

  readonly previewCount = computed(() => {
    const f = this.form();
    if (f.mode === 'single') return f.date && f.startTime ? 1 : 0;
    if (!this.effectiveDates().length || !f.from || !f.to || f.durationMinutes < 5) return 0;
    const span = toMinutes(f.to) - toMinutes(f.from);
    if (span < f.durationMinutes) return 0;
    const step = f.durationMinutes + Math.max(0, f.gapMinutes || 0);
    const perDay = Math.floor((span - f.durationMinutes) / step) + 1;
    return perDay * this.effectiveDates().length;
  });

  readonly previewTimes = computed(() => {
    const f = this.form();
    if (f.mode !== 'range' || f.durationMinutes < 5 || !f.from || !f.to) return '';
    const out: string[] = [];
    const step = f.durationMinutes + Math.max(0, f.gapMinutes || 0);
    for (let m = toMinutes(f.from); m + f.durationMinutes <= toMinutes(f.to) && out.length < 12; m += step) out.push(`${toHm(m)}–${toHm(m + f.durationMinutes)}`);
    return out.join(', ');
  });

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.researchId).subscribe((id) => void this.load(id));
  }

  stepTitle(s: BookingStepSummary): string {
    return (this.lang() === 'en' ? s.titleEn : s.titleSr) || s.titleSr;
  }

  fmtDate(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    return new Intl.DateTimeFormat(this.lang() === 'en' ? 'en-GB' : 'sr-Latn-RS', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(Date.UTC(y, m - 1, d)));
  }

  endTime(s: { startTime: string; durationMinutes: number }): string {
    return toHm(toMinutes(s.startTime) + s.durationMinutes);
  }

  fmtMoment(iso: string): string {
    return new Intl.DateTimeFormat(this.lang() === 'en' ? 'en-GB' : 'sr-Latn-RS', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Belgrade' }).format(new Date(iso));
  }

  private async load(researchId: number | null): Promise<void> {
    this.steps.set([]);
    this.data.set(null);
    this.stepId.set(null);
    this.sharedUrl.set(null);
    this.error.set(false);
    if (researchId == null) return;
    this.loading.set(true);
    try {
      const [list, design] = await Promise.all([
        this.api.getBookingSteps(researchId),
        this.api.getResearchDesign(researchId).catch(() => null),
      ]);
      this.steps.set(list.steps);
      this.groups.set((design?.groups ?? []).filter((g) => g.id != null).map((g) => ({ id: g.id as number, name: g.name })));
      this.tasks.set((design?.tasks ?? []).filter((t) => t.id != null).map((t) => ({ id: t.id as number, name: t.name })));
      if (list.steps.length) await this.selectStep(list.steps[0].id);
    } catch {
      this.error.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  async selectStep(id: number | string): Promise<void> {
    const researchId = this.researchId();
    if (researchId == null) return;
    this.stepId.set(Number(id));
    this.sharedUrl.set(null);
    this.confirmRegenerate.set(false);
    await this.reload();
  }

  async reload(): Promise<void> {
    const researchId = this.researchId();
    const stepId = this.stepId();
    if (researchId == null || stepId == null) return;
    try {
      this.data.set(await this.api.getBookingSlots(researchId, stepId));
      this.error.set(false);
    } catch {
      this.error.set(true);
    }
    // keep the counters of the step selector fresh
    this.api.getBookingSteps(researchId).then((r) => this.steps.set(r.steps)).catch(() => undefined);
  }

  // ── dialog ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  openCreate(): void {
    this.form.set(emptyForm());
    this.dateDraft.set('');
    this.formError.set(null);
    this.editingId.set(null);
    this.dialog.set('create');
  }

  openEdit(s: BookingSlotRow): void {
    this.form.set({
      ...emptyForm(), title: s.title ?? '', mode: 'single', date: s.date, startTime: s.startTime, durationMinutes: s.durationMinutes,
      audience: s.capacity > 1 ? 'group' : 'individual', capacity: s.capacity, kind: s.kind,
      meetingUrl: s.meetingUrl ?? '', location: s.location ?? '', groupId: s.groupId ? String(s.groupId) : '',
      researchTaskId: s.researchTaskId ? String(s.researchTaskId) : '', active: s.active,
    });
    this.formError.set(null);
    this.editingId.set(s.id);
    this.dialog.set('edit');
  }

  closeDialog(): void {
    this.dialog.set(null);
  }

  set(patch: Partial<SlotForm>): void {
    this.form.set({ ...this.form(), ...patch });
    this.formError.set(null);
  }

  num(v: unknown, fallback: number): number {
    const n = Number(v);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  }

  addDate(): void {
    const d = this.dateDraft();
    if (!d || this.form().dates.includes(d)) return;
    this.set({ dates: [...this.form().dates, d].sort() });
    this.dateDraft.set('');
  }

  removeDate(d: string): void {
    this.set({ dates: this.form().dates.filter((x) => x !== d) });
  }

  private details(): { title: string; kind: 'ONLINE' | 'IN_PERSON'; capacity: number; durationMinutes: number; meetingUrl: string | null; location: string | null; groupId: number | null; researchTaskId: number | null } {
    const f = this.form();
    return {
      title: f.title.trim(),
      kind: f.kind,
      capacity: f.audience === 'individual' ? 1 : f.capacity,
      durationMinutes: f.durationMinutes,
      meetingUrl: f.kind === 'ONLINE' ? (f.meetingUrl.trim() || null) : null,
      location: f.kind === 'IN_PERSON' ? f.location.trim() : null,
      groupId: f.groupId ? Number(f.groupId) : null,
      researchTaskId: f.researchTaskId ? Number(f.researchTaskId) : null,
    };
  }

  /** The first thing wrong with the form (a translation key), or null. Everything is checked again on the server. */
  private validate(): string | null {
    const f = this.form();
    // In the order the dialog shows its fields: the title, when, then how long, then who and where.
    if (!f.title.trim()) return 'BOOKING_ADMIN.ERR_TITLE_REQUIRED';
    if (this.dialog() === 'create' && f.mode === 'range') {
      if (!this.effectiveDates().length) return 'BOOKING_ADMIN.ERR_INVALID_DATES';
      if (!f.from || !f.to || toMinutes(f.to) <= toMinutes(f.from)) return 'BOOKING_ADMIN.ERR_INVALID_RANGE';
    } else if (!f.date || !f.startTime) {
      return 'BOOKING_ADMIN.ERR_INVALID_TIME';
    }
    if (f.durationMinutes < 5 || f.durationMinutes > 480) return 'BOOKING_ADMIN.ERR_INVALID_DURATION';
    if (this.dialog() === 'create' && f.mode === 'range' && this.previewCount() === 0) return 'BOOKING_ADMIN.ERR_RANGE_TOO_SHORT';
    if (f.audience === 'group' && (f.capacity < 2 || f.capacity > 500)) return 'BOOKING_ADMIN.ERR_INVALID_CAPACITY';
    if (f.kind === 'IN_PERSON' && !f.location.trim()) return 'BOOKING_ADMIN.ERR_LOCATION_REQUIRED';
    return null;
  }

  async save(): Promise<void> {
    const researchId = this.researchId();
    const stepId = this.stepId();
    if (researchId == null || stepId == null || this.saving()) return;
    const problem = this.validate();
    if (problem) { this.formError.set(problem); return; }
    this.saving.set(true);
    const f = this.form();
    const d = this.details();
    if (this.dialog() === 'edit' && this.editingId() != null) {
      const body: BookingSlotUpdate = { ...d, date: f.date, startTime: f.startTime, active: f.active };
      const r = await this.api.updateBookingSlot(researchId, this.editingId()!, body);
      this.saving.set(false);
      if (!r.ok) { this.formError.set(this.errKey(r.error)); return; }
      this.resultNote.set(r.affectedBookings > 0 ? this.translate.instant('BOOKING_ADMIN.NOTE_EDITED_BOOKED', { n: r.affectedBookings }) : null);
    } else {
      const body: BookingCreateInput = f.mode === 'single'
        ? { ...d, mode: 'single', date: f.date, startTime: f.startTime }
        : { ...d, mode: 'range', dates: this.effectiveDates(), from: f.from, to: f.to, gapMinutes: Math.max(0, f.gapMinutes || 0) };
      const r = await this.api.createBookingSlots(researchId, stepId, body);
      this.saving.set(false);
      if (!r.ok) { this.formError.set(this.errKey(r.error)); return; }
      this.resultNote.set(this.translate.instant('BOOKING_ADMIN.NOTE_CREATED', { n: r.created }));
    }
    this.dialog.set(null);
    await this.reload();
  }

  errKey(code: string): string {
    const known = ['TITLE_REQUIRED', 'INVALID_TIME', 'INVALID_DURATION', 'INVALID_KIND', 'INVALID_CAPACITY', 'INVALID_URL', 'LOCATION_REQUIRED', 'INVALID_GROUP', 'INVALID_TASK',
      'INVALID_DATES', 'INVALID_RANGE', 'INVALID_GAP', 'RANGE_TOO_SHORT', 'TOO_MANY_SLOTS', 'PAST_SLOT', 'CAPACITY_BELOW_BOOKED', 'HAS_RESERVATIONS', 'INSUFFICIENT_ROLE'];
    return `BOOKING_ADMIN.ERR_${known.includes(code) ? code : 'GENERIC'}`;
  }

  // ── slot actions ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  readonly confirmDeleteId = signal<number | null>(null);
  readonly confirmCancelId = signal<number | null>(null);
  readonly actionError = signal<string | null>(null);

  async toggleActive(s: BookingSlotRow): Promise<void> {
    const researchId = this.researchId();
    if (researchId == null) return;
    const r = await this.api.updateBookingSlot(researchId, s.id, {
      ...(s.title ? { title: s.title } : {}),
      kind: s.kind, capacity: s.capacity, durationMinutes: s.durationMinutes, meetingUrl: s.meetingUrl, location: s.location,
      groupId: s.groupId, researchTaskId: s.researchTaskId, date: s.date, startTime: s.startTime, active: !s.active,
    });
    this.actionError.set(r.ok ? null : this.errKey(r.error));
    await this.reload();
  }

  async deleteSlot(s: BookingSlotRow): Promise<void> {
    const researchId = this.researchId();
    if (researchId == null) return;
    const r = await this.api.deleteBookingSlot(researchId, s.id);
    this.confirmDeleteId.set(null);
    this.actionError.set(r.ok ? null : this.errKey(r.error));
    await this.reload();
  }

  async cancelReservation(reservationId: number): Promise<void> {
    const researchId = this.researchId();
    if (researchId == null) return;
    const r = await this.api.cancelBookingReservation(researchId, reservationId);
    this.confirmCancelId.set(null);
    this.actionError.set(r.ok ? null : this.errKey(r.error));
    await this.reload();
  }

  // ── shared link ─────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  async showSharedLink(): Promise<void> {
    const researchId = this.researchId();
    const stepId = this.stepId();
    if (researchId == null || stepId == null) return;
    const r = await this.api.getBookingSharedLink(researchId, stepId);
    if (r.ok) this.sharedUrl.set(r.url); else this.actionError.set(this.errKey(r.error));
  }

  async copySharedLink(): Promise<void> {
    if (!this.sharedUrl()) await this.showSharedLink();
    const url = this.sharedUrl();
    if (!url) return;
    try { await navigator.clipboard.writeText(url); } catch { /* the link is visible and can be copied by hand */ }
    this.copied.set(true);
    setTimeout(() => this.copied.set(false), 2000);
  }

  async regenerateSharedLink(): Promise<void> {
    const researchId = this.researchId();
    const stepId = this.stepId();
    if (researchId == null || stepId == null) return;
    const r = await this.api.regenerateBookingSharedLink(researchId, stepId);
    this.confirmRegenerate.set(false);
    if (r.ok) this.sharedUrl.set(r.url); else this.actionError.set(this.errKey(r.error));
  }
}
