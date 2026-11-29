// Per-host render resolution: what the canvas and the scenes render at. Never hashed and never seen by
// another host: scene state comes from ticks alone, so a host may draw any frame at any size.
//
//  - The canvas backs at its CSS size × devicePixelRatio, the ratio capped (MAX_DPR).
//  - Auto mode fits that into AUTO_CAP_PX (1440p's area: a 4K canvas renders at 2560x1440 at most),
//    then a scale step from STEPS that the controller picks from measured frame times. The browser
//    upscales the canvas to the screen (bilinear), so every pass (scenes, mix, post) runs at the
//    internal size.
//  - Fixed modes: that share of the canvas. The area cap (`maxPx`, ☰ → graphics "max resolution")
//    applies to every mode: 1440p by default.
// No DOM here, so node tests it with synthetic frame times.

export const STEPS = [1, 0.85, 0.75, 0.6, 0.5] as const;
export const MAX_DPR = 2;
export const AUTO_CAP_PX = 2560 * 1440;

export type ScaleMode = 'auto' | '100' | '75' | '50';
export const SCALE_MODES: readonly { id: ScaleMode; name: string }[] = [
  { id: 'auto', name: 'auto' }, { id: '100', name: '100%' }, { id: '75', name: '75%' }, { id: '50', name: '50%' },
];
/** Max fps choices (0 = uncapped); 60 by default: a 120-240 Hz screen otherwise gives each frame 4-8 ms. */
export const MAX_FPS = [60, 30, 0] as const;
export type MaxFps = (typeof MAX_FPS)[number];
export interface RenderSettings { mode: ScaleMode; maxFps: MaxFps }
export const DEFAULT_RENDER: RenderSettings = { mode: 'auto', maxFps: 60 };

/** Stored settings carry `v`: saves from before the 60 fps default (no `v`) keep a 30 cap, anything else becomes 60. */
export const SETTINGS_V = 2;
export function parseSettings(s: string | null): RenderSettings {
  try {
    const o = JSON.parse(s ?? '') as Partial<RenderSettings> & { v?: number };
    const fps = (MAX_FPS as readonly number[]).includes(o.maxFps as number) && (o.v === SETTINGS_V || o.maxFps === 30) ? o.maxFps! : DEFAULT_RENDER.maxFps;
    return { mode: SCALE_MODES.some((m) => m.id === o.mode) ? o.mode! : DEFAULT_RENDER.mode, maxFps: fps };
  } catch { return { ...DEFAULT_RENDER }; }
}

/** The canvas backing size for a CSS box: device pixels, the pixel ratio capped at `maxDpr`. */
export function canvasSize(cssW: number, cssH: number, dpr: number, maxDpr = MAX_DPR): [number, number] {
  const r = Math.min(dpr || 1, maxDpr);
  return [Math.max(1, Math.round(cssW * r)), Math.max(1, Math.round(cssH * r))];
}

/** `w`x`h` fitted into `capPx` pixels (aspect kept, never up), then times `scale`. */
export function internalSize(w: number, h: number, scale: number, capPx = Infinity): [number, number] {
  const k = Math.min(1, Math.sqrt(capPx / (w * h))) * scale;
  return [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))];
}

/** What a frame shows, as the controller needs it. */
export interface ScaleView {
  /** The scene shown alone, or the outgoing one during a transition. */
  scene: string;
  trans: { from: string; to: string } | null;
}

/** Per device (localStorage): each scene's last good scale and GPU cost, and the transitions' extra steps. */
export interface ScaleMemory {
  v: 1;
  /** `s`: the scale it ran at when it was left; `c`: GPU ms per megapixel at steady state. */
  scenes: Record<string, { s: number; c?: number }>;
  /** Steps transitions start below their prediction (learned: a transition that had to drop adds one). */
  extra: number;
}
export interface ScaleStore { load(): ScaleMemory | null; save(m: ScaleMemory): void }
const MAX_REMEMBERED = 400;

