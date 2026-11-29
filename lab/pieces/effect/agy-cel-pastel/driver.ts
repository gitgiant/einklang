// Pastel lo-fi cel-shading effect driver.
// Computes pure chord-breathing envelopes and dual overlapping onset pops from audio history,
// and switches seamlessly between picked media and an optional built-in pastel storybook fallback.
import { definePiece, hexToOklab, type Palette } from '../../../api/index.ts';

/** Onset pop decay window (ticks at 60 Hz). */
const POP_TICKS = 20;
/** Chord-breathing smoothing window (ticks at 60 Hz). */
const CHORD_TICKS = 24;

/** Default lo-fi pastel palette in OKLab: dusky plum ink -> lavender -> blush rose -> apricot -> cream. */
const DEFAULT_PAL: [number, number, number][] = [
  '#4c3a5e', '#98a4e8', '#f5a3ba', '#ffd1a9', '#fff3dc',
].map((h) => hexToOklab(h) ?? [0.7, 0, 0]);

export default definePiece({
  gpu: ({ device, shader, media }) => {
    const mod = shader('pastel.wgsl');
    const pipe = device.createRenderPipeline({
      label: 'agy-cel-pastel',
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_pastel', targets: [{ format: 'rgba16float' }] },
    });
    const samp = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });

    const dummySrc = device.createTexture({
      size: [1, 1], format: 'rgba16float', usage: GPUTextureUsage.TEXTURE_BINDING, label: 'pastel dummy src',
    });
    const dummyLuma = device.createTexture({
      size: [1, 1], format: 'r16float', usage: GPUTextureUsage.TEXTURE_BINDING, label: 'pastel dummy luma',
    });
    const dummyEdges = device.createTexture({
      size: [1, 1], format: 'rg16float', usage: GPUTextureUsage.TEXTURE_BINDING, label: 'pastel dummy edges',
    });

    // 20 vec4f = 80 floats = 320 bytes
    const ubuf = device.createBuffer({
      size: 80 * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: 'agy-cel-pastel',
    });
    const u = new Float32Array(80);

    let boundSrc: GPUTexture | null = null;
    let boundLuma: GPUTexture | null = null;
    let boundEdges: GPUTexture | null = null;
    let group: GPUBindGroup | null = null;

    return {
      frame({ enc, in: ins, out, params, audio, past, tick, time, width, height }) {
        const hasMedia = media.count() > 0;
        const useFallbackArt = !hasMedia && Boolean(params.fallback_art);
        const srcTex = (ins.in as GPUTexture | undefined) ?? dummySrc;
        const lumaIn = hasMedia ? (ins.luma as GPUTexture | undefined) : undefined;
        const edgesIn = hasMedia ? (ins.edges as GPUTexture | undefined) : undefined;
        const lumaTex = lumaIn ?? dummyLuma;
        const edgesTex = edgesIn ?? dummyEdges;

        if (srcTex !== boundSrc || lumaTex !== boundLuma || edgesTex !== boundEdges) {
          boundSrc = srcTex;
          boundLuma = lumaTex;
          boundEdges = edgesTex;
          group = device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: ubuf } },
              { binding: 1, resource: samp },
              { binding: 2, resource: srcTex.createView() },
              { binding: 3, resource: lumaTex.createView() },
              { binding: 4, resource: edgesTex.createView() },
            ],
          });
        }

        // Pure dual-onset tracker: captures the latest onset and a slightly earlier one for overlapping pops.
        let hit1 = 0, age1 = 1, seed1 = 0;
        let hit2 = 0, age2 = 1, seed2 = 0;
        for (let a = 0; a < POP_TICKS; a++) {
          if (past(a).onset) {
            const x = 1 - a / POP_TICKS;
            const env = x * x * Math.sqrt(x);
            if (hit1 === 0) {
              hit1 = env;
              age1 = a / POP_TICKS;
              seed1 = (tick - a) & 0xffff;
            } else if (hit2 === 0 && a > 3) {
              hit2 = env;
              age2 = a / POP_TICKS;
              seed2 = (tick - a) & 0xffff;
              break;
            }
          }
        }

        // Smooth chord-breathing envelope over mid/harmonic bands (3..9) + bass warmth.
        let chordSum = 0;
        let chordW = 0;
        let warmthSum = 0;
        for (let a = 0; a < CHORD_TICKS; a++) {
          const p = past(a);
          const b = p.bands;
          const w = 1 - a / (CHORD_TICKS + 2);
          const midSlice = (b[3] + b[4] + b[5] + b[6] + b[7] + b[8] + b[9]) / 7;
          const loWarm = (b[1] + b[2] + b[3] + b[4]) / 4;
          const hiAir = (b[10] + b[11] + b[12] + b[13] + b[14]) / 5;
          chordSum += midSlice * w;
          warmthSum += (loWarm - hiAir) * w;
          chordW += w;
        }
        const chordBreath = Math.min(1.5, (chordSum / Math.max(chordW, 1e-4)) * 1.65);
        const warmth = Math.max(-1, Math.min(1, (warmthSum / Math.max(chordW, 1e-4)) * 2.0));

        const b = audio.bands;
        const bass = (b[0] + b[1] + b[2]) / 3;
        const mid = (b[4] + b[5] + b[6] + b[7] + b[8] + b[9]) / 6;
        const high = (b[10] + b[11] + b[12] + b[13] + b[14] + b[15]) / 6;

        // Pack 20 vec4f uniforms
        const aspect = width / Math.max(height, 1);
        // u0: res_time (width, height, time, aspect)
        u[0] = width; u[1] = height; u[2] = time; u[3] = aspect;
        // u1: audio_a (bass, mid, high, rms)
        u[4] = bass; u[5] = mid; u[6] = high; u[7] = audio.rms;
        // u2: audio_b (chordBreath, warmth, phase, bar)
        u[8] = chordBreath; u[9] = warmth; u[10] = audio.phase; u[11] = audio.bar;
        // u3: pop1 (hit1, age1, seed1, beatPulse)
        const beatPulse = Math.pow(Math.max(0, 1 - audio.phase), 3) * (0.25 + 0.75 * bass);
        u[12] = hit1; u[13] = age1; u[14] = seed1; u[15] = beatPulse;
        // u4: pop2 (hit2, age2, seed2, audio.pal)
        u[16] = hit2; u[17] = age2; u[18] = seed2; u[19] = audio.pal;
        // u5: cel_a (bands, pastel_mix, softness, outline)
        u[20] = params.bands as number;
        u[21] = params.pastel_mix as number;
        u[22] = params.softness as number;
        u[23] = params.outline as number;
        // u6: cel_b (outline_width, paper, clouds, petals)
        u[24] = params.outline_width as number;
        u[25] = params.paper as number;
        u[26] = params.clouds as number;
        u[27] = params.petals as number;
        // u7: cel_c (bloom, pop, fallback_art_active, has_edges)
        u[28] = params.bloom as number;
        u[29] = params.pop as number;
        u[30] = useFallbackArt ? 1 : 0;
        u[31] = edgesIn ? 1 : 0;
        // u8: flags (has_luma, pal_count, bass_band0, hi_band12)
        const pal = ins.palette as Palette | undefined;
        const stops = pal && pal.stops.length > 0 ? pal.stops : DEFAULT_PAL;
        const palCount = Math.min(8, stops.length);
        u[32] = lumaIn ? 1 : 0;
        u[33] = palCount;
        u[34] = b[0];
        u[35] = b[12];
        // u9..u16: 8 palette stops in OKLab (indices 36..67)
        for (let i = 0; i < 8; i++) {
          const s = stops[Math.min(i, palCount - 1)];
          u[36 + i * 4 + 0] = s[0];
          u[36 + i * 4 + 1] = s[1];
          u[36 + i * 4 + 2] = s[2];
          u[36 + i * 4 + 3] = 0;
        }
        // u17..u19: 12 spectrum sub-bands packed for subtle harmonic hill/shimmer waves (indices 68..79)
        for (let i = 0; i < 12; i++) {
          u[68 + i] = b[Math.min(15, Math.floor((i * 15) / 11))];
        }

        device.queue.writeBuffer(ubuf, 0, u);
        const rp = enc.beginRenderPass({
          colorAttachments: [{
            view: out.out.createView(),
            loadOp: 'clear',
            storeOp: 'store',
            clearValue: [0, 0, 0, 1],
          }],
        });
        rp.setPipeline(pipe);
        rp.setBindGroup(0, group!);
        rp.draw(3);
        rp.end();
      },
      status: () => (media.count() > 0 ? 'pastel cel: media' : 'pastel cel: fallback'),
      dispose: () => {
        ubuf.destroy();
        dummySrc.destroy();
        dummyLuma.destroy();
        dummyEdges.destroy();
      },
    };
  },
});
