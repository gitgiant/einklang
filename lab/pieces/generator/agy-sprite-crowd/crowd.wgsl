// agy-sprite-crowd: GPU-simulated retro pixel-art sprite crowd with bright-region flocking,
// beat jumping, bass dancing, pixel-perfect integer scaling, and console hardware palettes.

struct U {
  dims: vec4f,    // w, h, pixel_scale, time
  sim: vec4f,     // dt, reset, activeCount, totalSlots
  params0: vec4f, // flock, jump, dance, speed
  params1: vec4f, // ground, outline, screenFx, gridAmt
  flags: vec4f,   // hasBg, lumaSource (0=stage, 1=lumaTex, 2=bgLuma), hasEdges, palIdx
  audio: vec4f,   // bass, mid, high, rms
  beat: vec4f,    // phase, beatPulse, onsetPulse, beatTrigger
  quality: vec4f, // density, gridScale, tick, pad
  swatch: array<vec4f, 8>,
};

struct Sprite {
  pos: vec2f,     // 0..1 screen UV
  vel: vec2f,     // UV/s
  z: f32,         // jump height above baseline (screen-height units)
  vz: f32,        // vertical jump velocity
  kind: f32,      // 0..5 character archetype, 6..9 emote
  variant: f32,   // 0..3 outfit colour permutation
  facing: f32,    // +1 right, -1 left
  anim: f32,      // animation cycle phase
  homeY: f32,     // individual ground row or hover altitude
  life: f32,      // 1 for sprites, 0..1 for emotes
  mood: f32,      // 0=walk, 1=jump, 2=dance
  seed: f32,      // stable 0..1 id hash
  pad0: f32,
  pad1: f32,
};

@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var<storage, read> src_sp: array<Sprite>;
@group(0) @binding(2) var<storage, read_write> dst_sp: array<Sprite>;
@group(0) @binding(3) var samp: sampler;
@group(0) @binding(4) var bg_tex: texture_2d<f32>;
@group(0) @binding(5) var luma_tex: texture_2d<f32>;
@group(0) @binding(6) var edge_tex: texture_2d<f32>;
@group(0) @binding(7) var atlas: texture_2d_array<u32>;

const MAX_CROWD: u32 = 160u;

fn hash11(p: f32) -> f32 {
  var q = fract(p * 0.1031);
  q *= q + 33.33;
  q *= q + q;
  return fract(q);
}

fn hash21(p: vec2f) -> f32 {
  var q = fract(p * vec2f(123.34, 456.21));
  q += dot(q, q + 45.32);
  return fract(q.x * q.y);
}

fn hex_lin(c: u32) -> vec3f {
  let s = vec3f(f32((c >> 16u) & 255u), f32((c >> 8u) & 255u), f32(c & 255u)) / 255.0;
  return pow(s, vec3f(2.2));
}

// Perceptual brightness probe at UV p (0..1)
fn sample_bright(p: vec2f) -> f32 {
  let q = clamp(p, vec2f(0.02), vec2f(0.98));
  let mode = u32(round(u.flags.y));
  if (mode == 1u) {
    return textureSampleLevel(luma_tex, samp, q, 0.0).r;
  }
  if (mode == 2u) {
    let c = textureSampleLevel(bg_tex, samp, q, 0.0).rgb;
    return clamp(sqrt(max(dot(c, vec3f(0.2126, 0.7152, 0.0722)), 0.0)), 0.0, 1.5);
  }
  // Standalone stage spotlights (so bare piece visibly flocks to moving beat lights!)
  let t = u.dims.w;
  let l1 = vec2f(0.5 + 0.28 * sin(t * 0.42), 0.36 + 0.10 * cos(t * 0.55));
  let l2 = vec2f(0.5 - 0.26 * cos(t * 0.31), 0.58 + 0.08 * sin(t * 0.47));
  let b1 = exp(-dot(q - l1, q - l1) * 14.0);
  let b2 = exp(-dot(q - l2, q - l2) * 18.0);
  return clamp(b1 + 0.8 * b2, 0.0, 1.2);
}