/** The controller's thresholds, as shares of the frame budget (the display's interval, or the fps cap's). */
export const RULES = {
  /** GPU ms (median of the last samples) over this share of the budget: drop. */
  over: 0.9,
  /** A drop goes down until the prediction fits this share. */
  fit: 0.8,
  /** Raise when the next step up is predicted under this share (gap to `over`: no oscillation). */
  raise: 0.7,
  /** Transitions start at the largest step whose predicted B + mix cost fits this share (A is a held frame, engine.ts). */
  trans: 0.85,
  /** The mix's share on top of the incoming scene. */
  mix: 1.1,
  /** Without GPU timing: share of dropped frames (> DROP_AT x interval) in the last second that drops. */
  drops: 0.1,
  /** ms before a raise may follow the last change: with GPU timing / rAF only (doubled per failed raise). */
  holdGpu: 2000, holdRaf: 8000, holdMax: 64000,
  /** A drop this soon after a raise marks the raise failed. */
  failWithin: 6000,
  /** After any change, frames for this long are ignored (sizes realloc, the GPU settles). */
  settle: 500,
  /** A scene shown at least this long is remembered when it's left. */
  remember: 2000,
  /** Clean transitions before the learned extra step comes off again. */
  cleanToForget: 4,
} as const;
export const DROP_AT = 1.5;

interface Sample { at: number; v: number }
const median = (a: number[]) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
const pct = (a: number[], q: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] : 0; };
const idxOf = (s: number) => { let best = 0; STEPS.forEach((x, i) => { if (Math.abs(x - s) < Math.abs(STEPS[best] - s)) best = i; }); return best; };

/**
 * Picks the scale step per frame in auto mode:
 *  - steady scene: drop when the smoothed GPU ms (median of the last 5 timestamp samples) passes
 *    `over` x budget, straight to the step predicted to fit (cost ∝ pixels); without timestamps, when
 *    10% of the last second's frames missed 1.5 intervals, one step. A host that drops frames while
 *    its GPU idles (CPU-bound) is left alone. Raise one step after `hold` of headroom (next step
 *    predicted under `raise` x budget, or no drops at all without timestamps); a raise undone within
 *    6 s doubles that step's hold.
 *  - transition: starts at max(outgoing step, incoming scene's remembered step, the step whose
 *    predicted B + mix cost fits: A is held) + the learned extra; drops faster (2 samples / 3 missed
 *    frames); never raises. The incoming scene keeps that step when it ends (no realloc), then
 *    raises as usual.
 *  - a cut / page start: the scene's remembered step (or the one its remembered cost fits).
 */
export class ScaleController {
  mode: ScaleMode = 'auto';
  /** The canvas's area cap (graphics.ts max resolution); every pass renders inside it. */
  maxPx = AUTO_CAP_PX;
  private lv = 0;
  private mem: ScaleMemory;
  private store: ScaleStore | null;
  private key = '';
  private view: ScaleView | null = null;
  private since = 0;
  private changed = -Infinity;
  private raisedAt = -Infinity;
  private raisedFrom = -1;
  private fail = STEPS.map(() => 0);
  private gpuWin: Sample[] = [];
  private dtWin: Sample[] = [];
  private cost: number | null = null;
  private transDropped = false;
  private clean = 0;
  private budget = 1000 / 60;
  /** Device pixels the canvas has at scale 1 (after the cap), for cost predictions. */
  fullPx = 1920 * 1080;
  /** What the last change was, for the HUD. */
  why = 'start';

  constructor(store: ScaleStore | null = null) {
    this.store = store;
    const m = store?.load();
    this.mem = m && m.v === 1 && m.scenes && typeof m.scenes === 'object' ? { v: 1, scenes: m.scenes, extra: Math.max(0, Math.min(3, m.extra | 0)) } : { v: 1, scenes: {}, extra: 0 };
  }

  /** The step's scale; fixed modes give theirs. */
  get scale(): number { return this.mode === 'auto' ? STEPS[this.lv] : +this.mode / 100; }
  get capPx(): number { return this.maxPx; }
  get level(): number { return this.lv; }
  get memory(): Readonly<ScaleMemory> { return this.mem; }

  /** Once per frame, before drawing it: the scale to draw `v` at. */
  frameScale(v: ScaleView, now: number): number {
    const key = v.trans ? `t:${v.trans.from}>${v.trans.to}` : `s:${v.scene}`;
    if (key !== this.key) this.enter(v, key, now);
    return this.scale;
  }

  private mp(i: number): number { return (this.fullPx * STEPS[i] * STEPS[i]) / 1e6; }
  /** Largest scale whose predicted cost (ms per MP x pixels) fits `share` x budget, at or below step `from`. */
  private fitting(c: number, share: number, from = 0): number {
    for (let i = from; i < STEPS.length; i++) if (c * this.mp(i) <= share * this.budget) return i;
    return STEPS.length - 1;
  }

