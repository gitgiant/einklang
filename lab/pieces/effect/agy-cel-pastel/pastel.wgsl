// Pastel lo-fi cel shader:
// Soft 3-band pastel cel shading with gouache feathering, thin coloured ink outlines,
// cold-press paper texture, slow drifting cel clouds & sakura petals, chord-breathing
// backlit pastel bloom, bright onset sparkle/bokeh pops, and a pastel storybook fallback.

struct Uniforms {
  res_time: vec4f,   // width, height, time, aspect
  audio_a: vec4f,    // bass, mid, high, rms
  audio_b: vec4f,    // chordBreath, warmth, phase, bar
  pop1: vec4f,       // hit1, age1, seed1, beatPulse
  pop2: vec4f,       // hit2, age2, seed2, audioPal
  cel_a: vec4f,      // bands, pastel_mix, softness, outline
  cel_b: vec4f,      // outline_width, paper, clouds, petals
  cel_c: vec4f,      // bloom, pop, use_fallback_art, has_edges
  flags: vec4f,      // has_luma, pal_count, b0, b12
  pal: array<vec4f, 8>,
  spec: array<vec4f, 3>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var srcTex: texture_2d<f32>;
@group(0) @binding(3) var lumaTex: texture_2d<f32>;
@group(0) @binding(4) var edgesTex: texture_2d<f32>;

const LUMA = vec3f(0.2126, 0.7152, 0.0722);
const PI = 3.14159265;
const TAU = 6.28318530;

// ---- Color & palette helpers ----

fn oklab_to_lin(c: vec3f) -> vec3f {
  let l_ = c.x + 0.3963377774 * c.y + 0.2158037573 * c.z;
  let m_ = c.x - 0.1055613458 * c.y - 0.0638541728 * c.z;
  let s_ = c.x - 0.0894841775 * c.y - 1.2914855480 * c.z;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  return max(vec3f(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  ), vec3f(0.0));
}

fn pal_oklab(x: f32) -> vec3f {
  let n = max(1.0, u.flags.y);
  let t = clamp(x, 0.0, 1.0) * (n - 1.0);
  let i = min(u32(floor(t)), u32(max(0.0, n - 1.0)));
  let j = min(i + 1u, u32(max(0.0, n - 1.0)));
  return mix(u.pal[i].xyz, u.pal[j].xyz, fract(t));
}

// Shift palette hue/chroma subtly in OKLab so chords warm & enliven the pastels cleanly
fn pal_lin_musical(x: f32, chroma_boost: f32, hue_rot: f32) -> vec3f {
  var lab = pal_oklab(x);
  let c = cos(hue_rot);
  let s = sin(hue_rot);
  let ab = vec2f(lab.y * c - lab.z * s, lab.y * s + lab.z * c) * chroma_boost;
  lab = vec3f(lab.x, ab.x, ab.y);
  return oklab_to_lin(lab);
}

fn pal_lin(x: f32) -> vec3f {
  return oklab_to_lin(pal_oklab(x));
}

fn perc_luma(c: vec3f) -> f32 {
  let l = max(0.0, dot(c, LUMA));
  let comp = l / (1.0 + 0.30 * l);
  return pow(clamp(comp, 0.0, 1.0), 0.50);
}

// Softens harsh primaries and lifts crushing blacks into airy pastel hues without washing out
fn pastelize_source(c: vec3f) -> vec3f {
  let clean = max(c, vec3f(0.0));
  let comp = clean / (vec3f(1.0) + clean * 0.45);
  let l = dot(comp, LUMA);
  let soft_sat = mix(vec3f(l), comp, 0.78);
  let shadow_lift = pal_lin(0.04) * 0.45 + vec3f(0.025, 0.018, 0.036);
  return mix(shadow_lift, soft_sat * 0.90 + vec3f(0.028, 0.024, 0.032), 0.88);
}

// ---- Procedural noise & cold-press paper texture ----

fn hash21(p: vec2f) -> f32 {
  let q = fract(p * vec2f(123.34, 456.21));
  let d = dot(q, q + 45.32);
  return fract((q.x + q.y) * d);
}

fn hash22(p: vec2f) -> vec2f {
  let n = h32(bitcast<u32>(i32(p.x * 131.0)), bitcast<u32>(i32(p.y * 257.0)));
  let m = h32(n, 0x6c8e9cf5u);
  return vec2f(f32(n & 0xffffu), f32(m & 0xffffu)) / 65535.0;
}

fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let s = f * f * (3.0 - 2.0 * f);
  let a = hash21(i);
  let b = hash21(i + vec2f(1.0, 0.0));
  let c = hash21(i + vec2f(0.0, 1.0));
  let d = hash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, s.x), mix(c, d, s.x), s.y);
}

