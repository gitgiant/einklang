import type { Gpu } from './gpu/gpu.ts';
import type { GpuInstance, ParamValue } from '../../lab/api/index.ts';
import { graphScene, labScenes, type GraphScene } from './graph/scene.ts';
import type { SceneGraph } from '../core/graph/types.ts';
import { instantiate, type Budget } from './graph/runner.ts';
import { REGISTRY } from './graph/registry.ts';
import type { FeatureSource } from '../core/features.ts';
import { hashState, type SceneState } from '../core/scene.ts';
import { baseCtx, noHelpers } from '../core/graph/eval.ts';
import { hex8 } from '../core/math.ts';
import { NO_FX, type Fx } from '../core/fx.ts';
import { mixPost, type PostParams } from '../core/post.ts';
import { FLOW_N_DEFAULT, sceneAt, type SceneSched } from '../core/protocol.ts';
import { heldKey, transEntry, transHash, transitionAt, type Transition } from '../core/transitions.ts';
import type { FrameProfiler } from './gpu/profile.ts';
import { canvasSize, internalSize, type ScaleView } from './renderscale.ts';

const HDR: GPUTextureFormat = 'rgba16float';
/** Target sets (scene + transition pair) kept by size: the shown one, a transition's, one more. */
const TARGET_SIZES = 3;
/** What warm-ups draw into: the cost of a scene's first frame is its setup, not its pixels. */
const WARM_W = 128, WARM_H = 72;

/**
 * A host's render size (renderscale.ts): the canvas's pixel-ratio and area caps, and the scale the
 * scenes, mix and post draw at inside it (the post's composite upscales into the canvas).
 */
export interface Sizing {
  maxDpr: number;
  capPx: number;
  /** The scale for a frame showing `v`; `fullPx` = the canvas's pixels. */
  scale(v: ScaleView, fullPx: number): number;
  /** The scale `v` would get, without committing: sizes a pending switch's targets ahead. */
  peek?(v: ScaleView): number;
}

/** A size's scene target and the transition's two inputs; `held` = which transition's outgoing frame `pair[0]` holds. */
interface Targets { scene: GPUTexture; pair: [GPUTexture, GPUTexture]; held: string | null }

/** A piece run directly by the show graph (transition, post), outside any scene. */
function showNode(device: GPUDevice, id: string, budget: Budget): GpuInstance {
  const def = REGISTRY.get(id);
  const inst = def && instantiate(device, def, budget);
  if (!inst) throw new Error(`show piece ${id} is missing`);
  return inst;
}

/**
 * One canvas, running the show graph:
 *   scene A ─┐
 *            ├─ core-transition (only while one runs) ─ core-post (pads, view) ─ canvas
 *   scene B ─┘
 * Every scene is a lab scene graph (src/web/graph); the v1 scenes are graphs of one core piece.
 */
export class Engine {
  readonly scenes: GraphScene[];
  private ctx: GPUCanvasContext;
  private trans: GpuInstance;
  private post: GpuInstance;
  private idx = 0;
  /** Per-host view (see VIEWS); framing only, the scene state and hash are unaffected. */
  view = 0;
  /** Particle budget: set `n` from the room schedule and `cap` from bench(). */
  readonly budget: Budget = { n: () => FLOW_N_DEFAULT, cap: null };
  /** The transition the last frame drew, if any. */
  transition: Transition | null = null;
  /** When set, each frame records CPU (and GPU) ms per section: scene | a, b, mix | post. */
  profiler: FrameProfiler | null = null;
  /** Host sizing; null (the lab) = every pass at the canvas's full device pixels, as before. */
  sizing: Sizing | null = null;
  /** Last frame: the scenes' size, the canvas's, and the scale. */
  size: [number, number] = [0, 0];
  canvasSize: [number, number] = [0, 0];
  drawnScale = 1;
  /**
   * Build scenes ahead (off in the lab): the pending switch's scene, else `warm` (the room's next
   * pick), a few nodes per frame into a small target, every section and evolve candidate included;
   * then its targets are allocated at the size it will show at.
   */
  warmOn = false;
  /**
   * During a transition the outgoing scene draws once, at the transition's first tick, and the mix
   * reads that held frame for the rest of it (only the incoming scene and the mix run per frame).
   * The tick comes from the schedule, so every host holds the same state, however its frames fall;
   * the hash is unchanged (it still covers the outgoing scene's state at each tick). Off: both live.
   */
  holdOutgoing = true;
  /**
   * This screen cuts instead of mixing (☰ → graphics "transitions: cut"): from a transition's first
   * tick only the incoming scene draws, straight to the scene target. The schedule, the timing and the
   * hash are the room's (still the transition's, from both scenes' states): only these pixels differ.
   */
  cutTransitions = false;
  warm: string | null = null;
  /** Nodes per frame the warm-up may run while no switch is pending (0: no headroom, skip). */
  warmBudget = 1;
  /**
   * Frame-sized textures (pool, feedback, section pair) are held by the `keepScenes` scenes used
   * last; the others, and any idle for `releaseAfter` ms, give theirs back (they otherwise grow
   * ~80 MB a scene at 1080p). The lab keeps everything.
   */
  releaseAfter = Infinity;
  keepScenes = Infinity;
  /** Scene id -> nodes that never drew (0 = warm). */
  readonly cold = new Map<string, number>();
  private gpu: Gpu;
  private canvas: HTMLCanvasElement;
  private targets = new Map<string, Targets>();
  private cur: Targets | null = null;
  private warmTex: GPUTexture | null = null;
  private lastSt = -Infinity;
  private lastUsed = new Map<GraphScene, number>();
  private nextSweep = 0;

