// A page's render-size and frame-report glue (main page and gallery): the scale controller and fps cap
// (renderscale.ts) behind each Engine's sizing, the GPU sampler feeding the controller, the debug panel
// and the frame report (perfreport.ts), the engine's warm-up and texture release, and the display
// tab's "render scale" / "max fps" controls. Settings and the per-scene memory are per device.
import type { Engine } from './engine.ts';
import type { Gpu } from './gpu/gpu.ts';
import { Refresh } from './framehist.ts';
import { GpuSampler } from './gpusampler.ts';
import { PerfReporter, type Shown } from './perfreport.ts';
import type { PerfView } from './perfpanel.ts';
import type { PerfReport } from '../core/perf.ts';
import { setRenderLimit } from './media.ts';
import {
  DROP_AT, FpsCap, MAX_DPR, MAX_FPS, SCALE_MODES, SETTINGS_V, ScaleController, parseSettings,
  type MaxFps, type RenderSettings, type ScaleMemory, type ScaleMode, type ScaleView,
} from './renderscale.ts';

const SETTINGS_KEY = 'render', MEMORY_KEY = 'render.scenes';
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
  /** The display tab's controls (a live element: menusheet parks it). */
  readonly el = document.createElement('div');
  private engines: Engine[];
  private perf: PerfView | null;
  private last = 0;
  private lastDt = 0;
  private lastRaf = 0;
  private settings: RenderSettings;

  constructor(gpu: Gpu, engines: Engine[], o: HostRenderOpts = {}) {
    this.engines = engines; this.perf = o.perf ?? null;
    this.sampler = new GpuSampler(gpu.device);
    this.settings = parseSettings(ls.get(SETTINGS_KEY));
    this.apply();
    const grid = o.grid ?? (() => false), ctl = this.ctl;
    for (const e of engines) {
      e.sizing = {
        maxDpr: MAX_DPR,
        get capPx() { return ctl.capPx; },
        scale: (v, px) => { ctl.fullPx = px; return ctl.frameScale(grid() ? GRID : v, performance.now()); },
        peek: (v) => ctl.peek(grid() ? GRID : v),
      };
      e.warmOn = o.warm !== false;
      e.releaseAfter = RELEASE_MS; e.keepScenes = KEEP_SCENES;
    }
    this.reporter = o.report ? new PerfReporter(o.report, () => {
      const e = engines[0];
      return { adapter: gpu.adapterInfo, hz: this.refresh.hz, dpr: devicePixelRatio || 1, canvas: e.canvasSize, size: e.size, scale: e.drawnScale, mode: this.settings.mode };
    }) : null;
    document.addEventListener('visibilitychange', () => { this.last = 0; this.lastRaf = 0; this.reporter?.gap(); });
    // a shared tab / screen decodes no larger than the (capped) canvas
    setRenderLimit(() => { const [w, h] = engines[0].canvasSize; return w ? [w, h] : null; });
    this.menu();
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
    this.ctl.frame(dt, this.budget, now);
    this.reporter?.frame(now, shown, this.engines[0].drawnScale, this.budget);
    this.sampler.after(this.engines[0], shown, (ms, scale, tag) => {
      const t = performance.now();
      this.ctl.gpu(ms, scale, t);
      this.perf?.gpuSample(t, ms);
      this.reporter?.gpu(ms, tag);
    });
  }

  /** HUD line: sizes, scale and why, the warm-up. */
  line(): string {
    const e = this.engines[0], [w, h] = e.size, [cw, ch] = e.canvasSize;
    const hz = this.refresh.hz, n = this.cap.every(hz), f = this.settings.maxFps;
    const fps = f ? `  ·  max ${f} fps: ${n > 1 ? `${Math.round(hz / n)} (${hz} Hz / ${n})` : `every frame (${hz} Hz)`}` : `  ·  uncapped (${hz} Hz)`;
    return `${this.ctl.line(w, h)} of canvas ${cw}x${ch} (dpr ${devicePixelRatio || 1}${(devicePixelRatio || 1) > MAX_DPR ? ` capped ${MAX_DPR}` : ''})${fps}  ·  ${e.warmOn ? e.warmLine() : 'warm-up off'}`;
  }

  private apply(): void {
    this.ctl.mode = this.settings.mode;
    this.cap.fps = this.settings.maxFps;
  }
  set(p: Partial<RenderSettings>): void {
    this.settings = { ...this.settings, ...p };
    ls.set(SETTINGS_KEY, JSON.stringify({ ...this.settings, v: SETTINGS_V }));
    this.apply();
  }

  private menu(): void {
    const field = (label: string, sel: HTMLSelectElement) => {
      const l = document.createElement('label'); l.className = 'field';
      l.append(label, sel);
      return l;
    };
    const scale = document.createElement('select');
    scale.id = 'renderScale';
    for (const m of SCALE_MODES) scale.add(new Option(m.id === 'auto' ? 'auto (≤1440p, lower when frames drop)' : m.name, m.id));
    scale.value = this.settings.mode;
    scale.onchange = () => { this.set({ mode: scale.value as ScaleMode }); scale.blur(); };
    const fps = document.createElement('select');
    fps.id = 'maxFps';
    for (const f of MAX_FPS) fps.add(new Option(f === 60 ? '60 (default)' : f ? `${f}` : 'uncapped', String(f)));
    fps.value = String(this.settings.maxFps);
    fps.onchange = () => { this.set({ maxFps: +fps.value as MaxFps }); fps.blur(); };
    const note = document.createElement('p'); note.className = 'dim';
    note.textContent = `render scale is this device's only (never synced). Auto renders at most 2560x1440 (a 4K screen is upscaled), devicePixelRatio capped at ${MAX_DPR}, and steps down to 50% when frames miss the display (${DROP_AT}x its interval), back up with headroom; each scene's last good scale is remembered here. Max fps draws every n-th refresh so frames stay evenly spaced (144 Hz at 60: 72 fps); a 60 Hz screen draws every frame.`;
    this.el.append(field('render scale', scale), field('max fps', fps), note);
  }
}
