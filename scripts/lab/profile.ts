// Profile mode (`npm run lab -- profile`, and part of every gate on a GPU): how much a scene switch
// costs. Each frame is timed on its own (encode + submit + wait for the GPU), with CPU ms per
// engine section and GPU ms per section from timestamp queries when the adapter has them:
//   cold    the first switch on a fresh page (new device, no shader cache): pipelines, targets, B
//   warm    the same switch again
//   scenes  radial -> each scene, first time that scene draws (its own cold start) + A+B steady cost
//   trans   radial -> tunnel with each transition: first frame + the mix's own cost
//   acts    each scene with sections: base -> each variant (an evolving scene: s0 -> s1..s3), the first time it shows (cold for its nodes),
//           and the same change again (warm)
// Numbers only; nothing here fails the gate (a switch that can't run is listed as not profiled).
import type { Lab } from './browser.ts';
import type { ProfileFrame, ProfileOpts } from '../../src/web/lab.ts';
import { TICKS_PER_BEAT } from '../../src/core/constants.ts';
import { CUT_ID } from '../../src/core/transitions.ts';

export interface SwitchStat {
  label: string;
  /** Wall ms (serialized: encode + submit + GPU) of the first transition frame. */
  first: number;
  /** That frame's JS ms (state + encode + submit) and GPU ms (all its timed passes; null without timestamps). */
  firstJs: number; firstGpu: number | null;
  /** Over the transition frames. */
  p50: number; p95: number; max: number; maxAt: number;
  /** A alone before the switch, B alone after (p50). */
  before: number; after: number;
  /** Mean ms per section over the transition frames (from the 2nd frame on). */
  gpu: Record<string, number> | null; cpu: Record<string, number>;
  frames: number;
}

/** Nearest-rank percentile (q 0..1) of `xs`; 0 when empty. */
export function pct(xs: readonly number[], q: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
}

const mean = (rows: Record<string, number>[]): Record<string, number> => {
  const sum: Record<string, number> = {};
  for (const r of rows) for (const [k, v] of Object.entries(r)) sum[k] = (sum[k] ?? 0) + v;
  for (const k of Object.keys(sum)) sum[k] /= rows.length || 1;
  return sum;
};

/** Stats for one profiled switch (frames with `at` < 0: before, 0..ticks-1: the transition, after that: B alone). */
export function summarize(label: string, frames: readonly ProfileFrame[], ticks: number): SwitchStat {
  const before = frames.filter((f) => f.at < 0), tr = frames.filter((f) => f.at >= 0 && f.at < ticks), after = frames.filter((f) => f.at >= ticks);
  const walls = tr.map((f) => f.wall), steady = tr.slice(1);
  let max = 0, maxAt = 0;
  for (const f of tr) if (f.wall > max) { max = f.wall; maxAt = f.at; }
  const gpuRows = steady.map((f) => f.gpu).filter((g): g is Record<string, number> => !!g);
  return {
    label, first: tr[0]?.wall ?? 0, firstJs: tr[0]?.js ?? 0,
    firstGpu: tr[0]?.gpu ? Object.values(tr[0].gpu).reduce((a, b) => a + b, 0) : null, p50: pct(walls, 0.5), p95: pct(walls, 0.95), max, maxAt,
    before: pct(before.slice(Math.floor(before.length / 2)).map((f) => f.wall), 0.5), after: pct(after.map((f) => f.wall), 0.5),
    gpu: gpuRows.length ? mean(gpuRows) : null, cpu: mean(steady.map((f) => f.cpu)), frames: tr.length,
  };
}

const ms = (v: number) => v.toFixed(2);
/** e.g. `142.10 (3.20 / 4.05)`: what isn't JS or GPU passes is waiting (allocation, residency, the GPU process). */
const firstCell = (r: SwitchStat) => `${ms(r.first)} (${ms(r.firstJs)} / ${r.firstGpu === null ? 'n/a' : ms(r.firstGpu)})`;
const sections = (r: Record<string, number> | null, keys: string[]) => (r ? keys.map((k) => ms(r[k] ?? 0)).join(' / ') : 'n/a');