// =========================================================================
// COMPUTE: GPU FLOCKING, BRIGHT-REGION ATTRACTION, BEAT JUMP & BASS DANCE
// =========================================================================
@compute @workgroup_size(64)
fn cs_crowd(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  let total = u32(u.sim.w);
  if (id >= total) { return; }

  let nActive = u32(u.sim.z);
  let dt = u.sim.x;
  let reset = u.sim.y > 0.5;
  let t = u.dims.w;
  let ground = u.params1.x;
  let flockAmt = u.params0.x;
  let jumpAmt = u.params0.y;
  let danceAmt = u.params0.z;
  let speedMul = u.params0.w;
  let bass = u.audio.x;
  let mid = u.audio.y;
  let high = u.audio.z;
  let beatPulse = u.beat.y;
  let onsetPulse = u.beat.z;
  let beatTrig = u.beat.w > 0.5;

  // Ground walkers occupy first ~66% of active crowd; aerial flyers occupy top ~34%
  let groundCount = max(4u, (nActive * 2u) / 3u);

  // --- EMOTE MICRO-SPRITES (slots MAX_CROWD .. total-1) ---
  if (id >= MAX_CROWD) {
    let eid = id - MAX_CROWD;
    var em = src_sp[id];
    if (reset) {
      em.pos = vec2f(-1.0, -1.0);
      em.vel = vec2f(0.0);
      em.z = 0.0;
      em.vz = 0.0;
      em.kind = f32(6u + (eid % 4u));
      em.variant = f32(eid % 4u);
      em.facing = 1.0;
      em.anim = 0.0;
      em.homeY = 0.0;
      em.life = 0.0;
      em.mood = 0.0;
      em.seed = hash11(f32(id) * 1.37 + 19.1);
    }

    if (em.life > 0.0) {
      em.pos += em.vel * dt;
      em.pos.x += sin(t * 6.0 + em.seed * 20.0) * 0.015 * dt;
      em.life = max(0.0, em.life - dt * 0.95);
    } else if ((beatTrig || onsetPulse > 0.72) && nActive > 0u) {
      // Spawn a musical note/sparkle above a jumping sprite
      let pick = u32(hash21(vec2f(f32(eid), floor(u.quality.z * 0.25))) * f32(nActive));
      let chance = select(0.18, 0.42, onsetPulse > 0.72 || bass > 0.42);
      if (hash21(vec2f(f32(eid) + 3.1, u.quality.z)) < chance) {
        let host = src_sp[min(pick, nActive - 1u)];
        em.pos = vec2f(host.pos.x, host.pos.y - host.z - 0.055);
        em.vel = vec2f((hash11(f32(eid) + t) - 0.5) * 0.05, -(0.09 + 0.06 * bass));
        em.kind = f32(6u + u32(hash11(u.quality.z + f32(eid)) * 4.0) % 4u);
        em.variant = host.variant;
        em.life = 1.0;
      }
    }
    dst_sp[id] = em;
    return;
  }

  // --- CROWD CHARACTERS & CREATURES (slots 0 .. MAX_CROWD-1) ---
  var sp = src_sp[id];
  let isFlyer = id >= groundCount;

  if (reset) {
    let h0 = hash11(f32(id) * 1.73 + 0.5);
    let h1 = hash11(f32(id) * 3.19 + 4.2);
    let h2 = hash11(f32(id) * 7.11 + 9.7);
    let h3 = hash11(f32(id) * 11.4 + 2.3);

    sp.seed = h0;
    sp.variant = f32(id % 4u);
    sp.facing = select(-1.0, 1.0, h2 > 0.5);
    sp.anim = h1 * 10.0;
    sp.z = 0.0;
    sp.vz = 0.0;
    sp.life = 1.0;
    sp.mood = 0.0;

    if (isFlyer) {
      let fi = f32(id - groundCount) / max(1.0, f32(nActive - groundCount));
      sp.homeY = mix(0.16, max(0.28, ground - 0.16), fi);
      sp.pos = vec2f(0.08 + h1 * 0.84, sp.homeY);
      sp.vel = vec2f((h2 - 0.5) * 0.16, (h3 - 0.5) * 0.08);
      // Flyers are primarily Winged Pixies (4) plus occasional bouncy hover Slimes (1) / Bots (3)
      sp.kind = select(4.0, select(1.0, 3.0, h3 > 0.5), h2 > 0.72);
    } else {
      // Monotonic row ordering back-to-front so painter's overlap is automatic!
      let rowT = f32(id) / max(1.0, f32(groundCount - 1u));
      sp.homeY = clamp(ground - 0.11 + rowT * 0.17, 0.35, 0.975);
      sp.pos = vec2f(0.06 + fract(h1 * 1.37 + rowT * 0.31) * 0.88, sp.homeY);
      sp.vel = vec2f(sp.facing * (0.045 + h3 * 0.055), 0.0);
      // Ground archetypes: Hero (0), Slime (1), Cat (2), Bot (3), Mushroom (5)
      let gKinds = array<f32, 5>(0.0, 1.0, 2.0, 3.0, 5.0);
      sp.kind = gKinds[id % 5u];
    }
  }

  if (id >= nActive) {
    sp.life = 0.0;
    dst_sp[id] = sp;
    return;
  }
  sp.life = 1.0;

  // Keep ground row aligned if user adjusts `ground` param smoothly
  if (!isFlyer) {
    let rowT = f32(id) / max(1.0, f32(groundCount - 1u));
    sp.homeY = clamp(ground - 0.11 + rowT * 0.17, 0.35, 0.975);
  }

  // --- 1. BRIGHT-REGION PHOTOTAXIS (flock toward bright regions of the picture) ---
  var steer = vec2f(0.0);
  if (isFlyer) {
    let d = 0.065;
    let bR = sample_bright(sp.pos + vec2f( d, 0.0));
    let bL = sample_bright(sp.pos + vec2f(-d, 0.0));
    let bD = sample_bright(sp.pos + vec2f(0.0,  d));
    let bU = sample_bright(sp.pos + vec2f(0.0, -d));
    let grad = vec2f(bR - bL, bD - bU);
    steer += grad * (0.95 * flockAmt);

    // Wide beacon search: sample 4 macro points to drift toward distant bright hotspots
    let probe = vec2f(0.2 + 0.6 * hash11(f32(id) + floor(t * 0.7)), 0.18 + 0.55 * hash11(f32(id) * 2.1 + floor(t * 0.7)));
    let bHere = sample_bright(sp.pos);
    let bProbe = sample_bright(probe);
    if (bProbe > bHere + 0.06) {
      steer += normalize(probe - sp.pos) * (0.28 * flockAmt * (bProbe - bHere));
    }

    // Edge swirl if edges wired
    if (u.flags.z > 0.5) {
      let eg = textureSampleLevel(edge_tex, samp, clamp(sp.pos, vec2f(0.02), vec2f(0.98)), 0.0).rg;
      steer += vec2f(-eg.y, eg.x) * (0.14 * flockAmt);
    }

    // 2D Boids (cohesion, alignment, separation) over strided sample of aerial flockmates
    var sep = vec2f(0.0);
    var coh = vec2f(0.0);
    var ali = vec2f(0.0);
    var nb = 0.0;
    let flyCount = max(1u, nActive - groundCount);
    let stepN = max(1u, flyCount / 14u);
    for (var k = groundCount; k < nActive; k += stepN) {
      if (k == id) { continue; }
      let o = src_sp[k];
      let diff = o.pos - sp.pos;
      let dist2 = dot(diff, diff);
      if (dist2 > 1e-6 && dist2 < 0.045) {
        let dist = sqrt(dist2);
        coh += o.pos;
        ali += o.vel;
        nb += 1.0;
        if (dist < 0.065) {
          sep -= (diff / dist) * (0.065 - dist) * 4.5;
        }
      }
    }
    if (nb > 0.5) {
      coh = (coh / nb - sp.pos) * 0.55;
      ali = (ali / nb - sp.vel) * 0.45;
    }
    steer += (sep + (coh + ali) * flockAmt);

    // Gentle orbital wander & soft screen bounds
    let wAng = t * (0.9 + sp.seed * 0.7) + sp.seed * 6.283;
    steer += vec2f(cos(wAng), sin(wAng * 1.3)) * 0.08;
    if (sp.pos.x < 0.06) { steer.x += 0.65; }
    if (sp.pos.x > 0.94) { steer.x -= 0.65; }
    if (sp.pos.y < 0.10) { steer.y += 0.65; }
    if (sp.pos.y > ground - 0.10) { steer.y -= 0.65; }

    // Beat flutter impulse
    if (beatTrig && (sp.seed < 0.55 || onsetPulse > 0.65)) {
      sp.vel.y -= (0.09 + 0.10 * bass) * jumpAmt;
    }

    sp.vel += steer * dt;
    let maxV = (0.20 + 0.12 * mid + 0.08 * high) * speedMul;
    let spd = length(sp.vel);
    if (spd > maxV) {
      sp.vel = (sp.vel / spd) * maxV;
    }
    sp.vel *= pow(0.65, dt);
    sp.pos = clamp(sp.pos + sp.vel * dt, vec2f(0.03, 0.07), vec2f(0.97, ground - 0.06));
    if (abs(sp.vel.x) > 0.015) {
      sp.facing = select(-1.0, 1.0, sp.vel.x >= 0.0);
    }
    sp.z = sin(t * (4.5 + sp.seed * 2.5) + sp.seed * 6.28) * 0.008 + beatPulse * 0.014 * jumpAmt;
    sp.anim += dt * (7.0 + 6.0 * mid + 4.0 * bass) * speedMul;
    sp.mood = select(0.0, select(2.0, 1.0, beatPulse > 0.52 || onsetPulse > 0.6), bass > 0.28 || beatPulse > 0.52);
  } else {
    // --- GROUND WALKERS & DANCERS ---
    // Probe picture brightness above the walker's left and right horizon to gather under bright regions!
    let d = 0.08;
    let probeY = clamp(sp.pos.y - 0.32, 0.18, 0.72);
    let bR = sample_bright(vec2f(sp.pos.x + d, probeY)) + 0.6 * sample_bright(vec2f(sp.pos.x + d * 2.0, probeY - 0.14));
    let bL = sample_bright(vec2f(sp.pos.x - d, probeY)) + 0.6 * sample_bright(vec2f(sp.pos.x - d * 2.0, probeY - 0.14));
    let lightPull = (bR - bL) * 0.34 * flockAmt;

    // Horizontal crowd separation so characters don't stack identically on top of each other
    var sepX = 0.0;
    let stepG = max(1u, groundCount / 16u);
    for (var k = 0u; k < groundCount; k += stepG) {
      if (k == id) { continue; }
      let o = src_sp[k];
      let dx = sp.pos.x - o.pos.x;
      let dy = sp.pos.y - o.pos.y;
      if (abs(dy) < 0.055 && abs(dx) < 0.052) {
        let push = (0.052 - abs(dx)) * select(-1.0, 1.0, dx >= 0.0 || (dx == 0.0 && id > k));
        sepX += push * 4.2;
      }
    }

    // Playful stroll direction changes + soft edges
    let wander = sin(t * (0.55 + sp.seed * 0.6) + sp.seed * 18.0) * 0.075;
    var ax = lightPull + sepX + wander;
    if (sp.pos.x < 0.06) { ax += 0.55; }
    if (sp.pos.x > 0.94) { ax -= 0.55; }

    sp.vel.x += ax * dt;
    let maxWalk = (0.11 + 0.07 * mid) * speedMul;
    sp.vel.x = clamp(sp.vel.x, -maxWalk, maxWalk);
    sp.vel.x *= pow(0.45, dt);
    sp.pos.x = clamp(sp.pos.x + sp.vel.x * dt, 0.03, 0.97);
    sp.pos.y = mix(sp.pos.y, sp.homeY, min(1.0, dt * 6.0));
    if (abs(sp.vel.x) > 0.012) {
      sp.facing = select(-1.0, 1.0, sp.vel.x >= 0.0);
    }

    // Jump physics on beats & onsets!
    if (sp.z <= 0.0005 && sp.vz <= 0.0) {
      let beatChance = select(0.35, 0.78, onsetPulse > 0.65 || bass > 0.36);
      let roll = hash21(vec2f(sp.seed * 97.0, floor(u.quality.z * 0.12)));
      let wantJump = (beatTrig && roll < beatChance) || (onsetPulse > 0.85 && roll < 0.62);
      if (wantJump && jumpAmt > 0.05) {
        sp.vz = (0.30 + 0.24 * bass + 0.14 * roll) * jumpAmt;
      }
    }
    sp.vz -= 1.55 * dt; // crisp arcade gravity
    sp.z += sp.vz * dt;
    if (sp.z < 0.0) {
      sp.z = 0.0;
      sp.vz = 0.0;
    }

    // Animation speed & mood (0=walk, 1=jump, 2=dance)
    let walkRate = (4.5 + abs(sp.vel.x) * 48.0 + bass * 3.5) * speedMul;
    sp.anim += dt * walkRate;
    if (sp.z > 0.006) {
      sp.mood = 1.0; // jumping cheer pose
    } else if (danceAmt > 0.2 && (bass > 0.24 || beatPulse > 0.45) && fract(sp.anim * 0.25) > 0.45) {
      sp.mood = 2.0; // bass groove dance pose!
    } else {
      sp.mood = 0.0; // walk cycle
    }
  }

  dst_sp[id] = sp;
}

