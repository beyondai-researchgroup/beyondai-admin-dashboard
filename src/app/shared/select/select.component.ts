import { Component, DestroyRef, ElementRef, HostListener, inject, input, output, signal } from '@angular/core';

export interface SelectOption {
  value: string | number;
  label: string;
}

/**
 * Fully CSS-controlled dropdown, used in place of a native <select>. A native <select>'s open
 * option list is rendered by the OS/browser chrome (blue highlight on Windows Chrome, for one)
 * and can't be restyled to match the app's design — this renders its own panel so every color
 * (including the hover/selected state) comes from our own CSS custom properties.
 */
@Component({
  selector: 'app-select',
  standalone: true,
  templateUrl: './select.component.html',
  styleUrl: './select.component.scss',
})
export class SelectComponent {
  private elementRef = inject(ElementRef<HTMLElement>);

  readonly options = input.required<SelectOption[]>();
  readonly value = input<string | number | null>(null);
  readonly placeholder = input('');
  readonly disabled = input(false);

  readonly valueChange = output<string | number>();

  readonly isOpen = signal(false);
  /**
   * The list opens as a fixed-position layer placed from the trigger's rectangle, so a table with its own scroll area (a single row,
   * for example) never clips it and the researcher does not have to scroll to see the options. It opens upwards when there is no room below.
   */
  readonly panelStyle = signal<Record<string, string>>({});

  constructor() {
    // While the list is open it follows its trigger when something scrolls or the window changes size.
    const follow = (e: Event) => {
      if (!this.isOpen()) return;
      // Scrolling the list itself must not move it.
      if (e.target instanceof Node && (e.target as HTMLElement).closest?.('.app-select__panel')) return;
      this.placePanel();
    };
    document.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    inject(DestroyRef).onDestroy(() => {
      document.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    });
  }

  get selectedLabel(): string {
    const opt = this.options().find((o) => this.isSelected(o));
    return opt ? opt.label : this.placeholder();
  }

  isSelected(opt: SelectOption): boolean {
    return String(opt.value) === String(this.value());
  }

  toggle(): void {
    if (this.disabled()) return;
    if (!this.isOpen()) this.placePanel();
    this.isOpen.set(!this.isOpen());
  }

  private placePanel(): void {
    if (typeof document === 'undefined') return;
    const trigger = (this.elementRef.nativeElement as HTMLElement).querySelector('.app-select__trigger') as HTMLElement | null;
    if (!trigger) return;
    const r = trigger.getBoundingClientRect();
    const wanted = Math.min(260, this.options().length * 38 + 14);
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    const up = below < wanted && above > below;
    const max = Math.max(120, Math.min(260, up ? above : below));
    this.panelStyle.set({
      position: 'fixed',
      left: `${r.left}px`,
      width: `${r.width}px`,
      right: 'auto',
      maxHeight: `${max}px`,
      ...(up ? { bottom: `${window.innerHeight - r.top + 6}px`, top: 'auto' } : { top: `${r.bottom + 6}px` }),
    });
  }

  select(opt: SelectOption): void {
    this.valueChange.emit(opt.value);
    this.isOpen.set(false);
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.elementRef.nativeElement.contains(event.target as Node)) {
      this.isOpen.set(false);
    }
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    this.isOpen.set(false);
  }
}
