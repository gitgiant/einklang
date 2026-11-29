// agy-console-pixel: shimmer-free integer pixel-perfect downscale, fixed retro console palettes
// (Game Boy 4-green, NES, PICO-8, C64, swatch), Bayer 4x4/8x8 and causal error-diffusion-look
// dithering, CRT scanlines / dot-matrix LCD grid, and built-in retro pixel landscape fallback.

struct U {
  dims: vec4f,    // w, h, integer pixel_scale, time
  mode: vec4f,    // palIdx (0=gb,1=nes,2=pico8,3=c64,4=swatch), ditherMode (0=b4,1=b8,2=errdiff), ditherAmt, screenFx
  grade: vec4f,   // gridAmt, contrast, gain, useLandscape
  audio: vec4f,   // bass, mid, high, rms
  beat: vec4f,    // phase, beatEnv, onsetEnv, switchFlash
  swatch: array<vec4f, 8>,
};

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var src_tex: texture_2d<f32>;

// Fixed hardware console palettes (sRGB hex):
// 0: Game Boy DMG (4 olive-green shades)
const GB_PAL = array<u32, 4>(0x0f380fu, 0x306230u, 0x8bac0fu, 0x9bbc0fu);

// 1: NES 2C02 (curated 16-colour arcade palette with deep twilight indigo)
const NES_PAL = array<u32, 16>(
  0x000000u, 0x341078u, 0xa8a8a8u, 0xffffffu,
  0x7c0800u, 0xc83808u, 0xf89830u, 0xf8e078u,
  0x009818u, 0x50d848u, 0x081888u, 0x2058e8u,
  0x48b0f8u, 0x18c8b8u, 0x9818a8u, 0xf85898u
);

// 2: PICO-8 (authentic 16-colour fantasy console)
const PICO_PAL = array<u32, 16>(
  0x000000u, 0x1d2b53u, 0x7e2553u, 0x008751u,
  0xab5236u, 0x5f574fu, 0xc2c3c7u, 0xfff1e8u,
  0xff004du, 0xffa300u, 0xffec27u, 0x00e436u,
  0x29adffu, 0x83769cu, 0xff77a8u, 0xffccaau
);

// 3: Commodore 64 (Pepto 16-colour palette)
const C64_PAL = array<u32, 16>(
  0x000000u, 0xffffffu, 0x68372bu, 0x70a4b2u,
  0x6f3d86u, 0x588d43u, 0x352879u, 0xb8c76fu,
  0x6f4f25u, 0x433900u, 0x9a6759u, 0x444444u,
  0x6c6c6cu, 0x9ad284u, 0x6c5eb5u, 0x959595u
);

fn hex_srgb(c: u32) -> vec3f {
  return vec3f(f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u)) / 255.0;
}

fn lin_to_srgb(c: vec3f) -> vec3f {
  return pow(clamp(c, vec3f(0.0), vec3f(1.0)), vec3f(1.0 / 2.2));
}

fn srgb_to_lin(c: vec3f) -> vec3f {
  return pow(max(c, vec3f(0.0)), vec3f(2.2));
}

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

// Interleaved gradient noise anchored to integer cell coords (zero temporal shimmer)
fn ign(cell: vec2f) -> f32 {
  return fract(52.9829189 * fract(dot(cell, vec2f(0.06711056, 0.00583715))));
}

// 2^k x 2^k ordered Bayer matrix threshold in [0, 1)
fn bayer(x: u32, y: u32, k: u32) -> f32 {
  var v = 0u;
  for (var i = 0u; i < k; i++) {
    let xb = (x >> i) & 1u;
    let yb = (y >> i) & 1u;
    v = v | ((((xb ^ yb) << 1u) | yb) << (2u * (k - 1u - i)));
  }
  return (f32(v) + 0.5) / f32(1u << (2u * k));
}

// Perceptual redmean colour distance in sRGB (fast, accurate for skin/foliage/sky)
fn col_dist(a: vec3f, b: vec3f) -> f32 {
  let rm = 0.5 * (a.r + b.r);
  let d = a - b;
  return (2.0 + rm) * d.r * d.r + 4.0 * d.g * d.g + (3.0 - rm) * d.b * d.b;
}

fn pal_entry(pal: u32, idx: u32) -> vec3f {
  if (pal == 0u) { return hex_srgb(GB_PAL[min(idx, 3u)]); }
  if (pal == 1u) { return hex_srgb(NES_PAL[idx]); }
  if (pal == 2u) { return hex_srgb(PICO_PAL[idx]); }
  if (pal == 3u) { return hex_srgb(C64_PAL[idx]); }
  if (idx == 8u) { return vec3f(0.02, 0.02, 0.04); }
  return lin_to_srgb(u.swatch[min(idx, 7u)].rgb);
}

