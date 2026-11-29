// PS1 room: a low-poly gallery hall drawn at a low internal resolution the 1995 way.
//   fs_snap      fills the 4 media layers (192x108 each, the "VRAM"): crops of the picture, or the built-in texture
//   vs_room/fs_room  the hall: vertices snapped to the low-res grid (+ bass jitter), affine (screen-linear) uvs,
//                Gouraud vertex light and per-vertex fog, nearest texels, no filtering
//   fs_up        nearest upscale into the output (+ optional 15-bit ordered dither) and the fog-depth mask

struct U {
  vp: mat4x4f,
  /** eye xyz, time (s) */
  eye: vec4f,
  /** low-res width, height, snap cell (px), jitter amplitude (px) */
  low: vec4f,
  /** fog near, far, amount, beat flash 0..1 */
  fog: vec4f,
  /** object spin angle, bounce, glitch 0..1, layer shift */
  obj: vec4f,
  /** fog colour rgb, ambient */
  fogc: vec4f,
  /** ceiling lights: colour x intensity, z */
  lights: array<vec4f, 4>,
  /** has media, dither, screen gain, glitch seed */
  misc: vec4f,
  /** jitter seed (changes a few times a second), unused x3 */
  misc2: vec4f,
  /** palette, linear rgb */
  pal: array<vec4f, 8>,
};
@group(0) @binding(0) var<uniform> u: U;

fn pal_at(t: f32) -> vec3f {
  let x = clamp(t, 0.0, 1.0) * 7.0; let i = min(i32(x), 6);
  return mix(u.pal[i].rgb, u.pal[i + 1].rgb, x - f32(i));
}
fn hash2(a: u32, b: u32) -> f32 { return f32(h32(a, b) & 0xffffu) / 65535.0; }

// ------------------------------------------------------------------ media layers ("VRAM")

/** crop centre xy, crop size (share of the frame), mode (0 media, 1 built-in) ; layer, 0, 0, 0 */
struct S { crop: vec4f, info: vec4f };
@group(0) @binding(1) var<uniform> s: S;
@group(0) @binding(2) var samp: sampler;
@group(0) @binding(3) var src: texture_2d<f32>;

/** Built-in texture (no media): four small animated pictures in the palette. */
fn fallback_tex(uv: vec2f, layer: i32) -> vec3f {
  let t = u.eye.w;
  let px = floor(uv * vec2f(96.0, 54.0)) / vec2f(96.0, 54.0); // chunky texels even inside the 192x108 layer
  if (layer == 0) {
    // colour bars with a rolling bright bar
    let bar = floor(px.x * 7.0);
    var c = pal_at(bar / 6.0) * (0.55 + 0.45 * step(0.7, px.y));
    if (px.y > 0.7) { c = select(vec3f(0.03), vec3f(0.8), (i32(bar) & 1) == 0); }
    let roll = fract(t * 0.25);
    c += vec3f(0.25) * (1.0 - smoothstep(0.0, 0.06, abs(px.y - roll)));
    return c;
  }
  if (layer == 1) {
    // sunset: striped sun over a scrolling grid floor
    let sky = mix(pal_at(0.85), pal_at(0.2) * 0.5, px.y * 1.6);
    let d = length((px - vec2f(0.5, 0.52)) * vec2f(1.78, 1.0));
    let stripes = step(0.5, fract(px.y * 18.0 - t * 0.5)) + step(px.y, 0.36);
    var c = select(sky, mix(vec3f(1.0, 0.85, 0.4), pal_at(0.95), px.y * 1.5), d < 0.3 && stripes > 0.5);
    if (px.y > 0.55) {
      let gy = 0.06 / (px.y - 0.5);
      let gx = (px.x - 0.5) * gy * 8.0;
      let line = max(step(0.9, fract(gy * 4.0 + t * 1.5)), step(0.92, fract(gx)));
      c = mix(vec3f(0.02, 0.0, 0.05), pal_at(0.6) * 1.4, line);
    }
    return c;
  }
  if (layer == 2) {
    // twisting checkerboard
    let q = (px - 0.5) * vec2f(1.78, 1.0);
    let a = t * 0.4;
    let r = vec2f(q.x * cos(a) - q.y * sin(a), q.x * sin(a) + q.y * cos(a)) * (3.0 + sin(t * 0.7));
    let k = (i32(floor(r.x)) + i32(floor(r.y))) & 1;
    return select(pal_at(0.25) * 0.4, pal_at(0.75), k == 0);
  }
  // plasma, palette-posterised
  let p = px * vec2f(6.0, 3.4);
  let v = sin(p.x + t) + sin(p.y * 1.3 - t * 0.8) + sin((p.x + p.y) * 0.7 + t * 0.6) + sin(length(p - 3.0) * 1.5 - t);
  return pal_at(floor((v * 0.125 + 0.5) * 6.0) / 5.0);
}

