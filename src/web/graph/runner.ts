// GPU half of a scene graph: runs each node in plan order into pooled textures, then copies the
// output port into the scene's HDR target. One runner can hold several plans (a scene's sections):
// nodes with the same definition and the same upstream are one instance shared by all of them, the
// others get their own, all built (pipelines included) when the runner is made. Each frame runs only
// what the requested plans' outputs need: a node whose cpu() returns `use` (core-switch,
// core-crossfade) only pulls the inputs it lists, so unselected branches don't render.
import type { GpuInit, GpuInstance, PadFx, Palette, ParamValue } from '../../../lab/api/index.ts';
import type { PieceDef } from '../../core/graph/types.ts';
import { NO_FX } from '../../core/fx.ts';
import { CPU_PORTS, TEX_FORMAT, isTexPort } from '../../../lab/api/index.ts';
import { noHelpers, strHash, type Plan, type PlanNode, type CpuFrame } from '../../core/graph/eval.ts';
import type { Socket, WarmJob } from '../../core/graph/scenecpu.ts';
import type { FeatureSource } from '../../core/features.ts';
import type { Transition } from '../../core/transitions.ts';
import { splitRef } from '../../core/graph/types.ts';
import { shader } from '../gpu/gpu.ts';
import { autoFragment, autoLayout, defaultPalette, writeAuto, type AutoLayout } from './auto.ts';
import { LIB } from './registry.ts';
import { MEDIA } from '../media.ts';
import { profTag } from '../gpu/profile.ts';

export type Budget = GpuInit['budget'];

/** Start a driver piece's GPU side (null when it has none). */
export function instantiate(device: GPUDevice, def: PieceDef, budget: Budget): GpuInstance | null {
  const g = def.driver?.gpu, id = def.manifest.id;
  if (!g) return null;
  return g({
    device, formats: TEX_FORMAT, budget,
    shader: (f) => shader(device, def.wgsl[f] ?? '', `${id}/${f}`, { name: f, skip: 0 }),
    wgsl: (f) => def.wgsl[f] ?? '',
    compile: (code, label) => shader(device, code, label),
    lib: (f) => LIB[f] ?? '',
    media: MEDIA.input(device),
    asset: (p) => {
      const b = def.assets?.[p];
      if (!b) throw new Error(`${id}: asset ${p} is not declared in piece.json (or missing)`);
      return b;
    },
  });
}

const usageOf = (f: GPUTextureFormat) =>
  GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST
  | (f === 'rgba16float' ? GPUTextureUsage.STORAGE_BINDING : 0);

/** Pool sizes kept (the shown size, a transition's, the warm-up's): older ones are destroyed. */
const POOL_SIZES = 3;
/**
 * Same-size textures reused across nodes once their last reader has run. One bucket per size, the
 * last few kept, so a render-scale change (a transition at a lower scale) doesn't reallocate.
 */
class TexPool {
  private sizes = new Map<string, { free: Map<GPUTextureFormat, GPUTexture[]>; all: GPUTexture[] }>();
  private cur: { free: Map<GPUTextureFormat, GPUTexture[]>; all: GPUTexture[] } | null = null;
  w = 0; h = 0;
  private device: GPUDevice;
  constructor(device: GPUDevice) { this.device = device; }
  /** Make w x h current (true when it changed). */
  resize(w: number, h: number): boolean {
    if (w === this.w && h === this.h && this.cur) return false;
    const k = `${w}x${h}`;
    let e = this.sizes.get(k);
    if (e) this.sizes.delete(k);
    else e = { free: new Map(), all: [] };
    this.sizes.set(k, e);
    for (const [old, b] of this.sizes) {
      if (this.sizes.size <= POOL_SIZES) break;
      for (const t of b.all) t.destroy();
      this.sizes.delete(old);
    }
    this.cur = e; this.w = w; this.h = h;
    return true;
  }
  get(format: GPUTextureFormat, label: string): GPUTexture {
    const t = this.cur!.free.get(format)?.pop();
    if (t) return t;
    const n = this.device.createTexture({ size: [this.w, this.h], format, label, usage: usageOf(format) });
    this.cur!.all.push(n);
    return n;
  }
  put(t: GPUTexture): void {
    const b = this.sizes.get(`${t.width}x${t.height}`);
    if (!b) return; // its size was dropped (destroyed with it)
    const f = t.format as GPUTextureFormat, l = b.free.get(f) ?? [];
    l.push(t); b.free.set(f, l);
  }
  destroy(): void {
    for (const b of this.sizes.values()) for (const t of b.all) t.destroy();
    this.sizes.clear(); this.cur = null; this.w = this.h = 0;
  }
}

