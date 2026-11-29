import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTO_CAP_PX, FpsCap, RULES, STEPS, ScaleController, canvasSize, internalSize, parseSettings,
  type ScaleMemory, type ScaleStore, type ScaleView,
} from '../src/web/renderscale.ts';

const T = 1000 / 60;
const scene = (id: string): ScaleView => ({ scene: id, trans: null });
const trans = (from: string, to: string): ScaleView => ({ scene: from, trans: { from, to } });
const memStore = (init: ScaleMemory | null = null): ScaleStore & { m: ScaleMemory | null } => {
  const s = { m: init, load: () => s.m && structuredClone(s.m), save: (m: ScaleMemory) => { s.m = structuredClone(m); } };
  return s;
};

/**
 * Drive the controller like a page at 60 Hz: each frame asks for the scale, then reports its interval
 * (vsync-quantized: a frame whose GPU cost is over the interval takes two) and, every 6th frame, a GPU
 * sample. `gpuAt(scale)` = the frame's GPU ms at that scale. Returns the scales used, per frame.
 */
function drive(c: ScaleController, v: ScaleView, frames: number, gpuAt: (s: number) => number, o: { t0?: number; gpu?: boolean } = {}): { scales: number[]; end: number } {
  let now = o.t0 ?? 0;
  const scales: number[] = [];
  for (let i = 0; i < frames; i++) {
    const s = c.frameScale(v, now);
    scales.push(s);
    const ms = gpuAt(s), dt = Math.ceil(ms / T - 1e-9) * T || T;
    now += dt;
    c.frame(dt, T, now);
    if (o.gpu !== false && i % 6 === 0) c.gpu(ms, s, now);
  }
  return { scales, end: now };
}
/** Cost proportional to pixels: `full` ms at scale 1. */
const pixels = (full: number) => (s: number) => full * s * s;

test('render sizes: DPR cap, area cap (a 4K canvas renders at 1440p), scale', () => {
  assert.deepEqual(canvasSize(1920, 1080, 1), [1920, 1080]);
  assert.deepEqual(canvasSize(1280, 720, 3), [2560, 1440], 'dpr 3 capped at 2');
  assert.deepEqual(canvasSize(1280, 720, 3, Infinity), [3840, 2160], 'the lab: no cap');
  assert.deepEqual(internalSize(3840, 2160, 1, AUTO_CAP_PX), [2560, 1440]);
  assert.deepEqual(internalSize(1920, 1080, 1, AUTO_CAP_PX), [1920, 1080], 'never up');
  assert.deepEqual(internalSize(2560, 1440, 0.5), [1280, 720]);
  assert.deepEqual(internalSize(3, 3, 0.1), [1, 1]);
  assert.deepEqual(parseSettings(null), { mode: 'auto', maxFps: 60 });
  assert.deepEqual(parseSettings('{"mode":"75","maxFps":30}'), { mode: '75', maxFps: 30 });
  assert.deepEqual(parseSettings('{"mode":"75","maxFps":0,"v":2}'), { mode: '75', maxFps: 0 }, 'uncapped, chosen');
  assert.deepEqual(parseSettings('{"mode":"75","maxFps":0}'), { mode: '75', maxFps: 60 }, 'a save from before the default: off was the default then');
  assert.deepEqual(parseSettings('{"mode":"13","maxFps":7}'), { mode: 'auto', maxFps: 60 });
  assert.deepEqual(parseSettings('{"maxFps":120}'), { mode: 'auto', maxFps: 60 }, 'the old 120 choice is gone');
});