// =========================================================================
// CONSOLE HARDWARE PALETTES FOR SPRITES (role 1..5 -> linear RGB)
// =========================================================================
fn sprite_color(pal: u32, variant: u32, role: u32) -> vec3f {
  // Game Boy DMG (strictly 4 olive greens)
  if (pal == 0u) {
    if (role == 1u) { return hex_lin(0x0f380fu); }
    if (role == 2u) { return hex_lin(select(0x306230u, 0x0f380fu, (variant & 1u) == 1u)); }
    if (role == 3u) { return hex_lin(select(0x8bac0fu, 0x306230u, variant == 2u)); }
    if (role == 4u) { return hex_lin(select(0x9bbc0fu, 0x8bac0fu, (variant & 1u) == 1u)); }
    return hex_lin(0x9bbc0fu);
  }

  // NES 2C02 (4 distinct iconic arcade outfits)
  if (pal == 1u) {
    if (role == 1u) { return hex_lin(0x000000u); }
    if (variant == 0u) {
      if (role == 2u) { return hex_lin(0x7c0800u); }
      if (role == 3u) { return hex_lin(0x2058e8u); }
      if (role == 4u) { return hex_lin(0xc83808u); }
      return hex_lin(0xf8e078u);
    }
    if (variant == 1u) {
      if (role == 2u) { return hex_lin(0x081888u); }
      if (role == 3u) { return hex_lin(0x50d848u); }
      if (role == 4u) { return hex_lin(0xf89830u); }
      return hex_lin(0xffffffu);
    }
    if (variant == 2u) {
      if (role == 2u) { return hex_lin(0x9818a8u); }
      if (role == 3u) { return hex_lin(0xf85898u); }
      if (role == 4u) { return hex_lin(0x18c8b8u); }
      return hex_lin(0xffffffu);
    }
    if (role == 2u) { return hex_lin(0x626262u); }
    if (role == 3u) { return hex_lin(0xf8e078u); }
    if (role == 4u) { return hex_lin(0x48b0f8u); }
    return hex_lin(0xffffffu);
  }

  // PICO-8 (4 vibrant fantasy-console outfits)
  if (pal == 2u) {
    if (role == 1u) { return hex_lin(0x000000u); }
    if (variant == 0u) {
      if (role == 2u) { return hex_lin(0x1d2b53u); }
      if (role == 3u) { return hex_lin(0x29adffu); }
      if (role == 4u) { return hex_lin(0xff004du); }
      return hex_lin(0xfff1e8u);
    }
    if (variant == 1u) {
      if (role == 2u) { return hex_lin(0x008751u); }
      if (role == 3u) { return hex_lin(0x00e436u); }
      if (role == 4u) { return hex_lin(0xffa300u); }
      return hex_lin(0xffec27u);
    }
    if (variant == 2u) {
      if (role == 2u) { return hex_lin(0x7e2553u); }
      if (role == 3u) { return hex_lin(0xff77a8u); }
      if (role == 4u) { return hex_lin(0xffec27u); }
      return hex_lin(0xfff1e8u);
    }
    if (role == 2u) { return hex_lin(0xab5236u); }
    if (role == 3u) { return hex_lin(0xffccaau); }
    if (role == 4u) { return hex_lin(0x83769cu); }
    return hex_lin(0xfff1e8u);
  }

  // C64 Pepto (4 authentic 1982 home-computer outfits)
  if (pal == 3u) {
    if (role == 1u) { return hex_lin(0x000000u); }
    if (variant == 0u) {
      if (role == 2u) { return hex_lin(0x352879u); }
      if (role == 3u) { return hex_lin(0x70a4b2u); }
      if (role == 4u) { return hex_lin(0x6c5eb5u); }
      return hex_lin(0xffffffu);
    }
    if (variant == 1u) {
      if (role == 2u) { return hex_lin(0x588d43u); }
      if (role == 3u) { return hex_lin(0x9ad284u); }
      if (role == 4u) { return hex_lin(0xb8c76fu); }
      return hex_lin(0xffffffu);
    }
    if (variant == 2u) {
      if (role == 2u) { return hex_lin(0x68372bu); }
      if (role == 3u) { return hex_lin(0x9a6759u); }
      if (role == 4u) { return hex_lin(0xb8c76fu); }
      return hex_lin(0xffffffu);
    }
    if (role == 2u) { return hex_lin(0x444444u); }
    if (role == 3u) { return hex_lin(0x6f3d86u); }
    if (role == 4u) { return hex_lin(0x70a4b2u); }
    return hex_lin(0xffffffu);
  }

  // Swatch palette input
  if (role == 1u) { return u.swatch[0].rgb * 0.25; }
  if (role == 2u) { return u.swatch[1].rgb; }
  if (role == 3u) { return u.swatch[(2u + variant) % 6u + 1u].rgb; }
  if (role == 4u) { return u.swatch[(4u + variant) % 6u + 1u].rgb; }
  return max(u.swatch[7].rgb, vec3f(0.85));
}