/** An auto-shader piece's pipeline, one per piece and device, compiled in the background (createRenderPipelineAsync). */
interface AutoPipe { bgl: GPUBindGroupLayout; desc: GPURenderPipelineDescriptor; ready: GPURenderPipeline | null }
const PIPES = new WeakMap<GPUDevice, Map<string, AutoPipe>>();
function autoPipe(d: GPUDevice, def: PieceDef, L: AutoLayout): AutoPipe {
  const m = def.manifest;
  let per = PIPES.get(d);
  if (!per) PIPES.set(d, (per = new Map()));
  let e = per.get(m.id);
  if (e) return e;
  const fmt = TEX_FORMAT[Object.values(m.ports.out)[0].type as keyof typeof TEX_FORMAT];
  const mod = shader(d, L.prelude + def.wgsl[m.shader!] + autoFragment, m.id, { name: m.shader!, skip: L.prelude.split('\n').length - 1 });
  const bgl = d.createBindGroupLayout({
    label: m.id,
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
      ...L.textures.map((_, i) => ({ binding: 2 + i, visibility: GPUShaderStage.FRAGMENT, texture: {} })),
    ],
  });
  const desc: GPURenderPipelineDescriptor = {
    label: m.id, layout: d.createPipelineLayout({ bindGroupLayouts: [bgl] }),
    vertex: { module: mod, entryPoint: 'vs_full' },
    fragment: { module: mod, entryPoint: 'fs_auto', targets: [{ format: fmt }] },
  };
  const ent: AutoPipe = { bgl, desc, ready: null };
  per.set(m.id, ent);
  d.createRenderPipelineAsync(desc).then((p) => { ent.ready ??= p; }).catch((x: Error) => console.error(`[${m.id}] ${x.message}`));
  return ent;
}
/** The compiled pipeline, or (a stall) made on the spot when its background compile hasn't finished. */
const pipeOf = (d: GPUDevice, e: AutoPipe) => (e.ready ??= d.createRenderPipeline(e.desc));

interface AutoRun {
  kind: 'auto'; L: AutoLayout; pipe: AutoPipe; bgl: GPUBindGroupLayout; ubuf: GPUBuffer; data: Float32Array;
  /** Feedback ping-pong (own textures, not pooled). */
  fb: [GPUTexture, GPUTexture] | null; cur: number;
}
interface DriverRun { kind: 'driver'; inst: GpuInstance | null }
interface CpuOnly { kind: 'cpu' }
type Run = AutoRun | DriverRun | CpuOnly;

/** One way to run a merged node: its plan node, its GPU state, input port -> "sourceKey.port". */
interface Alt { pn: PlanNode; run: Run; inputs: Record<string, string> }
/**
 * A node of the merged graph: `key` = node id + a hash of its definition and everything upstream. An
 * evolving scene's slot is a socket: `alts` are its candidates (0 = the node itself), each built at
 * load; the one a job picks runs, and while a swap blends, the old one too, mixed by `mixer`.
 */
interface MNode extends Alt { key: string; alts?: Alt[]; mixer?: GpuInstance | null }
/** One plan to draw this frame: its CPU frame and the HDR target its output is copied into. */
export interface Job {
  plan: number; target: GPUTexture; frame: CpuFrame;
  /** Sockets: the candidate each slot shows (default 0). */
  pick?: Record<string, number>;
  /** Sockets swapping this frame: the outgoing state's CPU frame and picks, and the blend. */
  blend?: { frame: CpuFrame; pick: Record<string, number>; trans: Transition };
}
export interface RunnerOpts { sockets?: Socket[]; /** core-transition: blends a socket's swap. */ mixer?: PieceDef }
interface Live { job: Job; frame: CpuFrame }

