// PS1 room: a low-poly gallery hall (floor, brick walls, pillars, framed screens, plinths with spinning
// media cubes) rasterised at ~240 lines, the way a 1995 console did it: vertices snapped to the low-res
// grid and jittered by the bass, affine (non perspective-correct) uvs, Gouraud vertex light and fog,
// nearest texels from small "VRAM" layers, then a nearest upscale with an optional 15-bit ordered dither.
// Beats cut to a new camera shot, the palette colours the fog and the ceiling lights, onsets tear the
// screens over to another media frame. Media layers: 0 the live picture, 1..3 crops snapped on the beat;
// with nothing picked they hold a built-in animated texture. Everything here is GPU-side and per host.
import { definePiece, oklabToLinear, oklch, TICKS_PER_BEAT, type Palette } from '../../../api/index.ts';

const LW = 192, LH = 108, LAYERS = 4;
const VFLOATS = 15;
const UBYTES = 368;
const CUT_BEATS = [1, 2, 4, 8];
const SHOTS = ['aisle', 'plinth', 'truck', 'corner', 'screen', 'overhead'];

type V3 = [number, number, number];
const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sc = (a: V3, k: number): V3 => [a[0] * k, a[1] * k, a[2] * k];

/** The hall, built once: x -5..5, y 0..5, z 2..-40. Materials: see fs_room. */
function buildHall(): { data: Float32Array; count: number } {
  const out: number[] = [];
  const vert = (p: V3, n: V3, uv: [number, number], mat: number, layer: number, obj: number, cen: V3) =>
    out.push(...p, ...n, ...uv, mat, layer, obj, 0, ...cen);
  /** a quad from `o` along `a` (u) and `b` (v), split nu x nv; tiled = uv in cells, else 0..1 */
  const quad = (o: V3, a: V3, b: V3, n: V3, nu: number, nv: number, mat: number, layer = 0, tiled = true, obj = 0, cen: V3 = [0, 0, 0]) => {
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
      const c = (di: number, dj: number) => {
        const s = (i + di) / nu, t = (j + dj) / nv;
        vert(add(add(o, sc(a, s)), sc(b, t)), n, tiled ? [i + di, j + dj] : [s, t], mat, layer, obj, cen);
      };
      c(0, 0); c(1, 0); c(1, 1); c(0, 0); c(1, 1); c(0, 1);
    }
  };
  const box = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, mat: number, ny = 1, layer = (_f: number) => 0, tiled = true, obj = 0, cen: V3 = [0, 0, 0]) => {
    const dy = y0 - y1;
    quad([x1, y1, z1], [0, 0, z0 - z1], [0, dy, 0], [1, 0, 0], 1, ny, mat, layer(0), tiled, obj, cen);
    quad([x0, y1, z0], [0, 0, z1 - z0], [0, dy, 0], [-1, 0, 0], 1, ny, mat, layer(1), tiled, obj, cen);
    quad([x0, y1, z1], [x1 - x0, 0, 0], [0, dy, 0], [0, 0, 1], 1, ny, mat, layer(2), tiled, obj, cen);
    quad([x1, y1, z0], [x0 - x1, 0, 0], [0, dy, 0], [0, 0, -1], 1, ny, mat, layer(3), tiled, obj, cen);
    quad([x0, y1, z0], [x1 - x0, 0, 0], [0, 0, z1 - z0], [0, 1, 0], 1, 1, mat, layer(4), tiled, obj, cen);
    quad([x0, y0, z1], [x1 - x0, 0, 0], [0, 0, z0 - z1], [0, -1, 0], 1, 1, mat, layer(5), tiled, obj, cen);
  };
  // shell
  quad([-5, 0, 2], [10, 0, 0], [0, 0, -42], [0, 1, 0], 5, 21, 0);
  quad([-5, 5, 2], [10, 0, 0], [0, 0, -42], [0, -1, 0], 5, 21, 2);
  quad([-5, 5, 2], [0, 0, -42], [0, -5, 0], [1, 0, 0], 21, 4, 1);
  quad([5, 5, -40], [0, 0, 42], [0, -5, 0], [-1, 0, 0], 21, 4, 1);
  quad([-5, 5, -40], [10, 0, 0], [0, -5, 0], [0, 0, 1], 5, 4, 1);
  quad([5, 5, 2], [-10, 0, 0], [0, -5, 0], [0, 0, -1], 5, 4, 1);
  // ceiling light panels (layer = light index), lights at z -2, -14, -26, -38
  [-2, -14, -26, -38].forEach((z, k) => quad([-1.2, 4.97, z + 0.8], [2.4, 0, 0], [0, 0, -1.6], [0, -1, 0], 1, 1, 7, k, false));
  // side screens with frames, 5 a side
  [-4, -11, -18, -25, -32].forEach((z, i) => {
    quad([-4.97, 3.55, z + 1.95], [0, 0, -3.9], [0, -2.3, 0], [1, 0, 0], 2, 1, 4);
    quad([-4.93, 3.4, z + 1.8], [0, 0, -3.6], [0, -2, 0], [1, 0, 0], 4, 2, 3, i % LAYERS, false);
    quad([4.97, 3.55, z - 1.95], [0, 0, 3.9], [0, -2.3, 0], [-1, 0, 0], 2, 1, 4);
    quad([4.93, 3.4, z - 1.8], [0, 0, 3.6], [0, -2, 0], [-1, 0, 0], 4, 2, 3, (i + 2) % LAYERS, false);
  });
  // the two end screens
  quad([-3.7, 4.7, -39.97], [7.4, 0, 0], [0, -4.2, 0], [0, 0, 1], 2, 1, 4);
  quad([-3.5, 4.55, -39.93], [7, 0, 0], [0, -3.9, 0], [0, 0, 1], 6, 3, 3, 0, false);
  quad([3.7, 4.7, 1.97], [-7.4, 0, 0], [0, -4.2, 0], [0, 0, -1], 2, 1, 4);
  quad([3.5, 4.55, 1.93], [-7, 0, 0], [0, -3.9, 0], [0, 0, -1], 6, 3, 3, 1, false);
  // pillars between the screens, skirting trim
  for (const z of [-0.5, -7.5, -14.5, -21.5, -28.5, -35.5]) {
    box(-5, 0, z - 0.3, -4.5, 5, z + 0.3, 5, 4);
    box(4.5, 0, z - 0.3, 5, 5, z + 0.3, 5, 4);
  }
  quad([-4.98, 0.3, 2], [0, 0, -42], [0, -0.3, 0], [1, 0, 0], 21, 1, 4);
  quad([4.98, 0.3, -40], [0, 0, 42], [0, -0.3, 0], [-1, 0, 0], 21, 1, 4);
  // plinths, each with a spinning media cube (vertices relative to its centre)
  [-8, -20, -32].forEach((z, k) => {
    box(-0.6, 0, z - 0.6, 0.6, 1.1, z + 0.6, 5, 1);
    box(-0.75, 1.1, z - 0.75, 0.75, 1.25, z + 0.75, 4, 1);
    box(-0.6, -0.6, -0.6, 0.6, 0.6, 0.6, 6, 1, (f) => (f + k) % LAYERS, false, k + 1, [0, 2.2, z]);
  });
  return { data: new Float32Array(out), count: out.length / VFLOATS };
}