// Unified CRT scanline / dot-matrix LCD screen glass mask at exact integer sub-pixels
fn apply_screen_fx(col: vec3f, fragPos: vec2f) -> vec3f {
  let fx = u32(round(u.params1.z));
  let gAmt = u.params1.w;
  if (fx == 0u || gAmt <= 0.001) { return col; }
  let res = max(u.dims.xy, vec2f(1.0));
  let scale = max(2.0, floor(u.quality.y + 0.5));
  let grid = max(vec2f(1.0), floor(res / scale));
  let origin = floor((res - grid * scale) * 0.5);
  let relPx = floor(fragPos) - origin;
  let cell = floor(relPx / scale);
  let subPx = relPx - cell * scale;

  var mask = 1.0;
  if (fx == 1u || fx == 3u) {
    let isScan = subPx.y >= scale - 1.0;
    mask *= select(1.0 + 0.05 * gAmt, 1.0 - 0.44 * gAmt, isScan);
    let vuv = (cell + 0.5) / grid - 0.5;
    mask *= 1.0 - dot(vuv, vuv) * 0.28 * gAmt;
  }
  if (fx == 2u || fx == 3u) {
    let isGap = (subPx.x >= scale - 1.0 || subPx.y >= scale - 1.0) && scale >= 3.0;
    let isShadow = subPx.x < 1.0 && subPx.y < 1.0 && scale >= 4.0;
    if (isGap) { mask *= 1.0 - 0.48 * gAmt; }
    else if (isShadow) { mask *= 1.0 - 0.08 * gAmt; }
  }
  return col * max(mask, 0.18);
}