fn quantize_nearest(s: vec3f, pal: u32) -> vec3f {
  if (pal == 0u) {
    let l = clamp(dot(s, vec3f(0.299, 0.587, 0.114)), 0.0, 0.999);
    return hex_srgb(GB_PAL[u32(floor(l * 4.0))]);
  }
  let cnt = select(16u, 9u, pal == 4u);
  var best = pal_entry(pal, 0u);
  var bd = 1e9;
  for (var i = 0u; i < cnt; i++) {
    let q = pal_entry(pal, i);
    let e = col_dist(s, q);
    if (e < bd) {
      bd = e;
      best = q;
    }
  }
  return best;
}

// Built-in retro console pixel landscape fallback (drawn in logical pixel coordinates when no media is picked)
fn pixel_landscape(cell: vec2f, grid: vec2f) -> vec3f {
  let uv = (cell + 0.5) / grid;
  let aspect = grid.x / max(grid.y, 1.0);
  let t = u.dims.w;
  let bass = u.audio.x;
  let mid = u.audio.y;
  let high = u.audio.z;
  let beat = u.beat.y;

  // Sky twilight gradient
  let horizon = 0.64;
  let skyT = clamp(uv.y / horizon, 0.0, 1.0);
  let skyTop = vec3f(0.05, 0.04, 0.19) + vec3f(0.02, 0.03, 0.06) * u.audio.w;
  let skyMid = vec3f(0.32, 0.12, 0.42);
  let skyHor = vec3f(0.95, 0.48, 0.22) * (0.85 + 0.28 * beat);
  var col = mix(skyTop, skyMid, smoothstep(0.0, 0.62, skyT));
  col = mix(col, skyHor, smoothstep(0.48, 1.0, skyT));

  // Twinkling stars in upper sky
  if (uv.y < 0.48) {
    let st = hash21(floor(cell * 0.5));
    if (st > 0.986) {
      let tw = 0.45 + 0.55 * sin(t * (3.0 + st * 9.0) + st * 40.0);
      col += vec3f(0.95, 0.96, 1.0) * tw * (0.5 + 0.9 * high);
    }
  }

  // Radiant pixel sun / moon (bright focal target for sprite crowd flocking)
  let sunPos = vec2f(0.5 + 0.12 * sin(t * 0.14), 0.30 - 0.02 * beat);
  let dp = (uv - sunPos) * vec2f(aspect, 1.0);
  let dist = length(dp);
  let sunR = 0.13 + 0.025 * beat + 0.015 * bass;
  // Warm glow halo
  col += vec3f(1.0, 0.62, 0.22) * exp(-dist * 4.5) * (0.42 + 0.3 * beat);
  if (dist < sunR) {
    let sy = (uv.y - (sunPos.y - sunR)) / max(sunR * 2.0, 0.01);
    let stripe = fract(cell.y * 0.18 + t * 0.15);
    let cut = sy > 0.58 && stripe < (sy - 0.52) * 0.9;
    if (!cut) {
      col = mix(vec3f(1.0, 0.96, 0.65), vec3f(1.0, 0.38, 0.28), clamp(sy * 1.15, 0.0, 1.0));
    }
  }

  // Drifting retro clouds (framed cleanly in upper sky without hiding the sun)
  if (uv.y > 0.05 && uv.y < 0.34) {
    let cx = fract(uv.x * 2.4 + t * 0.018);
    let clId = floor(uv.x * 2.4 + t * 0.018);
    let cy = 0.11 + 0.10 * hash21(vec2f(clId, 7.3));
    let dx = (cx - 0.5) * 1.6;
    let dy = (uv.y - cy) * 6.0;
    let d1 = length(vec2f(dx, dy));
    let d2 = length(vec2f(dx - 0.24, dy + 0.12));
    let d3 = length(vec2f(dx + 0.24, dy + 0.15));
    let puff = min(d1, min(d2, d3));
    if (puff < 0.30) {
      let lit = clamp(0.65 - dy * 0.9, 0.0, 1.0);
      col = mix(vec3f(0.55, 0.42, 0.68), vec3f(1.0, 0.88, 0.78), lit);
    }
  }

  // Far mountain ridge
  let mx1 = uv.x * 4.2 + t * 0.035;
  let m1 = horizon - 0.06 - (0.14 + 0.04 * mid) * (0.5 + 0.5 * sin(mx1 * 2.1) * cos(mx1 * 0.85))
           - 0.04 * abs(fract(mx1 * 0.9) - 0.5);
  if (uv.y > m1 && uv.y <= horizon) {
    let snow = smoothstep(m1 + 0.035, m1, uv.y);
    col = mix(vec3f(0.16, 0.14, 0.34), vec3f(0.66, 0.74, 0.88), snow * 0.65);
  }

  // Near rolling hills & pixel pine silhouettes
  let mx2 = uv.x * 6.5 + t * 0.085;
  let m2 = horizon - 0.01 - (0.075 + 0.03 * bass) * (0.5 + 0.5 * sin(mx2 * 1.7 + 1.3));
  let tree = step(0.55, hash21(vec2f(floor(mx2 * 5.0), 3.1))) * 0.035 * (1.0 - abs(fract(mx2 * 5.0) - 0.5) * 2.0);
  if (uv.y > m2 - tree && uv.y <= horizon) {
    col = vec3f(0.08, 0.28, 0.24) * (0.85 + 0.35 * (1.0 - (uv.y - (m2 - tree)) * 8.0));
  }

  // Shimmering pixel lake reflecting sun & sky
  let shore = 0.83;
  if (uv.y > horizon && uv.y < shore) {
    let wt = (uv.y - horizon) / (shore - horizon);
    let ripple = sin(cell.y * 0.65 - t * 4.5) * (0.012 + 0.02 * bass);
    var lake = mix(vec3f(0.14, 0.18, 0.42), vec3f(0.04, 0.09, 0.24), wt);
    let sunCol = abs(uv.x - sunPos.x + ripple);
    let bandW = 0.035 + 0.085 * wt + 0.03 * beat;
    if (sunCol < bandW) {
      let shimmer = step(0.32, fract(cell.y * 0.45 + sin(t * 2.5 + cell.y) * 0.25));
      let glow = (1.0 - sunCol / bandW) * (0.7 + 0.5 * beat);
      lake = mix(lake, vec3f(1.0, 0.78, 0.35), glow * (0.45 + 0.55 * shimmer));
    }
    col = lake;
  }

  // Classic 8-bit tiled grass & brick foreground platform
  if (uv.y >= shore) {
    let gx = floor(cell.x + t * 14.0);
    let gy = floor(cell.y - shore * grid.y);
    if (gy < 3.0) {
      let blade = select(0.0, 1.0, ((u32(gx) + u32(gy)) & 1u) == 0u);
      col = mix(vec3f(0.12, 0.52, 0.20), vec3f(0.36, 0.82, 0.28), blade * (0.65 + 0.35 * beat));
    } else {
      let brickY = u32(gy) / 4u;
      let bx = (u32(gx) + (brickY & 1u) * 4u) % 8u;
      let by = u32(gy) % 4u;
      let mortar = bx == 0u || by == 0u;
      col = select(vec3f(0.34, 0.20, 0.14), vec3f(0.14, 0.08, 0.08), mortar);
    }
  }

  return srgb_to_lin(clamp(col, vec3f(0.0), vec3f(1.2)));
}

