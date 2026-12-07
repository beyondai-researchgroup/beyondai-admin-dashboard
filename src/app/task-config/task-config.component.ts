import { Component, computed, inject, signal } from '@angular/core';
import { TranslateModule, TranslateService } from '@ngx-translate/core';
import { toObservable } from '@angular/core/rxjs-interop';
import { AdminApiService, TaskType } from '../services/admin-api.service';
import { ScopeService } from '../services/scope.service';
import { StudyConfigStoreService } from '../services/study-config-store.service';
import { SelectComponent, SelectOption } from '../shared/select/select.component';
import { PrReviewTaskComponent } from './pr-review-task/pr-review-task.component';
import { GoogleFormsTaskComponent } from './google-forms-task/google-forms-task.component';
import { GenericTaskComponent } from './generic-task/generic-task.component';
import { ModuleTaskComponent } from './module-task/module-task.component';
import { LoadingSpinnerComponent } from '../shared/loading-spinner/loading-spinner.component';

/**
 * "Zadatak" (was "Task Configuration", 2026-08-19; the one place a research's task is defined since 2026-11). A research picks its task type
 * here — Pull Request review, Google Forms, a generic task, tables (sheets app) or a programmer task (code app) — and the layout below
 * the picker switches to whichever child component matches. For the last two the research's menu entries (Tabele / Programerski zadaci) follow
 * the type, so there are no separate switches in Configuration any more. Adding another type: one more entry in the backend's `TASK_TYPES`,
 * one more small component, one more `@case` here.
 */
@Component({
  selector: 'app-task-config',
  standalone: true,
  imports: [TranslateModule, SelectComponent, PrReviewTaskComponent, GoogleFormsTaskComponent, GenericTaskComponent, ModuleTaskComponent, LoadingSpinnerComponent],
  templateUrl: './task-config.component.html',
  styleUrl: './task-config.component.scss',
})
export class TaskConfigComponent {
  private api = inject(AdminApiService);
  private scope = inject(ScopeService);
  private translate = inject(TranslateService);
  readonly studyConfigStore = inject(StudyConfigStoreService);
  private readonly lang = signal(this.translate.currentLang || 'sr');

  readonly loading = signal(false);
  readonly loadError = signal(false);
  readonly saving = signal(false);
  readonly saveError = signal(false);

  readonly taskType = signal<TaskType>('PR_REVIEW');
  readonly taskTypes = signal<TaskType[]>(['PR_REVIEW', 'GOOGLE_FORMS', 'GENERIC', 'SHEETS', 'CODING']);

  readonly taskTypeOptions = computed<SelectOption[]>(() =>
    this.taskTypes().map((t) => ({ value: t, label: this.optionLabel(t) }))
  );

  constructor() {
    this.translate.onLangChange.subscribe((e) => this.lang.set(e.lang));
    toObservable(this.scope.selectedResearchId).subscribe((id) => {
      if (id != null) this.load(id);
    });
  }

  private async load(researchId: number): Promise<void> {
    this.loading.set(true);
    this.loadError.set(false);
    try {
      const cfg = await this.api.getTaskConfig(researchId);
      this.taskType.set(cfg.taskType);
      this.taskTypes.set(cfg.taskTypes);
    } catch {
      this.loadError.set(true);
    } finally {
      this.loading.set(false);
    }
  }

  async onTaskTypeChange(value: string | number): Promise<void> {
    const researchId = this.scope.selectedResearchId();
    if (researchId == null || this.saving()) return;

    const newType = String(value) as TaskType;
    const previous = this.taskType();
    // Optimistic — switches the layout immediately, rolls back on failure.
    this.taskType.set(newType);
    this.saving.set(true);
    this.saveError.set(false);

    try {
      await this.api.updateTaskType(researchId, newType);
      // the menu (tables / programmer task entries) follows the type
      await this.studyConfigStore.refresh(researchId);
    } catch {
      this.taskType.set(previous);
      this.saveError.set(true);
    } finally {
      this.saving.set(false);
    }
  }

  private optionLabel(t: TaskType): string {
    this.lang();
    if (t === 'PR_REVIEW') return this.translate.instant('TASK_CONFIG.TASK_TYPE_OPTION_PR_REVIEW');
    if (t === 'GOOGLE_FORMS') return this.translate.instant('TASK_CONFIG.TASK_TYPE_OPTION_GOOGLE_FORMS');
    if (t === 'GENERIC') return this.translate.instant('TASK_CONFIG.TASK_TYPE_OPTION_GENERIC');
    if (t === 'SHEETS') return this.translate.instant('TASK_CONFIG.TASK_TYPE_OPTION_SHEETS');
    if (t === 'CODING') return this.translate.instant('TASK_CONFIG.TASK_TYPE_OPTION_CODING');
    return t;
  }
}
