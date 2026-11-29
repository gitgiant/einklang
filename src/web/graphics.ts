// A device's graphics settings (☰ → graphics, both pages): a preset or a custom mix of the options
// below, kept in localStorage `graphics`. Every option changes only what this host draws, never state
// another host must agree on (scene state comes from ticks; the hash covers it): what would is left
// out and named in the tab (SAME_EVERYWHERE). No DOM here, so node tests the mapping and the parsing.
import { AUTO_CAP_PX, MAX_FPS, SCALE_MODES, parseSettings, type MaxFps, type ScaleMode } from './renderscale.ts';

export type MaxRes = '1080' | '1440' | '2160';
export type PostQ = 'off' | 'half' | 'full';
export type Level = 'low' | 'medium' | 'high';
/** live: both scenes draw every frame; held: the outgoing one once (its frame at the start tick); cut: only the incoming one. */
export type TransQ = 'live' | 'held' | 'cut';
export type MediaQ = '720' | '1080' | 'source';
export type Hud = 'off' | 'fps' | 'full';

export interface Graphics {
  scale: ScaleMode;
  maxRes: MaxRes;
  maxFps: MaxFps;
  post: PostQ;
  grid: Level;
  density: Level;
  trans: TransQ;
  media: MediaQ;
  warm: boolean;
}
export type Preset = 'low' | 'medium' | 'high' | 'ultra' | 'auto';
export const PRESET_IDS: readonly Preset[] = ['low', 'medium', 'high', 'ultra', 'auto'];

/** Auto is what a device did before this tab: adaptive scale inside 1440p, 60 fps, full post, held outgoing scene. */
export const PRESETS: Record<Preset, Graphics> = {
  low: { scale: '50', maxRes: '1080', maxFps: 30, post: 'off', grid: 'low', density: 'low', trans: 'cut', media: '720', warm: true },
  medium: { scale: '75', maxRes: '1080', maxFps: 60, post: 'half', grid: 'medium', density: 'medium', trans: 'held', media: '1080', warm: true },
  high: { scale: '100', maxRes: '1440', maxFps: 60, post: 'full', grid: 'medium', density: 'high', trans: 'held', media: 'source', warm: true },
  ultra: { scale: '100', maxRes: '2160', maxFps: 0, post: 'full', grid: 'high', density: 'high', trans: 'live', media: 'source', warm: true },
  auto: { scale: 'auto', maxRes: '1440', maxFps: 60, post: 'full', grid: 'medium', density: 'high', trans: 'held', media: 'source', warm: true },
};

/** What the page keeps: the preset (or custom), the options it stands for, and the perf HUD (not part of presets). */
export interface GraphicsPrefs { preset: Preset | 'custom'; g: Graphics; hud: Hud }
export const DEFAULT_PREFS: GraphicsPrefs = { preset: 'auto', g: PRESETS.auto, hud: 'off' };

// ---- what each option means to the renderer ----
export const MAX_RES_PX: Record<MaxRes, number> = { 1080: 1920 * 1080, 1440: AUTO_CAP_PX, 2160: 3840 * 2160 };
export const GRID_PX: Record<Level, number> = { low: 1280 * 720, medium: 1920 * 1080, high: 2560 * 1440 };
export const DENSITY: Record<Level, number> = { low: 0.35, medium: 0.6, high: 1 };
export const POST_Q: Record<PostQ, 0 | 1 | 2> = { off: 0, half: 1, full: 2 };
/** The longest / shortest side a video input decodes to at most (source: no cap besides the canvas). */
export const MEDIA_BOX: Record<MediaQ, [number, number] | null> = { 720: [1280, 720], 1080: [1920, 1080], source: null };

