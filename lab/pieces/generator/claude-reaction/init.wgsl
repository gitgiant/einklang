// A fresh field on the GPU (was a CPU loop + a full-grid upload): A = 1 everywhere, B spots at the
// seeded discs the driver passes (cells, the same test as before: distance to the centre < radius).

struct Init { size: vec2u, n: u32, _p: u32, spots: array<vec4f, 48> };
@group(0) @binding(0) var<uniform> ini: Init;
@group(0) @binding(1) var<storage, read_write> cells: array<vec2f>;

@compute @workgroup_size(16, 16) fn cs_init(@builtin(global_invocation_id) g: vec3u) {
  if (g.x >= ini.size.x || g.y >= ini.size.y) { return; }
  var v = vec2f(1.0, 0.0);
  for (var s = 0u; s < min(ini.n, 48u); s++) {
    let p = ini.spots[s];
    if (length(vec2f(g.xy) - p.xy) < p.z) { v = vec2f(0.5, 0.25); }
  }
  cells[g.y * ini.size.x + g.x] = v;
}
