// Scene gallery: every scene driven by the synthetic demo track, or by an input (mic, external tab / system
// audio, a playlist of files; analyzed in the page), no server needed. The ☰ button (key `o`) opens the menu
// (menusheet.ts, shared with the app): scenes, rotation and transitions, input, the scene's variants, display. Double-tap or
// double-click the picture to hide / show the UI. A single tap or click on its right / left third (also
// with the UI hidden), or the right / left arrow key, goes to the next / previous scene.
// URL params:
//   scene=radial|tunnel|scope|flow|<lab scene id>   which scene (default radial)
//   grid=1                           all four at once
//   start=<s>                        demo-track time to start at (default 0)
//   stop=<s>                         stop rendering at this demo time (for screenshots); sets window.__done
//   hud=0                            hide the controls; hud=1 also shows the info text (key `i`)
//   rot=weighted|order|liked|stay    which scene comes next: random weighted by votes (the default), list
//                                    order (the default with stop= or at=), liked ones only, or none
//   trans=random|<effect>|all|off    the effect of each switch: random (the default), one effect, or all
//                                    in order (key `t`); off (or none) = rot=stay unless rot= says
//                                    otherwise. With stop= or at= the default is off, and a stop= cycle
//                                    counts from the first scene at time 0
//   hold=<bars>                      bars each scene of the cycle shows alone between transitions
//                                    (rounded up so switches stay on bars). Default by len=: up to 2
//                                    beats a switch every 4 bars, 4: every 3, 8: every 4, 16: every 6
//   at=<s>                           with trans: one transition from `scene` to the next at demo
//                                    time s instead of the cycle (for stills: add stop=<s>)
//   len=<beats>                      transition length (default: the menu's speed choice,
//                                    remembered per device, else 8; stills ignore the remembered one)
//   interp=0                         whole ticks only (no display-rate interpolation)
//   t=<token>                        room token, for voting through the server (remembered like the app's)
// Voting: 👍/👎 for the scene shown (keys + / -) and the last transition, posted to the server's /vote. A
// static build without the server shows the panel disabled.
import { initGpu } from './gpu/gpu.ts';
import { Engine } from './engine.ts';
import { FrameStats } from './framestats.ts';
import { HostRender, shownOf } from './hostrender.ts';
import { PerfView } from './perfpanel.ts';
import { restartControl } from './restart.ts';
import { FPS, TICKS_PER_BEAT } from '../core/constants.ts';
import { ranTransition, type SceneSched } from '../core/protocol.ts';
import './transitions.ts'; // installs the transition registry (lab/transitions/)
import { transIds, transName } from '../core/transitions.ts';
import { autoHideUi } from './idle.ts';
import { tapZone, toggleUiOnDoubleTap } from './doubletap.ts';
import { TRANS_BEATS } from '../core/protocol.ts';
import { galleryBeats, galleryHold, galleryRot, galleryTrans } from './defaults.ts';
import { TRANS_KEYS } from './transvote.ts';
import { votePanel as sharedVotes, type VotePanel } from './votepanel.ts';
import { ZERO, change, cycleSched, cycleTicks, holdAt, pickScene, step, switchAt, type Cycle, type Run, type Settings } from './cycle.ts';
import { demoInput, liveInput, trackInput, type Input } from './inputs.ts';
import { insecure, micError, openMic, openShare, type LiveSource } from './capture.ts';
import { MEDIA } from './media.ts';
import { title } from './player.ts';
import { FilePlaylist, type Deck } from './playlistui.ts';
import { inputMenu, type InputMenu } from './inputmenu.ts';
import { sceneTags, stepChoice, type SceneItem } from './pickerlist.ts';
import { menuButton, pickerSheet } from './menusheet.ts';
import { REGISTRY } from './graph/registry.ts';

declare global { interface Window { __done?: boolean; __error?: string } }