// Cold-press watercolour paper tooth + directional cellulose micro-fibres
fn paper_grain(uv: vec2f, boil_step: f32) -> f32 {
  let aspect = u.res_time.w;
  let px = uv * vec2f(aspect, 1.0);
  let jitter = vec2f(boil_step * 17.3, boil_step * 9.7);
  let coarse = vnoise(px * 88.0 + jitter * 0.12);
  let medium = vnoise(px * 225.0 + jitter * 0.28);
  let fib_h = vnoise(vec2f(px.x * 50.0, px.y * 320.0) + jitter * 0.18);
  let fib_d = vnoise(vec2f((px.x + px.y) * 195.0, (px.x - px.y) * 48.0) + jitter * 0.22);
  return coarse * 0.36 + medium * 0.34 + fib_h * 0.17 + fib_d * 0.13;
}

// ---- Optional built-in pastel lo-fi storybook fallback (when no media is picked) ----

fn spec_band(x: f32) -> f32 {
  let idx = clamp(x * 11.0, 0.0, 11.0);
  let i0 = u32(floor(idx));
  let i1 = min(i0 + 1u, 11u);
  let v0 = u.spec[i0 / 4u][i0 % 4u];
  let v1 = u.spec[i1 / 4u][i1 % 4u];
  return mix(v0, v1, fract(idx));
}

struct SceneSample {
  col: vec3f,
  edge: f32,
};

