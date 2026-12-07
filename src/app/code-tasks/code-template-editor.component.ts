import { Component, OnDestroy, computed, effect, inject, signal, untracked } from '@angular/core';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { AdminApiService, CodeTemplate } from '../services/admin-api.service';
import { ScopeService } from '../services/scope.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { RichTextEditorComponent } from '../shared/rich-text/rich-text-editor.component';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';
import { CsharpEditorComponent } from './csharp-editor.component';
import { CodeVerifierService, RunResult } from './code-verifier.service';

/**
 * One programmer-task template: what the participant reads, the starting code (a console program with its Main), and the limits and rules.
 * Once somebody has started, the group and task are locked (the server refuses a change, the fields are disabled here).
 */
@Component({
  selector: 'app-code-template-editor',
  standalone: true,
  imports: [TranslateModule, RouterLink, SelectComponent, RichTextEditorComponent, LoadingSpinnerComponent, CsharpEditorComponent],
  templateUrl: './code-template-editor.component.html',
  styleUrl: './code-template-editor.component.scss',
})
export class CodeTemplateEditorComponent implements OnDestroy {
  private api = inject(AdminApiService);
  private scope = inject(ScopeService);
  private route = inject(ActivatedRoute);
  private router = inject(Router);
  private translate = inject(TranslateService);
  private verifier = inject(CodeVerifierService);

  private readonly templateId = Number(this.route.snapshot.paramMap.get('id'));
  private researchId: number | null = null;

  readonly loading = signal(true);
  readonly loadError = signal(false);
  readonly canWrite = signal(false);
  readonly saving = signal(false);
  readonly message = signal<{ text: string; tone: 'ok' | 'error' } | null>(null);

  readonly locked = signal(false);
  readonly entryCount = signal(0);
  readonly groups = signal<{ id: number; name: string }[]>([]);
  readonly tasks = signal<{ id: number; name: string }[]>([]);

  // the form
  readonly label = signal('');
  readonly title = signal('');
  readonly instructionsSr = signal('');
  readonly instructionsEn = signal('');
  readonly starterCode = signal('');
  readonly timeLimitSec = signal('10');
  readonly timerMinutes = signal('');
  readonly minSubmitMinutes = signal('');
  readonly allowPaste = signal(true);
  // trial run: any code (e.g. a reference solution) is run in this browser through the code app; it is never sent to the server
  private appUrl = '';
  readonly probeCode = signal('');
  readonly probeStdin = signal('');
  readonly probeBusy = signal(false);
  readonly probeRun = signal<RunResult | null>(null);
  readonly probeError = signal<string | null>(null);
  readonly groupId = signal('');
  readonly taskId = signal('');

  readonly groupOptions = computed<SelectOption[]>(() => [
    { value: '', label: this.translate.instant('CODE_TASKS.ANY') },
    ...this.groups().map((g) => ({ value: String(g.id), label: g.name })),
  ]);
  readonly taskOptions = computed<SelectOption[]>(() => [
    { value: '', label: this.translate.instant('CODE_TASKS.ANY') },
    ...this.tasks().map((t) => ({ value: String(t.id), label: t.name })),
  ]);
  readonly readOnly = computed(() => !this.canWrite());

  constructor() {
    effect(() => {
      const id = this.scope.selectedResearchId();
      untracked(() => {
        if (id == null) return;
        if (this.researchId != null && this.researchId !== id) { void this.router.navigate(['/code']); return; }
        this.researchId = id;
        void this.load(id);
      });
    });
  }

  private async load(researchId: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    try {
      const [t, o] = await Promise.all([this.api.getCodeTemplate(researchId, this.templateId), this.api.getCodeOverview(researchId)]);
      this.appUrl = o.appUrl;
      this.groups.set(o.groups);
      this.tasks.set(o.tasks);
      this.canWrite.set(o.canWrite);
      this.fill(t);
      this.probeCode.set(this.readProbe() ?? t.starterCode);
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  private fill(t: CodeTemplate): void {
    this.label.set(t.label);
    this.title.set(t.title);
    this.instructionsSr.set(t.instructionsSr);
    this.instructionsEn.set(t.instructionsEn);
    this.starterCode.set(t.starterCode);
    this.timeLimitSec.set(String(t.timeLimitSec));
    this.timerMinutes.set(t.timerMinutes != null ? String(t.timerMinutes) : '');
    this.minSubmitMinutes.set(t.minSubmitMinutes != null ? String(t.minSubmitMinutes) : '');
    this.allowPaste.set(t.allowPaste);
    this.groupId.set(t.groupId != null ? String(t.groupId) : '');
    this.taskId.set(t.taskId != null ? String(t.taskId) : '');
    this.locked.set(t.locked);
    this.entryCount.set(t.entryCount);
  }

  // ── trial run ──
  private probeKey(): string { return `code-probe-${this.templateId}`; }
  private readProbe(): string | null {
    try { return localStorage.getItem(this.probeKey()); } catch { return null; }
  }
  setProbeCode(v: string): void {
    this.probeCode.set(v);
    try { localStorage.setItem(this.probeKey(), v); } catch { /* the draft just is not remembered */ }
  }
  useStarter(): void { this.setProbeCode(this.starterCode()); }

  private probeMessage(code: string): string {
    return this.translate.instant(code === 'TIMEOUT' ? 'CODE_TASKS.VERIFY_TIMEOUT' : code === 'NOT_READY' ? 'CODE_TASKS.VERIFY_NOT_READY' : 'CODE_TASKS.VERIFY_FAILED');
  }

  async probeOnce(): Promise<void> {
    if (this.probeBusy() || !this.appUrl) return;
    this.probeBusy.set(true);
    this.probeError.set(null);
    this.probeRun.set(null);
    try {
      const limit = Math.min(60, Math.max(1, Number(this.timeLimitSec()) || 10));
      this.probeRun.set(await this.verifier.run(this.appUrl, { code: this.probeCode(), stdin: this.probeStdin(), timeLimitSec: limit }));
    } catch (e) {
      this.probeError.set(this.probeMessage((e as Error).message));
    } finally {
      this.probeBusy.set(false);
    }
  }

  ngOnDestroy(): void { this.verifier.close(); }

  async save(): Promise<void> {
    if (this.researchId == null || this.saving() || !this.canWrite()) return;
    this.saving.set(true);
    this.message.set(null);
    const numOrNull = (v: string) => (v.trim() === '' ? null : Number(v));
    const res = await this.api.updateCodeTemplate(this.researchId, this.templateId, {
      label: this.label().trim(),
      title: this.title().trim(),
      instructionsSr: this.instructionsSr(),
      instructionsEn: this.instructionsEn(),
      starterCode: this.starterCode(),
      timeLimitSec: Number(this.timeLimitSec()),
      timerMinutes: numOrNull(this.timerMinutes()),
      minSubmitMinutes: numOrNull(this.minSubmitMinutes()),
      allowPaste: this.allowPaste(),
      groupId: this.groupId() ? Number(this.groupId()) : null,
      taskId: this.taskId() ? Number(this.taskId()) : null,
    });
    this.saving.set(false);
    if (res.ok) {
      this.fill(res.template);
      this.message.set({ text: this.translate.instant('CODE_TASKS.SAVED'), tone: 'ok' });
    } else {
      const key = `CODE_TASKS.ERR_${res.error}`;
      const text = this.translate.instant(key);
      this.message.set({ text: text === key ? this.translate.instant('CODE_TASKS.ERR_SERVER_ERROR') : text, tone: 'error' });
    }
  }
}
