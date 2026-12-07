import { Injectable } from '@angular/core';

export interface RunResult {
  kind: 'ok' | 'compile-error' | 'timeout' | 'failed';
  stdOut: string;
  stdErr: string;
  ms: number;
  diagnostics: { id: string; message: string; line: number }[];
}

const READY_TIMEOUT_MS = 90_000;

/**
 * Trial run of a template's code. The C# runner lives in the code app (WebAssembly in a browser), so this opens that app's /verify page
 * in a hidden frame and talks to it with postMessage; the program runs in the researcher's own browser. The frame is removed with close().
 */
@Injectable({ providedIn: 'root' })
export class CodeVerifierService {
  private frame: HTMLIFrameElement | null = null;
  private origin = '';
  private ready: Promise<void> | null = null;
  private nextId = 1;

  private open(appUrl: string): Promise<void> {
    const origin = new URL(appUrl).origin;
    if (this.frame && this.origin === origin && this.ready) return this.ready;
    this.close();
    this.origin = origin;
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:fixed;width:0;height:0;border:0;opacity:0;pointer-events:none;';
    this.frame = frame;
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { window.removeEventListener('message', onMsg); reject(new Error('NOT_READY')); }, READY_TIMEOUT_MS);
      const onMsg = (e: MessageEvent) => {
        if (e.origin !== origin || e.source !== frame.contentWindow || e.data?.type !== 'code-verify-ready') return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        resolve();
      };
      window.addEventListener('message', onMsg);
    });
    frame.src = `${origin}/verify`;
    document.body.appendChild(frame);
    return this.ready;
  }

  /** Sends one request to the frame and waits for its answer (matched by id). */
  private async ask<T>(appUrl: string, message: Record<string, unknown>, okType: string, budgetMs: number): Promise<T> {
    await this.open(appUrl);
    const frame = this.frame;
    if (!frame?.contentWindow) throw new Error('NOT_READY');
    const id = String(this.nextId++);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { window.removeEventListener('message', onMsg); reject(new Error('TIMEOUT')); }, budgetMs);
      const onMsg = (e: MessageEvent) => {
        if (e.origin !== this.origin || e.source !== frame.contentWindow || e.data?.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (e.data.type === okType) resolve(e.data as T);
        else reject(new Error('FAILED'));
      };
      window.addEventListener('message', onMsg);
      frame.contentWindow!.postMessage({ ...message, id }, this.origin);
    });
  }

  /** One run of the code with the given input. Rejects with Error('NOT_READY' | 'TIMEOUT' | 'FAILED'). */
  async run(appUrl: string, input: { code: string; stdin: string; timeLimitSec: number }): Promise<RunResult> {
    return this.ask<RunResult>(appUrl, { type: 'code-run', ...input }, 'code-run-result', 60_000 + input.timeLimitSec * 1000 + 6000);
  }

  close(): void {
    this.frame?.remove();
    this.frame = null;
    this.ready = null;
  }
}