function perspective(fovy: number, aspect: number, near: number, far: number): number[] {
  const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, far * nf, -1, 0, 0, near * far * nf, 0];
}
function lookAt(eye: V3, at: V3, up: V3): number[] {
  const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const norm = (a: V3): V3 => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
  const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const z = norm(sub(eye, at)), x = norm(cross(up, z)), y = cross(z, x);
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
}
const mul4 = (a: number[], b: number[]) => Array.from({ length: 16 }, (_, i) => {
  const c = Math.floor(i / 4), r = i % 4;
  return a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
});
const hash = (a: number, b: number) => {
  let x = Math.imul((a ^ 0x9e3779b9) >>> 0, 0x85ebca6b) ^ Math.imul((b + 0x632be5ab) >>> 0, 0xc2b2ae35);
  x ^= x >>> 16; x = Math.imul(x, 0x7feb352d); x ^= x >>> 15; x = Math.imul(x, 0x846ca68b); x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
};

const PLINTHS = [-8, -20, -32];
const SCREENS: { c: V3; n: V3; t: V3 }[] = [
  ...[-4, -11, -18, -25, -32].flatMap((z) => [
    { c: [-4.93, 2.4, z] as V3, n: [1, 0, 0] as V3, t: [0, 0, -1] as V3 },
    { c: [4.93, 2.4, z] as V3, n: [-1, 0, 0] as V3, t: [0, 0, 1] as V3 },
  ]),
  { c: [0, 2.6, -39.93], n: [0, 0, 1], t: [1, 0, 0] },
  { c: [0, 2.6, 1.93], n: [0, 0, -1], t: [-1, 0, 0] },
];