@fragment fn fs_snap(v: VOut) -> @location(0) vec4f {
  let layer = i32(s.info.x + 0.5);
  if (s.crop.w > 0.5) { return vec4f(fallback_tex(v.uv, layer), 1.0); }
  let q = (v.uv - 0.5) * s.crop.z + s.crop.xy;
  let d = s.crop.z / vec2f(384.0, 216.0);
  var c = vec3f(0.0);
  c += textureSampleLevel(src, samp, q + vec2f(-d.x, -d.y), 0.0).rgb;
  c += textureSampleLevel(src, samp, q + vec2f(d.x, -d.y), 0.0).rgb;
  c += textureSampleLevel(src, samp, q + vec2f(-d.x, d.y), 0.0).rgb;
  c += textureSampleLevel(src, samp, q + vec2f(d.x, d.y), 0.0).rgb;
  // keep a touch of headroom: 8-bit layers, the 15-bit look comes later
  return vec4f(clamp(c * 0.25, vec3f(0.0), vec3f(1.0)), 1.0);
}

// ------------------------------------------------------------------ the hall

@group(1) @binding(0) var layers: texture_2d_array<f32>;

struct VIn {
  @location(0) pos: vec3f,
  @location(1) nrm: vec3f,
  @location(2) uv: vec2f,
  /** material, layer, object (0 = static), unused */
  @location(3) info: vec4f,
  @location(4) cen: vec3f,
};
struct VO {
  @builtin(position) pos: vec4f,
  @location(0) @interpolate(linear) uv: vec2f,
  @location(1) @interpolate(linear) light: vec3f,
  @location(2) @interpolate(linear) fogf: f32,
  @location(3) @interpolate(linear) depth: f32,
  @location(4) @interpolate(flat) info: vec4f,
};

fn rot_y(p: vec3f, a: f32) -> vec3f { let c = cos(a); let s1 = sin(a); return vec3f(c * p.x + s1 * p.z, p.y, -s1 * p.x + c * p.z); }
fn rot_x(p: vec3f, a: f32) -> vec3f { let c = cos(a); let s1 = sin(a); return vec3f(p.x, c * p.y - s1 * p.z, s1 * p.y + c * p.z); }