fn fallback_storybook(uv: vec2f, hue_rot: f32, chroma_b: f32) -> SceneSample {
  let t = u.res_time.z;
  let aspect = u.res_time.w;
  let bass = u.audio_a.x;
  let mid = u.audio_a.y;
  let high = u.audio_a.z;
  let chord = u.audio_b.x;
  let hit = u.pop1.x * u.cel_c.y;
  let p = vec2f((uv.x - 0.5) * aspect, uv.y);

  // 1. Pastel sky with clear upper-mid to bright-horizon gradient (spans mid + highlight cel bands)
  let sky_t = clamp(1.0 - uv.y * 1.35, 0.0, 1.0);
  let sky_top = pal_lin_musical(0.28, chroma_b, hue_rot) * 0.52;
  let sky_mid = pal_lin_musical(0.56, chroma_b, hue_rot * 0.7) * 0.72;
  let sky_hor = pal_lin_musical(0.88, chroma_b, hue_rot * 0.4) * 0.96;
  var col = mix(sky_hor, mix(sky_mid, sky_top, smoothstep(0.25, 0.88, sky_t)), smoothstep(0.0, 0.82, sky_t));

  // Luminous cel-shaded pastel sun + breathing concentric harmonic halo rings
  let sun_pos = vec2f(0.28 * aspect + sin(t * 0.14) * 0.05, 0.29 - chord * 0.035 - bass * 0.02);
  let d_sun = length(p - sun_pos);
  let sun_r = 0.105 + 0.024 * bass + 0.020 * hit;
  let sun_disc = 1.0 - smoothstep(sun_r - 0.005, sun_r + 0.005, d_sun);
  let sun_ring1 = 1.0 - smoothstep(0.0, 0.011, abs(d_sun - (sun_r + 0.055 + 0.045 * chord)));
  let sun_ring2 = 1.0 - smoothstep(0.0, 0.009, abs(d_sun - (sun_r + 0.130 + 0.065 * bass + 0.045 * hit)));
  let sun_col = pal_lin_musical(0.96, 1.0, hue_rot * 0.3) * 0.95 + vec3f(0.05, 0.025, 0.0);
  let sun_glow = exp(-d_sun * (4.2 - 1.1 * clamp(chord, 0.0, 1.0))) * (0.14 + 0.22 * chord + 0.14 * hit);
  col += sun_col * sun_glow * 0.45;
  col = mix(col, mix(pal_lin_musical(0.76, chroma_b, hue_rot), sun_col, 0.55), sun_ring1 * (0.26 + 0.42 * chord));
  col = mix(col, pal_lin_musical(0.65, chroma_b, hue_rot), sun_ring2 * (0.16 + 0.38 * bass));
  col = mix(col, sun_col, sun_disc);
  var edge = (1.0 - smoothstep(0.001, 0.0065, abs(d_sun - sun_r))) * 0.85;

  // 2. Distant misty mountain ridge (midtone cel band) reacting gently to spectrum & chords
  let sp = spec_band(clamp(uv.x, 0.0, 1.0));
  let h_far = 0.52
    + 0.054 * sin(uv.x * 5.0 + t * 0.10)
    + 0.028 * sin(uv.x * 11.2 - t * 0.07)
    - 0.045 * chord * sin(uv.x * PI)
    - 0.045 * sp;
  let m_far = smoothstep(h_far - 0.004, h_far + 0.004, uv.y);
  let far_col = mix(pal_lin_musical(0.36, chroma_b, hue_rot) * 0.44, pal_lin_musical(0.48, chroma_b, hue_rot) * 0.52, smoothstep(h_far, h_far + 0.14, uv.y));
  col = mix(col, far_col, m_far);
  edge = mix(edge, 0.0, m_far);
  edge = max(edge, (1.0 - smoothstep(0.001, 0.0055, abs(uv.y - h_far))) * 0.92);

  // 3. Midground pastel hill (rich lower-midtone to shadow transition)
  let h_mid = 0.64
    + 0.044 * sin(uv.x * 3.8 - t * 0.16 + 1.3)
    + 0.018 * cos(uv.x * 8.9 + t * 0.20)
    - 0.036 * bass * (0.35 + 0.65 * sin(uv.x * TAU + 0.5));
  let m_mid = smoothstep(h_mid - 0.004, h_mid + 0.004, uv.y);
  let mid_top = pal_lin_musical(0.58, chroma_b, hue_rot) * 0.36;
  let mid_bot = pal_lin_musical(0.18, chroma_b, hue_rot) * 0.16;
  let mid_shade = mix(mid_top, mid_bot, smoothstep(h_mid + 0.01, h_mid + 0.10, uv.y));
  col = mix(col, mid_shade, m_mid);
  edge = mix(edge, 0.0, m_mid);
  edge = max(edge, (1.0 - smoothstep(0.001, 0.006, abs(uv.y - h_mid))) * 1.0);

  // 4. Serene reflective pastel lake (mid band with highlight sun-shimmer ribbons)
  let water_y = 0.76 + 0.005 * sin(uv.x * 7.5 + t * 0.38);
  let m_water = smoothstep(water_y - 0.003, water_y + 0.003, uv.y);
  let wy = clamp((uv.y - water_y) / max(0.01, 1.0 - water_y), 0.0, 1.0);
  let ripple = sin(wy * 44.0 - t * 2.2 + sin(uv.x * 15.0 + t * 0.55) * 1.4);
  let sun_ref = exp(-abs(p.x - sun_pos.x) * (4.6 - 1.4 * wy)) * smoothstep(0.20, 0.80, ripple * 0.5 + 0.5);
  var water_col = mix(pal_lin_musical(0.54, chroma_b, hue_rot) * 0.54, pal_lin_musical(0.22, chroma_b, hue_rot) * 0.22, wy * 0.85);
  water_col = mix(water_col, sun_col, sun_ref * (0.55 + 0.35 * high + 0.30 * hit));
  col = mix(col, water_col, m_water);
  edge = mix(edge, 0.0, m_water);
  edge = max(edge, (1.0 - smoothstep(0.001, 0.005, abs(uv.y - water_y))) * 0.90);

  // 5. Cosy dark-plum foreground hillside silhouette (shadow cel band)
  let h_fg = 0.87 + 0.045 * cos(uv.x * 3.3 + 0.25) - 0.024 * mid * sin(uv.x * 6.5 + t * 0.25);
  let m_fg = smoothstep(h_fg - 0.004, h_fg + 0.004, uv.y);
  let fg_col = mix(pal_lin_musical(0.10, chroma_b, hue_rot) * 0.14, pal_lin_musical(0.04, chroma_b, hue_rot) * 0.07, smoothstep(h_fg, 1.0, uv.y));
  col = mix(col, fg_col, m_fg);
  edge = mix(edge, 0.0, m_fg);
  edge = max(edge, (1.0 - smoothstep(0.001, 0.006, abs(uv.y - h_fg))) * 1.05);

  // Stylized lo-fi sakura tree canopy puffs in foreground left corner (occludes background lines cleanly!)
  let b1 = length(p - vec2f(-0.42 * aspect, 0.83)) - (0.135 + 0.014 * bass);
  let b2 = length(p - vec2f(-0.31 * aspect, 0.88)) - (0.105 + 0.012 * mid);
  let b3 = length(p - vec2f(-0.48 * aspect, 0.91)) - 0.12;
  let db = min(min(b1, b2), b3);
  let m_bush = 1.0 - smoothstep(-0.004, 0.004, db);
  let bush_lit = smoothstep(0.86, 0.72, uv.y);
  let bush_col = mix(pal_lin_musical(0.08, chroma_b, hue_rot) * 0.12, pal_lin_musical(0.58, chroma_b, hue_rot) * 0.42, bush_lit);
  col = mix(col, bush_col, m_bush);
  edge = mix(edge, 0.0, m_bush);
  edge = max(edge, (1.0 - smoothstep(0.001, 0.007, abs(db))) * 1.05);

  return SceneSample(col, edge);
}