/** Camera for shot `k` (a cut), `t` seconds into it. */
function shot(k: number, t: number): { type: number; eye: V3; at: V3; fov: number; roll: number } {
  const r = (i: number) => hash(k * 7 + 3, i);
  let type = Math.floor(r(0) * SHOTS.length);
  if (type === Math.floor(hash((k - 1) * 7 + 3, 0) * SHOTS.length)) type = (type + 1 + Math.floor(r(9) * 4)) % SHOTS.length;
  const roll = (r(3) - 0.5) * 0.3;
  const sd = r(1) < 0.5 ? -1 : 1;
  switch (type) {
    case 0: { // dolly down the aisle
      const z = 1 - r(1) * 18 - t * 0.9, x = (r(2) - 0.5) * 2 + Math.sin(t * 0.4) * 0.3;
      return { type, eye: [x, 1.5, z], at: [x * 0.3 + (r(4) - 0.5) * 3, 1.7, z - 10], fov: 1.05, roll: roll * 0.5 };
    }
    case 1: { // low orbit round a plinth
      const pz = PLINTHS[Math.floor(r(1) * 3)], a = r(2) * 6.283 + t * 0.45 * sd;
      return { type, eye: [Math.sin(a) * 2.6, 0.6 + r(4) * 0.5, pz + Math.cos(a) * 2.6], at: [0, 2.0, pz], fov: 1.0, roll };
    }
    case 2: { // truck along one wall, looking across at the other
      const z = -3 - r(2) * 30 - t * 0.7;
      return { type, eye: [sd * 2.2, 1.8, z], at: [-sd * 5, 2.4, z - 1.2], fov: 1.1, roll: roll * 0.5 };
    }
    case 3: { // high corner, down the hall (either end)
      const far = r(2) < 0.5, x = sd * (4.1 - t * 0.12);
      return far
        ? { type, eye: [x, 4.4, -39.2], at: [-sd, 1.0, -16], fov: 1.15, roll }
        : { type, eye: [x, 4.4, 1.2], at: [-sd, 1.0, -22], fov: 1.15, roll };
    }
    case 4: { // push in on a screen
      const s = SCREENS[Math.floor(r(1) * SCREENS.length)], d = 2.8 - t * 0.3, o = (r(2) - 0.5) * 1.6;
      return { type, eye: add(add(s.c, sc(s.n, Math.max(1.2, d))), add(sc(s.t, o), [0, (r(4) - 0.5) * 0.6, 0])), at: s.c, fov: 0.9, roll };
    }
    default: { // overhead over a plinth, drifting
      const pz = PLINTHS[Math.floor(r(1) * 3)];
      return { type, eye: [Math.sin(t * 0.3) * 1.2, 4.6, pz + 3.2 - t * 0.2], at: [0, 1.4, pz - 0.5], fov: 1.15, roll: roll * 2 };
    }
  }
}

