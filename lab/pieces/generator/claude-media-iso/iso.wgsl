// Iso pixel diorama: a sky pass (fs_sky) and one instanced block per grid cell (vs_block / fs_block)
// into a low-res target, then a nearest-neighbour upscale into the output (fs_up). All in art pixels.

struct U {
  /** low-res width, height (art px), tile width W (even, art px), height of a white block (art px) */
  a: vec4f,
  /** cells across N, rows M, camera angle (rad), gap */
  b: vec4f,
  /** pan x, pan y (whole art px), time (s), source (0 picture, 1 island) */
  c: vec4f,
  /** bass bounce (level x amount), height step (art px), ripple amount, beat phase 0..1 */
  d: vec4f,
  /** beat index, spectrum amount, onset age (s), onset seed */
  e: vec4f,
  /** pop share, colour mode, posterise levels, tint */
  f: vec4f,
  /** sea level, slab depth (art px), outline, height mask wired (0/1) */
  g: vec4f,
  /** upscale factor, upscale offset x, y (screen px), vertical centre (art px) */
  h: vec4f,
  bands: array<vec4f, 4>,
  /** palette, linear rgb, 8 stops */
  pal: array<vec4f, 8>,
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var t_in: texture_2d<f32>;
@group(0) @binding(3) var t_h: texture_2d<f32>;
@group(0) @binding(4) var t_low: texture_2d<f32>;

fn band(i: i32) -> f32 { let k = clamp(i, 0, 15); return u.bands[k / 4][k % 4]; }
fn pal_at(t: f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0) * 7.0; let i = min(i32(x), 6);
  return mix(u.pal[i].rgb, u.pal[i + 1].rgb, x - f32(i));
}
fn pal_stop(t: f32) -> vec3f { return u.pal[clamp(i32(t * 8.0), 0, 7)].rgb; }
fn hash3(a: u32, b: u32, c: u32) -> f32 { return f32(h32(h32(a, b), c) >> 8u) / 16777216.0; }
fn lum(c: vec3f) -> f32 { return dot(c, vec3f(0.2126, 0.7152, 0.0722)); }

// value noise on the cell lattice (island)
fn vnoise(p: vec2f) -> f32 {
  let i = floor(p); let f = fract(p); let w = f * f * (3.0 - 2.0 * f);
  let ix = u32(i32(i.x) + 65536); let iy = u32(i32(i.y) + 65536);
  let a = hash3(ix, iy, 7u); let b = hash3(ix + 1u, iy, 7u);
  let c = hash3(ix, iy + 1u, 7u); let d = hash3(ix + 1u, iy + 1u, 7u);
  return mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
}
fn island_h(p: vec2f, cell: vec2f) -> f32 {
  let t = u.c.z * 0.03;
  var n = 0.0; var amp = 0.5; var q = cell * 0.11 + vec2f(t, -t * 0.7);
  for (var k = 0; k < 4; k++) { n += amp * vnoise(q); q = q * 2.03 + vec2f(5.2, 1.3); amp *= 0.5; }
  let r = length(p * vec2f(1.0, 0.92));
  let e = clamp(n * 1.2 + 0.34 - r * r * 1.05, 0.0, 1.0);
  return e * (0.75 + 0.25 * e);
}
const ISLAND_SEA: f32 = 0.3;
fn island_col(h: f32) -> vec3f {
  if (h < ISLAND_SEA) { return mix(vec3f(0.02, 0.06, 0.22), vec3f(0.05, 0.25, 0.45), h / ISLAND_SEA); }
  if (h < 0.36) { return vec3f(0.62, 0.52, 0.28); }
  if (h < 0.55) { return vec3f(0.16, 0.42, 0.1); }
  if (h < 0.7) { return vec3f(0.07, 0.24, 0.06); }
  if (h < 0.88) { return vec3f(0.3, 0.27, 0.24); }
  return vec3f(0.9, 0.92, 0.95);
}

fn posterise(c: vec3f, levels: f32) -> vec3f {
  let g = sqrt(clamp(c, vec3f(0.0), vec3f(1.0)));
  let q = round(g * (levels - 1.0)) / (levels - 1.0);
  return q * q;
}
fn nearest_stop(c: vec3f) -> vec3f {
  let s = sqrt(max(c, vec3f(0.0)));
  var best = u.pal[0].rgb; var bd = 1e9;
  for (var i = 0; i < 8; i++) {
    let d = distance(sqrt(max(u.pal[i].rgb, vec3f(0.0))), s);
    if (d < bd) { bd = d; best = u.pal[i].rgb; }
  }
  return best;
}

// ---------------------------------------------------------------- sky

const BAYER = array<f32, 16>(0., 8., 2., 10., 12., 4., 14., 6., 3., 11., 1., 9., 15., 7., 13., 5.);
fn bayer(p: vec2f) -> f32 { let i = vec2u(p) % 4u; return (BAYER[i.y * 4u + i.x] + 0.5) / 16.0; }

