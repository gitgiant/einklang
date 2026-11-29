// A page's render-size and frame-report glue (main page and gallery): the scale controller and fps cap
// (renderscale.ts) behind each Engine's sizing, the GPU sampler feeding the controller, the debug panel
// and the frame report (perfreport.ts), the engine's warm-up and texture release, and the graphics tab
// (☰ → graphics: preset + options, graphics.ts) with the measured fps / GPU ms / scale and the perf HUD.
// Settings and the per-scene memory are per device; every option applies live.
import type { Engine } from './engine.ts';
import type { Gpu } from './gpu/gpu.ts';
import { Refresh } from './framehist.ts';
import { GpuSampler } from './gpusampler.ts';
import { PerfReporter, type Shown } from './perfreport.ts';
import type { PerfView } from './perfpanel.ts';
import type { PerfReport } from '../core/perf.ts';
import { setRenderLimit } from './media.ts';
import { setVideoCap } from './media.ts';
import { DROP_AT, FpsCap, MAX_DPR, ScaleController, type ScaleMemory, type ScaleView } from './renderscale.ts';
import {
  DENSITY, GRID_PX, MAX_RES_PX, OPTIONS, POST_Q, PRESET_IDS, SAME_EVERYWHERE, change, choosePreset, mediaSize, parsePrefs, serializePrefs,
  type Graphics, type GraphicsPrefs, type Hud, type Preset,
} from './graphics.ts';
import { HOST_QUALITY } from '../../lab/api/index.ts';

/** `render` = the display tab's older save (read once, graphics.ts parsePrefs). */
const PREFS_KEY = 'graphics', LEGACY_KEY = 'render', MEMORY_KEY = 'render.scenes';
const PRESET_NOTES: Record<Preset | 'custom', string> = {
  low: 'half scale inside 1080p at 30 fps, no glow, small sim grids, a third of the particles, transitions cut on this screen, video at 720p',
  medium: '75% inside 1080p at 60 fps, half-size glow, 60% of the particles, video at 1080p',
  high: 'every pixel of 1440p at 60 fps (no adaptive drops), full glow',
  ultra: 'every pixel up to 4K, uncapped fps, 1440p sim grids, both scenes live in transitions',
  auto: 'the default: scale steps down from 100% inside 1440p when frames drop, 60 fps, full glow, the outgoing scene held in transitions',
  custom: 'your own mix of the options below',
};
const HUD_CSS = `#perfHud { position: fixed; top: 8px; right: 8px; z-index: 4; padding: 4px 8px; background: #000b; border-radius: 6px; color: #d8d8d8;
  font: 12px/1.35 ui-monospace, monospace; white-space: pre; pointer-events: none; }
#graphics .presets { display: flex; flex-wrap: wrap; gap: 6px; }
#graphics .status { font-family: ui-monospace, monospace; padding: 6px 0; white-space: pre-line; }
#graphics p.cost { margin: 2px 0 0; }`;
/** A scene that hasn't drawn for this long gives its frame-sized textures back. */
const RELEASE_MS = 30000;
/** Scenes holding frame-sized textures at once: the shown one, a transition's other, the next pick, one more. */
const KEEP_SCENES = 4;
const GRID: ScaleView = { scene: 'grid', trans: null };