// Anti-shimmer 3x3 area box filter over a single integer logical pixel cell
fn sample_cell_box(cell: vec2f, grid: vec2f, origin: vec2f, scale: f32) -> vec3f {
  if (u.grade.w > 0.5) {
    return pixel_landscape(cell, grid);
  }
  var acc = vec3f(0.0);
  let invRes = 1.0 / max(u.dims.xy, vec2f(1.0));
  for (var j = 0; j < 3; j++) {
    let oy = (f32(j) + 0.5) / 3.0;
    for (var i = 0; i < 3; i++) {
      let ox = (f32(i) + 0.5) / 3.0;
      let p = (origin + (cell + vec2f(ox, oy)) * scale) * invRes;
      acc += textureSampleLevel(src_tex, samp, clamp(p, vec2f(0.0), vec2f(1.0)), 0.0).rgb;
    }
  }
  return acc * (1.0 / 9.0);
}

// Fast single-tap bilinear cell sample for causal error-diffusion neighbors
fn sample_cell_fast(cell: vec2f, grid: vec2f, origin: vec2f, scale: f32) -> vec3f {
  let c = clamp(cell, vec2f(0.0), grid - 1.0);
  if (u.grade.w > 0.5) {
    return pixel_landscape(c, grid);
  }
  let p = (origin + (c + 0.5) * scale) * (1.0 / max(u.dims.xy, vec2f(1.0)));
  return textureSampleLevel(src_tex, samp, clamp(p, vec2f(0.0), vec2f(1.0)), 0.0).rgb;
}

fn prep_srgb(lin: vec3f) -> vec3f {
  let gain = u.grade.z * (1.0 + 0.16 * u.beat.y);
  let c = max(lin * gain, vec3f(0.0));
  var s = lin_to_srgb(c);
  s = (s - 0.5) * u.grade.y + 0.5;
  // Subtle hardware palette-swap click flash
  s += vec3f(0.14 * u.beat.w);
  return clamp(s, vec3f(0.0), vec3f(1.0));
}

