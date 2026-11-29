// Per-host frame reports: each host sends a compact summary per scene (and per transition, by the scene
// coming in) every ~30 s and when a new scene settles (src/web/perfreport.ts); the server appends one
// JSON line per entry to data/perf.jsonl (src/server/room.ts); `npm run lab -- perf` reads it back and
// prints the worst scenes per host and adapter (aggregate / perfText). Pure, shared by all three.

export type PerfKind = 'scene' | 'transition';
export interface PerfEntry {
  kind: PerfKind;
  /** The scene (a transition: the scene coming in). */
  id: string;
  /** A transition: `type from <scene>` of the last one counted. */
  via?: string;
  frames: number;
  /** Frame interval ms (rAF): median, p95, worst. */
  p50: number; p95: number; worst: number;
  /** % of frames longer than 1.5 display intervals (or the fps cap's). */
  drop: number;
  /** GPU ms per frame from timestamp queries (null: none on this device, or no sample). */
  gpu50: number | null; gpu95: number | null;
  /** Mean render scale (renderscale.ts) over its frames. */
  scale: number;
  /** Worst of the first three frames after it came in (the cold start), ms. */
  first: number;
}
export interface PerfReport {
  adapter: string;
  /** Display refresh (Hz), devicePixelRatio, canvas backing size, the render-scale setting. */
  hz: number; dpr: number; canvas: [number, number]; mode: string;
  /** Right now (the hosts list): fps over the last 2 s, the scale, the scenes' size. */
  fps: number; scale: number; size: [number, number];
  entries: PerfEntry[];
}
/** One line of data/perf.jsonl. */
export interface PerfLine extends PerfEntry { at: string; host: string; adapter: string; hz: number; dpr: number; canvas: string; mode: string }

export const MAX_ENTRIES = 24;
const num = (x: unknown, lo: number, hi: number): number | null => (typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : null);
const r2 = (x: number) => Math.round(x * 100) / 100;
const str = (x: unknown, max: number): string | null => (typeof x === 'string' && x.length ? x.slice(0, max) : null);
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const pair = (x: unknown): [number, number] | null => {
  if (!Array.isArray(x) || x.length !== 2) return null;
  const a = num(x[0], 1, 16384), b = num(x[1], 1, 16384);
  return a === null || b === null ? null : [Math.round(a), Math.round(b)];
};

/** A report from a message, or null when it's unusable. Numbers are clamped and rounded. */
export function cleanReport(x: unknown): PerfReport | null {
  const o = x as Partial<PerfReport> | null;
  if (!o || typeof o !== 'object' || !Array.isArray(o.entries)) return null;
  const canvas = pair(o.canvas), size = pair(o.size) ?? canvas;
  if (!canvas || !size) return null;
  const entries: PerfEntry[] = [];
  for (const e of o.entries.slice(0, MAX_ENTRIES) as Partial<PerfEntry>[]) {
    if (!e || (e.kind !== 'scene' && e.kind !== 'transition') || typeof e.id !== 'string' || !ID.test(e.id)) continue;
    const frames = num(e.frames, 0, 1e7), p50 = num(e.p50, 0, 1e4), p95 = num(e.p95, 0, 1e4);
    if (!frames || p50 === null || p95 === null) continue;
    const g50 = num(e.gpu50, 0, 1e4), g95 = num(e.gpu95, 0, 1e4);
    entries.push({
      kind: e.kind, id: e.id, ...(e.kind === 'transition' && str(e.via, 120) ? { via: str(e.via, 120)! } : {}),
      frames: Math.round(frames), p50: r2(p50), p95: r2(p95), worst: r2(num(e.worst, 0, 1e5) ?? p95),
      drop: r2(num(e.drop, 0, 100) ?? 0), gpu50: g50 === null ? null : r2(g50), gpu95: g95 === null ? null : r2(g95),
      scale: r2(num(e.scale, 0.05, 1) ?? 1), first: r2(num(e.first, 0, 1e5) ?? 0),
    });
  }
  return {
    adapter: str(o.adapter, 160) ?? 'unknown', hz: Math.round(num(o.hz, 1, 1000) ?? 60), dpr: r2(num(o.dpr, 0.1, 10) ?? 1),
    canvas, mode: str(o.mode, 16) ?? '?', fps: r2(num(o.fps, 0, 1000) ?? 0), scale: r2(num(o.scale, 0.05, 1) ?? 1), size, entries,
  };
}

export function perfLines(r: PerfReport, host: string, at: string): PerfLine[] {
  return r.entries.map((e) => ({ at, host, adapter: r.adapter, hz: r.hz, dpr: r.dpr, canvas: `${r.canvas[0]}x${r.canvas[1]}`, mode: r.mode, ...e }));
}