const ls = {
  get: (k: string): string | null => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

export interface HostRenderOpts {
  /** Where frame reports go (the app: the server); none in the gallery. */
  report?: (r: PerfReport) => void;
  perf?: PerfView;
  /** The gallery's grid of four: one scale for every cell. */
  grid?: () => boolean;
  /** `?warm=0` turns the warm-up off (to compare first frames). */
  warm?: boolean;
}

/** What an engine's last frame showed, for the reports. */
export function shownOf(e: Engine): Shown {
  const t = e.transition;
  return t ? { kind: 'transition', id: t.to, via: `${t.type} from ${t.from}` } : { kind: 'scene', id: e.scene.def.id };
}

export class HostRender {
  readonly ctl = new ScaleController({
    load: () => { try { return JSON.parse(ls.get(MEMORY_KEY) ?? 'null') as ScaleMemory | null; } catch { return null; } },
    save: (m) => ls.set(MEMORY_KEY, JSON.stringify(m)),
  });
  readonly cap = new FpsCap();
  readonly refresh = new Refresh();
  readonly sampler: GpuSampler<Shown>;
  readonly reporter: PerfReporter | null;
  /** The graphics tab (a live element: menusheet parks it). */
  readonly el = document.createElement('div');
  /** The perf HUD (top right; off / fps / full). */
  readonly hud = document.createElement('div');
  private engines: Engine[];
  private perf: PerfView | null;
  private last = 0;
  private lastDt = 0;
  private lastRaf = 0;
  private prefs: GraphicsPrefs;
  private warmAllowed: boolean;
  private status = document.createElement('div');
  /** Drawn-frame interval and GPU ms, smoothed; GPU null until a timestamp sample arrives. */
  private dtAvg = 0;
  private gpuAvg: number | null = null;
  private gpuAt = 0;

  constructor(gpu: Gpu, engines: Engine[], o: HostRenderOpts = {}) {
    this.engines = engines; this.perf = o.perf ?? null;
    this.sampler = new GpuSampler(gpu.device);
    this.warmAllowed = o.warm !== false;
    this.prefs = parsePrefs(ls.get(PREFS_KEY), ls.get(LEGACY_KEY));
    const grid = o.grid ?? (() => false), ctl = this.ctl;
    for (const e of engines) {
      e.sizing = {
        maxDpr: MAX_DPR,
        get capPx() { return ctl.capPx; },
        scale: (v, px) => { ctl.fullPx = px; return ctl.frameScale(grid() ? GRID : v, performance.now()); },
        peek: (v) => ctl.peek(grid() ? GRID : v),
      };
      e.releaseAfter = RELEASE_MS; e.keepScenes = KEEP_SCENES;
    }
    this.apply();
    this.reporter = o.report ? new PerfReporter(o.report, () => {
      const e = engines[0];
      return { adapter: gpu.adapterInfo, hz: this.refresh.hz, dpr: devicePixelRatio || 1, canvas: e.canvasSize, size: e.size, scale: e.drawnScale, mode: `${this.prefs.preset}:${this.prefs.g.scale}` };
    }) : null;
    document.addEventListener('visibilitychange', () => { this.last = 0; this.lastRaf = 0; this.reporter?.gap(); });
    // a shared tab / screen decodes no larger than the (capped) canvas
    setRenderLimit(() => { const [w, h] = engines[0].canvasSize; return w ? [w, h] : null; });
    setVideoCap((w, h) => mediaSize(w, h, this.prefs.g.media));
    const st = document.createElement('style'); st.textContent = HUD_CSS; document.head.append(st);
    this.hud.id = 'perfHud'; document.body.append(this.hud);
    this.el.id = 'graphics';
    this.status.className = 'status'; this.status.id = 'gfxStatus';
    this.menu();
    // the measured numbers (tab + HUD) at 4 Hz: no DOM work per frame
    setInterval(() => this.show(), 250);
  }

  /** The frame budget: the display's interval, or the fps cap's. */
  get budget(): number { return this.cap.budget(this.refresh.interval); }

  /** Every rAF callback: false = skip it (the max-fps cap). Measures the refresh rate from all of them. */
  draw(now: number): boolean {
    const dt = this.lastRaf ? now - this.lastRaf : 0;
    this.lastRaf = now;
    if (dt > 0 && dt < 5000) this.refresh.add(dt);
    return this.cap.draw(now, this.refresh.interval);
  }

  /** Before drawing: maybe GPU-time this frame; warm-ups only run while frames hold the budget. */
  before(now: number): void {
    this.sampler.before(this.engines[0], now);
    const ok = !this.lastDt || this.lastDt <= 1.25 * this.budget;
    for (const e of this.engines) e.warmBudget = ok ? 1 : 0;
  }

  /** After drawing: `now` = the rAF time, `shown` = what the first engine drew. */
  after(now: number, shown: Shown): void {
    const dt = this.last ? now - this.last : 0;
    this.last = now; this.lastDt = dt;
    if (dt > 0 && dt < 1000) this.dtAvg = this.dtAvg ? this.dtAvg + 0.05 * (dt - this.dtAvg) : dt;
    this.ctl.frame(dt, this.budget, now);
    this.reporter?.frame(now, shown, this.engines[0].drawnScale, this.budget);
    this.sampler.after(this.engines[0], shown, (ms, scale, tag) => {
      const t = performance.now();
      this.ctl.gpu(ms, scale, t);
      this.gpuAvg = this.gpuAvg === null || t - this.gpuAt > 2000 ? ms : this.gpuAvg + 0.2 * (ms - this.gpuAvg);
      this.gpuAt = t;
      this.perf?.gpuSample(t, ms);
      this.reporter?.gpu(ms, tag);
    });
  }

  /** HUD line: sizes, scale and why, the warm-up. */
  line(): string {
    const e = this.engines[0], [w, h] = e.size, [cw, ch] = e.canvasSize;
    const hz = this.refresh.hz, n = this.cap.every(hz), f = this.prefs.g.maxFps;
    const fps = f ? `  ·  max ${f} fps: ${n > 1 ? `${Math.round(hz / n)} (${hz} Hz / ${n})` : `every frame (${hz} Hz)`}` : `  ·  uncapped (${hz} Hz)`;
    return `${this.ctl.line(w, h)} of canvas ${cw}x${ch} (dpr ${devicePixelRatio || 1}${(devicePixelRatio || 1) > MAX_DPR ? ` capped ${MAX_DPR}` : ''})${fps}  ·  ${e.warmOn ? e.warmLine() : 'warm-up off'}`;
  }

  /** The settings now (a preset's, or custom). */
  get graphics(): Readonly<GraphicsPrefs> { return this.prefs; }

  private apply(): void {
    const g = this.prefs.g, gridPx = GRID_PX[g.grid];
    this.ctl.mode = g.scale;
    this.ctl.maxPx = MAX_RES_PX[g.maxRes];
    this.cap.fps = g.maxFps;
    HOST_QUALITY.post = POST_Q[g.post];
    HOST_QUALITY.density = DENSITY[g.density];
    // frame-sized sim textures are sized once: every scene frees them and the next frame allocates at the new grid
    if (HOST_QUALITY.gridPx !== gridPx) { HOST_QUALITY.gridPx = gridPx; for (const e of this.engines) e.releaseAll(); }
    for (const e of this.engines) {
      e.holdOutgoing = g.trans !== 'live';
      e.cutTransitions = g.trans === 'cut';
      e.warmOn = g.warm && this.warmAllowed;
    }
    this.hud.classList.toggle('hide', this.prefs.hud === 'off');
  }
  private save(p: GraphicsPrefs): void {
    this.prefs = p;
    ls.set(PREFS_KEY, serializePrefs(p));
    this.apply();
    this.menu();
    this.show();
  }
  /** A preset, one option, or the HUD (also for tests and keys). */
  setPreset(p: Preset): void { this.save(choosePreset(this.prefs, p)); }
  set(patch: Partial<Graphics>): void { this.save(change(this.prefs, patch)); }
  setHud(h: Hud): void { this.save({ ...this.prefs, hud: h }); }

  /** Measured: fps, GPU ms, the scale and sizes. */
  private measured(): { fps: string; gpu: string; size: string } {
    const e = this.engines[0], [w, h] = e.size, [cw, ch] = e.canvasSize, fresh = performance.now() - this.gpuAt < 3000;
    return {
      fps: this.dtAvg ? `${Math.round(1000 / this.dtAvg)} fps` : '— fps',
      gpu: this.gpuAvg !== null && fresh ? `gpu ${this.gpuAvg.toFixed(1)} ms` : 'gpu —',
      size: `${w}x${h} = ${Math.round(e.drawnScale * 100)}% of ${cw}x${ch}${this.prefs.g.scale === 'auto' ? ' (auto)' : ''}`,
    };
  }
  private show(): void {
    const m = this.measured(), fpsLine = `${m.fps} · ${m.gpu} · ${this.refresh.hz} Hz`;
    if (this.el.isConnected) this.status.textContent = `${fpsLine}\nrender ${m.size}`;
    if (this.prefs.hud === 'off') return;
    this.hud.textContent = this.prefs.hud === 'fps' ? `${m.fps} · ${m.gpu}`
      : [fpsLine, `render ${m.size}`, `graphics ${this.prefs.preset} · budget ${this.budget.toFixed(1)} ms`, this.engines[0].warmOn ? this.engines[0].warmLine() : 'warm-up off'].join('\n');
  }

  /** The graphics tab, rebuilt after each change (its element stays). */
  private menu(): void {
    const mk = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text = '') => { const x = document.createElement(tag); if (cls) x.className = cls; if (text) x.textContent = text; return x; };
    const p = this.prefs;
    const presets = mk('div', 'presets');
    for (const id of [...PRESET_IDS, 'custom'] as const) {
      const b = mk('button', '', id === 'auto' ? 'auto (default)' : id); b.type = 'button'; b.id = `gfx-${id}`;
      b.setAttribute('aria-pressed', String(p.preset === id));
      if (id === 'custom') { b.disabled = p.preset !== 'custom'; b.title = 'any change below'; }
      else b.onclick = () => this.setPreset(id);
      presets.append(b);
    }
    const field = (title: string, id: string, names: string[], at: number, set: (i: number) => void, cost: string) => {
      const l = mk('label', 'field'), sel = mk('select');
      sel.id = id;
      names.forEach((n, i) => sel.add(new Option(n, String(i))));
      sel.value = String(at);
      sel.onchange = () => { set(+sel.value); sel.blur(); };
      l.append(title, sel);
      return [l, mk('p', 'dim cost', cost)];
    };
    const rows = OPTIONS.flatMap((o) => {
      const at = Math.max(0, o.choices.findIndex((c) => c.v === p.g[o.key]));
      return field(o.title, o.id, o.choices.map((c) => c.name), at, (i) => this.set({ [o.key]: o.choices[i].v } as Partial<Graphics>), o.cost);
    });
    const huds: Hud[] = ['off', 'fps', 'full'];
    const hud = field('perf HUD (top right)', 'perfHudQ', huds, huds.indexOf(p.hud), (i) => this.setHud(huds[i]), 'off, fps + GPU ms, or full (sizes, budget, warm-up). Not part of the presets.');
    this.el.replaceChildren(
      mk('h3', '', 'preset (this device only, applied right away)'), presets, mk('p', 'dim', PRESET_NOTES[p.preset]), this.status,
      mk('h3', '', 'options'), ...rows, ...hud,
      mk('p', 'dim', `Every option here changes only what this screen draws: the hash and every other host stay the same. Auto renders at most the max resolution (a 4K screen is upscaled), devicePixelRatio capped at ${MAX_DPR}, and steps down to 50% when frames miss the display (${DROP_AT}x its interval) or the GPU passes 90% of the budget, back up with headroom.`),
      mk('p', 'dim', SAME_EVERYWHERE),
    );
  }
}