// =========================================================================
// PASS 1: BACKGROUND (bg_tex when connected, or charming retro stage standalone)
// =========================================================================
@fragment fn fs_bg(in: VOut) -> @location(0) vec4f {
  if (u.flags.x > 0.5) {
    let c = textureSampleLevel(bg_tex, samp, in.uv, 0.0).rgb;
    return vec4f(apply_screen_fx(c, in.pos.xy), 1.0);
  }

  // Standalone retro pixel stage (for bare-piece render)
  let res = max(u.dims.xy, vec2f(1.0));
  let scale = max(2.0, floor(u.dims.z + 0.5));
  let cell = floor(in.pos.xy / scale);
  let grid = max(vec2f(1.0), floor(res / scale));
  let uv = (cell + 0.5) / grid;
  let t = u.dims.w;
  let pal = u32(round(u.flags.w));
  let ground = u.params1.x - 0.09;

  var col = vec3f(0.0);
  if (uv.y < ground) {
    let skyBg = select(hex_lin(0x1d2b53u) * 0.55, hex_lin(0x0f380fu), pal == 0u);
    let skyLow = select(hex_lin(0x7e2553u) * 0.6, hex_lin(0x306230u), pal == 0u);
    let band = floor((uv.y / max(ground, 0.01)) * 6.0) / 6.0;
    col = mix(skyBg, skyLow, band);
    // Moving stage spotlights showing bright regions the crowd flocks toward!
    let b = sample_bright(uv);
    let glowCol = select(hex_lin(0xffec27u), hex_lin(0x9bbc0fu), pal == 0u);
    col += glowCol * b * (0.28 + 0.22 * u.beat.y);
    // Pixel stars
    if (hash21(cell) > 0.992) {
      col += glowCol * (0.5 + 0.5 * sin(t * 5.0 + cell.x));
    }
  } else {
    // Checkered retro pixel stage floor
    let checker = ((u32(cell.x / 4.0) + u32(cell.y / 4.0)) & 1u) == 0u;
    let cA = select(hex_lin(0x1d2b53u), hex_lin(0x306230u), pal == 0u);
    let cB = select(hex_lin(0x2a1859u), hex_lin(0x8bac0fu) * 0.5, pal == 0u);
    col = select(cA, cB, checker);
    if (uv.y < ground + 0.018) {
      col = select(hex_lin(0x29adffu), hex_lin(0x9bbc0fu), pal == 0u) * (0.7 + 0.4 * u.beat.y);
    }
  }
  return vec4f(apply_screen_fx(col, in.pos.xy), 1.0);
}