@vertex fn vs_room(v: VIn) -> VO {
  var p = v.pos;
  var n = v.nrm;
  let obj = v.info.z;
  if (obj > 0.5) {
    let a = u.obj.x * (0.8 + 0.25 * obj) + obj * 1.7;
    let tilt = 0.5 + 0.25 * sin(u.eye.w * 0.6 + obj * 2.0);
    p = rot_y(rot_x(p, tilt), a);
    n = rot_y(rot_x(n, tilt), a);
    p += v.cen + vec3f(0.0, u.obj.y * (0.7 + 0.3 * sin(obj * 2.1)), 0.0);
  }
  var clip = u.vp * vec4f(p, 1.0);
  if (clip.w > 0.01) {
    var ndc = clip.xy / clip.w;
    // per-vertex jitter from its rest position (shared vertices move together: no cracks)
    let rest = bitcast<vec3u>(vec3i(round((v.pos + v.cen) * 64.0)));
    let hk = h32(h32(rest.x, rest.y) ^ rest.z, u32(u.misc2.x) + u32(obj) * 977u);
    let j = vec2f(f32(hk & 0xffu), f32((hk >> 8u) & 0xffu)) / 127.5 - 1.0;
    ndc += j * u.low.w * 2.0 / u.low.xy;
    // vertex snap: integer screen coordinates, like the GTE
    if (u.low.z > 0.0) {
      let g = u.low.xy / u.low.z;
      ndc = (round((ndc * 0.5 + 0.5) * g) / g) * 2.0 - 1.0;
    }
    clip = vec4f(ndc * clip.w, clip.z, clip.w);
  }
  // Gouraud: ambient + four ceiling lights, per vertex
  let mat = i32(v.info.x + 0.5);
  var light = u.fogc.rgb * u.fogc.w + vec3f(0.035);
  for (var k = 0; k < 4; k++) {
    let d = vec3f(0.0, 4.7, u.lights[k].w) - p;
    let dd = dot(d, d);
    light += u.lights[k].rgb * max(dot(n, d * inverseSqrt(dd)), 0.0) * 14.0 / (dd + 6.0);
  }
  if (mat == 3 || mat == 7) { light = vec3f(1.0); }
  let dist = length(p - u.eye.xyz);
  var o: VO;
  o.pos = clip;
  o.uv = v.uv;
  o.light = light;
  let fd = clamp((dist - u.fog.x) / max(u.fog.y - u.fog.x, 0.01), 0.0, 1.0);
  o.fogf = fd * u.fog.z;
  o.depth = fd;
  o.info = v.info;
  return o;
}

fn media(uv: vec2f, layer: i32) -> vec3f {
  var L = (layer + i32(u.obj.w + 0.5)) % 4;
  var q = clamp(uv, vec2f(0.0), vec2f(0.999));
  let g = u.obj.z;
  if (g > 0.01) {
    // onset: horizontal bands tear over to another frame, shifted, in coarse blocks
    let seed = u32(u.misc.w);
    let band = u32(floor(q.y * 9.0));
    let h = hash2(band, seed);
    if (h < g * 0.85) {
      L = (L + 1 + i32(hash2(band + 17u, seed) * 2.99)) % 4;
      q.x = fract(q.x + (hash2(band + 31u, seed) - 0.5) * 0.35 * g);
      q = floor(q * vec2f(48.0, 27.0)) / vec2f(48.0, 27.0);
    }
  }
  let ts = vec2f(textureDimensions(layers).xy);
  let tc = min(vec2i(q * ts), vec2i(ts) - 1);
  return textureLoad(layers, tc, L, 0).rgb;
}

/** a 32x32 texel "texture page" per tile */
fn texel(uv: vec2f, n: f32) -> vec2f { return floor(fract(uv) * n); }
fn tnoise(cell: vec2f, tx: vec2f, salt: u32) -> f32 {
  let c = bitcast<vec2u>(vec2i(cell));
  return hash2(h32(c.x, c.y) ^ salt, u32(tx.x) + u32(tx.y) * 64u);
}

struct FOut { @location(0) c: vec4f, @location(1) m: vec4f };

