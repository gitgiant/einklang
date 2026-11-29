// DEBUG (throwaway): per-node first-frame profile of the slow scenes, reported as junit failures.
import type { Lab } from './browser.ts';
import type { ProfileFrame } from '../../src/web/lab.ts';
import { TICKS_PER_BEAT } from '../../src/core/constants.ts';

const top = (r: Record<string, number> | null, n: number) => (r ? Object.entries(r).filter(([k]) => k).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k.replace(/^n:/, '')}=${v.toFixed(1)}`).join(' ') : 'n/a');
const sum = (r: Record<string, number> | null) => (r ? Object.values(r).reduce((a, b) => a + b, 0) : 0);
const med = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] ?? 0; };
const medRec = (rows: (Record<string, number> | null)[]) => {
  const keys = new Set(rows.flatMap((r) => Object.keys(r ?? {}))), o: Record<string, number> = {};
  for (const k of keys) o[k] = med(rows.map((r) => r?.[k] ?? 0));
  return o;
};

export async function debugProfile(lab: Lab, items: { scene: string; sections: string[] }[], switches: string[], all: string[]): Promise<{ name: string; classname: string; failure: string }[]> {
  await lab.reload();
  let tick = 600;
  const walk: string[] = [];
  let k = 0;
  for (const s of all) {
    if (s === 'radial') continue;
    const r = await lab.profile({ fixture: 'techno', start: tick, from: 'radial', to: s, trans: 'core-blend', before: 30, ticks: 4 * 28, after: 10, sub: 128 });
    tick += 30 + 4 * 28 + 11;
    if (r.ok && (++k % 12 === 0 || r.frames.find((x) => x.at === 0)!.wall > 40)) walk.push(`#${k} ${s}: first ${r.frames.find((x) => x.at === 0)!.wall.toFixed(0)} max ${Math.max(...r.frames.map((x) => x.wall)).toFixed(0)} | ${r.mem}`);
  }
  await new Promise((r) => setTimeout(r, 15000));
  const outW = { name: 'DEBUG walk', classname: 'lab.debug', failure: walk.slice(-19).join('\n') };
  const beat = TICKS_PER_BEAT, out: { name: string; classname: string; failure: string }[] = [];
  const line = (label: string, fr: ProfileFrame[]) => {
    const f = fr.find((x) => x.at === 0), after = fr.filter((x) => x.at >= 4 * beat);
    if (!f) return `${label}: no frame`;
    const stall = f.wall - f.js - sum(f.gpu);
    return `${label}: FIRST wall ${f.wall.toFixed(1)} js ${f.js.toFixed(1)} gpuΣ ${sum(f.gpu).toFixed(1)} stall ${stall.toFixed(1)} | cpu ${top(f.cpu, 4)} | gpu ${top(f.gpu, 4)}\n   AFTER p50 wall ${med(after.map((x) => x.wall)).toFixed(2)} gpu ${top(medRec(after.map((x) => x.gpu)), 5)} cpu ${top(medRec(after.map((x) => x.cpu)), 3)}`;
  };
  const lines: string[] = [];
  for (const s of switches) {
    const r = await lab.profile({ fixture: 'techno', start: tick, from: 'radial', to: s, trans: 'core-blend', before: 30, ticks: 4 * beat, after: 10, sub: 128 });
    tick += 30 + 4 * beat + 11;
    lines.push(r.ok ? line(`radial→${s}`, r.frames) : `radial→${s}: ${r.error}`);
  }
  out.push(outW);
  out.push({ name: 'DEBUG switches', classname: 'lab.debug', failure: lines.join('\n') });
  for (const it of items) {
    const ls: string[] = [];
    for (const to of it.sections.slice(1)) for (const pass of ['first', 'again']) {
      const r = await lab.profile({ fixture: 'techno', start: tick, from: it.scene, to: it.scene, trans: 'core-blend', section: { from: it.sections[0], to }, before: 30, ticks: 4 * beat, after: 10, sub: 128 });
      tick += 30 + 4 * beat + 11;
      if (pass === 'again' && to !== it.sections[it.sections.length - 1]) { if (r.ok) { const f = r.frames.find((x) => x.at === 0); ls.push(`  again ${to}: ${f?.wall.toFixed(1)}`); } continue; }
      ls.push(r.ok ? line(`${to} ${pass}`, r.frames) + ` | ${r.mem?.split(';')[0]}` : `${to}: ${r.error}`);
    }
    out.push({ name: `DEBUG ${it.scene}`, classname: 'lab.debug', failure: ls.join('\n') });
  }
  return out;
}