/** Keys of every plan's nodes: equal keys = same piece, params, bindings and inputs, recursively. */
function nodeKeys(plan: Plan): Map<string, string> {
  const keys = new Map<string, string>();
  const src = (ref: string) => { const [n, p] = splitRef(ref); return `${keyOf(n)}.${p}`; };
  const keyOf = (id: string): string => {
    let k = keys.get(id);
    if (k) return k;
    const pn = plan.byId.get(id);
    if (!pn) return `?${id}`;
    const n = pn.node, bind = Object.entries(n.bind ?? {}).sort().map(([p, b]) => [p, src(b.from), b.range ?? null]);
    const ins = Object.entries(pn.inputs).sort().map(([p, r]) => [p, src(r)]);
    const params = Object.entries(n.params ?? {}).sort();
    k = `${id}#${(strHash(JSON.stringify([n.piece, params, bind, ins])) >>> 0).toString(36)}`;
    keys.set(id, k);
    return k;
  };
  for (const pn of plan.order) keyOf(pn.node.id);
  return keys;
}

export class GraphRunner {
  /** The union of every plan's nodes, dependencies first. */
  private nodes: MNode[] = [];
  /** Per plan: node id -> merged node index; its output as "key.port". */
  private plans: { plan: Plan; at: Map<string, number>; out: string }[] = [];
  private pool: TexPool;
  private samp: GPUSampler;
  /** What an unconnected optional image input reads (WebGPU zero-fills it: transparent black). */
  private black: GPUTexture;
  /** Per "key.port" image output: the merged index of the last node reading it (Infinity = a plan's output). */
  private lastUse: Map<string, number>;
  private device: GPUDevice;

  private budget: Budget;
  /** The size the pool holds textures for (set by encode or prepare). */
  private sized = '';
  constructor(device: GPUDevice, plans: Plan | Plan[], budget: Budget, opts: RunnerOpts = {}) {
    this.device = device; this.budget = budget;
    this.pool = new TexPool(device);
    this.samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    this.black = device.createTexture({ size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING, label: 'black' });
    const index = new Map<string, number>();
    for (const plan of Array.isArray(plans) ? plans : [plans]) {
      const keys = nodeKeys(plan), at = new Map<string, number>();
      const ref = (r: string) => { const [n, p] = splitRef(r); return `${keys.get(n)}.${p}`; };
      for (const pn of plan.order) {
        const key = keys.get(pn.node.id)!;
        let i = index.get(key);
        if (i === undefined) {
          i = this.nodes.length;
          index.set(key, i);
          this.nodes.push({ key, pn, run: this.build(pn), inputs: Object.fromEntries(Object.entries(pn.inputs).map(([p, r]) => [p, ref(r)])) });
        }
        at.set(pn.node.id, i);
      }
      this.plans.push({ plan, at, out: ref(plan.graph.out) });
    }
    for (const sk of opts.sockets ?? []) {
      const P = this.plans[0], i = P?.at.get(sk.node);
      if (i === undefined) continue;
      const keys = nodeKeys(P.plan), mn = this.nodes[i];
      const ref = (r: string) => { const [n, p] = splitRef(r); return `${keys.get(n)}.${p}`; };
      mn.alts = sk.cands.map((pn, c) => (c === 0 ? { pn: mn.pn, run: mn.run, inputs: mn.inputs }
        : { pn, run: this.build(pn), inputs: Object.fromEntries(Object.entries(pn.inputs).map(([p, r]) => [p, ref(r)])) }));
      mn.mixer = opts.mixer ? instantiate(device, opts.mixer, budget) : null;
    }
    this.lastUse = new Map();
    this.nodes.forEach((mn, i) => {
      for (const a of mn.alts ?? [mn]) for (const r of Object.values(a.inputs)) this.lastUse.set(r, Math.max(this.lastUse.get(r) ?? -1, i));
    });
    for (const p of this.plans) this.lastUse.set(p.out, Infinity);
  }

  /** Distinct node instances across the plans (shared ones count once). */
  get instanceCount(): number { return this.nodes.length; }

