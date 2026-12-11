import { Injectable, OnDestroy, inject, signal } from '@angular/core';
import { AdminApiService } from '../services/admin-api.service';
import { AuthService } from '../services/auth.service';

export const EEG_CHANNELS = ['AF3', 'T7', 'Pz', 'T8', 'AF4'] as const;
export const EEG_BANDS = ['theta', 'alpha', 'betaL', 'betaH', 'gamma'] as const;
export type EegChannel = (typeof EEG_CHANNELS)[number];

/** One interpreted frame from the server: p = 25 band powers (channel-major), tot = total per electrode, idx = indices. */
export interface EegLiveFrame {
  t: number;
  p: number[];
  tot: number[];
  idx: { e: number | null; c: number | null; a: number | null };
}

export interface EegLiveQuality {
  /** Per electrode 0..4, averaged over the last ~3 s on the server. */
  channels: Record<EegChannel, number | null>;
  /** The colour each electrode shows (with hysteresis on the server). Older servers do not send it. */
  levels?: Partial<Record<EegChannel, 'good' | 'fair' | 'poor' | null>>;
  overall: number | null;
  battery: number | null;
  rawDev: string;
}

export interface EegLiveIndex {
  /** Mean of the last 40 s of usable signal. */
  value: number | null;
  /** Against the baseline: median +- 0.5 SD. Null until the baseline is ready. */
  level: 'below' | 'around' | 'above' | null;
  median: number | null;
  low: number | null;
  high: number | null;
}

export interface EegLiveIndices {
  reference: 'none' | 'measuring' | 'weak' | 'ready';
  engagement: EegLiveIndex;
  cognitiveLoad: EegLiveIndex;
}

export interface EegLiveState {
  serverTime: number;
  /** Monitoring on/off, shared by everyone who watches (older servers do not send it: treated as on). */
  monitoring?: boolean;
  recorderConnected: boolean;
  lastFrameAgeMs: number | null;
  recording: boolean;
  participantId: string | null;
  phase: string | null;
  headset: string | null;
  simulated: boolean;
  quality: EegLiveQuality | null;
  /** Engagement and cognitive load against the participant's own baseline (older servers do not send it). */
  indices?: EegLiveIndices | null;
  /** Contact Quality (dev stream) and EEG Quality (eq stream), each null until its stream delivers. */
  contact?: EegLiveQuality | null;
  eegQuality?: EegLiveQuality | null;
  /** What the participant did last on the Code Review screen (only while a recording runs for them). A neutral kind plus a file or section name. */
  lastActivity?: { kind: string; detail: string | null; ageMs: number } | null;
}

export type EegLiveConnection = 'connecting' | 'live' | 'reconnecting' | 'denied' | 'unavailable';

const KEEP_MS = 130_000;

/**
 * The live EEG feed (websocket to the local portal server, which relays what the recorder pushes). Page scoped: provided by the
 * live page, connects on start and disconnects on destroy. The address comes from the page itself (same origin, through the dev
 * server's proxy), so a colleague who opened the portal by the host laptop's IP gets the feed from that laptop.
 */
@Injectable()
export class EegLiveService implements OnDestroy {
  private api = inject(AdminApiService);
  private auth = inject(AuthService);

  readonly connection = signal<EegLiveConnection>('connecting');
  readonly state = signal<EegLiveState | null>(null);
  /** Bumped (at most every 250 ms) when frames changed, so the page redraws without 8 signal writes a second. */
  readonly version = signal(0);
  /** Local clock (ms) when the state message arrived, to age "last data" between the 1 s heartbeats. */
  readonly stateAt = signal(0);

  frames: EegLiveFrame[] = [];

  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private bumpTimer: ReturnType<typeof setInterval> | null = null;
  private dirty = false;

  async start(): Promise<void> {
    this.stopped = false;
    try {
      const status = await this.api.getEegLiveStatus();
      if (!status.available) {
        this.connection.set('unavailable');
        return;
      }
    } catch {
      /* the status route is a hint; a failure falls through to the real connection attempt */
    }
    if (this.stopped) return;
    this.bumpTimer = setInterval(() => {
      if (this.dirty) {
        this.dirty = false;
        this.version.update((v) => v + 1);
      }
    }, 250);
    this.open();
  }

  private open(): void {
    const token = this.auth.token();
    if (!token) {
      this.connection.set('denied');
      return;
    }
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${scheme}://${location.host}/api/admin/eeg-live/ws`);
    this.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'auth', token }));
    ws.onmessage = (ev) => this.onMessage(ev.data as string);
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (ev.code === 4403 || ev.code === 4401) {
        this.connection.set('denied');
        return;
      }
      this.connection.set('reconnecting');
      const wait = Math.min(10_000, 1000 * 2 ** this.retry++);
      this.retryTimer = setTimeout(() => this.open(), wait);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    switch (msg.type) {
      case 'ready':
        this.connection.set('live');
        this.retry = 0;
        break;
      case 'history':
        this.frames = Array.isArray(msg.frames) ? msg.frames : [];
        this.dirty = true;
        break;
      case 'pow': {
        const { type: _type, ...frame } = msg;
        this.frames.push(frame as EegLiveFrame);
        const cutoff = (frame as EegLiveFrame).t - KEEP_MS;
        while (this.frames.length && this.frames[0].t < cutoff) this.frames.shift();
        this.dirty = true;
        break;
      }
      case 'state':
        this.state.set(msg as EegLiveState);
        this.stateAt.set(Date.now());
        break;
    }
  }

  /** Starts or stops the monitoring for everyone: the server tells the recorder to stop/resume sending frames. */
  setMonitoring(on: boolean): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ type: 'monitor', on }));
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.bumpTimer) clearInterval(this.bumpTimer);
    this.retryTimer = null;
    this.bumpTimer = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
  }

  ngOnDestroy(): void {
    this.stop();
  }
}