  constructor(gpu: Gpu, canvas: HTMLCanvasElement) {
    this.gpu = gpu; this.canvas = canvas;
    this.ctx = canvas.getContext('webgpu')!;
    this.ctx.configure({ device: gpu.device, format: gpu.format, alphaMode: 'opaque', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
    this.scenes = labScenes(gpu.device, this.budget);
    this.trans = showNode(gpu.device, 'core-transition', this.budget);
    this.post = showNode(gpu.device, 'core-post', this.budget);
  }

  get scene(): GraphScene { return this.scenes[this.idx]; }
  /** The HDR scene target of the last frame (before post), for the lab's checks. */
  get sceneTexture(): GPUTexture | null { return this.cur?.scene ?? null; }
  /** The canvas texture of the last frame (after post). */
  get canvasTexture(): GPUTexture { return this.ctx.getCurrentTexture(); }
  /** Add (or replace) a scene from a graph that isn't in lab/scenes, e.g. the lab's piece harness. */
  addScene(g: SceneGraph): GraphScene {
    const sc = graphScene(this.gpu.device, g, this.budget), i = this.scenes.findIndex((s) => s.def.id === g.id);
    if (i >= 0) this.scenes[i] = sc; else this.scenes.push(sc);
    return sc;
  }
  setScene(idOrIndex: string | number): void {
    const i = typeof idOrIndex === 'number' ? idOrIndex : this.scenes.findIndex((s) => s.def.id === idOrIndex);
    if (i >= 0 && i < this.scenes.length) this.idx = i;
  }
  private byId(id: string): GraphScene { return this.scenes.find((s) => s.def.id === id) ?? this.scene; }

  /** Measure this GPU's particle capability (also sets budget.cap). Run before rendering. */
  async bench(): Promise<number> {
    const sim = this.scenes.find((s) => s.bench);
    const n = sim ? await sim.bench!() : FLOW_N_DEFAULT;
    this.budget.cap = n;
    return n;
  }

  /** An input landed on a tick that may already be simulated: sims rewind and replay. */
  invalidate(tick: number): void { for (const s of this.scenes) s.invalidate(tick); }

  private hdr(w: number, h: number, label: string): GPUTexture {
    return this.gpu.device.createTexture({ size: [w, h], format: HDR, label, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
  }
  /** The scene target and the transition's two inputs, all made together so a switch never allocates (a few sizes kept). */
  private targetsFor(w: number, h: number): Targets {
    const k = `${w}x${h}`;
    let t = this.targets.get(k);
    if (t) this.targets.delete(k);
    else t = { scene: this.hdr(w, h, 'scene'), pair: [this.hdr(w, h, 'transFrom'), this.hdr(w, h, 'transTo')], held: null };
    this.targets.set(k, t);
    for (const [old, x] of this.targets) {
      if (this.targets.size <= TARGET_SIZES) break;
      x.scene.destroy(); x.pair.forEach((p) => p.destroy()); this.targets.delete(old);
    }
    return t;
  }
  /**
   * Render tick `tick`; returns the sync hash shown in the HUD. With a schedule, the scene (and a
   * running transition) come from it; without one, the scene set by setScene shows. Pad FX ride
   * on the post node; a freeze evaluates the scene (and transition) at the frozen tick while
   * trails and FX keep moving. `sub` (0..255) is the display time between `tick` and the next
   * one: closed-form scenes and transitions draw there, the hash stays the tick's.
   */
  frame(tick: number, F: FeatureSource, fx: Fx = NO_FX, sched?: SceneSched, sub = 0): string {
    const frozen = fx.frozenAt !== null && fx.frozenAt < tick, st = frozen ? fx.frozenAt! : tick;
    if (frozen) sub = 0;
    /** Drawn state at the display time, hashed state at the tick (one evaluation when sub = 0). */
    const states = (sc: GraphScene) => { const h = sc.def.state(st, F); return { draw: sub ? sc.def.state(st, F, sub) : h, hash: h }; };
    const c = this.canvas, sz = this.sizing;
    const [dw, dh] = canvasSize(c.clientWidth, c.clientHeight, devicePixelRatio || 1, sz ? sz.maxDpr : Infinity);
    const [cw, ch] = sz ? internalSize(dw, dh, 1, sz.capPx) : [dw, dh];
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    if (sched) this.setScene(sceneAt(sched, st));
    const tr = (this.transition = sched ? transitionAt(sched, st, F, sub) : null), cut = this.cutTransitions;
    const cur = this.scene, view: ScaleView = tr && cut ? { scene: tr.to, trans: null } : { scene: tr ? tr.from : cur.def.id, trans: tr ? { from: tr.from, to: tr.to } : null };
    const scale = sz ? sz.scale(view, cw * ch) : 1;
    const [w, h] = scale === 1 ? [cw, ch] : internalSize(cw, ch, scale);
    this.size = [w, h]; this.canvasSize = [cw, ch]; this.drawnScale = scale;
    const d = this.gpu.device, enc = d.createCommandEncoder(), pr = this.profiler;
    pr?.begin(enc);
    const T = (this.cur = this.targetsFor(w, h)), target = T.scene;
    // time went back (the lab's runs, a looping file, a rewind): no held frame is current
    if (st < this.lastSt) for (const x of this.targets.values()) x.held = null;
    this.lastSt = st;
    const now = performance.now(), used = (x: GraphScene) => this.lastUsed.set(x, now);
    // a switch is coming: the incoming scene allocates its targets now (at the size it will show at) rather than on its first frame
    const pending = sched && sched.at > st ? this.byId(sched.id) : null;
    if (pending && pending !== cur) {
      const pv: ScaleView = sched!.trans.ticks > 0 && !cut ? { scene: cur.def.id, trans: { from: cur.def.id, to: pending.def.id } } : { scene: pending.def.id, trans: null };
      const ps = sz?.peek ? sz.peek(pv) : scale, [pw, ph] = ps === scale ? [w, h] : internalSize(cw, ch, ps);
      pending.prepare(pw, ph); used(pending);
      // a transition at another scale: the outgoing scene and the show's targets get that size too
      if (pv.trans && (pw !== w || ph !== h)) { cur.prepare(pw, ph); this.targetsFor(pw, ph); this.targetsFor(w, h); }
    }
    const node = (inst: GpuInstance, t: number, s: number, params: Record<string, ParamValue>, ins: Record<string, unknown>, out: GPUTexture) =>
      inst.frame({ ...baseCtx(t, F, s), ...noHelpers(params, ins), params, in: ins, out: { out }, device: d, enc, width: out.width, height: out.height, cpu: {}, pads: fx });
    let b: PostParams, hash: number;
    if (!tr) {
      pr?.section('scene');
      const sc = this.scene, s = states(sc);
      sc.encode(enc, target, s.draw, st, F, sub, fx);
      used(sc);
      b = sc.post; hash = hashState(s.hash);
    } else if (cut) {
      // this screen cuts: the incoming scene alone; the hash is still the transition's
      pr?.section('b');
      const from = this.byId(tr.from), to = this.byId(tr.to), sb = states(to);
      to.encode(enc, target, sb.draw, st, F, sub, fx);
      used(to);
      b = to.post;
      hash = transHash(hashState(from.def.state(st, F)), hashState(sb.hash), sub ? transitionAt(sched!, st, F)! : tr);
    } else {
      // both scenes live, each into its own HDR target, mixed into the scene target
      pr?.section('a');
      const from = this.byId(tr.from), to = this.byId(tr.to), [ta, tb] = T.pair;
      used(from); used(to);
      let ha: SceneState;
      if (this.holdOutgoing) {
        // the outgoing frame at the transition's first tick, drawn once per size (a scale change redraws it)
        const key = heldKey(tr);
        if (T.held !== key) { from.encode(enc, ta, from.def.state(tr.at, F), tr.at, F, 0, fx); T.held = key; }
        ha = from.def.state(st, F);
      } else {
        const sa = states(from);
        from.encode(enc, ta, sa.draw, st, F, sub, fx);
        ha = sa.hash;
      }
      pr?.section('b');
      const sb = states(to);
      to.encode(enc, tb, sb.draw, st, F, sub, fx);
      pr?.section('mix');
      node(this.trans, st, sub, { type: tr.kind, p: tr.p, flash: tr.flash16 / 65536, seed: tr.seed, roll: tr.roll, pads: true }, { a: ta, b: tb }, target);
      b = mixPost(from.post, to.post, tr.p);
      // "trails" (melt): post decay pushed up around the midpoint so the old scene smears into the new
      const trails = transEntry(tr.type)?.trails;
      if (trails) b = { ...b, decay: Math.max(b.decay, trails * Math.min(1, 6.4 * tr.p * (1 - tr.p))) };
      hash = transHash(hashState(ha), hashState(sb.hash), sub ? transitionAt(sched!, st, F)! : tr);
    }
    pr?.section('post');
    node(this.post, tick, 0, { ...b, view: this.view }, { in: target }, this.ctx.getCurrentTexture());
    pr?.end(enc);
    d.queue.submit([enc.finish()]);
    if (this.warmOn) this.warmUp(st, F, fx, sched, tr ? [tr.from, tr.to] : [cur.def.id]);
    if (now >= this.nextSweep) this.sweep(now);
    return hex8(hash);
  }

  /** The scene being built ahead and its cold nodes, for the HUD. */
  warmLine(): string {
    const id = this.warm;
    return id ? `warm-up ${id}: ${this.cold.has(id) ? (this.cold.get(id) ? `${this.cold.get(id)} nodes cold` : 'ready') : 'not started'}` : 'warm-up: nothing queued';
  }

  /** One warm-up step after the frame (its own submit): the pending switch's scene first, else `warm`. */
  private warmUp(st: number, F: FeatureSource, fx: Fx, sched: SceneSched | undefined, drawing: string[]): void {
    const pending = sched && sched.at > st ? sched.id : null, id = pending ?? this.warm;
    if (!id || drawing.includes(id) || this.cold.get(id) === 0) return;
    const sc = this.scenes.find((x) => x.def.id === id);
    if (!sc) return;
    // a switch is coming: whatever is cold goes in the ticks left (spread, at least one node a frame)
    const left = this.cold.get(id) ?? 4;
    const n = pending ? Math.max(1, this.warmBudget, Math.ceil(left / Math.max(1, sched!.at - st - 2))) : this.warmBudget;
    if (n <= 0) return;
    const d = this.gpu.device, enc = d.createCommandEncoder({ label: `warm ${id}` });
    this.warmTex ??= this.hdr(WARM_W, WARM_H, 'warm');
    d.pushErrorScope('validation');
    try {
      this.cold.set(id, sc.warm(enc, this.warmTex, st, F, fx, n));
      d.queue.submit([enc.finish()]);
    } catch (e) {
      console.warn(`warm-up of ${id} failed: ${(e as Error).message}`);
      this.cold.set(id, 0);
    }
    d.popErrorScope().then((err) => { if (err) console.warn(`warm-up of ${id}: ${err.message}`); }).catch(() => {});
    this.lastUsed.set(sc, performance.now());
  }

  /** Every scene gives its frame-sized textures back (the next frame allocates again): the sim-grid quality changed. */
  releaseAll(): void {
    for (const sc of this.lastUsed.keys()) sc.release();
    this.lastUsed.clear();
  }

  /** Free the frame-sized textures of scenes past the last `keepScenes` used, or idle for releaseAfter ms. */
  private sweep(now: number): void {
    const n = this.lastUsed.size;
    this.nextSweep = n > this.keepScenes ? 0 : now + 1000;
    if (!Number.isFinite(this.releaseAfter) && !Number.isFinite(this.keepScenes)) return;
    const byAge = [...this.lastUsed].sort((a, b) => b[1] - a[1]);
    byAge.forEach(([sc, at], i) => {
      if (i < this.keepScenes && now - at <= this.releaseAfter) return;
      sc.release(); this.lastUsed.delete(sc);
    });
  }
}