export function statTable(rows: SwitchStat[]): string[] {
  return [
    '| switch | A alone p50 | first frame (JS / GPU) | p50 | p95 | max (at tick) | B alone p50 | GPU a / b / mix / post | CPU a / b / mix / post |',
    '|---|---:|---:|---:|---:|---:|---:|---|---|',
    ...rows.map((r) => `| ${r.label} | ${ms(r.before)} | ${firstCell(r)} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.max)} (${r.maxAt}) | ${ms(r.after)} | ${sections(r.gpu, ['a', 'b', 'mix', 'post'])} | ${sections(r.cpu, ['a', 'b', 'mix', 'post'])} |`),
  ];
}

/** A scene's first frame on screen (a switch into it, a section change or evolve swap) above this warns in the gate. */
export const FIRST_WARN_MS = 30;

/**
 * Warnings for rows about `ids` (scenes; a row names its scene) whose first frame took over `ms`, with
 * where the time went: JS (piece drivers' CPU work on that frame), GPU (its passes) and the rest
 * (waiting on the GPU process: pipeline compiles, allocation, memory pressure).
 */
export function slowFirst(r: ProfileReport, ids: string[], ms = FIRST_WARN_MS): string[] {
  const rows = [...r.scenes, ...(r.acts ?? [])];
  const mine = (label: string) => ids.some((id) => label === `${id}` || label.endsWith(`→ ${id}`) || label.startsWith(`${id}: `));
  return rows.filter((x) => mine(x.label) && x.first > ms).map((x) => {
    const gpu = x.firstGpu ?? 0, rest = Math.max(0, x.first - x.firstJs - gpu);
    return `${x.label}: first frame ${ms0(x.first)} ms (> ${ms}): JS ${ms0(x.firstJs)}, GPU ${x.firstGpu === null ? 'n/a' : ms0(gpu)}, waiting ${ms0(rest)}`;
  });
}
const ms0 = (v: number) => v.toFixed(1);

export interface ProfileReport { adapter: string; res: string; timestamps: boolean; host?: boolean; live?: boolean; cold: SwitchStat[]; scenes: SwitchStat[]; transitions: SwitchStat[]; acts?: SwitchStat[]; skipped: string[] }

/**
 * Run the profile in `lab` (a page of its own: it reloads it for the cold start). `quick` (no GPU):
 * the cold and warm switch and two transitions only.
 */
