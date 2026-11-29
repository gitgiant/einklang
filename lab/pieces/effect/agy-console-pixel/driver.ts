import { BAR_TICKS, definePiece, oklabToLinear, oklch, type Audio, type Palette } from '../../../api/index.ts';

/** Console rotation order for auto mode: PICO-8, NES, C64, Game Boy. */
const AUTO_ORDER = [2, 1, 3, 0] as const;

/** Measure normalized mid-band spectral centroid & profile over 8 taps in a 56-tick window. */
function midProfile(past: (ago: number) => Audio, startAgo: number): { centroid: number; bins: number[] } {
  const bins = [0, 0, 0, 0, 0, 0, 0, 0, 0];
  let sum = 0;
  let wsum = 0;
  for (let k = 0; k < 8; k++) {
    const a = past(Math.min(599, startAgo + k * 7));
    for (let b = 0; b < 9; b++) {
      const v = a.bands[b + 3];
      bins[b] += v;
      sum += v;
      wsum += v * (b / 8);
    }
  }
  const inv = sum > 1e-4 ? 1 / sum : 0;
  for (let b = 0; b < 9; b++) bins[b] *= inv;
  return { centroid: sum > 1e-4 ? wsum * inv : 0.5, bins };
}

function resolveConsole(
  tick: number,
  audio: Audio,
  past: (ago: number) => Audio,
  palParam: number,
  chordSens: number,
): { palIdx: number; sigIdx: number; flash: number } {
  const p = Math.round(palParam);
  if (p >= 1 && p <= 4) return { palIdx: p - 1, sigIdx: p - 1, flash: 0 };
  if (p === 5) return { palIdx: 4, sigIdx: 2, flash: 0 };

  // Auto mode: pure bar-boundary chord-change + phrase progression across Game Boy / NES / PICO-8 / C64
  const period = BAR_TICKS * 2;
  const slot = Math.floor(tick / period);
  const ago0 = tick - slot * period;
  const cur = midProfile(past, ago0);
  const prev = midProfile(past, ago0 + BAR_TICKS);
  let l1 = 0;
  for (let b = 0; b < 9; b++) l1 += Math.abs(cur.bins[b] - prev.bins[b]);
  const chordDelta = Math.abs(cur.centroid - prev.centroid) * 2.2 + l1 * 0.45;
  const thresh = (1.0 - Math.max(0, Math.min(1, chordSens))) * 0.35 + 0.08;
  const chordJump = chordSens > 0.01 && chordDelta > thresh ? 1 + Math.floor(cur.centroid * 2.99) : 0;
  const padStep = Math.floor(((audio.pal % 1) + 1) % 1 * 4);
  const idx = AUTO_ORDER[(slot + chordJump + padStep) % 4];
  const flash = tick >= period && ago0 < 6 ? 1 - ago0 / 6 : 0;
  return { palIdx: idx, sigIdx: idx, flash };
}

export default definePiece({
  cpu({ tick, audio, past, params }) {
    const r = resolveConsole(tick, audio, past, params.palette as number, params.chord_sens as number);
    return { palette_sig: r.sigIdx / 3 };
  },

  gpu({ device, shader, formats, media }) {
    const mod = shader('console.wgsl');
    const pipe = device.createRenderPipeline({
      label: 'agy-console-pixel',
      layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_console', targets: [{ format: formats.tex }] },
    });
    const samp = device.createSampler({
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    const ubuf = device.createBuffer({
      size: 208,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: 'agy-console-pixel ubuf',
    });
    const udata = new Float32Array(52);
    let boundTex: GPUTexture | null = null;
    let group: GPUBindGroup | null = null;

    return {
      frame({ enc, in: ins, out, params, audio, past, tick, time, width, height }) {
        const src = ins.in as GPUTexture;
        if (src !== boundTex) {
          boundTex = src;
          group = device.createBindGroup({
            layout: pipe.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: ubuf } },
              { binding: 1, resource: samp },
              { binding: 2, resource: src.createView() },
            ],
          });
        }

        const r = resolveConsole(tick, audio, past, params.palette as number, params.chord_sens as number);
        const bass = (audio.bands[0] + audio.bands[1] + audio.bands[2]) / 3;
        const mid = (audio.bands[4] + audio.bands[5] + audio.bands[6] + audio.bands[7] + audio.bands[8]) / 5;
        const high = (audio.bands[11] + audio.bands[12] + audio.bands[13] + audio.bands[14] + audio.bands[15]) / 5;

        let onsetEnv = 0;
        for (let a = 0; a < 10; a++) {
          if (past(a).onset) {
            onsetEnv = 1 - a / 10;
            break;
          }
        }
        const beatEnv = Math.max(Math.pow(1 - audio.phase, 3.5) * (0.35 + 0.65 * bass), onsetEnv * onsetEnv);

        const fbMode = Math.round(params.fallback as number);
        const useLandscape = fbMode === 2 || (fbMode === 0 && media.count() === 0) ? 1 : 0;
        const rawScale = Math.max(2, Math.min(12, Math.round(params.pixel_scale as number)));
        // Exact integer screen pixels per logical pixel, scaled cleanly to output height (1080p reference)
        const scale = Math.max(1, Math.round(rawScale * (height / 1080)));

        udata.set([width, height, scale, time], 0);
        udata.set([r.palIdx, Math.round(params.dither_mode as number), params.dither as number, Math.round(params.screen_fx as number)], 4);
        udata.set([params.grid as number, params.contrast as number, params.gain as number, useLandscape], 8);
        udata.set([bass, mid, high, audio.rms], 12);
        udata.set([audio.phase, beatEnv, onsetEnv, r.flash], 16);

        const pal = (ins.palette as Palette | undefined)?.stops ??
          Array.from({ length: 8 }, (_, k) => oklch(0.15 + 0.78 * (k / 7), 0.16, audio.pal + k * 0.11));
        for (let k = 0; k < 8; k++) {
          const stop = pal[Math.min(pal.length - 1, Math.floor((k * pal.length) / 8))];
          const lin = oklabToLinear(stop);
          udata.set([Math.max(0, lin[0]), Math.max(0, lin[1]), Math.max(0, lin[2]), 1], 20 + k * 4);
        }

        device.queue.writeBuffer(ubuf, 0, udata);
        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: out.out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
          label: 'agy-console-pixel pass',
        });
        rp.setPipeline(pipe);
        rp.setBindGroup(0, group!);
        rp.draw(3);
        rp.end();
      },
      release() {
        boundTex = null;
        group = null;
      },
      dispose() {
        ubuf.destroy();
      },
    };
  },
});