  private build(pn: PlanNode): Run {
    const m = pn.def.manifest, d = this.device;
    if (m.shader) {
      const L = autoLayout(m), pipe = autoPipe(d, pn.def, L);
      const ubuf = d.createBuffer({ label: m.id, size: L.floats * 4, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      return { kind: 'auto', L, pipe, bgl: pipe.bgl, ubuf, data: new Float32Array(L.floats), fb: null, cur: 0 };
    }
    const inst = instantiate(d, pn.def, this.budget);
    return inst ? { kind: 'driver', inst } : { kind: 'cpu' };
  }

  /** Size the pool for w x h (a new size drops the feedback textures; pool buckets of recent sizes stay). */
  private size(w: number, h: number): void {
    const key = `${w}x${h}`;
    if (this.sized !== key) for (const r of this.runs) if (r.kind === 'auto' && r.fb) { r.fb.forEach((t) => t.destroy()); r.fb = null; }
    this.sized = key;
    this.prepared.delete(key);
    this.pool.resize(w, h);
  }

  /** A node's image outputs for this frame: its feedback texture (flipped when `flip`) or pooled ones (recorded in `pooled`). */
  /** `fb`: feedback outputs use the node's own pair ('own'), are left out ('skip': prepare at another size) or pooled ('pool': a warm-up). */
  private outputs(a: Alt, key: string, w: number, h: number, pooled: Map<string, GPUTexture>, flip: boolean, fb: 'own' | 'skip' | 'pool' = 'own'): Record<string, GPUTexture> {
    const { run: r, pn } = a, m = pn.def.manifest, id = pn.node.id;
    const outTex: Record<string, GPUTexture> = {};
    for (const [p, s] of Object.entries(m.ports.out)) {
      if (!isTexPort(s.type)) continue;
      if (r.kind === 'auto' && m.feedback && fb !== 'pool') {
        if (fb === 'skip') continue;
        r.fb ??= [0, 1].map(() => this.device.createTexture({ size: [w, h], format: TEX_FORMAT[s.type as 'tex'], label: `${id}.fb`, usage: usageOf(TEX_FORMAT[s.type as 'tex']) })) as [GPUTexture, GPUTexture];
        if (flip) r.cur ^= 1;
        outTex[p] = r.fb[r.cur];
      } else {
        const t = this.pool.get(TEX_FORMAT[s.type], `${id}.${p}`);
        pooled.set(`${key}.${p}`, t);
        outTex[p] = t;
      }
    }
    return outTex;
  }

  /** Hand textures whose last reader was node i back to the pool. */
  private release(i: number, pooled: Map<string, GPUTexture>): void {
    for (const [ref, t] of pooled) {
      const last = this.lastUse.get(ref) ?? -1;
      if (last <= i && last !== Infinity) { this.pool.put(t); pooled.delete(ref); }
    }
  }

  /**
   * Allocate the textures a w x h frame needs (pool and feedback), without encoding anything: the
   * engine calls it while a switch to this scene is pending, so its first frame doesn't allocate.
   * While the runner draws at another size (the outgoing scene of a transition at a lower scale), only
   * that size's pool bucket fills: the shown size and its feedback stay. Pieces that allocate inside
   * frame() still do that on their first frame.
   */
  prepare(w: number, h: number): void {
    const key = `${w}x${h}`;
    if (this.sized === key || this.prepared.has(key)) return;
    const other = this.sized !== '' ? [this.pool.w, this.pool.h] as const : null;
    if (other) this.pool.resize(w, h); else this.size(w, h);
    const pooled = new Map<string, GPUTexture>();
    this.nodes.forEach((mn, i) => {
      for (const a of mn.alts?.slice(1) ?? []) { const own = new Map<string, GPUTexture>(); this.outputs(a, mn.key, w, h, own, false, other ? 'skip' : 'own'); for (const t of own.values()) this.pool.put(t); }
      this.outputs(mn, mn.key, w, h, pooled, false, other ? 'skip' : 'own'); this.release(i, pooled);
    });
    for (const t of pooled.values()) this.pool.put(t);
    if (other) { this.pool.resize(other[0], other[1]); this.prepared.add(key); }
  }
  /** Sizes prepare() filled while drawing at another one. */
  private prepared = new Set<string>();

  /** Free the pool, feedback and pieces' own frame-sized textures (the scene hasn't shown for a while); the next frame or prepare allocates again. */
  freeTextures(): void {
    this.pool.destroy(); this.sized = ''; this.prepared.clear();
    for (const r of this.runs) {
      if (r.kind === 'auto' && r.fb) { r.fb.forEach((t) => t.destroy()); r.fb = null; }
      // pieces with frame-sized textures of their own free them too (optional GpuInstance.release; the next frame allocates again)
      else if (r.kind === 'driver') (r.inst as { release?: () => void } | null)?.release?.();
    }
    for (const mn of this.nodes) (mn.mixer as { release?: () => void } | null | undefined)?.release?.();
  }

  /** Encode plan 0 for one frame into `target` (an HDR scene texture with COPY_DST). */
  encode(enc: GPUCommandEncoder, target: GPUTexture, frame: CpuFrame, pads: PadFx = NO_FX): void {
    this.encodeJobs(enc, [{ plan: 0, target, frame }], pads);
  }

  /** The candidate a socket shows for this job (the node itself when it isn't one), and the outgoing one while it swaps. */
  private altsOf(mn: MNode, job: Job): { cur: Alt; old: Alt | null } {
    if (!mn.alts) return { cur: mn, old: null };
    const id = mn.pn.node.id, c = job.pick?.[id] ?? 0, o = job.blend?.pick[id];
    const cur = mn.alts[c] ?? mn;
    return { cur, old: o !== undefined && o !== c && mn.alts[o] ? mn.alts[o] : null };
  }

  /**
   * The merged nodes the jobs need this frame, each with the job and the CPU frame it draws from (a node
   * only the outgoing candidate of a swapping socket reads draws from the outgoing state's frame).
   */
  private live(jobs: Job[]): Map<number, Live> {
    const need = new Map<number, Live>();
    for (const job of jobs) {
      const P = this.plans[job.plan], later: [number, CpuFrame][] = [];
      const walk = (stack: [number, CpuFrame][]) => {
        while (stack.length) {
          const [i, frame] = stack.pop()!;
          if (need.has(i)) continue;
          need.set(i, { job, frame });
          const mn = this.nodes[i], { cur, old } = this.altsOf(mn, job);
          const pull = (a: Alt, fr: CpuFrame, into: [number, CpuFrame][]) => {
            const use = fr.outs.get(a.pn.node.id)?.use;
            for (const [p, ref] of Object.entries(a.pn.inputs)) {
              if (CPU_PORTS.includes(a.pn.def.manifest.ports.in![p].type) || (use && !use.includes(p))) continue;
              const j = P.at.get(splitRef(ref)[0]);
              if (j !== undefined) into.push([j, fr]);
            }
          };
          pull(cur, frame, stack);
          if (old && job.blend) pull(old, job.blend.frame, later);
        }
      };
      walk([[P.at.get(splitRef(P.plan.graph.out)[0])!, job.frame]]);
      walk(later);
    }
    return need;
  }

  /** Run one node (or socket candidate) into `outTex`; returns its non-image GPU outputs. */
  private runOne(enc: GPUCommandEncoder, a: Alt, frame: CpuFrame, gpuVals: Map<string, unknown>, outTex: Record<string, GPUTexture>, pads: PadFx, w: number, h: number): Record<string, unknown> {
    const { run: r, pn } = a, m = pn.def.manifest, id = pn.node.id;
    const params = frame.params.get(id)!, cpu = frame.outs.get(id), use = cpu?.use;
    const ins: Record<string, unknown> = {};
    for (const [p, ref] of Object.entries(pn.inputs)) {
      if (CPU_PORTS.includes(m.ports.in![p].type)) { const [n, q] = splitRef(ref); ins[p] = frame.outs.get(n)?.[q]; }
      else if (!use || use.includes(p)) ins[p] = gpuVals.get(a.inputs[p]);
    }
    const pt = profTag(`n:${id}:${m.id}`);
    try {
    if (r.kind === 'auto') this.runAuto(enc, r, ins, outTex, params, frame, w, h);
    else if (r.kind === 'driver' && r.inst) {
      const res = r.inst.frame({ ...frame.base, ...frame.helpers.get(id)!, params, in: ins, device: this.device, enc, width: w, height: h, out: outTex, cpu: cpu ?? {}, pads });
      const out: Record<string, unknown> = {};
      for (const [p, v] of Object.entries(res ?? {})) if (!isTexPort(m.ports.out[p]?.type)) out[p] = v;
      return out;
    }
    return {};
    } finally { if (pt) profTag(pt); }
  }

  /**
   * A socket swapping: the outgoing and the incoming candidate each render into textures of their own,
   * and the scene's transition blends their first tex output into the socket's (other outputs: the new one's).
   */
  private runSwap(enc: GPUCommandEncoder, mn: MNode, cur: Alt, old: Alt, live: Live, gpuVals: Map<string, unknown>, pooled: Map<string, GPUTexture>, pads: PadFx, w: number, h: number): void {
    const { job, frame } = live, blend = job.blend!, tmp = new Map<string, GPUTexture>(), fresh = new Map<string, GPUTexture>();
    const a = this.outputs(old, `${mn.key}~old`, w, h, tmp, true);
    this.runOne(enc, old, blend.frame, gpuVals, a, pads, w, h);
    const b = this.outputs(cur, mn.key, w, h, fresh, true), res = this.runOne(enc, cur, frame, gpuVals, b, pads, w, h);
    const outs = cur.pn.def.manifest.ports.out;
    const mixed = Object.keys(outs).find((p) => outs[p].type === 'tex' && a[p] && b[p]);
    for (const [p, t] of Object.entries(b)) {
      let shown = t;
      if (p === mixed && mn.mixer) {
        shown = this.pool.get('rgba16float', `${mn.pn.node.id}.${p}.swap`);
        const tr = blend.trans, params = { type: tr.kind, p: tr.p, flash: tr.flash16 / 65536, seed: tr.seed, roll: tr.roll, pads: true }, ins = { a: a[p], b: t };
        const pm = profTag('n:swapmix');
        mn.mixer.frame({ ...frame.base, ...noHelpers(params, ins), params, in: ins, device: this.device, enc, width: w, height: h, out: { out: shown }, cpu: {}, pads });
        if (pm) profTag(pm);
        const own = fresh.get(`${mn.key}.${p}`);
        if (own) { tmp.set(`${mn.key}.${p}`, own); fresh.delete(`${mn.key}.${p}`); }
        fresh.set(`${mn.key}.${p}`, shown);
      }
      gpuVals.set(`${mn.key}.${p}`, shown);
    }
    for (const [k, t] of fresh) pooled.set(k, t);
    for (const t of tmp.values()) this.pool.put(t);
    for (const [p, v] of Object.entries(res)) gpuVals.set(`${mn.key}.${p}`, v);
  }

  /** Node instances (socket candidates included) that have drawn at least once. */
  private warmed = new Set<Alt>();

  /**
   * Build ahead: draw the next `n` nodes that never ran (of any job in `jobs`: each plan, each socket
   * candidate) into `target` (small: what costs is the first run, not the pixels). A job runs up to its
   * last new node, its inputs first. Returns how many nodes are still cold (0 = all of them drew once).
   * The shown size, its pool bucket and feedback textures stay as they are (feedback nodes draw into
   * pooled textures here, reading black as their previous frame).
   */
  warmStep(enc: GPUCommandEncoder, target: GPUTexture, jobs: WarmJob[], tick: number, F: FeatureSource, pads: PadFx, n: number): number {
    let cold = 0, ran = false;
    for (const wj of jobs) {
      if (this.warmDone.has(wj)) continue;
      // cheap first: any cold node at all in its plan (with its pick)?
      const P = this.plans[wj.plan], pick = { plan: wj.plan, target, frame: null as unknown as CpuFrame, pick: wj.pick };
      const maybe = [...new Set(P.at.values())].filter((i) => !this.warmed.has(this.altsOf(this.nodes[i], pick).cur));
      if (!maybe.length) { this.warmDone.add(wj); continue; }
      if (ran || n <= 0) { cold += maybe.length; continue; }
      const job: Job = { ...pick, frame: wj.frame(tick, F) };
      const fresh = [...this.live([job]).keys()].sort((a, b) => a - b).filter((i) => !this.warmed.has(this.altsOf(this.nodes[i], job).cur));
      if (!fresh.length) { this.warmDone.add(wj); continue; } // what's cold isn't drawn by this job (an unselected branch)
      const take = fresh.slice(0, n);
      this.encodeJobs(enc, [job], pads, take[take.length - 1] + 1, true);
      cold += fresh.length - take.length; n -= take.length; ran = true;
    }
    return cold;
  }
  private warmDone = new WeakSet<WarmJob>();

  /**
   * Encode one frame of each job's plan into its target; nodes the plans share run once. `limit`: only
   * the first `limit` merged nodes (dependencies come first, so each one's inputs ran): the engine's
   * warm-up builds a scene a few nodes per frame. A target gets its copy only when its output ran.
   */
  encodeJobs(enc: GPUCommandEncoder, jobs: Job[], pads: PadFx = NO_FX, limit = Infinity, warm = false): void {
    const w = jobs[0].target.width, h = jobs[0].target.height, shown = warm && this.pool.w ? [this.pool.w, this.pool.h] as const : null;
    if (warm) this.pool.resize(w, h); else this.size(w, h);
    const need = this.live(jobs);
    /** Values produced this frame by "key.port": textures, particles, geo. */
    const gpuVals = new Map<string, unknown>();
    const pooled = new Map<string, GPUTexture>();

    this.nodes.forEach((mn, i) => {
      const live = need.get(i);
      if (!live || i >= limit) return;
      const { cur, old } = this.altsOf(mn, live.job);
      this.warmed.add(cur); if (old) this.warmed.add(old);
      if (old && live.job.blend) this.runSwap(enc, mn, cur, old, live, gpuVals, pooled, pads, w, h);
      else {
        const outTex = this.outputs(cur, mn.key, w, h, pooled, !warm, warm ? 'pool' : 'own');
        for (const [p, t] of Object.entries(outTex)) gpuVals.set(`${mn.key}.${p}`, t);
        for (const [p, v] of Object.entries(this.runOne(enc, cur, live.frame, gpuVals, outTex, pads, w, h))) gpuVals.set(`${mn.key}.${p}`, v);
      }
      this.release(i, pooled);
    });

    for (const job of jobs) {
      const out = gpuVals.get(this.plans[job.plan].out) as GPUTexture | undefined;
      if (out) enc.copyTextureToTexture({ texture: out }, { texture: job.target }, [w, h]);
    }
    for (const t of pooled.values()) this.pool.put(t);
    if (shown) this.pool.resize(shown[0], shown[1]);
  }

  private runAuto(enc: GPUCommandEncoder, r: AutoRun, ins: Record<string, unknown>, out: Record<string, GPUTexture>, params: Record<string, ParamValue>, frame: CpuFrame, w: number, h: number): void {
    const b = frame.base, pal = (r.L.palette && (ins[r.L.palette] as Palette | undefined)) || defaultPalette(b.audio);
    writeAuto(r.L, r.data, w, h, b.time, b.sub, b.audio, b.tick, params, pal);
    this.device.queue.writeBuffer(r.ubuf, 0, r.data);
    const target = Object.values(out)[0];
    const texOf = (n: string) => (n === 'prev' ? (r.fb?.[r.cur ^ 1] ?? this.black) : (ins[n] as GPUTexture | undefined) ?? this.black);
    const bg = this.device.createBindGroup({
      layout: r.bgl,
      entries: [
        { binding: 0, resource: { buffer: r.ubuf } },
        { binding: 1, resource: this.samp },
        ...r.L.textures.map((n, i) => ({ binding: 2 + i, resource: texOf(n).createView() })),
      ],
    });
    const rp = enc.beginRenderPass({ colorAttachments: [{ view: target.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    rp.setPipeline(pipeOf(this.device, r.pipe)); rp.setBindGroup(0, bg); rp.draw(3); rp.end();
  }

  private get runs(): Run[] { return this.nodes.flatMap((mn) => (mn.alts ?? [mn]).map((a) => a.run)); }
  private get instances(): GpuInstance[] { return this.runs.flatMap((r) => (r.kind === 'driver' && r.inst ? [r.inst] : [])); }
  /** The first sim's benchmark (particles this GPU can run), or null without a sim. */
  async bench(): Promise<number | null> { const i = this.instances.find((x) => x.bench); return i ? i.bench!() : null; }
  get hasBench(): boolean { return this.instances.some((x) => x.bench); }
  invalidate(tick: number): void { for (const i of this.instances) i.invalidate?.(tick); }
  status(): string { return this.instances.map((i) => i.status?.()).filter(Boolean).join('  ·  '); }

  destroy(): void {
    this.pool.destroy(); this.black.destroy();
    for (const r of this.runs) {
      if (r.kind === 'auto') { r.ubuf.destroy(); r.fb?.forEach((t) => t.destroy()); }
      else if (r.kind === 'driver') r.inst?.dispose?.();
    }
    for (const mn of this.nodes) mn.mixer?.dispose?.();
  }
}