const qs = new URLSearchParams(location.search);
const $ = (id: string) => document.getElementById(id)!;
const startTick = Math.round(+(qs.get('start') ?? 0) * FPS);
const stopTick = qs.has('stop') ? Math.round(+qs.get('stop')! * FPS) : Infinity;
let hud = qs.get('hud') !== '0';
/** The bottom-left info text: off unless hud=1 (mockups) or toggled with `i`. */
let info = qs.get('hud') === '1';
const interp = qs.get('interp') !== '0';
let grid = (qs.get('grid') ?? document.body.dataset.grid) === '1'; // data-grid: default for hosted builds
let current = qs.get('scene') ?? 'radial';
/** Whether the URL asks for transitions at all (`at=` shows one only then). */
const urlTrans = galleryTrans(qs);
const hold = galleryHold(qs);
const oneShotAt = qs.has('at') ? Math.round(+qs.get('at')! * FPS) : null;

const lsGet = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
/** Transition length in beats. Its own key: the app's `tlen` would also count as a choice for the room. */
let beats = galleryBeats(qs, lsGet('gallery.tlen'));
const token = qs.get('t') ?? lsGet('token') ?? '';
if (qs.get('t')) try { localStorage.setItem('token', qs.get('t')!); } catch { /* private mode */ }
const withToken = (p: string) => (token ? `${p}?t=${encodeURIComponent(token)}` : p);

/**
 * The vote panel (votepanel.ts), votes posted to the server's /vote. `scored`: the scene and transition
 * scores, whenever they arrive or change.
 */