test('controller: a heavy scene drops straight to the step that fits, then holds (no oscillation)', () => {
  const c = new ScaleController(memStore());
  c.fullPx = 2560 * 1440;
  // 23 ms at full scale on a 60 Hz display: needs (0.8 * 16.7 / 23) = 0.58 of the pixels -> 0.75 (0.56)
  const r = drive(c, scene('heavy'), 900, pixels(23));
  const last = r.scales.slice(-600);
  assert.equal(last[0], 0.75);
  assert.ok(last.every((s) => s === 0.75), `stays: ${[...new Set(last)]}`);
  // its predicted cost at the next step up (0.85) is 17.3 ms: over the raise line, so no raise
  assert.ok(pixels(23)(0.85) > RULES.raise * T);
  const changes = r.scales.filter((s, i) => i && s !== r.scales[i - 1]).length;
  assert.equal(changes, 1, 'one change');
});

test('controller: headroom raises one step at a time, slowly', () => {
  const c = new ScaleController(memStore());
  c.fullPx = 1920 * 1080;
  drive(c, scene('a'), 400, pixels(50)); // drops to the bottom
  assert.equal(c.scale, STEPS[STEPS.length - 1]);
  // then the scene gets cheap (a quiet passage): back up to 100%, one step per hold
  const r = drive(c, scene('a'), 2000, pixels(5), { t0: 10000 });
  assert.equal(c.scale, 1);
  const ups: number[] = [];
  r.scales.forEach((s, i) => { if (i && s > r.scales[i - 1]) ups.push(i); });
  assert.equal(ups.length, STEPS.length - 1, 'one step per raise');
  for (let i = 1; i < ups.length; i++) assert.ok((ups[i] - ups[i - 1]) * T >= RULES.holdGpu - T, 'a hold between raises');
});

test('controller: a raise that fails right away doubles that step\'s hold', () => {
  const c = new ScaleController(memStore());
  c.fullPx = 1000 * 1000;
  // per MP cost so that 0.75 fits and 0.85 is just over `over` (a raise predicted from noisy low samples fails)
  let now = 0;
  const v = scene('edge');
  const step = (ms: number, n: number) => {
    for (let i = 0; i < n; i++) {
      const s = c.frameScale(v, now);
      now += T;
      c.frame(T, T, now);
      if (i % 6 === 0) c.gpu(ms * s * s, s, now);
    }
  };
  step(30, 120); // down
  const low = c.level;
  step(8, 400); // headroom: raises
  assert.ok(c.level < low);
  const raisedTo = c.level;
  step(30, 60); // too much right after the raise: back down, the raise failed
  assert.ok(c.level > raisedTo);
  // now headroom again: the step it failed into waits twice as long
  const t0 = now;
  while (c.level > raisedTo && now - t0 < 60000) step(8, 6);
  assert.ok(now - t0 >= 2 * RULES.holdGpu - 2 * T, `waited ${Math.round(now - t0)} ms`);
});

test('controller: without timestamps it drops on missed frames and raises only after a long clean hold', () => {
  const c = new ScaleController(memStore());
  const r = drive(c, scene('x'), 300, pixels(24), { gpu: false });
  assert.ok(c.scale < 1, 'dropped');
  const firstDrop = r.scales.findIndex((s) => s < 1);
  assert.ok(firstDrop >= 20, 'needs a window of frames first');
  // from here every frame holds 60 Hz: one step up once the rAF hold has passed since the last change
  let now = r.end, lv = c.level, changed = now;
  const lastChange = r.scales.length - 1 - [...r.scales].reverse().findIndex((s, i, a) => i + 1 < a.length && s !== a[i + 1]);
  changed = r.end - (r.scales.length - lastChange) * T * 2; // upper bound on its time (frames were 1-2 intervals)
  let raisedAt = -1;
  for (let i = 0; i < 60 * 20 && raisedAt < 0; i++) {
    c.frameScale(scene('x'), now); now += T; c.frame(T, T, now);
    if (c.level < lv) raisedAt = now;
  }
  assert.ok(raisedAt > 0, 'raised');
  assert.ok(raisedAt - changed >= RULES.holdRaf - 3 * T, `after the hold: ${Math.round(raisedAt - changed)} ms`);
  assert.equal(c.level, lv - 1, 'one step');
  lv = c.level;
});