/** One option of the tab: its choices (value + label) and what it costs, said under it. */
export interface OptionDef<K extends keyof Graphics = keyof Graphics> {
  key: K;
  /** The select's id (kept from the display tab for render scale / max fps). */
  id: string;
  title: string;
  choices: readonly { v: Graphics[K]; name: string }[];
  cost: string;
}
const opt = <K extends keyof Graphics>(o: OptionDef<K>): OptionDef<K> => o;
export const OPTIONS: readonly OptionDef[] = [
  opt({ key: 'scale', id: 'renderScale', title: 'render scale', choices: SCALE_MODES.map((m) => ({ v: m.id, name: m.id === 'auto' ? 'auto (lower when frames drop)' : m.name })),
    cost: 'GPU time follows the pixels: 75% draws 56% of them, 50% a quarter. Auto steps between 100% and 50% from measured GPU ms; each scene\'s last good step is remembered here.' }),
  opt({ key: 'maxRes', id: 'maxRes', title: 'max resolution', choices: [{ v: '1080', name: '1080p' }, { v: '1440', name: '1440p' }, { v: '2160', name: '4K' }],
    cost: 'the area every pass renders in before the browser upscales to the screen: 1440p is 1.8x the pixels of 1080p, 4K 2.25x 1440p\'s. Render scale applies inside it.' }),
  opt({ key: 'maxFps', id: 'maxFps', title: 'max fps', choices: MAX_FPS.map((f) => ({ v: f, name: f ? String(f) : 'uncapped' })),
    cost: 'GPU work per second; draws every n-th display refresh so frames stay evenly spaced (144 Hz at 60: 72 fps). 30 halves it; uncapped on a 144 Hz screen is 2.4x 60\'s.' }),
  opt({ key: 'post', id: 'postQ', title: 'glow (bloom)', choices: [{ v: 'off', name: 'off' }, { v: 'half', name: 'half' }, { v: 'full', name: 'full' }],
    cost: 'the post chain\'s bright-pass + 2 blur passes, at 1/4 size (full) or 1/8 (half: a quarter of the pixels, a softer glow); off skips them (scenes look flatter). Trails, tonemap and the pads\' FX always run.' }),
  opt({ key: 'grid', id: 'gridQ', title: 'sim grid', choices: [{ v: 'low', name: 'low (720p)' }, { v: 'medium', name: 'medium (1080p)' }, { v: 'high', name: 'high (1440p)' }],
    cost: 'the area of the frame-sized textures some pieces size with gridSize (splat accumulators, density fields, raymarch targets, fireworks trails): their cost follows it. Sims with a fixed grid (fluid, physarum, life…) are part of the scene and the same everywhere.' }),
  opt({ key: 'density', id: 'densityQ', title: 'particle density', choices: [{ v: 'low', name: 'low (35%)' }, { v: 'medium', name: 'medium (60%)' }, { v: 'high', name: 'high (all)' }],
    cost: 'the share of particles / instances drawn by pieces whose count is not synced (sprite emitters; pieces that read HOST_QUALITY.density). The flow scene\'s particle count is the room\'s.' }),
  opt({ key: 'trans', id: 'transQ', title: 'transitions', choices: [{ v: 'live', name: 'live (both scenes)' }, { v: 'held', name: 'frozen outgoing scene' }, { v: 'cut', name: 'cut (this screen only)' }],
    cost: 'a transition frame costs A + B + mix (live), B + mix with A held at its first frame (frozen), or B alone (cut: this screen shows the new scene at the switch\'s tick; other screens still blend, the timing is the room\'s).' }),
  opt({ key: 'media', id: 'mediaQ', title: 'media input', choices: [{ v: '720', name: '720p' }, { v: '1080', name: '1080p' }, { v: 'source', name: 'source' }],
    cost: 'the largest a video input (file, camera, shared screen, the room\'s stream) is uploaded at each frame, scaled on the GPU; source = its own size, at most the canvas. Images keep their size.' }),
  opt({ key: 'warm', id: 'warmQ', title: 'warm-up of the next scene', choices: [{ v: true, name: 'on' }, { v: false, name: 'off' }],
    cost: 'builds the next scene a few nodes a frame, only while frames hold the budget, so its first frame does not hitch; off saves that work and its memory but switches may stutter.' }),
];

/** Options that would change what every host must agree on: not here. */
export const SAME_EVERYWHERE = 'same on every host (not in this tab): the scenes, their timing and transitions, the flow scene\'s particle count (the room\'s N), sims with a fixed grid, trails (part of a scene\'s look) and the room stream\'s send quality (input tab).';

const same = (a: Graphics, b: Graphics) => (Object.keys(a) as (keyof Graphics)[]).every((k) => a[k] === b[k]);
/** The preset `g` is exactly (auto first: it's the default), or custom. */
export function matchPreset(g: Graphics): Preset | 'custom' {
  return (['auto', ...PRESET_IDS.filter((p) => p !== 'auto')] as Preset[]).find((p) => same(PRESETS[p], g)) ?? 'custom';
}
/** A manual change of one option: custom unless the result is a preset. */
export function change(p: GraphicsPrefs, patch: Partial<Graphics>): GraphicsPrefs {
  const g = { ...p.g, ...patch };
  return { ...p, g, preset: matchPreset(g) };
}
export function choosePreset(p: GraphicsPrefs, preset: Preset): GraphicsPrefs { return { ...p, preset, g: { ...PRESETS[preset] } }; }

export const PREFS_V = 1;
const valid = (k: keyof Graphics, v: unknown) => OPTIONS.find((o) => o.key === k)!.choices.some((c) => c.v === v);
const HUDS: readonly Hud[] = ['off', 'fps', 'full'];

/**
 * localStorage `graphics` (this module's), else the display tab's older `render` save: auto + 60 fps
 * is the Auto preset, anything else custom; an old fixed scale had no area cap, so it gets 4K.
 */
export function parsePrefs(s: string | null, legacy: string | null = null): GraphicsPrefs {
  let o: { v?: number; preset?: string; g?: Record<string, unknown>; hud?: string } | null = null;
  try { o = JSON.parse(s ?? 'null'); } catch { o = null; }
  if (!o || typeof o !== 'object' || o.v !== PREFS_V) {
    if (!legacy) return { ...DEFAULT_PREFS, g: { ...PRESETS.auto } };
    const r = parseSettings(legacy), g: Graphics = { ...PRESETS.auto, scale: r.mode, maxFps: r.maxFps, maxRes: r.mode === 'auto' ? '1440' : '2160' };
    return { preset: matchPreset(g), g, hud: 'off' };
  }
  const hud = HUDS.includes(o.hud as Hud) ? (o.hud as Hud) : 'off';
  // a preset loads as it is now defined (a later version may retune it); custom keeps each valid option
  if (PRESET_IDS.includes(o.preset as Preset)) return { preset: o.preset as Preset, g: { ...PRESETS[o.preset as Preset] }, hud };
  const g = { ...PRESETS.auto };
  for (const k of Object.keys(g) as (keyof Graphics)[]) if (o.g && valid(k, o.g[k])) (g as Record<string, unknown>)[k] = o.g[k];
  return { preset: matchPreset(g), g, hud };
}
export function serializePrefs(p: GraphicsPrefs): string { return JSON.stringify({ v: PREFS_V, preset: p.preset, g: p.g, hud: p.hud }); }

/** `w`x`h` fitted (aspect kept, never up) into `box` turned to match its orientation. */
export function mediaSize(w: number, h: number, q: MediaQ): [number, number] {
  const box = MEDIA_BOX[q];
  if (!box || !(w > 0 && h > 0)) return [w, h];
  const [L, S] = box, k = Math.min(1, L / Math.max(w, h), S / Math.min(w, h));
  return k < 1 ? [Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k))] : [w, h];
}