// =========================================================================
// PASS 2: GROUND DROP SHADOWS (pixel-snapped ovals under jumping sprites)
// =========================================================================
struct ShOut { @builtin(position) pos: vec4f, @location(0) st: vec2f, @location(1) alpha: f32 };

@vertex fn vs_shadow(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> ShOut {
  var o: ShOut;
  o.pos = vec4f(0.0, 0.0, 0.0, 1.0);
  o.st = vec2f(0.0);
  o.alpha = 0.0;

  let sp = src_sp[ii];
  let nActive = u32(u.sim.z);
  let groundCount = max(4u, (nActive * 2u) / 3u);
  if (ii >= groundCount || sp.life < 0.05 || u.params1.y < 0.05) { return o; }
  if (u.quality.x < 1.0 && sp.seed >= u.quality.x) { return o; }

  let corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(1, 1), vec2f(0, 0), vec2f(1, 1), vec2f(0, 1));
  let st = corners[vi];
  let res = max(u.dims.xy, vec2f(1.0));
  let s = max(1.0, floor(u.dims.z + 0.5));
  let shrink = clamp(1.0 - sp.z * 3.0, 0.42, 1.0);
  let sw = floor(12.0 * shrink) * s;
  let sh = floor(3.0 * shrink) * s;
  let cx = floor(sp.pos.x * res.x);
  let cy = floor(sp.pos.y * res.y);
  let px = vec2f(cx - sw * 0.5 + st.x * sw, cy - sh * 0.5 + st.y * sh);
  let uv = px / res;
  o.pos = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
  o.st = st;
  o.alpha = 0.45 * shrink * u.params1.y;
  return o;
}

