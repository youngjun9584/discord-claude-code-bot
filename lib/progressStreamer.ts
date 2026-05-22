// Claude stdout 갱신 → Discord edit를 분리하는 스케줄러.
// - text는 tail(N자)만 유지하는 ring buffer
// - render는 intervalMs 간격으로만 호출, 진행 중이면 다음 tick 스킵
// - stop()은 idempotent + 선택적 최종 flush

export interface ProgressSnapshot {
  text: string;
  tools: string[];
}

export interface ProgressStreamerOptions {
  intervalMs?: number;
  tailSize?: number;
  render: (snapshot: ProgressSnapshot) => Promise<void>;
}

export class ProgressStreamer {
  private readonly intervalMs: number;
  private readonly tailSize: number;
  private readonly render: (snapshot: ProgressSnapshot) => Promise<void>;

  private text = '';
  private readonly tools = new Set<string>();
  private dirty = false;
  private inFlight: Promise<void> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(opts: ProgressStreamerOptions) {
    this.intervalMs = opts.intervalMs ?? 1500;
    this.tailSize = opts.tailSize ?? 1800;
    this.render = opts.render;
  }

  pushText(delta: string): void {
    if (!delta) return;
    const next = this.text + delta;
    this.text = next.length > this.tailSize ? next.slice(-this.tailSize) : next;
    this.dirty = true;
  }

  addTool(name: string): void {
    if (!name) return;
    const sizeBefore = this.tools.size;
    this.tools.add(name);
    if (this.tools.size !== sizeBefore) this.dirty = true;
  }

  snapshot(): ProgressSnapshot {
    return { text: this.text, tools: [...this.tools] };
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
  }

  async stop(opts: { flush?: boolean } = {}): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight) {
      try { await this.inFlight; } catch { /* swallow */ }
    }
    const shouldFlush = opts.flush ?? true;
    if (shouldFlush) {
      try { await this.render(this.snapshot()); } catch { /* swallow */ }
    }
  }

  private tick(): Promise<void> {
    if (this.inFlight || !this.dirty || this.stopped) return Promise.resolve();
    this.dirty = false;
    const snap = this.snapshot();
    const settled = this.render(snap).catch(() => { /* swallow */ });
    this.inFlight = settled.then(() => { this.inFlight = null; });
    return this.inFlight;
  }
}
