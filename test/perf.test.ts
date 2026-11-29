import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PerfReporter } from '../src/web/perfreport.ts';
import { aggregate, cleanReport, parsePerf, perfLines, perfText, type PerfLine, type PerfReport } from '../src/core/perf.ts';
import { Room } from '../src/server/room.ts';
import type { WsConn } from '../src/server/ws.ts';
import type { RoomState, ServerMsg } from '../src/core/protocol.ts';

const T = 1000 / 60;
const info = () => ({ adapter: 'nvidia turing NVIDIA GeForce RTX 2070', hz: 60, dpr: 1.5, canvas: [2560, 1440] as [number, number], size: [1920, 1080] as [number, number], scale: 0.75, mode: 'auto' });

test('reporter: per scene and per transition (by the scene coming in), intervals counted for what drew them', () => {
  const sent: PerfReport[] = [];
  const r = new PerfReporter((x) => sent.push(x), info);
  let now = 0;
  const run = (n: number, shown: Parameters<PerfReporter['frame']>[1], dt: (i: number) => number, scale = 1) => {
    for (let i = 0; i < n; i++) { now += dt(i); r.frame(now, shown, scale, T); }
  };
  run(120, { kind: 'scene', id: 'radial' }, () => T);
  // a transition into tunnel: its first frame is a 120 ms hitch, every 4th frame drops
  run(60, { kind: 'transition', id: 'tunnel', via: 'core-blend from radial' }, (i) => (i === 0 ? T : i === 1 ? 120 : i % 4 ? T : 2 * T), 0.6);
  r.gpu(9.5, { kind: 'transition', id: 'tunnel' });
  assert.equal(sent.length, 0, 'nothing until tunnel settles');
  run(30, { kind: 'scene', id: 'tunnel' }, () => T, 0.6);
  assert.equal(sent.length, 1, 'sent when the new scene settled');
  const rep = sent[0], by = (k: string) => rep.entries.find((e) => `${e.kind}:${e.id}` === k)!;
  assert.equal(rep.adapter, info().adapter);
  const rad = by('scene:radial'), tr = by('transition:tunnel');
  assert.equal(rad.frames, 120);
  assert.equal(rad.drop, 0);
  assert.equal(tr.frames, 60);
  assert.equal(tr.first, 120, 'the hitch on its first frame (counted with the interval after it)');
  assert.ok(Math.abs(tr.drop - (100 * 15) / 60) < 3, `drops ${tr.drop}`);
  assert.equal(tr.scale, 0.6);
  assert.equal(tr.via, 'core-blend from radial');
  assert.equal(tr.gpu50, 9.5);
  assert.equal(rad.gpu50, null);
  assert.ok(!by('scene:tunnel'), 'tunnel has too few frames yet: next report');
  // every 30 s otherwise
  run(60 * 31, { kind: 'scene', id: 'tunnel' }, () => T, 0.6);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].entries[0].frames > 1700);
  assert.ok(Math.abs(sent[1].fps - 60) < 1);
});