export default definePiece({
  gpu: ({ device, shader, media }) => {
    const mod = shader('room.wgsl');
    const hall = buildHall();
    const vbuf = device.createBuffer({ label: 'ps1-room verts', size: hall.data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(vbuf, 0, hall.data);
    const ubuf = device.createBuffer({ label: 'ps1-room', size: UBYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const sbufs = Array.from({ length: LAYERS }, (_, i) => device.createBuffer({ label: `ps1-room snap ${i}`, size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }));
    const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    const black = device.createTexture({ label: 'ps1-room black', size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING });
    const F = (n: number) => n * 4;
    const snapPipe = device.createRenderPipeline({
      label: 'ps1-room snap', layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_snap', targets: [{ format: 'rgba8unorm-srgb' }] },
    });
    const roomPipe = device.createRenderPipeline({
      label: 'ps1-room hall', layout: 'auto',
      vertex: {
        module: mod, entryPoint: 'vs_room',
        buffers: [{
          arrayStride: F(VFLOATS),
          attributes: [
            { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: F(3), format: 'float32x3' },
            { shaderLocation: 2, offset: F(6), format: 'float32x2' }, { shaderLocation: 3, offset: F(8), format: 'float32x4' },
            { shaderLocation: 4, offset: F(12), format: 'float32x3' },
          ],
        }],
      },
      fragment: { module: mod, entryPoint: 'fs_room', targets: [{ format: 'rgba16float' }, { format: 'r16float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
    });
    const upPipe = device.createRenderPipeline({
      label: 'ps1-room up', layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_up', targets: [{ format: 'rgba16float' }, { format: 'r16float' }] },
    });
    const layerTex = () => device.createTexture({ label: 'ps1-room vram', size: [LW, LH, LAYERS], format: 'rgba8unorm-srgb', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    let vram: GPUTexture | null = null, layerBg: GPUBindGroup | null = null;
    let low: { w: number; h: number; c: GPUTexture; m: GPUTexture; d: GPUTexture; up: GPUBindGroup } | null = null;
    let lastBeat = -1, lastMode = -1, shotName = '';
    const data = new Float32Array(UBYTES / 4);
    const snapData = new Float32Array(8);
    const freeLow = () => { low?.c.destroy(); low?.m.destroy(); low?.d.destroy(); low = null; };

    return {
      frame({ enc, out, in: ins, params, audio, past, time, tick, sub, width, height }) {
        const P = (k: string) => params[k] as number;
        const aspect = width / height;
        const lh = Math.max(60, Math.round(P('lines'))), lw = Math.max(1, Math.round(lh * aspect));
        if (!low || low.w !== lw || low.h !== lh) {
          freeLow();
          const t = (f: GPUTextureFormat, label: string) => device.createTexture({ label: `ps1-room ${label}`, size: [lw, lh], format: f, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
          const c = t('rgba16float', 'low colour'), m = t('r16float', 'low depth'), d = t('depth24plus', 'low z');
          const up = device.createBindGroup({ layout: upPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubuf } }, { binding: 4, resource: c.createView() }, { binding: 5, resource: m.createView() }] });
          low = { w: lw, h: lh, c, m, d, up };
        }
        if (!vram) {
          vram = layerTex();
          layerBg = device.createBindGroup({ layout: roomPipe.getBindGroupLayout(1), entries: [{ binding: 0, resource: vram.createView({ dimension: '2d-array' }) }] });
          lastBeat = -1;
        }

        // ---- music
        let bass = 0;
        for (let ago = 0; ago < 6; ago++) { const b = past(ago).bands; bass += (b[0] + b[1] + b[2]) / 18; }
        let glitch = 0, lastOnset = -1;
        for (let ago = 0; ago < 240; ago++) {
          if (!past(ago).onset) continue;
          if (lastOnset < 0) lastOnset = tick - ago;
          if (ago < 14) glitch = Math.max(glitch, Math.exp(-ago / 4));
        }
        const shift = lastOnset < 0 ? 0 : 1 + Math.floor(hash(lastOnset, 5) * 3);
        const beat = Math.floor(tick / TICKS_PER_BEAT);
        const beatFrac = ((tick % TICKS_PER_BEAT) + sub / 256) / TICKS_PER_BEAT;
        const flash = Math.exp(-beatFrac * 4);
        const cb = CUT_BEATS[Math.max(0, Math.min(3, Math.round(P('cut'))))] * TICKS_PER_BEAT;
        const k = Math.floor(tick / cb), ts = (tick - k * cb + sub / 256) / 60;
        const sh = shot(k, ts);
        shotName = SHOTS[sh.type];

        // ---- camera: bass bump + shake, clamped inside the hall
        const bump = P('bump') * bass;
        const shake = (i: number) => (hash(Math.floor(tick / 2), i) - 0.5) * 0.08 * bump;
        const eye: V3 = [
          Math.max(-4.5, Math.min(4.5, sh.eye[0] + shake(1))),
          Math.max(0.3, Math.min(4.8, sh.eye[1] + bump * 0.35 + shake(2))),
          Math.max(-39.5, Math.min(1.6, sh.eye[2] + shake(3))),
        ];
        const upv: V3 = [Math.sin(sh.roll), Math.cos(sh.roll), 0];
        const vp = mul4(perspective(sh.fov * (1 - 0.08 * Math.min(1, bump)), aspect, 0.1, 80), lookAt(eye, sh.at, upv));

        // ---- palette: fog and light colours
        const stops = (ins.palette as Palette | undefined)?.stops ?? Array.from({ length: 6 }, (_, i) => oklch(0.7, 0.14, audio.pal + 0.55 + i / 9));
        const palAt = (x: number): V3 => {
          const f = Math.max(0, Math.min(1, x)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(f)), w = f - i;
          const a = stops[i], b = stops[Math.min(stops.length - 1, i + 1)];
          return oklabToLinear([a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w, a[2] + (b[2] - a[2]) * w]).map((c) => Math.max(0, c)) as V3;
        };
        const fogc = sc(palAt(0.12), 0.45);
        data.fill(0);
        data.set(vp, 0);
        data.set([...eye, time], 16);
        data.set([lw, lh, P('snap'), P('jitter') * (0.25 + 1.5 * bass)], 20);
        data.set([P('fog_near'), Math.max(P('fog_near') + 1, P('fog_far')), P('fog'), flash], 24);
        data.set([time * P('spin') * 1.6, 0.35 * bass * P('bump') + 0.08 * Math.sin(time * 1.3), glitch * P('glitch'), shift], 28);
        data.set([...fogc, 0.6], 32);
        [-2, -14, -26, -38].forEach((z, i) => {
          const c = palAt(0.3 + i * 0.22), inten = P('light') * (0.7 + 0.9 * (i === beat % 4 ? flash : 0) + 0.4 * audio.rms);
          data.set([...sc(c, inten), z], 36 + i * 4);
        });
        const useMedia = media.count() > 0 && !!ins.in && Math.round(P('source')) === 0;
        data.set([useMedia ? 1 : 0, params.dither ? 1 : 0, P('screen'), lastOnset < 0 ? 0 : lastOnset % 65536], 52);
        data.set([Math.floor(tick / 3) % 65536, 0, 0, 0], 56);
        for (let i = 0; i < 8; i++) data.set([...palAt(i / 7), 1], 60 + i * 4);
        device.queue.writeBuffer(ubuf, 0, data);

        // ---- VRAM: layer 0 live, one crop layer re-snapped per beat (all of them on a fresh start or a source change)
        const mode = useMedia ? 0 : 1;
        const fresh = lastBeat < 0 || mode !== lastMode;
        const todo = !useMedia ? [0, 1, 2, 3] : fresh ? [0, 1, 2, 3] : beat !== lastBeat ? [0, 1 + (beat % 3)] : [0];
        lastBeat = beat; lastMode = mode;
        const srcTex = (useMedia ? (ins.in as GPUTexture) : null) ?? black;
        for (const L of todo) {
          const z = L === 0 ? 1 : 0.42 + 0.3 * hash(beat * 4 + L, 11);
          const cx = 0.5 + (hash(beat * 4 + L, 12) - 0.5) * (1 - z), cy = 0.5 + (hash(beat * 4 + L, 13) - 0.5) * (1 - z);
          snapData.set([cx, cy, z, mode, L, 0, 0, 0]);
          device.queue.writeBuffer(sbufs[L], 0, snapData);
          const bg = device.createBindGroup({
            layout: snapPipe.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: ubuf } }, { binding: 1, resource: { buffer: sbufs[L] } }, { binding: 2, resource: samp }, { binding: 3, resource: srcTex.createView() }],
          });
          const rp = enc.beginRenderPass({ colorAttachments: [{ view: vram.createView({ dimension: '2d', baseArrayLayer: L, arrayLayerCount: 1 }), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
          rp.setPipeline(snapPipe); rp.setBindGroup(0, bg); rp.draw(3); rp.end();
        }

        // ---- the hall at low res
        const roomBg = device.createBindGroup({ layout: roomPipe.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubuf } }] });
        const rp = enc.beginRenderPass({
          colorAttachments: [
            { view: low.c.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [fogc[0], fogc[1], fogc[2], 1] },
            { view: low.m.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 1] },
          ],
          depthStencilAttachment: { view: low.d.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        });
        rp.setPipeline(roomPipe); rp.setBindGroup(0, roomBg); rp.setBindGroup(1, layerBg!); rp.setVertexBuffer(0, vbuf); rp.draw(hall.count); rp.end();

        // ---- nearest upscale (+ dither) into the outputs
        const up = enc.beginRenderPass({
          colorAttachments: [
            { view: out.out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] },
            { view: out.depth.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 1] },
          ],
        });
        up.setPipeline(upPipe); up.setBindGroup(0, low.up); up.draw(3); up.end();
      },
      release: () => { freeLow(); vram?.destroy(); vram = null; layerBg = null; lastBeat = -1; },
      dispose: () => { freeLow(); vram?.destroy(); vbuf.destroy(); ubuf.destroy(); black.destroy(); for (const b of sbufs) b.destroy(); },
      status: () => `${shotName} shot, ${hall.count / 3} tris`,
    };
  },
});