/** data/perf.jsonl -> lines (broken ones skipped). */
export function parsePerf(text: string): PerfLine[] {
  const out: PerfLine[] = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try {
      const o = JSON.parse(l) as PerfLine;
      if (o && typeof o.host === 'string' && typeof o.id === 'string' && typeof o.frames === 'number' && typeof o.p95 === 'number') out.push(o);
    } catch { /* a torn last line */ }
  }
  return out;
}

/** One scene (or transitions into it) on one host + adapter, over every report. */
export interface PerfRow {
  kind: PerfKind; id: string; reports: number; frames: number;
  /** Frame-weighted means of the reports' values. */
  p50: number; p95: number; drop: number; scale: number; gpu95: number | null;
  /** Worst over the reports. */
  worst: number; first: number;
  via?: string;
}
export interface PerfGroup { host: string; adapter: string; hz: number; canvas: string; frames: number; rows: PerfRow[] }

/** Lines grouped by host + adapter, rows by kind + scene; groups by frames, rows worst first (drop %, then p95). */
export function aggregate(lines: PerfLine[], since = ''): PerfGroup[] {
  const groups = new Map<string, PerfGroup & { acc: Map<string, PerfRow & { gw: number }> }>();
  for (const l of lines) {
    if (since && l.at < since) continue;
    const gk = `${l.host}\n${l.adapter}`;
    let g = groups.get(gk);
    if (!g) groups.set(gk, (g = { host: l.host, adapter: l.adapter, hz: l.hz, canvas: l.canvas, frames: 0, rows: [], acc: new Map() }));
    g.hz = l.hz; g.canvas = l.canvas; g.frames += l.frames;
    const k = `${l.kind}:${l.id}`;
    let r = g.acc.get(k);
    if (!r) g.acc.set(k, (r = { kind: l.kind, id: l.id, reports: 0, frames: 0, p50: 0, p95: 0, drop: 0, scale: 0, gpu95: null, worst: 0, first: 0, gw: 0 }));
    const n = l.frames, t = r.frames + n;
    const mix = (a: number, b: number) => (a * r!.frames + b * n) / t;
    r.p50 = mix(r.p50, l.p50); r.p95 = mix(r.p95, l.p95); r.drop = mix(r.drop, l.drop); r.scale = mix(r.scale, l.scale);
    if (l.gpu95 !== null && l.gpu95 !== undefined) { r.gpu95 = ((r.gpu95 ?? 0) * r.gw + l.gpu95 * n) / (r.gw + n); r.gw += n; }
    r.worst = Math.max(r.worst, l.worst); r.first = Math.max(r.first, l.first);
    if (l.via) r.via = l.via;
    r.frames = t; r.reports++;
  }
  return [...groups.values()].sort((a, b) => b.frames - a.frames).map(({ acc, ...g }) => ({
    ...g,
    rows: [...acc.values()].map(({ gw: _, ...r }) => r).sort((a, b) => b.drop - a.drop || b.p95 - a.p95),
  }));
}

const f1 = (v: number) => v.toFixed(1);
/** The `lab perf` printout: per host + adapter, the `n` worst scenes and the `n` worst transitions (by the scene coming in). */
export function perfText(groups: PerfGroup[], n = 10): string {
  if (!groups.length) return 'no frame reports yet (data/perf.jsonl is empty: hosts send them every ~30 s while showing)';
  const out: string[] = [];
  for (const g of groups) {
    out.push(`## ${g.host} · ${g.adapter} · ${g.hz} Hz · canvas ${g.canvas} · ${g.frames} frames`);
    for (const kind of ['scene', 'transition'] as const) {
      const rows = g.rows.filter((r) => r.kind === kind).slice(0, n);
      if (!rows.length) continue;
      out.push('', kind === 'scene' ? 'worst scenes (shown alone)' : 'worst transitions (by the scene coming in)',
        `${'scene'.padEnd(36)} ${'drop%'.padStart(6)} ${'p50'.padStart(6)} ${'p95'.padStart(6)} ${'worst'.padStart(7)} ${'first'.padStart(7)} ${'gpu95'.padStart(6)} ${'scale'.padStart(6)} ${'frames'.padStart(7)}`);
      for (const r of rows) {
        out.push(`${r.id.slice(0, 36).padEnd(36)} ${f1(r.drop).padStart(6)} ${f1(r.p50).padStart(6)} ${f1(r.p95).padStart(6)} ${f1(r.worst).padStart(7)} ${f1(r.first).padStart(7)} ${(r.gpu95 === null ? '-' : f1(r.gpu95)).padStart(6)} ${`${Math.round(r.scale * 100)}%`.padStart(6)} ${String(r.frames).padStart(7)}`);
      }
    }
    out.push('');
  }
  out.push('drop% = frames over 1.5 display intervals; p50/p95/worst = frame interval ms; first = worst of the first 3 frames after it came in (cold start); gpu95 = GPU ms (timestamp queries); scale = mean render scale.');
  return out.join('\n');
}