@fragment fn fs_sky(v: VOut) -> @location(0) vec4f {
  // a dithered vertical gradient in six bands: dark palette at the top, a little lighter toward the bottom
  let t = clamp(v.pos.y / u.a.y, 0.0, 1.0);
  let lv = floor(t * 6.0 + bayer(v.pos.xy)) / 6.0;
  let top = u.pal[0].rgb * 0.08 + vec3f(0.004, 0.005, 0.012);
  let bot = u.pal[2].rgb * 0.3 + vec3f(0.01);
  return vec4f(mix(top, bot, lv), 1.0);
}

// ---------------------------------------------------------------- blocks

struct BOut {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(flat) col: vec3f,
  /** face corner coords: along the face, up the face (sides) */
  @location(1) q: vec2f,
  /** world height (art px) */
  @location(2) z: f32,
  /** face (0 top, 1 side), side shade, water (0/1), flash */
  @location(3) @interpolate(flat) info: vec4f,
};

const QUAD = array<vec2f, 6>(vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0));

fn rot(v: vec2f, a: f32) -> vec2f { let c = cos(a); let s = sin(a); return vec2f(c * v.x - s * v.y, s * v.x + c * v.y); }

@vertex fn vs_block(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> BOut {
  var o: BOut;
  let N = u32(u.b.x); let M = u32(u.b.y);
  let cx = ii % N; let cy = ii / N;
  let cell = vec2f(f32(cx), f32(cy));
  let dims = vec2f(f32(N), f32(M));
  let uv = (cell + 0.5) / dims;
  let p = (cell + 0.5 - dims * 0.5) / (dims * 0.5); // -1..1 over the grid
  let ang = u.b.z;
  let W = u.a.z; let H = u.a.w;

  // ---- height and colour of this cell
  var h: f32; var col: vec3f; var water = false;
  if (u.c.w > 0.5) {
    h = island_h(p, cell);
    col = island_col(h);
    if (u.f.y > 0.5 && u.f.y < 1.5) { col = pal_stop(h); }
    col = mix(col, pal_at(h), u.f.w * 0.6);
    if (h < ISLAND_SEA) { water = true; h = ISLAND_SEA; }
  } else {
    let d = 0.25 / dims;
    let c0 = textureSampleLevel(t_in, samp, uv, 0.0).rgb;
    let c1 = textureSampleLevel(t_in, samp, uv + vec2f(d.x, d.y), 0.0).rgb;
    let c2 = textureSampleLevel(t_in, samp, uv - vec2f(d.x, d.y), 0.0).rgb;
    let raw = max((c0 * 2.0 + c1 + c2) * 0.25, vec3f(0.0));
    if (u.g.w > 0.5) {
      h = (textureSampleLevel(t_h, samp, uv + vec2f(d.x, -d.y), 0.0).r + textureSampleLevel(t_h, samp, uv - vec2f(d.x, -d.y), 0.0).r
         + textureSampleLevel(t_h, samp, uv + d, 0.0).r + textureSampleLevel(t_h, samp, uv - d, 0.0).r) * 0.25;
    } else {
      h = sqrt(clamp(lum(raw), 0.0, 1.0));
    }
    h = clamp(h, 0.0, 1.0);
    let mode = i32(u.f.y + 0.5);
    if (mode == 1) { col = pal_stop(h); }
    else if (mode == 2) { col = nearest_stop(posterise(raw, 12.0)); }
    else { col = posterise(raw, u.f.z); }
    col = mix(col, pal_at(h), u.f.w);
    if (h < u.g.x) {
      water = true;
      col = mix(vec3f(0.03, 0.12, 0.32), pal_at(0.15) * 0.6, u.f.w) * (0.7 + 0.6 * h / max(u.g.x, 1e-3));
      h = u.g.x;
    }
  }

  // ---- music: bass waves from the centre, the beat ripple, the band boost, onset pops
  let r = length(p);
  var z = h * H;
  z += u.d.x * H * 0.26 * (0.55 + 0.45 * cos(6.2832 * (r * 1.6 - u.c.z * 0.9)));
  let bi = u32(u.e.x);
  let along_rows = (bi & 1u) == 0u;
  let L = select(f32(M), f32(N), along_rows);
  var pos = select(cell.y, cell.x, along_rows);
  if ((bi & 2u) != 0u) { pos = L - 1.0 - pos; }
  let ph = u.d.w;
  let dd = pos - (ph * (L + 8.0) - 4.0);
  z += u.d.z * H * 0.28 * exp(-dd * dd / 3.0) * (1.0 - ph * 0.6);
  let mid = rot(cell + 0.5 - dims * 0.5, ang);
  let sx = clamp((mid.x - mid.y) / (dims.x + dims.y) + 0.5, 0.0, 0.999);
  let bv = band(i32(sx * 16.0));
  z += u.e.y * H * 0.32 * pow(bv, 1.3) * (0.35 + 0.65 * h);
  var flash = 0.0;
  let age = u.e.z; let T = 0.5;
  if (age < T && u.f.x > 0.0) {
    let hh = hash3(cx, cy, u32(u.e.w));
    let t = age / T;
    if (hh < u.f.x) { z += H * 0.7 * (0.5 + hh / u.f.x) * 4.0 * t * (1.0 - t); flash = 1.0 - t; }
    else if (hh < 2.0 * u.f.x) { z += H * 1.6 * (1.0 - t) * (1.0 - t); flash = (1.0 - t) * 0.6; }
  }
  let st = max(u.d.y, 1.0);
  z = max(round(z / st) * st, 1.0);

  // ---- the face this vertex belongs to
  let face = vi / 6u;
  let k = QUAD[vi % 6u];
  let g = u.b.w * 0.5;
  let x0 = f32(cx) + g; let x1 = f32(cx) + 1.0 - g;
  let y0 = f32(cy) + g; let y1 = f32(cy) + 1.0 - g;
  let zb = -u.g.y;
  var w3: vec3f; var n = vec2f(0.0);
  switch face {
    case 0u: { w3 = vec3f(mix(x0, x1, k.x), mix(y0, y1, k.y), z); }
    case 1u: { w3 = vec3f(x1, mix(y0, y1, k.x), mix(zb, z, k.y)); n = vec2f(1.0, 0.0); }
    case 2u: { w3 = vec3f(x0, mix(y1, y0, k.x), mix(zb, z, k.y)); n = vec2f(-1.0, 0.0); }
    case 3u: { w3 = vec3f(mix(x1, x0, k.x), y1, mix(zb, z, k.y)); n = vec2f(0.0, 1.0); }
    default: { w3 = vec3f(mix(x0, x1, k.x), y0, mix(zb, z, k.y)); n = vec2f(0.0, -1.0); }
  }
  let xy = rot(w3.xy - dims * 0.5, ang);
  let nr = rot(n, ang);
  // the viewer looks from +x +y: sides facing away are dropped (outside the clip volume)
  if (face > 0u && nr.x + nr.y < 0.01) { o.pos = vec4f(0.0, 0.0, -2.0, 1.0); return o; }
  // 2:1 iso, snapped to whole art pixels
  let s = round(vec2f((xy.x - xy.y) * W * 0.5 + u.a.x * 0.5 + u.c.x, (xy.x + xy.y) * W * 0.25 - w3.z + u.h.w + u.c.y));
  let key = xy.x + xy.y + w3.z * 2.0 / W;
  o.pos = vec4f(s.x / u.a.x * 2.0 - 1.0, 1.0 - s.y / u.a.y * 2.0, 0.5 - key / (4.0 * (dims.x + dims.y) + 400.0), 1.0);
  o.col = col;
  o.q = k;
  o.z = w3.z;
  // light from the upper left: the left-facing side lighter than the right-facing one
  o.info = vec4f(select(1.0, 0.0, face == 0u), 0.67 + 0.11 * (nr.y - nr.x), select(0.0, 1.0, water), flash);
  return o;
}

@fragment fn fs_block(v: BOut) -> @location(0) vec4f {
  let fw = fwidth(v.q);
  let e0 = v.q < fw * 0.999;
  let e1 = v.q > 1.0 - fw * 0.999;
  let ol = u.g.z;
  var c = v.col;
  if (v.info.x < 0.5) {
    // top: lit 1-pixel rim; water glints on a coarse clock
    if (e1.x || e1.y) { c *= 1.0 + 0.12 * ol; }
    if (v.info.z > 0.5) {
      let gl = hash3(u32(v.pos.x), u32(v.pos.y), u32(u.c.z * 5.0));
      if (gl > 0.985) { c = mix(c, vec3f(0.8, 0.9, 1.0), 0.6); }
    }
  } else {
    if (v.z < -0.5) {
      // the slab under the ground: dirt with strata
      c = mix(vec3f(0.16, 0.09, 0.045), u.pal[0].rgb * 0.3, 0.35);
      if (u32(-v.z) % 4u == 3u) { c *= 0.7; }
    }
    c *= v.info.y;
    if (e0.x || e1.x) { c *= 1.0 - 0.4 * ol; }
    else if (e1.y && v.z > 0.0) { c *= 1.0 + 0.15 * ol; }
  }
  c = mix(c, vec3f(1.15), v.info.w * 0.45);
  return vec4f(c, 1.0);
}

// ---------------------------------------------------------------- nearest-neighbour upscale

@fragment fn fs_up(v: VOut) -> @location(0) vec4f {
  let dim = vec2i(textureDimensions(t_low));
  let px = clamp(vec2i(floor((v.pos.xy + u.h.yz) / u.h.x)), vec2i(0), dim - 1);
  return vec4f(textureLoad(t_low, px, 0).rgb, 1.0);
}