@fragment fn fs_shadow(v: ShOut) -> @location(0) vec4f {
  let d = (v.st - 0.5) * 2.0;
  if (dot(d, d) > 1.0) { discard; }
  let pal = u32(round(u.flags.w));
  let col = select(vec3f(0.0, 0.0, 0.02), hex_lin(0x0f380fu), pal == 0u);
  return vec4f(col, v.alpha);
}

// =========================================================================
// PASS 3: PIXEL-PERFECT INSTANCED SPRITES & MUSICAL EMOTES
// =========================================================================
struct SpOut {
  @builtin(position) pos: vec4f,
  @location(0) st: vec2f,
  @location(1) @interpolate(flat) layer: i32,
  @location(2) @interpolate(flat) variant: u32,
  @location(3) alpha: f32,
  @location(4) @interpolate(flat) isEmote: u32,
};

@vertex fn vs_sprite(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> SpOut {
  var o: SpOut;
  o.pos = vec4f(0.0, 0.0, 0.0, 1.0);
  o.st = vec2f(0.0);
  o.layer = 0;
  o.variant = 0u;
  o.alpha = 0.0;
  o.isEmote = 0u;

  let sp = src_sp[ii];
  if (sp.life < 0.02) { return o; }
  if (u.quality.x < 1.0 && sp.seed >= u.quality.x) { return o; }

  let corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(1, 1), vec2f(0, 0), vec2f(1, 1), vec2f(0, 1));
  let st = corners[vi];
  let res = max(u.dims.xy, vec2f(1.0));
  let baseScale = max(1.0, floor(u.dims.z + 0.5));
  let isEmote = sp.kind >= 5.5;
  // Emotes render slightly smaller (exact integer scale >= 1)
  let s = select(baseScale, max(1.0, floor(baseScale * 0.65)), isEmote);

  // Subtle integer pixel bass groove bob (0 or 1 art pixel!)
  let grooveBob = select(0.0, floor(u.beat.y * u.params0.z * 1.4) * s, !isEmote && sp.z <= 0.005);

  let wPx = 16.0 * s;
  let hPx = 16.0 * s;
  // Integer screen pixel anchor -> ZERO shimmer, exact s x s art pixels!
  let anchorX = floor(sp.pos.x * res.x);
  let anchorY = floor((sp.pos.y - sp.z) * res.y) - grooveBob;
  let px = vec2f(anchorX - wPx * 0.5 + st.x * wPx, anchorY - hPx + st.y * hPx);
  let uv = px / res;

  // Choose animation frame (0=walkA, 1=walkB, 2=beatJump, 3=bassDance)
  var layer: i32;
  if (isEmote) {
    layer = i32(24u + (u32(round(sp.kind - 6.0)) % 4u));
  } else {
    let arch = min(u32(round(sp.kind)), 5u);
    var frame = u32(floor(sp.anim)) & 1u;
    if (sp.mood > 1.5) {
      frame = 3u;
    } else if (sp.mood > 0.5) {
      frame = 2u;
    }
    layer = i32(arch * 4u + frame);
  }

  let flipX = select(st.x, 1.0 - st.x, sp.facing < 0.0 && !isEmote);
  o.pos = vec4f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
  o.st = vec2f(flipX, st.y);
  o.layer = layer;
  o.variant = u32(round(sp.variant)) % 4u;
  o.alpha = select(1.0, smoothstep(0.0, 0.28, sp.life), isEmote);
  o.isEmote = select(0u, 1u, isEmote);
  return o;
}

@fragment fn fs_sprite(v: SpOut) -> @location(0) vec4f {
  let tx = clamp(i32(floor(v.st.x * 16.0)), 0, 15);
  let ty = clamp(i32(floor(v.st.y * 16.0)), 0, 15);
  let code = textureLoad(atlas, vec2i(tx, ty), v.layer, 0).r;
  if (code == 0u) { discard; }
  if (code == 1u && u.params1.y < 0.05) { discard; }

  let pal = min(u32(round(u.flags.w)), 4u);
  var col = sprite_color(pal, v.variant, code);

  // Subtle beat-synced highlight pop on eyes / highlights / musical emotes (kept well within HDR headroom)
  if (code == 5u || v.isEmote == 1u) {
    col *= 1.0 + 0.25 * u.beat.y;
  }

  let a = select(v.alpha, v.alpha * u.params1.y, code == 1u);
  return vec4f(apply_screen_fx(col, v.pos.xy), a);
}
