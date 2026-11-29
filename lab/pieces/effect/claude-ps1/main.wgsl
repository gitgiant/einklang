// PS1 look on any input: snap to a low-res grid (one nearest sample per cell), bass row wobble in whole
// low-res pixels, fog from a depth mask (or the picture's darkness, or the distance from the centre),
// then 5 bits a channel (15-bit) through a 4x4 ordered dither in gamma space. HDR above 1 passes on.

fn bayer4(p: vec2i) -> f32 {
  let m = array<f32, 16>(0.0, 8.0, 2.0, 10.0, 12.0, 4.0, 14.0, 6.0, 3.0, 11.0, 1.0, 9.0, 15.0, 7.0, 13.0, 5.0);
  return (m[(p.y & 3) * 4 + (p.x & 3)] + 0.5) / 16.0;
}

fn shade(uv: vec2f) -> vec4f {
  let lines = max(32.0, floor(p_lines()));
  let grid = vec2f(max(1.0, round(lines * aspect())), lines);
  var cell = floor(uv * grid);
  // row wobble: whole low-res pixels, re-rolled ~20 times a second, deeper with the bass
  let tq = floor(time() * 20.0);
  let w = p_wobble() * (0.3 + bass() * 1.7);
  let hr = f32(h32(u32(cell.y), u32(tq)) & 0xffffu) / 65535.0;
  cell.x += round((hr - 0.5) * 2.0 * w * step(0.6, fract(sin(cell.y * 0.37 + tq) * 43.7)));
  let suv = (clamp(cell, vec2f(0.0), grid - 1.0) + 0.5) / grid;
  var c = max(tex_in(suv).rgb, vec3f(0.0));
  let orig = tex_in(uv).rgb;

  // fog
  if (p_fog() > 0.0) {
    var d = 0.0;
    let mode = i32(p_fog_from() + 0.5);
    if (mode == 0) { d = tex_depth(suv).r; }
    else if (mode == 1) { d = 1.0 - clamp(dot(c, vec3f(0.2126, 0.7152, 0.0722)) * 2.0, 0.0, 1.0); }
    else { d = length((suv - 0.5) * vec2f(aspect(), 1.0)) * 1.6; }
    let f = clamp((d - p_fog_near()) / max(p_fog_far() - p_fog_near(), 0.01), 0.0, 1.0) * p_fog();
    let fc = mix(p_fog_color(), palette(0.15) * 0.5, p_fog_palette());
    c = mix(c, fc, f);
  }

  // 15-bit colour: quantise in gamma space with the ordered dither, keep the HDR headroom
  let lv = exp2(clamp(floor(p_bits()), 2.0, 8.0)) - 1.0;
  let hi = max(c - 1.0, vec3f(0.0));
  let g = pow(min(c, vec3f(1.0)), vec3f(1.0 / 2.2));
  let t = mix(0.5, bayer4(vec2i(cell)), p_dither());
  let q = floor(g * lv + t) / lv;
  let res = pow(q, vec3f(2.2)) + hi;
  return vec4f(mix(orig, res, p_mix()), 1.0);
}