// ---- Edge-preserving 5-tap prefilter & thin edge detector on media ----

fn sample_bilateral(uv: vec2f, px: vec2f) -> vec3f {
  let c0 = textureSampleLevel(srcTex, samp, uv, 0.0).rgb;
  let d = px * 1.5;
  let c1 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f( d.x,  d.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  let c2 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f(-d.x,  d.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  let c3 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f( d.x, -d.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  let c4 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f(-d.x, -d.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;

  let w1 = exp(-dot(c1 - c0, c1 - c0) * 18.0) * 0.65;
  let w2 = exp(-dot(c2 - c0, c2 - c0) * 18.0) * 0.65;
  let w3 = exp(-dot(c3 - c0, c3 - c0) * 18.0) * 0.65;
  let w4 = exp(-dot(c4 - c0, c4 - c0) * 18.0) * 0.65;
  return (c0 + c1 * w1 + c2 * w2 + c3 * w3 + c4 * w4) / (1.0 + w1 + w2 + w3 + w4);
}

fn detect_thin_edge(uv: vec2f, px: vec2f) -> f32 {
  let d = px * u.cel_b.x; // outline_width in pixels
  let cl = textureSampleLevel(srcTex, samp, clamp(uv - vec2f(d.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  let cr = textureSampleLevel(srcTex, samp, clamp(uv + vec2f(d.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  let cu = textureSampleLevel(srcTex, samp, clamp(uv - vec2f(0.0, d.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
  let cd = textureSampleLevel(srcTex, samp, clamp(uv + vec2f(0.0, d.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;

  let gx_l = perc_luma(cr) - perc_luma(cl);
  let gy_l = perc_luma(cd) - perc_luma(cu);
  let gx_c = length(sqrt(max(cr, vec3f(0.0))) - sqrt(max(cl, vec3f(0.0))));
  let gy_c = length(sqrt(max(cd, vec3f(0.0))) - sqrt(max(cu, vec3f(0.0))));
  var e = sqrt(gx_l * gx_l + gy_l * gy_l) * 1.85 + sqrt(gx_c * gx_c + gy_c * gy_c) * 0.78;

  if (u.cel_c.w > 0.5) {
    let me = length(textureSampleLevel(edgesTex, samp, uv, 0.0).xy);
    e += me * 0.45 * smoothstep(0.03, 0.14, e);
  }
  return e;
}

// ---- Slow drifting cel-shaded pastel cumulus clouds ----

fn cloud_density(q: vec2f, t: f32) -> f32 {
  let p = q + vec2f(t * 0.026, 0.0);
  let n1 = vnoise(p * vec2f(1.35, 2.5));
  let n2 = vnoise(p * vec2f(2.9, 4.4) + vec2f(4.2, -1.7));
  let n3 = vnoise(p * vec2f(5.8, 7.2) + vec2f(-2.1, 3.3));
  return n1 * 0.54 + n2 * 0.31 + n3 * 0.15;
}

fn render_clouds(uv: vec2f, col: vec3f, ink_col: vec3f, is_fallback: bool, hue_rot: f32) -> vec3f {
  let amt = u.cel_b.z;
  if (amt <= 0.001) { return col; }
  let t = u.res_time.z;
  let aspect = u.res_time.w;
  let chord = u.audio_b.x;
  let bass = u.audio_a.x;

  // Frame clouds gracefully in the upper sky and outer corners so photos/videos remain clear
  let top_zone = 1.0 - smoothstep(0.08, 0.46, uv.y);
  let edge_zone = smoothstep(0.38, 0.80, length((uv - 0.5) * vec2f(1.08, 1.35)));
  let mask_zone = select(clamp(top_zone * 0.90 + edge_zone * 0.35, 0.0, 1.0), 1.0 - smoothstep(0.22, 0.56, uv.y), is_fallback);

  let q1 = vec2f(uv.x * aspect, uv.y * 1.45);
  let drift_t = t * (1.0 + 0.12 * chord);
  let d1 = cloud_density(q1, drift_t);
  let d1_up = cloud_density(q1 + vec2f(0.0, -0.032), drift_t);
  let thresh = 0.57 - 0.055 * amt - 0.025 * chord;
  let shape = smoothstep(thresh, thresh + 0.032, d1);
  // Delicate thin pastel contour along cloud edge
  let c_edge = (1.0 - smoothstep(0.0, 0.028, abs(d1 - thresh - 0.012))) * 0.72;
  // Distinct two-tone cel cloud shading: sunlit cream crown + soft lavender-rose belly
  let lit_band = smoothstep(-0.018, 0.038, d1 - d1_up);
  let c_shadow = pal_lin_musical(0.42, 1.05, hue_rot) * 0.82;
  let c_light = mix(pal_lin_musical(0.92, 1.0, hue_rot * 0.4), vec3f(0.86, 0.82, 0.78), 0.30) * (0.90 + 0.10 * chord + 0.06 * bass);
  var cloud_col = mix(c_shadow, c_light, lit_band);
  cloud_col = mix(cloud_col, mix(ink_col, pal_lin(0.20), 0.42), c_edge * 0.58);

  let alpha = shape * mask_zone * clamp(amt * 0.62, 0.0, 0.80);
  return mix(col, cloud_col, alpha);
}

// ---- Slow drifting sakura / pastel petals (3 parallax cell layers, O(1)) ----

fn petal_layer(uv: vec2f, scale: f32, speed: vec2f, seed_off: f32, col_in: vec3f, ink_col: vec3f, alpha_scale: f32, hue_rot: f32) -> vec3f {
  let t = u.res_time.z;
  let aspect = u.res_time.w;
  let chord = u.audio_b.x;
  let hit = u.pop1.x * u.cel_c.y;
  let high = u.audio_a.z;

  // Diagonal lo-fi breeze with gentle sinusoidal sway
  let sway_x = sin(t * 0.65 + uv.y * 4.8 + seed_off) * (0.048 + 0.025 * chord);
  let p = (vec2f(uv.x * aspect, uv.y) + vec2f(sway_x, 0.0) - speed * t) * scale + vec2f(seed_off * 3.7, seed_off * 1.9);
  let cell = floor(p);
  let f = fract(p) - 0.5;

  let rnd = hash22(cell + vec2f(seed_off * 13.0, seed_off * 29.0));
  if (rnd.x > 0.42 + 0.14 * clamp(u.cel_b.w, 0.0, 1.5)) { return col_in; }

  let rnd2 = hash22(cell + vec2f(71.3, 19.7 + seed_off));
  let center = (rnd - 0.5) * 0.40 + vec2f(sin(t * (1.1 + rnd2.x) + rnd2.y * TAU), cos(t * (0.9 + rnd2.y) + rnd2.x * TAU)) * 0.08;
  var q = f - center;

  let ang = t * (0.6 + rnd2.x * 1.1) * select(-1.0, 1.0, rnd2.y > 0.5) + rnd.y * TAU;
  let ca = cos(ang);
  let sa = sin(ang);
  q = vec2f(q.x * ca - q.y * sa, q.x * sa + q.y * ca);
  let flutter = 0.50 + 0.50 * abs(cos(t * (1.4 + rnd2.y * 1.2) + rnd.x * TAU));
  q.x /= max(0.38, flutter);

  // Crisp notched sakura petal SDF
  let size = 0.110 + 0.068 * rnd2.x;
  let qp = q / size;
  let notch = 0.24 * exp(-qp.x * qp.x * 13.0) * smoothstep(0.0, 0.6, qp.y);
  let d = length(vec2f(qp.x * 1.42, qp.y + notch)) - 0.72;

  let fill = 1.0 - smoothstep(-0.08, 0.08, d);
  if (fill <= 0.001) { return col_in; }

  let rim = 1.0 - smoothstep(0.0, 0.16, abs(d));
  let p_tint = pal_lin_musical(0.54 + 0.38 * rnd2.y, 1.18, hue_rot);
  let p_shade = mix(p_tint, pal_lin(0.95), smoothstep(-0.5, 0.5, qp.y) * 0.48 + 0.22 * high + 0.24 * hit);
  let petal_col = mix(p_shade, mix(ink_col, pal_lin(0.14), 0.38), rim * 0.65);

  return mix(col_in, petal_col, fill * alpha_scale);
}

// ---- Bright onset pastel sparkle pops & expanding watercolour bokeh rings ----

fn onset_burst(uv: vec2f, hit: f32, age: f32, seed: f32, hue_rot: f32) -> vec3f {
  if (hit <= 0.003) { return vec3f(0.0); }
  let aspect = u.res_time.w;
  let p = vec2f(uv.x * aspect, uv.y);
  var acc = vec3f(0.0);

  // 5 crisp pastel anime 4-point sparkles + soft expanding watercolour rings seeded by onset tick
  for (var i = 0; i < 5; i++) {
    let fi = f32(i);
    let h = hash22(vec2f(seed + fi * 19.3, seed * 0.37 + fi * 41.7));
    let pos = vec2f((0.10 + 0.80 * h.x) * aspect, 0.12 + 0.76 * h.y);
    let q = p - pos;
    let r = length(q);

    // Expanding crisp pastel halo ring
    let ring_r = 0.022 + age * (0.16 + 0.09 * h.y);
    let ring = (1.0 - smoothstep(0.0, 0.015, abs(r - ring_r))) * (1.0 - age) * hit;

    // 4-point anime diamond sparkle star
    let star_s = (0.042 + 0.048 * h.x) * sin(clamp(age, 0.0, 1.0) * PI);
    let star_core = exp(-r * 24.0 / max(0.02, star_s * 16.0));
    let ray_h = exp(-abs(q.y) * 125.0) * exp(-abs(q.x) * 16.0 / max(0.02, star_s * 18.0));
    let ray_v = exp(-abs(q.x) * 125.0) * exp(-abs(q.y) * 16.0 / max(0.02, star_s * 18.0));
    let star = clamp((star_core * 0.80 + (ray_h + ray_v) * 1.05) * hit * 1.25, 0.0, 1.4);

    let c_pop = mix(pal_lin_musical(0.60 + 0.34 * h.x, 1.25, hue_rot), vec3f(0.96, 0.90, 0.80), 0.32);
    acc += c_pop * (ring * 0.58 + star * 0.92);
  }
  return acc;
}

@fragment fn fs_pastel(in: VOut) -> @location(0) vec4f {
  let res = max(u.res_time.xy, vec2f(1.0));
  let px = 1.0 / res;
  let t = u.res_time.z;
  let aspect = u.res_time.w;

  let bass = u.audio_a.x;
  let mid = u.audio_a.y;
  let high = u.audio_a.z;
  let chord = u.audio_b.x;
  let warmth = u.audio_b.y;
  let hit1 = u.pop1.x;
  let age1 = u.pop1.y;
  let seed1 = u.pop1.z;
  let beat_pulse = u.pop1.w;
  let hit2 = u.pop2.x;
  let age2 = u.pop2.y;
  let seed2 = u.pop2.z;

  let bands = clamp(u.cel_a.x, 2.0, 7.0);
  let pastel_mix = clamp(u.cel_a.y, 0.0, 1.0);
  let softness = clamp(u.cel_a.z, 0.02, 0.45);
  let outline_amt = max(0.0, u.cel_a.w);
  let paper_amt = max(0.0, u.cel_b.y);
  let petals_amt = max(0.0, u.cel_b.w);
  let bloom_amt = max(0.0, u.cel_c.x);
  let pop_amt = max(0.0, u.cel_c.y);
  let is_fallback = u.cel_c.z > 0.5;

  // Musical OKLab color breathing: chords & bass enrich chroma and gently warm/rotate pastel hue
  let chroma_boost = 0.90 + 0.34 * clamp(chord, 0.0, 1.2) + 0.22 * bass + 0.16 * hit1 * min(pop_amt, 1.2);
  let hue_rot = clamp((chord * 0.32 + warmth * 0.22 + bass * 0.16 - 0.10), -0.35, 0.45);

  // Playful subtle elastic zoom bounce on onset pops
  let bounce = 1.0 - 0.028 * min(pop_amt, 1.5) * (hit1 * sin(clamp(age1, 0.0, 1.0) * PI)) - 0.015 * beat_pulse;
  let uv = clamp((in.uv - 0.5) * bounce + 0.5, vec2f(0.0), vec2f(1.0));

  // Slow lo-fi paper-boil step (~5 fps + bar pulse for subtle hand-drawn cel animation charm)
  let boil_step = floor(t * 4.5 + floor(u.audio_b.w) * 0.5);
  let grain = paper_grain(uv, boil_step);

  // 1. Sample subject (picked media / input tex, or built-in pastel storybook fallback)
  var base_rgb: vec3f;
  var edge_raw: f32;
  var wide_glow_src: vec3f;

  if (is_fallback) {
    let fb = fallback_storybook(uv, hue_rot, chroma_boost);
    base_rgb = fb.col;
    edge_raw = fb.edge;
    wide_glow_src = fb.col;
  } else {
    base_rgb = sample_bilateral(uv, px);
    edge_raw = detect_thin_edge(uv, px);
    let bd = px * (7.0 + 4.5 * clamp(chord, 0.0, 1.2));
    let g1 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f( bd.x,  bd.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
    let g2 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f(-bd.x,  bd.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
    let g3 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f( bd.x, -bd.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
    let g4 = textureSampleLevel(srcTex, samp, clamp(uv + vec2f(-bd.x, -bd.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb;
    wide_glow_src = (g1 + g2 + g3 + g4) * 0.25;
  }

  // 2. Soft 3-band (or N-band) pastel cel quantization with preserved tonal separation
  var src_luma = perc_luma(base_rgb);
  if (u.flags.x > 0.5 && !is_fallback) {
    let media_luma = clamp(textureSampleLevel(lumaTex, samp, uv, 0.0).r, 0.0, 1.0);
    src_luma = mix(src_luma, media_luma, 0.28);
  }
  let paper_wobble = (grain - 0.5) * 0.042 * paper_amt;
  // Gentle bounded tonal lift so bands breathe dynamically without collapsing into one flat band
  let music_lift = clamp((chord - 0.30) * 0.11 + (bass - 0.25) * 0.07 + hit1 * min(pop_amt, 1.2) * 0.07, -0.05, 0.13);
  let tone = clamp(src_luma + paper_wobble + music_lift, 0.0, 0.998);

  let scaled = tone * bands;
  let band_idx = floor(scaled);
  let band_frac = fract(scaled);
  let band_step = smoothstep(1.0 - softness, 1.0, band_frac);
  let band_val = clamp((band_idx + band_step + 0.5) / bands, 0.08, 0.94);

  // Curated pastel tone stop (rich shadow -> vibrant pastel midtone -> warm cream highlight)
  let pal_pos = clamp(band_val + warmth * 0.06, 0.04, 0.96);
  let pal_band = pal_lin_musical(pal_pos, chroma_boost, hue_rot);
  let src_pastel = pastelize_source(base_rgb);
  let src_l_safe = max(0.08, perc_luma(src_pastel));
  // Distinct linear luminance per band so 3 bands always read clearly (0.11 -> 0.36 -> 0.72)
  let target_l = mix(0.11, 0.74, band_val * band_val * 0.55 + band_val * 0.45);
  let src_cel = clamp(src_pastel * (target_l / src_l_safe), vec3f(0.03), vec3f(0.84));

  var col = mix(src_cel, pal_band * mix(0.55, 0.88, band_val), pastel_mix);

  // Subtle gouache edge along cel band seams
  let seam = 1.0 - smoothstep(0.0, 0.16, abs(band_frac - 0.5 * (2.0 - softness)));

  // 3. Gentle bloom that breathes with the chords (highlight-weighted so shadows never wash out!)
  let breath = 0.14 + 0.68 * clamp(chord, 0.0, 1.2) + 0.28 * bass;
  let glow_l = perc_luma(wide_glow_src);
  let hi_mask = smoothstep(0.32, 0.82, glow_l);
  let hi_glow = pastelize_source(wide_glow_src) * hi_mask * 0.42;
  // Soft sunlit pastel aura breathing from upper-right sky — kept subtle & chromatic, not milky fog
  let aura_d = length((uv - vec2f(0.62, 0.28)) * vec2f(aspect * 0.75, 1.0));
  let aura = exp(-aura_d * (2.8 - 0.6 * clamp(chord, 0.0, 1.0))) * (0.06 + 0.16 * clamp(chord, 0.0, 1.2));
  let bloom_tint = pal_lin_musical(0.76, chroma_boost * 1.08, hue_rot * 0.8);
  col += (hi_glow + bloom_tint * aura) * min(bloom_amt, 1.6) * breath * 0.46;

  // 4. Thin coloured ink outlines — applied AFTER base bloom so linework stays crisp & rich!
  let ink_base = pal_lin_musical(0.02, 1.15, hue_rot * 0.5) * 0.46 + vec3f(0.032, 0.016, 0.044);
  // On onsets & bass, ink warms into a richer berry-plum / dusty-rose accent (still dark & readable!)
  let ink_accent = pal_lin_musical(0.26, 1.35, hue_rot + 0.35) * 0.42 + vec3f(0.04, 0.015, 0.03);
  let ink_col = mix(mix(ink_base, src_cel * 0.34, 0.22), ink_accent, clamp(hit1 * min(pop_amt, 1.2) * 0.55 + high * 0.22, 0.0, 0.65));
  let edge_thresh = 0.105 - 0.022 * bass + (grain - 0.5) * 0.020 * paper_amt;
  let line_mask = smoothstep(edge_thresh, edge_thresh + 0.105, edge_raw);
  let thin_seam = seam * 0.24 * smoothstep(0.03, 0.18, edge_raw + 0.07);
  let total_ink = clamp((line_mask + thin_seam) * outline_amt * 0.82, 0.0, 0.90);
  col = mix(col, ink_col, total_ink);

  // 5. Slow drifting cel-shaded pastel clouds
  col = render_clouds(uv, col, ink_col, is_fallback, hue_rot);

  // 6. Slow drifting sakura / pastel petals (3 parallax layers)
  if (petals_amt > 0.001) {
    let p_a = clamp(petals_amt * 0.82, 0.0, 0.96);
    col = petal_layer(uv, 3.6, vec2f(0.055, 0.036), 1.3, col, ink_col, p_a * 0.68, hue_rot);
    col = petal_layer(uv, 5.8, vec2f(0.078, 0.054), 4.7, col, ink_col, p_a * 0.82, hue_rot);
    col = petal_layer(uv, 8.6, vec2f(0.108, 0.072), 9.1, col, ink_col, p_a * 0.94, hue_rot);
  }

  // 7. Bright pastel pops on onsets (crisp 4-point sparkles, pastel bokeh rings & highlight pop)
  if (pop_amt > 0.001) {
    let p_clamp = min(pop_amt, 1.6);
    let bursts = onset_burst(uv, hit1, age1, seed1, hue_rot) + onset_burst(uv, hit2 * 0.7, age2, seed2, hue_rot);
    col += bursts * p_clamp * 0.72;
    // Highlight-preserving onset pop: lifts mid/bright pastel colors without washing dark ink out
    let pop_env = clamp((hit1 + hit2 * 0.4) * p_clamp, 0.0, 1.2);
    let pop_tint = pal_lin_musical(0.74, 1.22, hue_rot + 0.2);
    let hi_keep = smoothstep(0.06, 0.45, dot(col, LUMA));
    col += (col * 0.24 + pop_tint * 0.07) * pop_env * hi_keep;
  }

  // 8. Cold-press paper texture & soft lo-fi framing
  let paper_mod = 1.0 + (grain - 0.5) * 0.16 * paper_amt;
  col *= paper_mod;
  let vig = smoothstep(0.48, 1.18, length((uv - 0.5) * vec2f(1.04, 1.14)));
  let edge_tint = pal_lin_musical(0.16, 0.9, hue_rot) * 0.55 + vec3f(0.10, 0.08, 0.12);
  col = mix(col, mix(col * 0.86, edge_tint, 0.24), vig * (0.26 + 0.10 * paper_amt));

  // Soft pastel highlight knee: keeps vibrant pastel chroma and prevents blown-out white frames
  let peak = max(max(col.r, col.g), col.b);
  if (peak > 0.78) {
    let target_peak = 0.78 + (peak - 0.78) / (1.0 + (peak - 0.78) * 3.6);
    col *= target_peak / peak;
  }

  return vec4f(clamp(col, vec3f(0.0), vec3f(0.95)), 1.0);
}