test('reports: validated, one JSON line per entry, aggregated per host + adapter, worst first', () => {
  assert.equal(cleanReport(null), null);
  assert.equal(cleanReport({ entries: [] }), null, 'no canvas');
  const raw = {
    ...info(), fps: 48.2, junk: 'x'.repeat(5000),
    entries: [
      { kind: 'scene', id: 'magnetic-plate', frames: 1800, p50: 16.7, p95: 33.4, worst: 210, drop: 22, gpu50: 14, gpu95: 19, scale: 0.6, first: 208 },
      { kind: 'scene', id: 'BAD ID', frames: 10, p50: 1, p95: 1 },
      { kind: 'transition', id: 'radial', via: 'core-blend from tunnel', frames: 240, p50: 16.7, p95: 50, worst: 90, drop: 30, gpu50: null, gpu95: null, scale: 0.5, first: 90 },
      { kind: 'scene', id: 'scope', frames: 900, p50: 16.7, p95: 17, worst: 18, drop: 0, gpu50: 2, gpu95: 3, scale: 1, first: 20, extra: 1 },
    ],
  };
  const c = cleanReport(raw)!;
  assert.equal(c.entries.length, 3, 'the bad id dropped');
  assert.ok(!('junk' in c));
  const lines = perfLines(c, 'den', '2026-11-29T10:00:00.000Z');
  assert.equal(lines[0].host, 'den');
  assert.equal(lines[0].canvas, '2560x1440');
  const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n{"torn":';
  const back = parsePerf(text);
  assert.equal(back.length, 3);
  // a second report from the same host, and one from another host
  const more: PerfLine[] = [
    { ...back[0], frames: 600, p95: 50, drop: 40, worst: 250, first: 30 },
    { ...back[2], host: 'main', adapter: 'nvidia lovelace NVIDIA GeForce RTX 4070', frames: 9000 },
  ];
  const g = aggregate([...back, ...more]);
  assert.equal(g.length, 2);
  assert.equal(g[0].host, 'main', 'busiest group first');
  const den = g[1], mp = den.rows.find((r) => r.id === 'magnetic-plate')!;
  assert.equal(mp.frames, 2400);
  assert.equal(mp.reports, 2);
  assert.ok(Math.abs(mp.drop - (22 * 1800 + 40 * 600) / 2400) < 1e-9, 'frame-weighted');
  assert.equal(mp.worst, 250);
  assert.equal(mp.first, 208, 'worst cold start');
  assert.deepEqual(den.rows.map((r) => `${r.kind}:${r.id}`), ['transition:radial', 'scene:magnetic-plate', 'scene:scope'], 'worst drop % first');
  assert.equal(aggregate(back, '2026-11-30').length, 0, '--since');
  const out = perfText(g, 5);
  assert.match(out, /## den · nvidia turing NVIDIA GeForce RTX 2070 · 60 Hz · canvas 2560x1440/);
  assert.match(out, /worst transitions \(by the scene coming in\)\n.*\nradial /);
  assert.match(perfText([]), /no frame reports yet/);
});

function room(perf: PerfLine[][]) {
  const clock = { ms: 50_000 };
  const r = new Room(() => clock.ms, () => 0.3, { perf: (l) => perf.push(l) });
  const got: ServerMsg[] = [];
  const ws = { onmessage: (_: Buffer | string) => {}, onclose: () => {}, json: (m: unknown) => got.push(m as ServerMsg), send: (s: string | Buffer) => { if (typeof s === 'string') got.push(JSON.parse(s)); } };
  r.join(ws as unknown as WsConn);
  const send = (m: unknown) => ws.onmessage(JSON.stringify(m));
  const state = () => [...got].reverse().find((m) => m.t === 'state') as RoomState;
  return { clock, r, send, state };
}

test('room: frame reports go to the perf log (rate-limited) and the hosts list', () => {
  const out: PerfLine[][] = [];
  const { clock, send, state } = room(out);
  const rep = { ...info(), fps: 47.6, entries: [{ kind: 'scene', id: 'radial', frames: 100, p50: 16.7, p95: 20, worst: 30, drop: 1, gpu50: 5, gpu95: 7, scale: 0.75, first: 25 }] };
  send({ t: 'perf', r: rep });
  assert.equal(out.length, 0, 'not before hello');
  send({ t: 'hello', name: 'den' });
  send({ t: 'perf', r: rep });
  assert.equal(out.length, 1);
  assert.equal(out[0][0].host, 'den');
  assert.equal(out[0][0].adapter, info().adapter);
  assert.deepEqual(state().hosts[0].perf, { adapter: info().adapter, fps: 48, scale: 0.75, size: [1920, 1080] });
  send({ t: 'perf', r: rep });
  assert.equal(out.length, 1, 'too soon after the last');
  clock.ms += 5000;
  send({ t: 'perf', r: { ...rep, entries: [] } });
  assert.equal(out.length, 1, 'no entries: nothing logged');
  send({ t: 'perf', r: 'nonsense' });
});

test('room: auto-rotation picks its next scene ahead, names it in the state, and switches to it', () => {
  const { clock, r, send, state } = room([]);
  send({ t: 'hello', name: 'den' });
  const next = state().next;
  assert.ok(next && next !== state().scene.id, `next ${next}`);
  for (let i = 0; i < 400 && state().scene.id !== next; i++) { clock.ms += 250; r.tickAuto(); }
  assert.equal(state().scene.id, next, 'the pick it announced');
  assert.ok(state().next && state().next !== next, 'and the one after it');
  // rotation off: nothing to build ahead
  send({ t: 'auto', bars: 0 });
  assert.equal(state().next, null);
});