function votePanel(
  sceneOf: () => { id: string; name: string; evolve?: unknown } | null, stepScene: (by: -1 | 1) => void,
  stepTrans: (by: -1 | 1) => void, scored: (scenes: Record<string, number>, trans: Record<string, number>) => void,
) {
  const post = async (body: object) => {
    const r = await fetch(withToken('/vote'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json() as { score?: number; retired?: boolean; error?: string };
    if (!r.ok || j.score === undefined) throw new Error(j.error ?? String(r.status));
    return { score: j.score, retired: j.retired };
  };
  let scores: Record<string, number> = {}, transScores: Record<string, number> = {}, live: string[] = [], online = false;
  const panel: VotePanel = sharedVotes({
    scene: sceneOf,
    scores: () => ({ scenes: scores, trans: transScores, online }),
    retired: (id) => !live.includes(id),
    stepScene, stepTrans, stepKeys: ['←', '→'],
    async vote(sc, vote) {
      const evolve = sceneOf()?.evolve;
      try {
        // an evolving scene: the state on screen goes with the vote (the digest learns which mutations are liked)
        const j = await post({ scene: sc.id, vote, tags: [], ...(evolve ? { evolve } : {}) });
        scores = { ...scores, [sc.id]: j.score };
        if (j.retired) live = live.filter((x) => x !== sc.id); else if (!live.includes(sc.id)) live.push(sc.id);
        panel.said(`${vote > 0 ? '👍' : '👎'} saved ${sc.name}`);
        scored(scores, transScores);
      } catch (e) { panel.said(`vote failed: ${(e as Error).message}`); }
      panel.show();
    },
    async voteTrans(t, vote) {
      try {
        const j = await post({ transition: t.type, from: t.from, to: t.to, beats: t.beats, vote, tags: [] });
        transScores = { ...transScores, [t.type]: j.score };
        panel.trans.saved(`${vote > 0 ? '👍' : '👎'} saved ${transName(t.type)}`);
        scored(scores, transScores);
      } catch (e) { panel.trans.note(`vote failed: ${(e as Error).message}`); }
      panel.show();
    },
  });
  /** Scores from the server: on load, and again once a restarted server is back. */
  const load = () => fetch(withToken('/scores')).then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
    .then((j: { scores: Record<string, number>; live: string[]; transScores?: Record<string, number> }) => { scores = j.scores; live = j.live; transScores = j.transScores ?? {}; online = true; scored(scores, transScores); panel.show(); })
    .catch(() => { online = false; panel.show(); });
  load();
  return { el: panel.el, show: panel.show, send: panel.vote, voteTrans: panel.voteTrans, trans: panel.trans, load, online: () => online };
}

/** A tiny silent WAV: played on the first tap so iOS lets the audio element play later tracks by itself. */
const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

/**
 * The input menu (inputmenu.ts) for the sheet's input tab. `change` takes over each newly opened
 * input; `say` mirrors its status text.
 */
function inputPanel(change: (i: Input) => void, say: (text: string) => void) {
  const el = document.createElement('div'); el.id = 'input';
  const note = document.createElement('span'); note.className = 'note';
  const tell = (t: string) => { note.textContent = t; say(t); };
  let asked = 0, active: Input | null = null;
  const take = (i: Input) => { change(active = i); };
  const demo = () => take(demoInput(startTick));
  // ---- the playlist's tracks play on one audio element (a video's picture is held on its clock) ----
  const au = new Audio(); au.preload = 'auto';
  let track: { input: Input; url: string } | null = null, unlocked = false;
  const stopTrack = () => { if (!track) return; au.pause(); au.removeAttribute('src'); au.load(); URL.revokeObjectURL(track.url); track = null; };
  const play = () => au.play().then(() => removeEventListener('pointerup', play), () => { tell('tap to start the sound'); addEventListener('pointerup', play, { once: true }); });
  el.addEventListener('pointerup', () => {
    if (unlocked || track) return;
    unlocked = true; au.src = SILENT; au.play().then(() => au.pause(), () => {});
  }, { capture: true });
  const deck: Deck = {
    async play(e, prepare, lyrics) {
      const mine = ++asked, name = title(e.name);
      const p = await prepare((x) => { if (mine === asked) tell(`analyzing ${name} ${(x * 100) | 0}%`); });
      const lrc = await lyrics().catch(() => null);
      if (mine !== asked) return;
      stopTrack();
      // an audio file plays as itself; a video's sound as the WAV made from it
      const url = URL.createObjectURL(e.kind === 'video' ? new Blob([p.bytes], { type: p.type }) : e.file!);
      au.src = url; au.loop = false;
      const input: Input = trackInput(au, p, name, lrc, () => track?.input === input);
      track = { input, url };
      take(input);
      play();
      tell(name);
    },
    idle(off) {
      const had = !!track && active === track.input;
      ++asked; stopTrack();
      if (had) { demo(); if (off) menu.set('demo'); }
    },
    status: () => (track && active === track.input ? { pos: au.currentTime, dur: au.duration, playing: !au.paused } : null),
    toggle: () => { if (!track) return; if (au.paused) play(); else au.pause(); },
    seek: (s) => { if (track) au.currentTime = s; },
    clock: () => (track ? { at: au.currentTime, playing: !au.paused } : null),
  };
  au.onended = () => { if (track) files.ended(); };
  let menu: InputMenu;
  const files = new FilePlaylist({ key: 'gallery.playlist', deck, note: tell, tpb: () => TICKS_PER_BEAT, changed: (on) => menu?.filesChanged(on) });
  /** Open a live input; a later pick wins over one still opening, and a failure keeps the current one. */
  const live = async (kind: string, name: string, open: () => Promise<LiveSource>): Promise<boolean> => {
    const mine = ++asked;
    tell('');
    try {
      const src = await open();
      const input: Input = liveInput(src, name, () => { if (active === input) { demo(); menu.set('demo'); tell(`${name} ended`); } });
      if (mine !== asked) { input.stop(); return false; }
      take(input);
      return true;
    } catch (e) {
      const err = e as Error;
      if (mine === asked) tell(kind === 'mic' ? micError(err, insecure(), navigator) : err.name === 'NotAllowedError' ? '' : `${name} failed: ${err.message}${insecure()}`);
      return false;
    }
  };
  menu = inputMenu({
    page: 'gallery', kinds: ['demo', 'mic', 'external', 'file'], files, autoMic: true, note: tell,
    open: async (kind, video) => {
      if (kind === 'demo') { ++asked; demo(); tell(''); return true; }
      if (kind === 'mic') return live('mic', 'mic', openMic);
      if (kind === 'external') return live('share', 'external audio', () => openShare(video));
      return false;
    },
  });
  el.append(menu.el, note);
  return el;
}

async function main() {
  const gpu = await initGpu({ timestamps: true }); // for the debug view's GPU frame times
  const stage = $('stage');
  const cells = Array.from({ length: 4 }, () => {
    const cell = document.createElement('div'); cell.className = 'cell';
    const cv = document.createElement('canvas'), tag = document.createElement('div'); tag.className = 'tag';
    cell.append(cv, tag); stage.append(cell);
    return { cell, tag, engine: new Engine(gpu, cv) };
  });
  const ids = cells[0].engine.scenes.map((s) => s.def.id);
  let input = demoInput(startTick), tickNow = startTick;
  const stills = qs.has('stop') || qs.has('at');
  /** Vote scores weighting `random` and the rotation. A new effect weighting applies from the next switch, so a running effect never changes. */
  let latestScores: Record<string, number> = {}, scores = latestScores, scoredSwitch = NaN, sceneScores: Record<string, number> = {};
  /** Varies the weighted walk between page loads; stills repeat. */
  const seed = stills ? 0 : (Math.random() * 2 ** 31) | 0;
  const cycleOf = (s: Settings): Cycle => {
    const rot = s.rot;
    return {
      ids, trans: s.trans, beats: s.beats, hold: s.hold, scores, stay: rot === 'stay',
      pick: rot === 'weighted' || rot === 'liked' ? (prev, n) => pickScene(rot, ids, sceneScores, prev, n, seed) : undefined,
    };
  };
  const idxOf = (id: string) => Math.max(0, ids.indexOf(id));
  const first: Settings = { rot: galleryRot(qs), trans: urlTrans || 'random', beats, hold };
  /** stop= stills count the cycle from time 0; otherwise it starts on `scene`. */
  let run: Run = { s: first, anchor: qs.has('stop') && first.rot !== 'stay' ? ZERO : holdAt(startTick, idxOf(current), beats), pending: null };
  const cyc = () => cycleOf(run.s);
  const chosen = () => run.pending?.s ?? run.s;
  const applyPending = () => { if (run.pending) run = { ...run, s: run.pending.s, pending: null }; };
  const oneShot = oneShotAt !== null && urlTrans !== '';
  const schedAt = (tick: number): SceneSched | undefined => {
    if (grid) return undefined;
    if (run.pending && tick >= run.pending.from) run = { s: run.pending.s, anchor: run.pending.anchor, pending: null };
    if (oneShot) return step(cyc(), 0, current, ids[(idxOf(current) + 1) % ids.length], oneShotAt!);
    const n = switchAt(cyc(), run.anchor, tick);
    if (n !== scoredSwitch) { scores = latestScores; scoredSwitch = n; }
    return cycleSched(cyc(), run.anchor, tick);
  };
  const shownId = () => cells[0].engine.scene.def.id;
  /** The scene the cycle shows next (built ahead by the engine's warm-up); null while it stays. */
  const nextUp = (tick: number): string | null => {
    const c = cyc();
    if (grid || oneShot || c.stay) return null;
    const s = cycleSched(c, run.anchor, tick);
    return s.at > tick ? s.id : cycleSched(c, run.anchor, s.at + cycleTicks(c.beats, c.hold) + 1).id;
  };
  /** The URL keeps the scene and the settings, so a reload stays on them. */
  const settingsUrl = (u: URL) => {
    const s = chosen(), set = (k: string, v: string | null) => (v === null ? u.searchParams.delete(k) : u.searchParams.set(k, v));
    set('scene', current); set('grid', grid ? '1' : null);
    set('trans', s.trans === 'random' ? null : s.trans);
    set('rot', s.rot === 'weighted' ? null : s.rot);
    set('hold', s.hold === undefined ? null : String(s.hold));
    return u;
  };
  const saveUrl = () => { try { history.replaceState(null, '', settingsUrl(new URL(location.href))); } catch { /* sandboxed frames may refuse */ } };
  const showNext = () => { const t = chosen().trans; votes.trans.next(t === 'random' ? 'random' : t === 'all' ? 'all, in order' : transName(t)); };
  const set = (patch: Partial<Settings>) => {
    if (patch.beats !== undefined) {
      try { localStorage.setItem('gallery.tlen', String(patch.beats)); } catch { /* private mode */ }
      try { const u = new URL(location.href); if (u.searchParams.has('len')) { u.searchParams.set('len', String(patch.beats)); history.replaceState(null, '', u); } } catch { /* sandboxed */ }
    }
    const leaveGrid = grid && patch.rot !== undefined && patch.rot !== 'stay';
    if (oneShot) run = { ...run, s: { ...run.s, ...patch } };
    else run = change(cycleOf, run, patch, tickNow);
    if (leaveGrid) { grid = false; layout(); }
    saveUrl(); showNext();
  };
  /** A scene whose section or evolve step the menu holds. */
  let held: string | null = null;
  const release = () => { if (held !== null) cells[0].engine.scenes.find((s) => s.def.id === held)?.force(null); held = null; };
  /** Hold the shown scene on variant `to` (a force index), blending from `from`. */
  const holdVariant = (from: number, to: number) => {
    release();
    const sc = cells[0].engine.scene;
    sc.force([{ at: -1e9, idx: from }, { at: tickNow, idx: to }]);
    held = sc.def.id;
  };
  const votes = votePanel(
    () => (grid || !hud ? null : { id: cells[0].engine.scene.def.id, name: cells[0].engine.scene.def.name, evolve: cells[0].engine.scene.evolve() ?? undefined }),
    (by) => stepScene(by),
    (by) => set({ trans: stepChoice(['random', ...transIds()], chosen().trans, by) }),
    (sc, tr) => { if (!stills) { sceneScores = sc; latestScores = tr; } sheet.refresh(); }, // stills repeat, votes or not
  );
  /** The tick space starts over (new input, looped file): sims replay, the cycle carries on from the scene showing. */
  const restart = (tick: number) => {
    const n = switchAt(cyc(), run.anchor, tickNow) + 1;
    applyPending();
    run = { ...run, anchor: holdAt(tick, idxOf(shownId()), run.s.beats, n) };
    tickNow = tick;
    release();
    for (const c of cells) c.engine.invalidate(-Infinity);
  };
  // ---- controls: the menu button and its status line top left, the vote panel bottom right ----
  const { el: tools, status } = menuButton(() => sheet.open());
  const inputEl = inputPanel((next) => {
    input.stop(); input = next;
    restart(Math.floor(input.tick(performance.now())));
  }, (t) => { status.textContent = t; });
  autoHideUi(() => [tools, votes.el]);
  /** The next / previous scene in list order, with the current transition. Not in the grid. */
  const stepScene = (by: -1 | 1) => { if (!grid) go(stepChoice(ids, shownId(), by)); };
  toggleUiOnDoubleTap((el) => el === stage || el.matches('#stage .cell, #stage canvas'), (x) => {
    const zone = tapZone(x, innerWidth);
    if (zone) stepScene(zone);
  });
  // ---- the debug view: frame-time histogram (key `d`, the menu's display tab, debug=1) ----
  let debug = false;
  const perf = new PerfView({
    gpu, transName, close: () => setDebug(false),
    sceneName: (id) => (id === 'grid' ? 'grid of four' : cells[0].engine.scenes.find((s) => s.def.id === id)?.def.name ?? id),
  });
  // render size (per device, never hashed); the grid of four shares one scale
  const hr = new HostRender(gpu, cells.map((c) => c.engine), { perf, grid: () => grid, warm: qs.get('warm') !== '0' });
  const debugEl = document.createElement('div'); debugEl.id = 'perf'; debugEl.className = 'hide';
  debugEl.append(perf.el); document.body.append(debugEl);
  const setDebug = (on: boolean) => { debug = on; debugEl.classList.toggle('hide', !on); perf.show(on); };
  /** The menu and the scene voted on follow what's showing (the cycle moves it). */
  let marked = '';
  const mark = () => {
    marked = shownId();
    votes.show();
    sheet.refresh();
  };

  const layout = () => {
    stage.classList.toggle('grid', grid);
    cells.forEach((c, i) => {
      c.cell.classList.toggle('hide', !grid && i > 0);
      c.engine.setScene(grid ? i : current);
      c.engine.transition = null;
      c.tag.textContent = grid ? c.engine.scene.def.name : '';
    });
    $('hud').classList.toggle('hide', !info);
    tools.classList.toggle('hide', !hud || qs.has('stop'));
    mark();
  };
  const go = (id: string) => {
    if (id === 'grid') grid = !grid;
    else if (grid || id !== shownId()) {
      // switch to the picked scene with a transition and carry on from it
      const n = switchAt(cyc(), run.anchor, tickNow), from = idxOf(shownId());
      applyPending();
      run = { ...run, anchor: grid ? holdAt(tickNow, idxOf(id), run.s.beats, n) : { at: tickNow, n: n + 1, idx: idxOf(id), prev: from } };
      grid = false; current = id;
    }
    saveUrl();
    layout();
  };
  const tags = new Map(cells[0].engine.scenes.map((s) => [s.def.id, sceneTags(s.graph, (p) => REGISTRY.get(p)?.manifest.tags ?? [])]));
  const sheet = pickerSheet({
    scenes: (): SceneItem[] => cells[0].engine.scenes.map(({ graph: g }) => ({
      id: g.id, name: g.name, vendor: g.author.vendor, tags: tags.get(g.id) ?? [], created: g.created ?? '', score: sceneScores[g.id] ?? 0,
    })),
    online: () => votes.online(),
    transScore: (id) => latestScores[id] ?? 0,
    shown: shownId,
    go,
    settings: chosen,
    change: set,
    playback: {
      rots: ['weighted', 'order', 'liked', 'stay'], beats: TRANS_BEATS.filter((b) => b > 0), all: true,
      hold: { title: 'hold (bars a scene shows alone)', values: [undefined, 0, 1, 2, 4, 8, 16, 32] },
      transTitle: 'transition for the next switch',
    },
    input: inputEl,
    restart: restartControl(withToken, () => votes.load()),
    graphics: hr.el,
    variants: {
      now: () => {
        const sc = cells[0].engine.scene;
        return { id: sc.def.id, name: sc.def.name, sections: sc.graph.sections ? [...sc.sections] : [], section: sc.section(), evolve: sc.evolve(), held: held === sc.def.id };
      },
      nextStep: () => {
        const k = cells[0].engine.scene.evolve()?.step;
        if (k !== undefined) holdVariant(k - 1, k); // force index k = step k + 1
      },
      forceSection: (id) => {
        const sc = cells[0].engine.scene, at = (s: string) => sc.sections.indexOf(s) - 1; // -1 = base
        holdVariant(at(sc.section()?.id ?? id), at(id));
      },
      release,
    },
    info: () => info,
    setInfo: (on) => { info = on; layout(); },
    debug: () => debug,
    setDebug,
    grid: { on: () => grid, toggle: () => go('grid') },
    linkLabel: 'copy link to this scene + transition',
    hint: 'double-tap the picture hides the controls; tap its left / right third for the previous / next scene',
    link: () => {
      const u = settingsUrl(new URL(location.href));
      for (const k of ['t', 'start', 'stop', 'at', 'hud', 'grid']) u.searchParams.delete(k); // never the room token
      u.searchParams.set('scene', shownId()); u.searchParams.set('len', String(chosen().beats));
      return u.href;
    },
  });
  addEventListener('keydown', (e) => {
    // typing in the menu (search, a link to copy) is not a shortcut
    if (e.target instanceof HTMLInputElement && e.target.type !== 'checkbox') return;
    if (e.key === 'o' || e.key === '/') { e.preventDefault(); sheet.open(); }
    else if (e.key === 'h' && document.body.classList.contains('ui-off')) document.body.classList.remove('ui-off'); // hidden by double-tap: h brings it back
    else if (e.key === 'h') { hud = !hud; layout(); }
    else if (e.key === 'i') { info = !info; layout(); }
    else if (e.key === 'g') go('grid');
    else if (e.key === 'd' && !e.ctrlKey && !e.metaKey && !e.altKey) setDebug(!debug);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // a focused selector keeps its arrows; Alt / Cmd + arrow stays the browser's back / forward
      if (!(e.target instanceof HTMLSelectElement) && !e.altKey && !e.ctrlKey && !e.metaKey) stepScene(e.key === 'ArrowLeft' ? -1 : 1);
    }
    else if (e.key.toLowerCase() === 't') set({ trans: stepChoice(['random', 'all', ...transIds()], chosen().trans, e.shiftKey ? -1 : 1) });
    else if (+e.key >= 1 && +e.key <= ids.length) go(ids[+e.key - 1]);
    else if (e.key === '+' || e.key === '=') votes.send(1);
    else if (e.key === '-' || e.key === '_') votes.send(-1);
    else if ((e.key === TRANS_KEYS.up || e.key === TRANS_KEYS.down) && !e.repeat && !e.ctrlKey && !e.metaKey) votes.voteTrans(e.key === TRANS_KEYS.up ? 1 : -1);
  });
  layout();
  showNext();

  const fstats = new FrameStats();
  if (qs.get('debug') === '1') setDebug(true);
  const loop = (rafNow: number) => {
    const now = performance.now();
    const tF = input.tick(now);
    let tick = Math.min(Math.floor(tF), stopTick), sub = interp && tick < stopTick ? Math.floor((tF - Math.floor(tF)) * 256) : 0;
    if (tick < tickNow - FPS / 2) restart(tick); // a looping file started over
    else if (tick < tickNow) { tick = tickNow; sub = 0; } // an audio clock resync: hold rather than rewind
    tickNow = tick;
    const active = grid ? cells : cells.slice(0, 1);
    const sched = schedAt(tick);
    if (!hr.draw(rafNow)) { requestAnimationFrame(loop); return; } // max fps
    if (!grid) { hr.before(now); cells[0].engine.warm = nextUp(tick); }
    const hashes = active.map((c, i) => c.engine.frame(tick, input.F, undefined, i === 0 ? sched : undefined, sub));
    fstats.frame(performance.now(), grid ? null : cells[0].engine.transition?.type ?? null);
    const shownTrans = cells[0].engine.transition;
    perf.frame(rafNow, grid ? 'grid' : shownId(), grid ? null : shownTrans);
    hr.after(rafNow, grid ? { kind: 'scene', id: 'grid' } : shownOf(cells[0].engine));
    if (held !== null && held !== shownId() && held !== shownTrans?.from && held !== shownTrans?.to) release();
    if (marked !== shownId()) mark();
    if (sched) votes.trans.ran(ranTransition(sched, tick));
    if (info) {
      const sc = cells[0].engine.scene;
      $('hud').textContent = [
        `${grid ? 'grid' : sc.def.name}  ·  ${input.label(tick)}`,
        `tick ${tick}  hash ${hashes.join(' ')}`,
        !grid ? `rotation: ${run.s.rot}  ·  transitions: ${run.s.trans === 'all' || run.s.trans === 'random' ? run.s.trans : transName(run.s.trans)} ${run.s.beats} beats  ·  ${(() => {
          const tr = cells[0].engine.transition;
          return tr ? `${transName(tr.type)} ${tr.from}→${tr.to} ${((tr.p16 / 65536) * 100) | 0}%` : 'between';
        })()}` : null,
        !grid && sc.status ? sc.status() : null,
        MEDIA.shareLine(),
        `keys: + - vote scene  ·  ${TRANS_KEYS.up} ${TRANS_KEYS.down} vote transition  ·  ← → scene  ·  o menu  ·  t transition  ·  g grid  ·  h UI  ·  i info  ·  d debug`,
        `${fstats.line(transName)}  ·  WebGPU ${gpu.adapterInfo}`,
        hr.line(),
      ].filter(Boolean).join('\n');
    }
    if (tick >= stopTick) { gpu.device.queue.onSubmittedWorkDone().then(() => { window.__done = true; }); return; }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

main().catch((e: Error) => {
  window.__error = e.message;
  const el = $('err'); el.style.display = 'grid'; el.textContent = e.message;
});
