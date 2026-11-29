// This host's frame report for the server (src/core/perf.ts): per scene shown alone, and per
// transition (by the scene coming in), frame intervals, GPU ms, dropped frames, render scale and the
// cold start. Sent every ~30 s and when a new scene settles. No DOM, so node tests it.
import { Tally } from './framehist.ts';
import type { PerfEntry, PerfKind, PerfReport } from '../core/perf.ts';
import { MAX_ENTRIES } from '../core/perf.ts';
import { DROP_AT } from './renderscale.ts';

/** What a frame shows: a scene alone, or a transition into `id`. */
export interface Shown { kind: PerfKind; id: string; via?: string }
export const shownKey = (s: Shown) => `${s.kind}:${s.id}`;

interface Acc { kind: PerfKind; id: string; via?: string; tally: Tally; gpu: Tally; gpuN: number; drops: number; scaleSum: number; first: number }

export const REPORT_MS = 30000;
/** Entries with fewer frames wait for the next report. */
const MIN_FRAMES = 10;

export interface ReportInfo { adapter: string; hz: number; dpr: number; canvas: [number, number]; size: [number, number]; scale: number; mode: string }

export class PerfReporter {
  private acc = new Map<string, Acc>();
  private prev: Shown | null = null;
  private prevScale = 1;
  private last = 0;
  /** The segment (one stretch of one thing shown): its first intervals. */
  private segKey = '';
  private segN = 0;
  private settled = '';
  private nextAt = 0;
  private recent: { at: number; dt: number }[] = [];
  private send: (r: PerfReport) => void;
  private info: () => ReportInfo;
  private every: number;

  constructor(send: (r: PerfReport) => void, info: () => ReportInfo, every = REPORT_MS) {
    this.send = send; this.info = info; this.every = every;
  }

  /**
   * Once per drawn frame (its rAF time), after drawing `shown` at `scale`; `budget` = the frame
   * interval it should hold. The interval ending here is the previous frame's cost, so it counts for
   * what that one drew.
   */
  frame(now: number, shown: Shown, scale: number, budget: number): void {
    const dt = this.last ? now - this.last : 0;
    this.last = now;
    if (this.prev && dt > 0 && dt < 5000) {
      const a = this.entry(this.prev);
      a.tally.add(dt); a.scaleSum += this.prevScale;
      if (dt > DROP_AT * budget) a.drops++;
      if (this.segN < 3) a.first = Math.max(a.first, dt);
      this.segN++;
      this.recent.push({ at: now, dt });
    }
    while (this.recent.length && this.recent[0].at < now - 2000) this.recent.shift();
    const k = shownKey(shown);
    if (k !== this.segKey) { this.segKey = k; this.segN = 0; }
    this.prev = shown; this.prevScale = scale;
    if (!this.nextAt) this.nextAt = now + this.every;
    // a new scene settled (after its transition or a cut): send what the last one did
    const settledNow = shown.kind === 'scene' ? shown.id : this.settled;
    if (settledNow !== this.settled) { const first = !this.settled; this.settled = settledNow; if (!first) this.flush(now); }
    else if (now >= this.nextAt) this.flush(now);
  }

  /** The page was hidden: the next interval is not a frame. */
  gap(): void { this.last = 0; }

  /** A GPU timing (ms) of a frame showing `shown`. */
  gpu(ms: number, shown: Shown): void {
    const a = this.entry(shown);
    a.gpu.add(ms); a.gpuN++;
  }

  private entry(s: Shown): Acc {
    const k = shownKey(s);
    let a = this.acc.get(k);
    if (!a) this.acc.set(k, (a = { kind: s.kind, id: s.id, tally: new Tally(), gpu: new Tally(), gpuN: 0, drops: 0, scaleSum: 0, first: 0 }));
    if (s.via) a.via = s.via;
    return a;
  }

  /** fps over the last 2 s. */
  fps(): number {
    const t = this.recent.reduce((x, r) => x + r.dt, 0);
    return t ? (1000 * this.recent.length) / t : 0;
  }

  /** Send every entry with enough frames (the rest wait); null when there was nothing. */
  flush(now: number): PerfReport | null {
    this.nextAt = now + this.every;
    const entries: PerfEntry[] = [];
    for (const [k, a] of this.acc) {
      const n = a.tally.summary(1e9).frames;
      if (n < MIN_FRAMES) continue;
      const t = a.tally.summary(1e9), g = a.gpuN ? a.gpu.summary(1e9) : null;
      entries.push({
        kind: a.kind, id: a.id, ...(a.via ? { via: a.via } : {}), frames: n, p50: t.median, p95: t.p95, worst: t.worst,
        drop: (100 * a.drops) / n, gpu50: g ? g.median : null, gpu95: g ? g.p95 : null, scale: Math.round((1000 * a.scaleSum) / n) / 1000, first: a.first,
      });
      this.acc.delete(k);
    }
    if (!entries.length) return null;
    // the busiest first, so a cut to MAX_ENTRIES keeps them
    entries.sort((a, b) => b.frames - a.frames);
    const i = this.info();
    const r: PerfReport = { ...i, fps: Math.round(this.fps() * 10) / 10, entries: entries.slice(0, MAX_ENTRIES) };
    this.send(r);
    return r;
  }
}
