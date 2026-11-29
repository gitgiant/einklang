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
  assert.deepEqual(parseSettings(null), { mode: 'auto', maxFps: 0 });
  assert.deepEqual(parseSettings('{"mode":"75","maxFps":30}'), { mode: '75', maxFps: 30 });
  assert.deepEqual(parseSettings('{"mode":"13","maxFps":7}'), { mode: 'auto', maxFps: 0 });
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

test('controller: transitions start at a scale the predicted A + B cost fits, the incoming scene keeps it', () => {
  const store = memStore();
  const c = new ScaleController(store);
  c.fullPx = 2560 * 1440;
  // a: 6 ms at full scale, fine alone; b (known from before): 9 ms at full scale
  store.m = { v: 1, scenes: { b: { s: 1, c: 9 / 3.6864 } }, extra: 0 };
  const c2 = new ScaleController(store);
  c2.fullPx = 2560 * 1440;
  const a = drive(c2, scene('a'), 300, pixels(6));
  assert.equal(c2.scale, 1);
  // (6 + 9) * 1.1 = 16.5 ms at full scale > 0.85 * 16.7: the transition starts lower
  const predicted = c2.peek(trans('a', 'b'));
  assert.ok(predicted < 1 && pixels(16.5)(predicted) <= RULES.trans * T, `peek ${predicted}`);
  const tr = drive(c2, trans('a', 'b'), 120, (s) => pixels(16.5)(s), { t0: a.end });
  assert.ok(tr.scales.every((s) => s === predicted), 'the whole transition at one scale');
  // then b alone: same scale on its first frame (no realloc), raised later
  const b = drive(c2, scene('b'), 1, pixels(9), { t0: tr.end });
  assert.equal(b.scales[0], predicted);
  const later = drive(c2, scene('b'), 600, pixels(9), { t0: b.end });
  assert.equal(later.scales.at(-1), 1, 'b alone fits at 100% (9 ms)');
  void c;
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
  assert.equal(f.capPx, Infinity, 'fixed modes: every canvas pixel');
});

test('fps cap: every other vsync at 30 on 60 Hz, no drift; off draws all', () => {
  const cap = new FpsCap();
  let drawn = 0;
  for (let i = 0; i < 600; i++) if (cap.draw(i * T + (i % 2 ? 0.3 : -0.3))) drawn++;
  assert.equal(drawn, 600);
  cap.fps = 30; drawn = 0;
  for (let i = 0; i < 600; i++) if (cap.draw(10000 + i * T + (i % 3 ? 0.4 : -0.4))) drawn++;
  assert.ok(Math.abs(drawn - 300) <= 1, `drew ${drawn}`);
  cap.fps = 60; drawn = 0;
  for (let i = 0; i < 1200; i++) if (cap.draw(30000 + i * (1000 / 120))) drawn++;
  assert.ok(Math.abs(drawn - 600) <= 1, `120 Hz display capped at 60: ${drawn}`);
  assert.equal(cap.budget(1000 / 120), 1000 / 60);
});