  private enter(v: ScaleView, key: string, now: number): void {
    const prev = this.view, wasTrans = !!prev?.trans;
    if (prev && !prev.trans && now - this.since >= RULES.remember) this.remember(prev.scene);
    if (wasTrans && !this.transDropped && ++this.clean >= RULES.cleanToForget) { this.clean = 0; if (this.mem.extra > 0) { this.mem.extra--; this.save(); } }
    this.key = key; this.view = v; this.since = now;
    this.gpuWin = []; this.dtWin = []; this.transDropped = false;
    if (this.mode !== 'auto') return;
    const lv = this.target(v, wasTrans);
    if (v.trans) this.cost = null;
    else this.cost = this.mem.scenes[v.scene]?.c ?? null;
    this.set(lv, now, v.trans ? 'transition' : lv === this.lv ? this.why : 'remembered', false);
  }

  /** The step a frame showing `v` starts at (from the current one). */
  private target(v: ScaleView, afterTrans: boolean): number {
    let lv = this.lv;
    if (v.trans) {
      const a = this.mem.scenes[v.trans.from], b = this.mem.scenes[v.trans.to];
      lv = Math.max(lv, b ? idxOf(b.s) : lv);
      // the outgoing scene draws once (its held frame), so B + the mix is what each frame costs
      const cb = b?.c ?? this.cost ?? a?.c;
      if (cb !== undefined && cb !== null) lv = Math.max(lv, this.fitting(cb * RULES.mix, RULES.trans));
      return Math.min(STEPS.length - 1, lv + this.mem.extra);
    }
    // into a scene: after its transition keep the step (no realloc); after a cut or at load, what it's known for
    const m = this.mem.scenes[v.scene];
    if (afterTrans || !m) return lv;
    return m.c !== undefined ? this.fitting(m.c, RULES.fit) : idxOf(m.s);
  }

  /** The scale a frame showing `v` would get, without changing anything (sizes a pending switch ahead). */
  peek(v: ScaleView): number {
    if (this.mode !== 'auto') return this.scale;
    const key = v.trans ? `t:${v.trans.from}>${v.trans.to}` : `s:${v.scene}`;
    return key === this.key ? this.scale : STEPS[this.target(v, !!this.view?.trans)];
  }