@fragment fn fs_console(in: VOut) -> @location(0) vec4f {
  let res = max(u.dims.xy, vec2f(1.0));
  let scale = max(1.0, floor(u.dims.z + 0.5));
  let grid = max(vec2f(1.0), floor(res / scale));
  // Integer-centred logical pixel grid (zero uneven rows/columns)
  let origin = floor((res - grid * scale) * 0.5);
  let fragPx = floor(in.pos.xy);
  let relPx = fragPx - origin;

  // Outside integer-aligned margin (at most scale-1 px when res isn't divisible by scale)
  if (relPx.x < 0.0 || relPx.y < 0.0 || relPx.x >= grid.x * scale || relPx.y >= grid.y * scale) {
    let pal = u32(round(u.mode.x));
    let bezel = select(vec3f(0.015), srgb_to_lin(hex_srgb(GB_PAL[0])) * 0.55, pal == 0u);
    return vec4f(bezel, 1.0);
  }

  let cell = floor(relPx / scale);
  let subPx = relPx - cell * scale;

  let pal = min(u32(round(u.mode.x)), 4u);
  let dmode = u32(round(u.mode.y));
  let damt = u.mode.z;

  var s = prep_srgb(sample_cell_box(cell, grid, origin, scale));

  // Dithering before palette quantization
  let cx = u32(cell.x);
  let cy = u32(cell.y);
  var outSrgb = vec3f(0.0);

  if (dmode == 2u && damt > 0.001) {
    // Causal Floyd-Steinberg error-diffusion approximation from 4 already-quantized neighbors
    let nL  = prep_srgb(sample_cell_fast(cell + vec2f(-1.0,  0.0), grid, origin, scale));
    let nUR = prep_srgb(sample_cell_fast(cell + vec2f( 1.0, -1.0), grid, origin, scale));
    let nU  = prep_srgb(sample_cell_fast(cell + vec2f( 0.0, -1.0), grid, origin, scale));
    let nUL = prep_srgb(sample_cell_fast(cell + vec2f(-1.0, -1.0), grid, origin, scale));

    let eL  = nL  - quantize_nearest(nL, pal);
    let eUR = nUR - quantize_nearest(nUR, pal);
    let eU  = nU  - quantize_nearest(nU, pal);
    let eUL = nUL - quantize_nearest(nUL, pal);

    let diffused = (7.0 * eL + 3.0 * eUR + 5.0 * eU + 1.0 * eUL) * (1.0 / 16.0);
    let blueBias = (ign(cell) - 0.5) * select(0.09, 0.14, pal == 0u);
    s = clamp(s + (diffused * 0.88 + vec3f(blueBias)) * damt, vec3f(0.0), vec3f(1.0));
    outSrgb = quantize_nearest(s, pal);
  } else {
    let k = select(2u, 3u, dmode == 1u); // bayer4 (k=2) or bayer8 (k=3)
    let t = bayer(cx, cy, k) - 0.5;
    let spread = select(0.15, 0.27, pal == 0u);
    s = clamp(s + vec3f(t * spread * damt), vec3f(0.0), vec3f(1.0));
    outSrgb = quantize_nearest(s, pal);
  }

  // Optional CRT scanline / dot-matrix LCD grid at exact integer sub-pixel positions
  var col = srgb_to_lin(outSrgb);
  let fx = u32(round(u.mode.w));
  let gAmt = u.grade.x;
  if (fx > 0u && gAmt > 0.001 && scale >= 2.0) {
    var mask = 1.0;
    if (fx == 1u || fx == 3u) {
      // CRT horizontal scanline at bottom physical pixel of each logical row
      let isScan = subPx.y >= scale - 1.0;
      let scanMul = select(1.0 + 0.06 * gAmt, 1.0 - 0.48 * gAmt, isScan);
      mask *= scanMul;
      // Subtle CRT corner vignette
      let vuv = (cell + 0.5) / grid - 0.5;
      mask *= 1.0 - dot(vuv, vuv) * 0.32 * gAmt;
    }
    if (fx == 2u || fx == 3u) {
      // Dot-matrix LCD pixel gaps (right and bottom edge of each logical pixel)
      let isGap = (subPx.x >= scale - 1.0 || subPx.y >= scale - 1.0) && scale >= 3.0;
      let isShadow = subPx.x < 1.0 && subPx.y < 1.0 && scale >= 4.0;
      if (isGap) {
        mask *= 1.0 - 0.52 * gAmt;
      } else if (isShadow) {
        mask *= 1.0 - 0.08 * gAmt;
      }
    }
    col *= max(mask, 0.15);
  }

  return vec4f(col, 1.0);
}