@fragment fn fs_room(v: VO) -> FOut {
  let mat = i32(v.info.x + 0.5);
  let layer = i32(v.info.y + 0.5);
  let cell = floor(v.uv);
  var c = vec3f(0.5);
  switch mat {
    case 0: { // floor: checker tiles with grout
      let tx = texel(v.uv, 32.0);
      let k = (i32(cell.x) + i32(cell.y)) & 1;
      c = select(vec3f(0.16, 0.17, 0.19), vec3f(0.42, 0.40, 0.36), k == 0);
      c *= 0.85 + 0.3 * tnoise(cell, floor(tx / 2.0), 1u);
      if (tx.x < 1.0 || tx.y < 1.0) { c *= 0.35; }
    }
    case 1: { // wall: bricks
      let t = fract(v.uv) * vec2f(32.0, 20.0);
      let row = floor(t.y / 5.0);
      let bx = floor((t.x + select(0.0, 8.0, (i32(row) & 1) == 1)) / 16.0);
      let txl = floor(t);
      c = vec3f(0.36, 0.30, 0.27) * (0.8 + 0.35 * tnoise(cell + vec2f(bx, row) * 7.0, vec2f(0.0), 2u));
      c *= 0.9 + 0.2 * tnoise(cell, floor(txl / 2.0), 3u);
      let mx = fract((t.x + select(0.0, 8.0, (i32(row) & 1) == 1)) / 16.0) * 16.0;
      if (fract(t.y / 5.0) * 5.0 < 1.0 || mx < 1.0) { c = vec3f(0.12, 0.11, 0.1); }
    }
    case 2: { // ceiling panels
      let tx = texel(v.uv, 16.0);
      c = vec3f(0.2, 0.21, 0.23) * (0.85 + 0.3 * tnoise(cell, tx, 4u));
      if (tx.x < 1.0 || tx.y < 1.0) { c = vec3f(0.06); }
    }
    case 3: { // screen: the media, emissive
      c = media(v.uv, layer) * u.misc.z;
      // a faint CRT line structure in the texels
      c *= 0.88 + 0.12 * f32(u32(v.uv.y * 108.0) & 1u);
    }
    case 4: { // frame / trim: dark metal
      c = vec3f(0.07, 0.07, 0.08) * (0.8 + 0.4 * tnoise(cell, texel(v.uv, 8.0), 5u));
    }
    case 5: { // stone: pillars and plinths
      let tx = texel(v.uv, 16.0);
      let vein = tnoise(cell, floor(tx / vec2f(4.0, 1.0)), 6u);
      c = vec3f(0.5, 0.49, 0.47) * (0.7 + 0.35 * vein);
    }
    case 6: { // the rotating media cube on a plinth: lit, not emissive
      c = media(v.uv, layer) * 1.3;
      let tx = texel(v.uv, 24.0);
      if (tx.x < 1.0 || tx.y < 1.0 || tx.x > 22.0 || tx.y > 22.0) { c = vec3f(0.85, 0.8, 0.6); }
    }
    default: { // ceiling light panel: its light's colour
      let lc = u.lights[clamp(layer, 0, 3)].rgb;
      c = 0.35 + lc * 0.9;
    }
  }
  var col = c * v.light;
  col = mix(col, u.fogc.rgb, v.fogf);
  var o: FOut;
  o.c = vec4f(col, 1.0);
  o.m = vec4f(v.depth, 0.0, 0.0, 1.0);
  return o;
}

// ------------------------------------------------------------------ nearest upscale + 15-bit dither

@group(0) @binding(4) var lowc: texture_2d<f32>;
@group(0) @binding(5) var lowm: texture_2d<f32>;

fn bayer4(p: vec2i) -> f32 {
  let m = array<f32, 16>(0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  return (m[(p.y & 3) * 4 + (p.x & 3)] + 0.5) / 16.0;
}

@fragment fn fs_up(v: VOut) -> FOut {
  let ls = vec2i(textureDimensions(lowc));
  let px = min(vec2i(v.uv * vec2f(ls)), ls - 1);
  var c = max(textureLoad(lowc, px, 0).rgb, vec3f(0.0));
  if (u.misc.y > 0.5) {
    let hi = max(c - 1.0, vec3f(0.0));
    let g = pow(min(c, vec3f(1.0)), vec3f(1.0 / 2.2));
    let q = floor(g * 31.0 + bayer4(px)) / 31.0;
    c = pow(q, vec3f(2.2)) + hi;
  }
  var o: FOut;
  o.c = vec4f(c, 1.0);
  o.m = vec4f(textureLoad(lowm, px, 0).r, 0.0, 0.0, 1.0);
  return o;
}