  private remember(id: string): void {
    const e: { s: number; c?: number } = { s: STEPS[this.lv] };
    if (this.cost !== null) e.c = Math.round(this.cost * 1000) / 1000;
    delete this.mem.scenes[id];
    this.mem.scenes[id] = e;
    const ids = Object.keys(this.mem.scenes);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_REMEMBERED))) delete this.mem.scenes[old];
    this.save();
  }
  private save(): void { try { this.store?.save(this.mem); } catch { /* storage full or blocked */ } }

  /** `measured`: a drop or raise from frame times (a scene's or transition's starting step is neither). */
  private set(lv: number, now: number, why: string, measured = true): void {
    lv = Math.max(0, Math.min(STEPS.length - 1, lv));
    if (lv === this.lv) return;
    if (measured && lv > this.lv) {
      // a drop soon after a raise: that raise failed, the step above waits longer next time
      if (now - this.raisedAt < RULES.failWithin && this.raisedFrom > 0 && lv >= this.raisedFrom) this.fail[this.raisedFrom - 1]++;
      if (this.view?.trans) this.transDropped = true;
    } else if (measured) { this.raisedAt = now; this.raisedFrom = this.lv; }
    this.lv = lv; this.changed = now; this.why = why;
    this.gpuWin = []; this.dtWin = [];
  }

  /** A GPU timing (ms) of a frame drawn at `scale`; samples from another step are ignored. */
  gpu(ms: number, scale: number, now: number): void {
    if (Math.abs(scale - this.scale) > 1e-6 || now - this.changed < RULES.settle) return;
    this.gpuWin.push({ at: now, v: ms });
    if (this.gpuWin.length > 64) this.gpuWin.shift();
    if (!this.view?.trans) {
      const c = ms / Math.max(0.01, this.mp(this.lv));
      this.cost = this.cost === null ? c : this.cost * 0.9 + c * 0.1;
    }
    this.decide(now);
  }

  /** After each frame: its interval (rAF ms) and the budget (display interval, or the fps cap's). */
  frame(dt: number, budget: number, now: number): void {
    this.budget = budget;
    if (dt <= 0 || dt > 1000 || now - this.changed < RULES.settle) return;
    this.dtWin.push({ at: now, v: dt });
    while (this.dtWin.length && this.dtWin[0].at < now - 1000) this.dtWin.shift();
    this.decide(now);
  }

  private decide(now: number): void {
    if (this.mode !== 'auto') return;
    const T = this.budget, trans = !!this.view?.trans;
    const fresh = this.gpuWin.filter((s) => s.at > now - 1000);
    const minGpu = trans ? 2 : 3;
    if (fresh.length >= minGpu) {
      const m = median(fresh.slice(-5).map((s) => s.v));
      if (m > RULES.over * T) {
        if (this.lv === STEPS.length - 1) return;
        const per = m / this.mp(this.lv);
        this.drop(Math.max(this.lv + 1, this.fitting(per, RULES.fit, this.lv)), now, `gpu ${m.toFixed(1)} ms`);
        return;
      }
    } else {
      const d = this.dtWin, missed = d.filter((s) => s.v > DROP_AT * T).length;
      const gpuIdle = fresh.length > 0 && median(fresh.map((s) => s.v)) < 0.6 * T;
      const over = trans ? d.slice(-15).filter((s) => s.v > DROP_AT * T).length >= 3 : d.length >= 20 && missed >= RULES.drops * d.length;
      if (over && !gpuIdle && this.lv < STEPS.length - 1) { this.drop(this.lv + 1, now, `${missed} missed frames`); return; }
    }
    if (trans || this.lv === 0) return;
    // headroom: one step up
    const hasGpu = this.gpuWin.length > 0;
    const hold = Math.min(RULES.holdMax, (hasGpu ? RULES.holdGpu : RULES.holdRaf) * 2 ** this.fail[this.lv - 1]);
    if (now - this.changed < hold || now - this.since < Math.min(hold, RULES.holdGpu)) return;
    const up = (STEPS[this.lv - 1] / STEPS[this.lv]) ** 2;
    if (hasGpu) {
      const w = this.gpuWin.filter((s) => s.at > now - hold);
      if (w.length >= 10 && pct(w.map((s) => s.v), 0.9) * up <= RULES.raise * T) this.set(this.lv - 1, now, 'headroom');
    } else {
      // rAF only: a full hold of frames, none missed
      const all = this.dtWin;
      if (all.length >= 20 && all.every((s) => s.v <= DROP_AT * T)) this.set(this.lv - 1, now, 'no drops');
    }
  }

  private drop(lv: number, now: number, why: string): void {
    // the first drop in a transition: later transitions start a step lower
    const first = !!this.view?.trans && !this.transDropped;
    this.set(lv, now, why);
    if (first) { this.clean = 0; this.mem.extra = Math.min(3, this.mem.extra + 1); this.save(); }
  }

  /** One HUD line, e.g. `render 75% of 2560x1440 (auto: gpu 14.2 ms)`. */
  line(w: number, h: number): string {
    return `render ${w}x${h} = ${Math.round(this.scale * 100)}%${this.mode === 'auto' ? ` auto (${this.why}${this.mem.extra ? `, transitions -${this.mem.extra}` : ''})` : ' fixed'}`;
  }
}

/**
 * A max-fps cap with even pacing: it draws every n-th display refresh, so frames stay evenly spaced
 * (a plain 60 on 144 Hz would alternate 2 and 3 refreshes: judder). n = the whole number of
 * refreshes nearest hz / cap, one more when that would run over 1.25 x the cap: 120 Hz -> 60 fps,
 * 144 -> 72, 165 -> 55, 240 -> 60, 90 -> 45; at most 1.1 x the cap (a 60 Hz screen) every refresh draws.
 * Each drawn frame re-anchors on its rAF time, so nothing drifts, and a late frame shifts the phase
 * rather than skipping ahead.
 */
export class FpsCap {
  fps: MaxFps = DEFAULT_RENDER.maxFps;
  private next = 0;
  /** Display refreshes per drawn frame at `hz`. */
  every(hz: number): number {
    if (!this.fps || hz <= this.fps * 1.1) return 1;
    let n = Math.max(1, Math.round(hz / this.fps));
    if (hz / n > this.fps * 1.25) n++;
    return n;
  }
  /** True: draw on this rAF callback (`now`, the display's refresh `interval` in ms). */
  draw(now: number, interval: number): boolean {
    const n = this.every(1000 / interval);
    if (n === 1) { this.next = 0; return true; }
    if (now < this.next - interval / 2) return false; // half a refresh of slack: rAF times jitter
    this.next = now + n * interval;
    return true;
  }
  /** The frame budget under the cap. */
  budget(interval: number): number { return interval * this.every(1000 / interval); }
}