export async function profileShow(lab: Lab, o: { scenes: string[]; acts?: { scene: string; sections: string[] }[]; transitions: string[]; from: string; to: string; fixture?: string; quick?: boolean; res: string; log: (s: string) => void; host?: boolean; live?: boolean; first?: string[] }): Promise<ProfileReport> {
  // `first` (the gate: the changed scenes) are profiled before the rest, while the page is fresh: a scene's
  // textures stay allocated after it showed, so rows late in a long profile also measure that build-up
  await lab.reload();
  const fixture = o.fixture ?? 'techno', beat = TICKS_PER_BEAT;
  let tick = 600, timestamps = false;
  const skipped: string[] = [];
  /** One profiled switch; a row that can't run (a scene the page skipped, say) is logged and left out. */
  const one = async (label: string, x: Omit<ProfileOpts, 'fixture' | 'start'>): Promise<SwitchStat[]> => {
    const r = await lab.profile({ ...x, fixture, start: tick, sub: 128, ...(o.host ? { host: true } : {}), ...(o.live ? { live: true } : {}) });
    tick += x.before + x.ticks + x.after + 1;
    if (!r.ok) { o.log(`profile ${label}: ${r.error}`); skipped.push(`${label}: ${r.error}`); return []; }
    timestamps = r.timestamps;
    return [summarize(label, r.frames, x.ticks)];
  };
  const cold: SwitchStat[] = [], scenes: SwitchStat[] = [], transitions: SwitchStat[] = [];
  const long = { before: 60, ticks: 8 * beat, after: 30 };
  cold.push(...await one(`cold: ${o.from} → ${o.to}, core-blend 8 beats (fresh page)`, { from: o.from, to: o.to, trans: 'core-blend', ...long }));
  cold.push(...await one(`warm: the same switch again`, { from: o.from, to: o.to, trans: 'core-blend', ...long }));
  for (const c of cold) o.log(`profile: ${c.label.split(',')[0]}: first frame ${ms(c.first)} ms, worst ${ms(c.max)} ms`);
  const short = { before: 30, ticks: 4 * beat, after: 10 };
  const acts: SwitchStat[] = [];
  const actsOf = async (a: { scene: string; sections: string[] }) => {
    for (const to of a.sections.slice(1)) {
      for (const pass of ['first', 'again']) {
        acts.push(...await one(`${a.scene}: base → ${to} (${pass})`, { from: a.scene, to: a.scene, trans: 'core-blend', section: { from: a.sections[0], to }, before: 30, ticks: 4 * beat, after: 10 }));
      }
    }
  };
  const isEarly = (id: string) => !!o.first?.includes(id), done = new Set<string>();
  // the changed scenes first (switch in, then their section changes), on the fresh page
  for (const s of o.quick ? [] : o.scenes.filter((x) => x !== o.from && x !== o.to && isEarly(x))) {
    scenes.push(...await one(`${o.from} → ${s}`, { from: o.from, to: s, trans: 'core-blend', ...short }));
    for (const a of (o.acts ?? []).filter((x) => x.scene === s)) { await actsOf(a); done.add(a.scene); }
  }
  for (const s of o.quick ? [] : o.scenes.filter((x) => x !== o.from && x !== o.to && !isEarly(x))) {
    scenes.push(...await one(`${o.from} → ${s}`, { from: o.from, to: s, trans: 'core-blend', ...short }));
  }
  const effects = o.transitions.filter((t) => t !== CUT_ID); // a cut never draws a transition
  for (const t of o.quick ? effects.slice(0, 2) : effects) {
    transitions.push(...await one(t, { from: o.from, to: o.to, trans: t, before: 20, ticks: 4 * beat, after: 5 }));
  }
  for (const a of (o.acts ?? []).filter((x) => !done.has(x.scene))) await actsOf(a);
  return { adapter: lab.adapter, res: o.res, timestamps, ...(o.host ? { host: true } : {}), ...(o.live ? { live: true } : {}), cold, scenes, transitions, acts, skipped };
}

export function profileMd(r: ProfileReport): string[] {
  return [
    '## Switch profile', '',
    `${r.adapter}, ${r.res}${r.host ? ', host mode (warm-up ahead of each switch, 4 scenes keep their textures)' : ''}${r.live ? ', outgoing scene live every frame (--live-a: no held frame)' : ''}; frames timed one by one (encode + submit + GPU done), ms. GPU per section from timestamp queries: ${r.timestamps ? 'yes' : 'not available here'}.`,
    'Sections: a = outgoing scene (drawn once, on the first frame, unless --live-a), b = incoming scene, mix = core-transition, post = core-post (+ canvas).', '',
    '### First switch', '', ...statTable(r.cold), '',
    ...(r.scenes.length ? ['### Into each scene (its first time on screen, core-blend 4 beats)', '', ...statTable(r.scenes), ''] : []),
    '### Each transition (radial → tunnel, 4 beats, warm)', '', ...statTable(r.transitions), '',
    ...(r.acts?.length ? ['### Section changes (inside one scene, its own transition; columns: scene / post)', '',
      '| change | before p50 | first frame (JS / GPU) | p50 | p95 | max (at tick) | after p50 | GPU scene / post | CPU scene / post |', '|---|---:|---:|---:|---:|---:|---:|---|---|',
      ...r.acts.map((x) => `| ${x.label} | ${ms(x.before)} | ${firstCell(x)} | ${ms(x.p50)} | ${ms(x.p95)} | ${ms(x.max)} (${x.maxAt}) | ${ms(x.after)} | ${sections(x.gpu, ['scene', 'post'])} | ${sections(x.cpu, ['scene', 'post'])} |`), ''] : []),
    ...(r.skipped.length ? ['Not profiled:', '', ...r.skipped.map((x) => `- ${x}`), ''] : []),
  ];
}