test('controller: CPU-bound frames (GPU idle) are left alone', () => {
  const c = new ScaleController(memStore());
  let now = 0;
  for (let i = 0; i < 600; i++) {
    c.frameScale(scene('cpu'), now);
    const dt = i % 3 ? T : 2 * T; // a third of the frames missed...
    now += dt; c.frame(dt, T, now);
    if (i % 6 === 0) c.gpu(3, c.scale, now); // ...while the GPU needs 3 ms
  }
  assert.equal(c.scale, 1);
});

test('controller: transitions start at a scale the predicted B + mix cost fits (A is held), the incoming scene keeps it', () => {
  const store = memStore();
  // a: 6 ms at full scale, fine alone; b (known from before): 15 ms at full scale
  store.m = { v: 1, scenes: { b: { s: 1, c: 15 / 3.6864 } }, extra: 0 };
  const c2 = new ScaleController(store);
  c2.fullPx = 2560 * 1440;
  const a = drive(c2, scene('a'), 300, pixels(6));
  assert.equal(c2.scale, 1);
  // 15 * 1.1 = 16.5 ms at full scale > 0.85 * 16.7: the transition starts lower
  const predicted = c2.peek(trans('a', 'b'));
  assert.ok(predicted < 1 && pixels(16.5)(predicted) <= RULES.trans * T, `peek ${predicted}`);
  const tr = drive(c2, trans('a', 'b'), 120, (s) => pixels(16.5)(s), { t0: a.end });
  assert.ok(tr.scales.every((s) => s === predicted), 'the whole transition at one scale');
  // then b alone: same scale on its first frame (no realloc)
  const b = drive(c2, scene('b'), 1, pixels(15), { t0: tr.end });
  assert.equal(b.scales[0], predicted);
});

test('controller: an expensive outgoing scene does not lower a transition into a cheap one (A is a held frame)', () => {
  const store = memStore();
  store.m = { v: 1, scenes: { b: { s: 1, c: 6 / 3.6864 } }, extra: 0 };
  const c = new ScaleController(store);
  c.fullPx = 2560 * 1440;
  const a = drive(c, scene('a'), 300, pixels(12));
  assert.equal(c.scale, 1, 'a alone fits (12 ms)');
  // before the hold: (12 + 6) * 1.1 = 19.8 ms would have started lower; now 6 * 1.1 fits
  assert.equal(c.peek(trans('a', 'b')), 1);
  void a;
});

test('controller: a transition that had to drop makes the next ones start a step lower; clean ones forget it', () => {
  const store = memStore();
  const c = new ScaleController(store);
  c.fullPx = 1920 * 1080;
  let r = drive(c, scene('a'), 200, pixels(4), { gpu: false });
  // nothing known about the costs (no timestamps): the transition starts at a's scale and misses frames
  r = drive(c, trans('a', 'b'), 60, pixels(40), { t0: r.end, gpu: false });
  assert.ok(r.scales.at(-1)! < 1, 'dropped during the transition');
  assert.equal(store.m!.extra, 1);
  r = drive(c, scene('b'), 200, pixels(4), { t0: r.end, gpu: false });
  const before = c.level;
  assert.equal(c.peek(trans('b', 'c')), STEPS[Math.min(STEPS.length - 1, before + 1)], 'one extra step');
  // clean transitions take the extra step off again
  for (let k = 0; k < RULES.cleanToForget; k++) {
    r = drive(c, trans(`s${k}`, `s${k + 1}`), 30, pixels(1), { t0: r.end, gpu: false });
    r = drive(c, scene(`s${k + 1}`), 30, pixels(1), { t0: r.end, gpu: false });
  }
  assert.equal(store.m!.extra, 0);
});

