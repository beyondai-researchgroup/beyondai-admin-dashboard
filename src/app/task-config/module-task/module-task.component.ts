import { Component, Input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TranslateModule } from '@ngx-translate/core';

/**
 * The Zadatak page's content for a task that has its own app and its own management page: tables (sheets app, page "Tabele") and the
 * programmer task (code app, page "Programerski zadaci"). Choosing the type already switched the module on; this card says what it
 * is and where its templates, links and results are managed.
 */
@Component({
  selector: 'app-module-task',
  standalone: true,
  imports: [TranslateModule, RouterLink],
  template: `
    <div class="card module-card">
      <h3 class="form-heading">{{ 'TASK_CONFIG.MODULE_' + kind + '_TITLE' | translate }}</h3>
      <p class="module-text">{{ 'TASK_CONFIG.MODULE_' + kind + '_TEXT' | translate }}</p>
      <ul class="module-list">
        <li>{{ 'TASK_CONFIG.MODULE_' + kind + '_POINT_1' | translate }}</li>
        <li>{{ 'TASK_CONFIG.MODULE_' + kind + '_POINT_2' | translate }}</li>
        <li>{{ 'TASK_CONFIG.MODULE_' + kind + '_POINT_3' | translate }}</li>
      </ul>
      <div>
        <a class="btn-primary module-open" [routerLink]="kind === 'SHEETS' ? '/sheets' : '/code'">{{ 'TASK_CONFIG.MODULE_' + kind + '_OPEN' | translate }}</a>
      </div>
    </div>
  `,
  styles: [`
    .module-card { display: flex; flex-direction: column; gap: 12px; }
    .module-card h3 { margin: 0; }
    .module-text { margin: 0; color: var(--color-text-secondary, var(--color-muted)); }
    .module-list { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; font-size: 14px; }
    .module-open { display: inline-block; text-decoration: none; }
  `],
})
export class ModuleTaskComponent {
  @Input({ required: true }) kind!: 'SHEETS' | 'CODING';
}
