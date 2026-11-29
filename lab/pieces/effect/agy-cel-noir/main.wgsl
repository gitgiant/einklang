// agy-cel-noir: Graphic-novel ink noir cel shading over media/scene imagery.
// High-contrast 2..6-tone black-and-white cel ink + selective bass-pulsing spot colour,
// heavy dry-brush calligraphic outlines from edges, beat-sweeping venetian-blind light bars,
// slanted noir rain catching the light shafts, diagonal cross-hatching, and 35mm film grain.

const LUMA_W = vec3f(0.2126, 0.7152, 0.0722);

fn h11(p: f32) -> f32 {
  var x = fract(p * 0.1031);
  x *= x + 33.33;
  x *= x + x;
  return fract(x);
}

fn h21(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn vnoise(p: vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  let a = h21(i);
  let b = h21(i + vec2f(1.0, 0.0));
  let c = h21(i + vec2f(0.0, 1.0));
  let d = h21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn rot2(p: vec2f, a: f32) -> vec2f {
  let c = cos(a);
  let s = sin(a);
  return vec2f(c * p.x - s * p.y, s * p.x + c * p.y);
}

fn percep_luma(c: vec3f) -> f32 {
  return sqrt(clamp(dot(max(c, vec3f(0.0)), LUMA_W), 0.0, 1.5));
}

// Single slanted rain layer: returns streak intensity 0..1
fn rain_layer(p: vec2f, cols: f32, speed: f32, density: f32, streak_len: f32, seed: f32, t: f32) -> f32 {
  let col = floor(p.x * cols);
  let fx = fract(p.x * cols);
  let rnd_a = h21(vec2f(col, seed));
  let rnd_b = h21(vec2f(col + 17.3, seed * 1.7 + 3.1));
  let col_speed = speed * (0.72 + 0.58 * rnd_a);
  let y_scroll = p.y * (1.8 + 1.4 * rnd_b) - t * col_speed + rnd_a * 11.0;
  let cell = floor(y_scroll);
  let fy = fract(y_scroll);
  let is_drop = step(1.0 - clamp(density, 0.0, 0.95), h21(vec2f(col, cell + seed * 19.0)));
  let x_pos = 0.22 + 0.56 * h21(vec2f(col * 1.3, cell + seed * 7.0));
  let x_w = 0.08 + 0.055 * rnd_b;
  let x_mask = smoothstep(x_w, 0.0, abs(fx - x_pos));
  let y_head = smoothstep(0.0, 0.07, fy) * smoothstep(streak_len, 0.04, fy);
  return is_drop * x_mask * y_head;
}

fn shade(uv: vec2f) -> vec4f {
  let res = max(resolution(), vec2f(1.0));
  let asp = aspect();
  let t = time();

  // Audio drivers: calm & shadowy on silence, stark & punchy on beats
  let b_raw = bass();
  let mid_raw = (band(4) + band(5) + band(6) + band(7)) * 0.25;
  let hi_raw = (band(10) + band(11) + band(12) + band(13)) * 0.25;
  let rms_raw = rms();
  let ons = onset();
  let ph = phase();
  let energy = clamp(rms_raw * 1.25 + b_raw * 0.65, 0.0, 1.5);
  let beat_kick = pow(max(1.0 - ph, 0.0), 2.8) * b_raw;
  let bass_e = clamp(b_raw * 1.35 + beat_kick * 0.55, 0.0, 1.75);
  let hit = max(ons, beat_kick * 0.9);

  // Subtle 35mm projector gate weave + beat-synced camera punch
  let film_tick = floor(t * 24.0);
  let weave = vec2f(
    (h11(film_tick * 1.17) - 0.5) * 0.0012,
    (h11(film_tick * 2.31 + 5.7) - 0.5) * 0.0015
  ) * p_grain();
  let punch_zoom = 1.0 + 0.032 * bass_e + 0.018 * ons;
  let q_uv = clamp((uv - 0.5) / punch_zoom + 0.5 + weave, vec2f(0.001), vec2f(0.999));

  // Sample source media and optional core-media luma
  let src = max(tex_in(q_uv).rgb, vec3f(0.0));
  let src_l = percep_luma(src);
  let mask_l = tex_luma(q_uv).r;
  let lum = max(mask_l, src_l);

  // Aspect-corrected centered coordinates
  let p = (q_uv - 0.5) * vec2f(asp, 1.0);

  // ---------------------------------------------------------------------------
  // 1. Venetian-blind light bars sweeping with the beat
  // ---------------------------------------------------------------------------
  let blind_str = p_blinds();
  let sway = p_blinds_angle() + 0.04 * sin(t * 0.30) + 0.035 * mid_raw;
  let bp = rot2(p, sway);
  // Perspective fan as light slices from a high noir office window
  let fan_y = bp.y * (1.0 + 0.16 * bp.x);
  // Seamless beat-stepped sweep: bar() + eased phase wraps by exact integer 4 (*0.5 = 2 slats/bar)
  let beat_step = bar() + smoothstep(0.0, 0.86, pow(clamp(ph, 0.0, 1.0), 0.55));
  let slat_phase = fract(fan_y * 5.2 - beat_step * 0.5 - t * 0.05);
  // Narrow moody slats on silence; wide sweeping chiaroscuro light bars on bass/beats
  let aperture = clamp(0.24 + 0.34 * bass_e + 0.14 * hit + 0.12 * rms_raw, 0.18, 0.80);
  let soft_edge = 0.042 + 0.02 * (1.0 - clamp(energy, 0.0, 1.0));
  let bar_open = smoothstep(0.0, soft_edge, slat_phase)
               * (1.0 - smoothstep(aperture - soft_edge, aperture + soft_edge, slat_phase));
  // Subtle vertical window mullion crossing the slats
  let mullion_x = bp.x + 0.16 - 0.06 * sin(t * 0.18);
  let mullion = 1.0 - 0.58 * smoothstep(0.036, 0.010, abs(mullion_x));
  let blind_mask = clamp(bar_open * mullion, 0.0, 1.0);
  // Dramatic chiaroscuro modulation: deep shadow slats vs crisp bright key light
  let shadow_floor = mix(0.26, 0.34, clamp(rms_raw, 0.0, 1.0));
  let key_boost = 1.12 + 0.54 * bass_e + 0.30 * hit;
  let blind_light = mix(1.0, mix(shadow_floor, key_boost, blind_mask), clamp(blind_str * 0.88, 0.0, 1.0));

  // ---------------------------------------------------------------------------
  // 2. Selective Sin City Spot-Colour Isolation (keeps B&W dominant!)
  // ---------------------------------------------------------------------------
  let spot_col = max(p_spot_color(), vec3f(0.01));
  let spot_mix = p_spot_mix();
  let cmax = max(src.r, max(src.g, src.b));
  let cmin = min(src.r, min(src.g, src.b));
  let chroma = (cmax - cmin) / (cmax + 0.045);
  // Compare chromaticity in sRGB-perceptual space so hue selectivity is tight and accurate
  let src_p = sqrt(src);
  let spot_p = sqrt(spot_col);
  let src_c = src_p - vec3f((src_p.r + src_p.g + src_p.b) * 0.33333);
  let spot_c = spot_p - vec3f((spot_p.r + spot_p.g + spot_p.b) * 0.33333);
  let hue_align = dot(src_c, spot_c) / (length(src_c) * length(spot_c) + 1e-4);

  // Hand-inked paper tooth at transitions
  let tooth = (vnoise(p * 135.0) - 0.5) * 0.065;

  // Tight hue-matched key: selects pixels truly matching the spot colour (e.g. red ball, red lips, sunset crimson)
  // Also requires clear saturation and excludes near-white desaturated areas
  let hue_lo = clamp(0.68 - 0.14 * spot_mix - 0.08 * bass_e, 0.32, 0.84);
  let hue_key = smoothstep(hue_lo, hue_lo + 0.18, hue_align)
              * smoothstep(0.30, 0.56, chroma)
              * smoothstep(0.14, 0.34, lum);
  // Warm/red dominance boost when spot_color is warm, so warm red/orange focal objects pop cleanly
  let warm_dom = smoothstep(0.12, 0.42, (src_p.r - max(src_p.g, src_p.b))) * step(0.45, spot_p.r - spot_p.b);
  let spot_raw = max(hue_key, hue_key * 0.45 + warm_dom * 0.92 * smoothstep(0.28, 0.52, chroma)) * clamp(spot_mix, 0.0, 1.5);
  let spot_mask = smoothstep(0.46, 0.64, spot_raw + tooth);

  // ---------------------------------------------------------------------------
  // 3. Stark Black-and-White Cel Ink Quantization (2..6 bands) + Cross-Hatching
  // ---------------------------------------------------------------------------
  let lit_lum = lum * blind_light;
  // Threshold opens cleanly on bass/beats while keeping deep shadows pitch-black
  let thresh = clamp(p_threshold() - 0.075 * bass_e - 0.045 * rms_raw - 0.03 * hit, 0.25, 0.82);
  let contrast = 3.6 + 1.2 * clamp(energy, 0.0, 1.0);
  let tone_cont = clamp((lit_lum - thresh) * contrast + 0.5, 0.0, 1.0);

  let n_bands = clamp(floor(p_bands() + 0.5), 2.0, 6.0);
  let steps = n_bands - 1.0;
  let toothed_tone = clamp(tone_cont + tooth * 0.9, 0.0, 1.0);
  let scaled = toothed_tone * steps;
  let band_idx = floor(scaled);
  let band_frac = fract(scaled);
  let cel_val = clamp((band_idx + smoothstep(0.45, 0.55, band_frac)) / steps, 0.0, 1.0);

  // Graphic-novel diagonal pen cross-hatching in midtone / shadow edges
  let hatch_str = p_hatch();
  let hp1 = rot2(p * 125.0, 0.72);
  let hp2 = rot2(p * 112.0, -0.82);
  let h_wobble = (vnoise(p * 26.0) - 0.5) * 0.30;
  let line1 = smoothstep(0.32, 0.46, abs(fract(hp1.x + h_wobble) - 0.5));
  let line2 = smoothstep(0.34, 0.48, abs(fract(hp2.x - h_wobble) - 0.5));
  let mid_zone = smoothstep(0.14, 0.34, tone_cont) * (1.0 - smoothstep(0.48, 0.74, tone_cont));
  let deep_zone = smoothstep(0.06, 0.24, tone_cont) * (1.0 - smoothstep(0.28, 0.48, tone_cont));
  let hatch_ink = clamp((mid_zone * (1.0 - line1) * 0.85 + deep_zone * (1.0 - line2) * 0.60) * hatch_str, 0.0, 0.94);

  // ---------------------------------------------------------------------------
  // 4. Heavy Calligraphic Brush Outlines from Edges
  // ---------------------------------------------------------------------------
  let ink_w = p_ink();
  let px = 1.0 / res;
  let dil_r = (1.15 + 1.45 * ink_w + 0.60 * bass_e) * px;

  let e0 = tex_edges(q_uv).xy;
  let e1 = tex_edges(clamp(q_uv + vec2f( dil_r.x,  dil_r.y), vec2f(0.001), vec2f(0.999))).xy;
  let e2 = tex_edges(clamp(q_uv + vec2f(-dil_r.x,  dil_r.y), vec2f(0.001), vec2f(0.999))).xy;
  let e3 = tex_edges(clamp(q_uv + vec2f( dil_r.x, -dil_r.y), vec2f(0.001), vec2f(0.999))).xy;
  let e4 = tex_edges(clamp(q_uv + vec2f(-dil_r.x, -dil_r.y), vec2f(0.001), vec2f(0.999))).xy;
  let ext_mag = max(length(e0), max(max(length(e1), length(e2)), max(length(e3), length(e4))));

  // Local luma gradient fallback (when edges port is unwired or on fine features)
  let gr = (1.3 + 0.8 * ink_w) * px;
  let l_r = percep_luma(tex_in(clamp(q_uv + vec2f( gr.x, 0.0), vec2f(0.001), vec2f(0.999))).rgb);
  let l_l = percep_luma(tex_in(clamp(q_uv + vec2f(-gr.x, 0.0), vec2f(0.001), vec2f(0.999))).rgb);
  let l_d = percep_luma(tex_in(clamp(q_uv + vec2f(0.0,  gr.y), vec2f(0.001), vec2f(0.999))).rgb);
  let l_u = percep_luma(tex_in(clamp(q_uv + vec2f(0.0, -gr.y), vec2f(0.001), vec2f(0.999))).rgb);
  let loc_grad = vec2f(l_r - l_l, l_d - l_u);
  let loc_mag = length(loc_grad) * 1.5;

  let grad = select(loc_grad, e0, length(e0) > 0.015);
  let g_ang = atan2(grad.y, grad.x);
  // Calligraphic flat-brush nib modulation + dry-brush bristle grain
  let nib = 0.72 + 0.44 * abs(sin(g_ang - 0.62));
  let bristle_p = rot2(p * 64.0, g_ang);
  let dry_brush = 0.78 + 0.44 * vnoise(vec2f(bristle_p.x * 2.2, bristle_p.y * 0.45));

  let cel_rim = smoothstep(0.08, 0.0, abs(band_frac - 0.5)) * 0.26;
  let edge_raw = (max(ext_mag * 2.25, loc_mag) * nib * dry_brush + cel_rim) * ink_w * (1.0 + 0.25 * hit);
  let brush_ink = smoothstep(0.18, 0.44, edge_raw);

  // Sin City white scratchboard rim highlight along lit edges of pitch-black silhouettes
  let light_dir = normalize(vec2f(cos(sway - 1.57), sin(sway - 1.57)));
  let facing_light = smoothstep(0.15, 0.72, dot(grad / (length(grad) + 1e-4), light_dir));
  let white_rim = smoothstep(0.28, 0.62, edge_raw) * facing_light * (0.35 + 0.65 * blind_mask) * (1.0 - cel_val) * (0.45 + 0.75 * bass_e);

  // ---------------------------------------------------------------------------
  // 5. Stark Ink Paper + Bass-Pulsing Spot Colour Composition
  // ---------------------------------------------------------------------------
  // Deep rich obsidian sumi ink and crisp high-contrast graphic-novel paper white
  let ink_black = vec3f(0.0035, 0.0035, 0.005);
  let paper_white = vec3f(1.22, 1.19, 1.13) * (0.72 + 0.42 * rms_raw + 0.34 * bass_e + 0.24 * hit);

  var bw = mix(ink_black, paper_white, cel_val);
  // Carve crisp black cross-hatching into mid/lit ink
  bw = mix(bw, ink_black, hatch_ink * smoothstep(0.10, 0.32, cel_val));
  // Subtle dusty atmospheric haze ONLY in open venetian light shafts (keeps shadows true black!)
  let shaft_haze = blind_mask * clamp(blind_str, 0.0, 1.2) * (0.009 + 0.022 * bass_e + 0.015 * hit);
  bw += vec3f(shaft_haze * 0.96, shaft_haze * 0.95, shaft_haze * 0.92);

  // Bass-pulsing spot colour plate (2-tone graphic spot ink that glows and slams with bass!)
  let pulse_gain = p_spot_pulse() * (0.28 + 1.35 * bass_e + 0.55 * hit);
  let spot_band = mix(0.28, 1.0, smoothstep(0.20, 0.58, lit_lum));
  let spot_plate = spot_col * spot_band * (0.62 + 1.15 * pulse_gain);
  var col = mix(bw, spot_plate, spot_mask);

  // Heavy black calligraphic brush outlines over everything
  col = mix(col, ink_black, brush_ink * 0.96);
  // Luminous spot-colour bleed along outlines bordering spot-coloured regions,
  // plus a crisp bass-pulsing spot-colour accent on bold dark-side contour rims
  let spot_rim = brush_ink * spot_mask * (0.24 + 0.78 * pulse_gain);
  let contour_spot = smoothstep(0.54, 0.90, edge_raw) * (1.0 - facing_light) * blind_mask * (1.0 - cel_val * 0.75)
                   * clamp(spot_mix, 0.0, 1.2) * clamp(bass_e * 0.78 + hit * 0.40, 0.0, 1.15) * (0.22 + 0.40 * p_spot_pulse());
  col += spot_col * (spot_rim * 0.65 + contour_spot * 0.36);
  // Crisp white scratchboard silhouette rim
  col = mix(col, paper_white * 1.15, clamp(white_rim * 0.88, 0.0, 0.92));

  // ---------------------------------------------------------------------------
  // 6. Slanted Driving Noir Rain (white slashes in black, ink slashes in white)
  // ---------------------------------------------------------------------------
  let rain_p = p_rain();
  if (rain_p > 0.01) {
    let r_uv = vec2f(p.x + p.y * 0.23, p.y);
    let r_boost = 0.42 + 0.95 * hi_raw + 0.45 * rms_raw + 0.42 * hit;
    let r_dens = clamp(0.14 + 0.30 * rain_p * (0.55 + 0.65 * hi_raw), 0.04, 0.68);

    let r_far  = rain_layer(r_uv, 148.0, 2.1, r_dens * 0.85, 0.52, 1.3, t);
    let r_mid  = rain_layer(r_uv,  86.0, 3.1, r_dens * 0.72, 0.66, 4.7, t);
    let r_near = rain_layer(r_uv,  44.0, 4.3, r_dens * 0.48, 0.76, 9.1, t);

    let rain_lit = 0.38 + 1.15 * blind_mask;
    let rain_a = clamp((r_far * 0.35 + r_mid * 0.68 + r_near * 1.10) * rain_p * r_boost, 0.0, 1.35);

    let bg_bright = percep_luma(col);
    let white_rain_col = mix(vec3f(1.05, 1.06, 1.10), spot_col * 1.65, spot_mask * 0.55) * rain_lit;
    let dark_rain_col = ink_black;
    let rain_col = mix(white_rain_col, dark_rain_col, smoothstep(0.68, 0.90, bg_bright) * 0.75);
    col = mix(col, rain_col, clamp(rain_a * 0.65, 0.0, 0.88));
  }

  // ---------------------------------------------------------------------------
  // 7. 35mm Monochrome Film Grain (preserves deep velvet blacks!) & Vignette
  // ---------------------------------------------------------------------------
  let g_amt = p_grain();
  if (g_amt > 0.005) {
    let g_cell = floor(q_uv * res * 0.72);
    let g1 = h21(g_cell + vec2f(film_tick * 13.7, film_tick * 7.3)) - 0.5;
    let g2 = h21(floor(g_cell * 0.5) + vec2f(film_tick * 5.1, film_tick * 19.3)) - 0.5;
    let grain_v = (g1 * 0.65 + g2 * 0.35) * g_amt;
    // Multiplicative silver-halide grain on mid/brights + ultra-fine floor grain in blacks
    let g_scale = 0.018 + 0.34 * col;
    // Occasional ultra-fine vertical 35mm film scratch
    let scratch_x = h11(film_tick * 3.71) * 1.6 - 0.8;
    let scratch_on = step(0.84, h11(film_tick * 9.13 + 1.4));
    let scratch = scratch_on * smoothstep(0.0020, 0.0, abs(p.x - scratch_x)) * 0.12 * g_amt;
    let flicker = 1.0 + (h11(film_tick * 4.91) - 0.5) * 0.04 * g_amt;
    col = max(col * flicker + g_scale * grain_v + vec3f(scratch), vec3f(0.0));
  }

  // Dramatic noir vignette breathing subtly with bass
  let vig_r = length(p * vec2f(0.80, 1.02));
  let vig = 1.0 - smoothstep(0.48, 1.20, vig_r) * (0.56 - 0.16 * clamp(bass_e, 0.0, 1.0));
  col *= vig;

  return vec4f(clamp(col, vec3f(0.0), vec3f(2.6)), 1.0);
}