test('controller: remembers each scene\'s scale; a cut to it starts there; fixed modes never change', () => {
  const store = memStore();
  const c = new ScaleController(store);
  c.fullPx = 2560 * 1440;
  let r = drive(c, scene('heavy'), 400, pixels(23));
  r = drive(c, scene('light'), 400, pixels(3), { t0: r.end }); // a cut
  assert.ok(store.m!.scenes.heavy.s < 1 && store.m!.scenes.heavy.c! > 0);
  // a new page (same device): a cut into heavy starts at its remembered scale, from its first frame
  const c2 = new ScaleController(store);
  c2.fullPx = 2560 * 1440;
  drive(c2, scene('light'), 10, pixels(3));
  const h = drive(c2, scene('heavy'), 1, pixels(23), { t0: 1000 });
  assert.equal(h.scales[0], 0.75);
  const f = new ScaleController(store);
  f.mode = '50';
  const x = drive(f, scene('heavy'), 300, pixels(100));
  assert.ok(x.scales.every((s) => s === 0.5));
  assert.equal(f.capPx, AUTO_CAP_PX, 'fixed modes: inside the max resolution too (1440p by default)');
  f.maxPx = 3840 * 2160;
  assert.equal(f.capPx, 3840 * 2160);
});

test('fps cap: 60 by default; even pacing (every n-th refresh), no drift under rAF jitter; uncapped draws all', () => {
  /** Draw `count` refreshes at `hz` (jittered ±0.4 ms); the intervals between drawn frames. */
  const run = (cap: FpsCap, hz: number, count: number, t0 = 0) => {
    const iv = 1000 / hz, at: number[] = [];
    for (let i = 0; i < count; i++) { const now = t0 + i * iv + (i % 3 ? 0.4 : -0.4); if (cap.draw(now, iv)) at.push(now); }
    return { drawn: at.length, gaps: new Set(at.slice(1).map((x, i) => Math.round((x - at[i]) / iv))) };
  };
  const cap = new FpsCap();
  assert.equal(cap.fps, 60);
  let r = run(cap, 60, 600);
  assert.equal(r.drawn, 600, '60 Hz at 60: every frame');
  r = run(cap, 59.94, 600, 20000);
  assert.equal(r.drawn, 600, 'a 59.94 Hz screen is not halved');
  r = run(cap, 120, 1200, 40000);
  assert.ok(Math.abs(r.drawn - 600) <= 1, `120 Hz -> 60: ${r.drawn}`);
  assert.deepEqual([...r.gaps], [2], 'every 2nd refresh, no 1/3 mix');
  r = run(cap, 144, 1440, 60000);
  assert.deepEqual([...r.gaps], [2], '144 Hz -> 72 fps, evenly (not 60 as 2,3,2,2,3)');
  assert.deepEqual([cap.every(144), cap.every(165), cap.every(240), cap.every(90), cap.every(75)], [2, 3, 4, 2, 1]);
  assert.equal(cap.budget(1000 / 120), 1000 / 60);
  assert.equal(cap.budget(1000 / 60), 1000 / 60);
  cap.fps = 30;
  r = run(cap, 60, 600, 80000);
  assert.ok(Math.abs(r.drawn - 300) <= 1, `30 on 60 Hz: ${r.drawn}`);
  assert.deepEqual([...r.gaps], [2]);
  cap.fps = 0;
  r = run(cap, 240, 960, 90000);
  assert.equal(r.drawn, 960, 'uncapped');
  // a late frame (a refresh missed) shifts the phase, then the cadence holds
  const c2 = new FpsCap(), iv = 1000 / 120, drawnAt: number[] = [];
  for (let i = 0; i < 40; i++) { if (i === 11) continue; const now = i * iv; if (c2.draw(now, iv)) drawnAt.push(i); }
  const gaps = drawnAt.slice(1).map((x, i) => x - drawnAt[i]);
  assert.ok(gaps.slice(-10).every((g) => g === 2), `${gaps}`);
});
