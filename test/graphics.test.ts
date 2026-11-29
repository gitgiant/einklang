import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DENSITY, DEFAULT_PREFS, GRID_PX, MAX_RES_PX, OPTIONS, POST_Q, PRESETS, PRESET_IDS, change, choosePreset, matchPreset, mediaSize, parsePrefs, serializePrefs,
  type Graphics,
} from '../src/web/graphics.ts';
import { AUTO_CAP_PX } from '../src/web/renderscale.ts';
import { GRID_PX as API_GRID_PX, HOST_QUALITY, gridSize } from '../lab/api/index.ts';

test('graphics presets: each maps to its settings; auto is the behaviour from before the tab', () => {
  assert.equal(DEFAULT_PREFS.preset, 'auto');
  assert.deepEqual(PRESETS.auto, { scale: 'auto', maxRes: '1440', maxFps: 60, post: 'full', grid: 'medium', density: 'high', trans: 'held', media: 'source', warm: true });
  assert.equal(MAX_RES_PX[PRESETS.auto.maxRes], AUTO_CAP_PX, 'auto keeps the 1440p cap');
  assert.equal(GRID_PX[PRESETS.auto.grid], API_GRID_PX, 'auto keeps gridSize at 1080p');
  assert.equal(DENSITY[PRESETS.auto.density], 1);
  assert.equal(POST_Q[PRESETS.auto.post], HOST_QUALITY.post, 'auto = the lab defaults');
  assert.deepEqual(PRESETS.low, { scale: '50', maxRes: '1080', maxFps: 30, post: 'off', grid: 'low', density: 'low', trans: 'cut', media: '720', warm: true });
  assert.deepEqual(PRESETS.medium, { scale: '75', maxRes: '1080', maxFps: 60, post: 'half', grid: 'medium', density: 'medium', trans: 'held', media: '1080', warm: true });
  assert.deepEqual(PRESETS.high, { scale: '100', maxRes: '1440', maxFps: 60, post: 'full', grid: 'medium', density: 'high', trans: 'held', media: 'source', warm: true });
  assert.deepEqual(PRESETS.ultra, { scale: '100', maxRes: '2160', maxFps: 0, post: 'full', grid: 'high', density: 'high', trans: 'live', media: 'source', warm: true });
  // every preset value is a choice the tab offers, and the presets are distinct
  for (const p of PRESET_IDS) {
    for (const o of OPTIONS) assert.ok(o.choices.some((c) => c.v === PRESETS[p][o.key]), `${p}.${o.key}`);
    assert.equal(matchPreset(PRESETS[p]), p);
  }
  assert.equal(OPTIONS.length, Object.keys(PRESETS.auto).length, 'one tab option per setting');
});

test('graphics: a manual change is custom, unless it lands on a preset; a preset resets every option', () => {
  let p = choosePreset(DEFAULT_PREFS, 'medium');
  assert.equal(p.preset, 'medium');
  p = change(p, { maxFps: 30 });
  assert.equal(p.preset, 'custom');
  assert.equal(p.g.maxFps, 30);
  assert.equal(p.g.scale, '75', 'the other options stay');
  assert.equal(change(p, { maxFps: 60 }).preset, 'medium', 'back to exactly medium');
  p = choosePreset({ ...p, hud: 'full' }, 'ultra');
  assert.deepEqual(p.g, PRESETS.ultra);
  assert.equal(p.hud, 'full', 'the HUD is not part of presets');
  const g: Graphics = { ...PRESETS.auto, scale: '75' };
  assert.equal(matchPreset(g), 'custom');
  assert.equal(matchPreset({ ...PRESETS.auto, scale: '100' }), 'high', 'auto with a fixed 100% is exactly high');
});

test('graphics: saved per device and read back; bad saves fall back; the older render save migrates', () => {
  const mem = new Map<string, string>();
  const save = (p: typeof DEFAULT_PREFS) => mem.set('graphics', serializePrefs(p));
  save(change(choosePreset(DEFAULT_PREFS, 'low'), { post: 'full', trans: 'live' }));
  let p = parsePrefs(mem.get('graphics')!);
  assert.equal(p.preset, 'custom');
  assert.deepEqual(p.g, { ...PRESETS.low, post: 'full', trans: 'live' });
  save({ ...choosePreset(DEFAULT_PREFS, 'high'), hud: 'fps' });
  p = parsePrefs(mem.get('graphics')!);
  assert.deepEqual(p, { preset: 'high', g: PRESETS.high, hud: 'fps' });
  // a preset loads as defined now, whatever options were saved with it
  p = parsePrefs(JSON.stringify({ v: 1, preset: 'medium', g: { ...PRESETS.medium, maxFps: 0 }, hud: 'off' }));
  assert.deepEqual(p.g, PRESETS.medium);
  // invalid values in a custom save are dropped one by one
  p = parsePrefs(JSON.stringify({ v: 1, preset: 'custom', g: { scale: '33', maxFps: 30, post: 'bright', warm: false }, hud: 'loud' }));
  assert.deepEqual(p.g, { ...PRESETS.auto, maxFps: 30, warm: false });
  assert.equal(p.preset, 'custom'); assert.equal(p.hud, 'off');
  assert.equal(parsePrefs(JSON.stringify({ v: 1, preset: 'custom', g: { ...PRESETS.ultra } })).preset, 'ultra', 'a custom mix equal to a preset reads as that preset');
  for (const bad of [null, '', '{', '[]', '{"v":9,"preset":"low"}']) assert.deepEqual(parsePrefs(bad), DEFAULT_PREFS, String(bad));
  // the display tab's save from before: auto + 60 = the Auto preset; a fixed scale had no area cap (4K now)
  assert.equal(parsePrefs(null, '{"mode":"auto","maxFps":60,"v":2}').preset, 'auto');
  p = parsePrefs(null, '{"mode":"75","maxFps":30}');
  assert.equal(p.preset, 'custom');
  assert.deepEqual(p.g, { ...PRESETS.auto, scale: '75', maxFps: 30, maxRes: '2160' });
  assert.equal(parsePrefs(serializePrefs(p), '{"mode":"50"}').g.scale, '75', 'the new save wins over the old one');
});

test('graphics: video inputs fit the media cap in either orientation; source keeps the size', () => {
  assert.deepEqual(mediaSize(3840, 2160, '720'), [1280, 720]);
  assert.deepEqual(mediaSize(2160, 3840, '1080'), [1080, 1920], 'portrait');
  assert.deepEqual(mediaSize(1280, 720, '1080'), [1280, 720], 'never up');
  assert.deepEqual(mediaSize(3840, 2160, 'source'), [3840, 2160]);
  assert.deepEqual(mediaSize(0, 0, '720'), [0, 0], 'not decoded yet');
});

test('host quality: gridSize follows the sim-grid setting; the default is the 1080p area', () => {
  assert.equal(HOST_QUALITY.gridPx, API_GRID_PX);
  assert.deepEqual(gridSize(3840, 2160), [1920, 1080]);
  const was = HOST_QUALITY.gridPx;
  try {
    HOST_QUALITY.gridPx = GRID_PX.low;
    assert.deepEqual(gridSize(3840, 2160), [1280, 720]);
    assert.deepEqual(gridSize(3840, 2160, API_GRID_PX), [1920, 1080], 'an explicit area wins');
    HOST_QUALITY.gridPx = GRID_PX.high;
    assert.deepEqual(gridSize(3840, 2160), [2560, 1440]);
    assert.deepEqual(gridSize(1920, 1080), [1920, 1080], 'never larger than the output');
  } finally { HOST_QUALITY.gridPx = was; }
});
