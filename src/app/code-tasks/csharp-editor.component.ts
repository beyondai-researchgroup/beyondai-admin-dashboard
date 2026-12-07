import { AfterViewInit, Component, ElementRef, OnDestroy, ViewChild, effect, input, output } from '@angular/core';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers, highlightActiveLine } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { StreamLanguage, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import { csharp } from '@codemirror/legacy-modes/mode/clike';

// Colours come from CSS variables, so the editor follows the light and dark theme of the page.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword], color: 'var(--code-keyword)' },
  { tag: [t.string, t.special(t.string), t.character], color: 'var(--code-string)' },
  { tag: [t.number, t.bool, t.null, t.atom], color: 'var(--code-number)' },
  { tag: [t.comment, t.lineComment, t.blockComment], color: 'var(--code-comment)', fontStyle: 'italic' },
  { tag: [t.typeName, t.className, t.namespace], color: 'var(--code-type)' },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.definition(t.variableName)], color: 'var(--code-function)' },
  { tag: [t.meta, t.processingInstruction], color: 'var(--code-comment)' },
]);

/**
 * A thin Angular wrapper around a CodeMirror 6 editor with C# highlighting, for the starting code of a programming task
 * (same idea as the R script editor). The text only gets replaced from outside when `content` really differs from what is
 * in the editor, so the cursor is never fought while typing. `readOnly` shows a participant's code without editing.
 */
@Component({
  selector: 'app-csharp-editor',
  standalone: true,
  template: `<div #host class="cs-editor-host"></div>`,
  styles: `
    :host { display: block; --code-keyword: #569cd6; --code-string: #ce9178; --code-number: #b5cea8; --code-comment: #6a9955; --code-type: #4ec9b0; --code-function: #dcdcaa; }
    :host-context([data-theme='light']) { --code-keyword: #0033b3; --code-string: #067d17; --code-number: #1750eb; --code-comment: #6b7280; --code-type: #00627a; --code-function: #7a3e9d; }
    .cs-editor-host { border: 1px solid var(--color-border); border-radius: var(--radius-input); overflow: hidden; }
    .cs-editor-host ::ng-deep .cm-editor { font-family: 'Fira Code', Consolas, monospace; font-size: 13px; height: var(--cs-editor-height, 320px); background: var(--color-surface); color: var(--color-text); }
    .cs-editor-host ::ng-deep .cm-editor.cm-focused { outline: none; }
    .cs-editor-host ::ng-deep .cm-scroller { overflow: auto; }
    .cs-editor-host ::ng-deep .cm-gutters { background: var(--color-surface-alt); color: var(--color-text-secondary); border-right: 1px solid var(--color-border); }
    .cs-editor-host ::ng-deep .cm-content { caret-color: var(--color-accent); }
    .cs-editor-host ::ng-deep .cm-activeLine { background: rgba(var(--color-accent-rgb, 0, 200, 120), 0.07); }
    .cs-editor-host ::ng-deep .cm-selectionBackground { background: rgba(var(--color-accent-rgb, 0, 200, 120), 0.25) !important; }
  `,
})
export class CsharpEditorComponent implements AfterViewInit, OnDestroy {
  readonly content = input('');
  readonly readOnly = input(false);
  readonly contentChange = output<string>();

  @ViewChild('host', { static: true }) hostRef!: ElementRef<HTMLDivElement>;

  private view: EditorView | null = null;

  constructor() {
    effect(() => {
      const incoming = this.content();
      if (!this.view) return;
      if (incoming !== this.view.state.doc.toString()) {
        this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: incoming } });
      }
    });
  }

  ngAfterViewInit(): void {
    this.view = new EditorView({
      parent: this.hostRef.nativeElement,
      state: EditorState.create({
        doc: this.content(),
        extensions: [
          lineNumbers(),
          history(),
          highlightActiveLine(),
          keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
          StreamLanguage.define(csharp),
          syntaxHighlighting(highlight),
          EditorState.tabSize.of(4),
          EditorView.editable.of(!this.readOnly()),
          EditorState.readOnly.of(this.readOnly()),
          EditorView.contentAttributes.of({ spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off' }),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) this.contentChange.emit(u.state.doc.toString());
          }),
        ],
      }),
    });
  }

  ngOnDestroy(): void {
    this.view?.destroy();
    this.view = null;
  }
}
