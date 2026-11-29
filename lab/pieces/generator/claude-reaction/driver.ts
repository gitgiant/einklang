import { definePiece, oklch, BAR_TICKS, type Palette } from '../../../api/index.ts';

// Gray-Scott reaction-diffusion. GPU state (not synced): two storage buffers of (A, B) per cell, ping-ponged.
// Per frame: one advect pass (drift + seeds from every tick since the last frame), then `steps` sim steps
// per elapsed tick (two per dispatch: cs_step2), then the colour pass into the output. A fresh field is made on
// the GPU (init.wgsl: 48 seeded discs) rather than filled on the CPU and uploaded.
// With `in`, `luma` and `edges` wired (core-media) it runs media.wgsl instead: seeded from the picture's
// contours, the regime mapped from its luma, wiped at each phrase start, drawn as the picture lit through it.

const INIT_BYTES = 16 + 48 * 16, SIM_BYTES = 48 + 8 * 16 + 16, DRAW_BYTES = 32 + 8 * 16 + 16, MAX_SEEDS = 8, MAX_CATCHUP = 4, PHRASE = 4 * BAR_TICKS;

export default definePiece({
  gpu: ({ device, shader }) => {
    const simMod = shader('sim.wgsl'), drawMod = shader('draw.wgsl');
    const bgl = device.createBindGroupLayout({
      label: 'claude-reaction sim',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] });
    const advect = device.createComputePipeline({ label: 'claude-reaction advect', layout, compute: { module: simMod, entryPoint: 'cs_advect' } });
    const step = device.createComputePipeline({ label: 'claude-reaction step', layout, compute: { module: simMod, entryPoint: 'cs_step' } });
    const step2 = device.createComputePipeline({ label: 'claude-reaction step2', layout, compute: { module: simMod, entryPoint: 'cs_step2' } });
    const initBgl = device.createBindGroupLayout({
      label: 'claude-reaction init',
      entries: [{ binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } }, { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } }],
    });
    const init = device.createComputePipeline({ label: 'claude-reaction init', layout: device.createPipelineLayout({ bindGroupLayouts: [initBgl] }), compute: { module: shader('init.wgsl'), entryPoint: 'cs_init' } });
    const initU = device.createBuffer({ label: 'claude-reaction init u', size: INIT_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const initData = new ArrayBuffer(INIT_BYTES), iu = new Uint32Array(initData), ifl = new Float32Array(initData);
    const draw = device.createRenderPipeline({
      label: 'claude-reaction draw', layout: 'auto',
      vertex: { module: drawMod, entryPoint: 'vs_full' },
      fragment: { module: drawMod, entryPoint: 'fs_draw', targets: [{ format: 'rgba16float' }] },
    });
    // the media path: same buffers, its own pipelines with the picture in group 1
    const medMod = shader('media.wgsl'), C = GPUShaderStage.COMPUTE, F = GPUShaderStage.FRAGMENT;
    const mediaBgl = device.createBindGroupLayout({
      label: 'claude-reaction media',
      entries: [{ binding: 0, visibility: C | F, sampler: { type: 'filtering' } }, ...[1, 2, 3].map((binding) => ({ binding, visibility: C | F, texture: { sampleType: 'float' as const } }))],
    });
    const drawBglM = device.createBindGroupLayout({
      label: 'claude-reaction media draw',
      entries: [{ binding: 0, visibility: F, buffer: { type: 'uniform' } }, { binding: 1, visibility: F, buffer: { type: 'read-only-storage' } }],
    });
    const layoutM = device.createPipelineLayout({ bindGroupLayouts: [bgl, mediaBgl] });
    const advectM = device.createComputePipeline({ label: 'claude-reaction media advect', layout: layoutM, compute: { module: medMod, entryPoint: 'cs_advect' } });
    const stepM = device.createComputePipeline({ label: 'claude-reaction media step', layout: layoutM, compute: { module: medMod, entryPoint: 'cs_step' } });
    const step2M = device.createComputePipeline({ label: 'claude-reaction media step2', layout: layoutM, compute: { module: medMod, entryPoint: 'cs_step2' } });
    const drawM = device.createRenderPipeline({
      label: 'claude-reaction media draw', layout: device.createPipelineLayout({ bindGroupLayouts: [drawBglM, mediaBgl] }),
      vertex: { module: medMod, entryPoint: 'vs_full' },
      fragment: { module: medMod, entryPoint: 'fs_draw', targets: [{ format: 'rgba16float' }] },
    });
    const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    const simU = device.createBuffer({ label: 'claude-reaction sim u', size: SIM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const drawU = device.createBuffer({ label: 'claude-reaction draw u', size: DRAW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const simData = new ArrayBuffer(SIM_BYTES), su = new Uint32Array(simData), sf = new Float32Array(simData);
    const df = new Float32Array(DRAW_BYTES / 4);

    let W = 0, H = 0, cur = 0, lastTick = -Infinity;
    let bufs: GPUBuffer[] = [], simBg: GPUBindGroup[] = [], drawBg: GPUBindGroup[] = [], drawBgM: GPUBindGroup[] = [], initBg: GPUBindGroup | null = null;

    const alloc = (w: number, h: number) => {
      for (const b of bufs) b.destroy();
      W = w; H = h; cur = 0;
      bufs = [0, 1].map((i) => device.createBuffer({ label: `claude-reaction cells ${i}`, size: w * h * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }));
      initBg = device.createBindGroup({ layout: initBgl, entries: [{ binding: 0, resource: { buffer: initU } }, { binding: 1, resource: { buffer: bufs[0] } }] });
      simBg = [0, 1].map((i) => device.createBindGroup({
        layout: bgl,
        entries: [{ binding: 0, resource: { buffer: simU } }, { binding: 1, resource: { buffer: bufs[i] } }, { binding: 2, resource: { buffer: bufs[1 - i] } }],
      }));
      drawBg = [0, 1].map((i) => device.createBindGroup({
        layout: draw.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: drawU } }, { binding: 1, resource: { buffer: bufs[i] } }],
      }));
      drawBgM = [0, 1].map((i) => device.createBindGroup({
        layout: drawBglM,
        entries: [{ binding: 0, resource: { buffer: drawU } }, { binding: 1, resource: { buffer: bufs[i] } }],
      }));
    };

    /** Fresh field: A = 1 everywhere, a scatter of B spots (seeded noise, the same on every host), written by cs_init. */
    const reset = (enc: GPUCommandEncoder, rand: (a: number, b?: number) => number, seed: number) => {
      ifl.fill(0);
      iu.set([W, H, 48, 0], 0);
      for (let s = 0; s < 48; s++) ifl.set([rand(seed, s * 3) * W, rand(seed, s * 3 + 1) * H, 2 + rand(seed, s * 3 + 2) * 5, 0], 4 + s * 4);
      device.queue.writeBuffer(initU, 0, initData);
      const cp = enc.beginComputePass({ label: 'claude-reaction init' });
      cp.setPipeline(init); cp.setBindGroup(0, initBg!); cp.dispatchWorkgroups(Math.ceil(W / 16), Math.ceil(H / 16)); cp.end();
      cur = 0;
    };

    return {
      frame({ enc, out, in: ins, params, audio, time, tick, past, rand, width, height }) {
        const h = Math.round(Math.min(720, Math.max(90, params.cells as number))), w = Math.max(16, Math.round((h * width) / height));
        const med = ins.in && ins.luma && ins.edges ? device.createBindGroup({
          layout: mediaBgl,
          entries: [{ binding: 0, resource: samp }, ...[ins.in, ins.luma, ins.edges].map((t, i) => ({ binding: i + 1, resource: (t as GPUTexture).createView() }))],
        }) : null;
        let fresh = false;
        if (w !== W || h !== H) { alloc(w, h); fresh = true; }
        let ticks = tick - lastTick;
        if (fresh || ticks < 0 || ticks > 120) { reset(enc, rand, tick); ticks = 1; }
        ticks = Math.min(ticks, MAX_CATCHUP);
        lastTick = tick;

        const bass = (audio.bands[0] + audio.bands[1] + audio.bands[2]) / 3;
        let kick = 0;
        for (let ago = 0; ago < 24; ago++) if (past(ago).onset) kick = Math.max(kick, Math.exp(-ago / 7));

        if (ticks > 0) {
          // seeds: each onset in the ticks since the last frame drops two spots; a small one every 1.5 s keeps quiet music alive
          const seeds: number[] = [];
          const amt = params.seeds as number;
          for (let ago = ticks - 1; ago >= 0 && seeds.length < MAX_SEEDS * 4; ago--) {
            const t = tick - ago;
            if (amt > 0 && past(ago).onset)
              for (let k = 0; k < 2; k++) seeds.push(rand(t, k * 4) * W, rand(t, k * 4 + 1) * H, 3 + rand(t, k * 4 + 2) * 6 * amt, Math.min(1, amt));
            if (t % 90 === 0) seeds.push(rand(t, 9) * W, rand(t, 10) * H, 3, 1);
          }
          const nseed = Math.min(MAX_SEEDS, seeds.length / 4);
          su.set([W, H, nseed, 0], 0);
          sf.set([params.regime as number, params.spread as number, params.drive as number, bass], 4);
          sf.set([(params.drift as number) * (0.5 + 1.5 * bass) * ticks, (params.swirl as number) * ticks, time, 0], 8);
          sf.fill(0, 12);
          sf.set(seeds.slice(0, nseed * 4), 12);
          if (med) {
            // contours seed a little all the time and more on onsets; each phrase start wipes it back to the bare picture
            const tp = ((tick % PHRASE) + PHRASE) % PHRASE, wipe = tp < ticks && !fresh ? (params.reform as number) : 0;
            sf.set([(params.edge_seed as number) * (0.04 + 0.5 * kick * kick), params.threshold as number, wipe, params.luma_map as number], 44);
          }
          device.queue.writeBuffer(simU, 0, simData);

          const gx = Math.ceil(W / 16), gy = Math.ceil(H / 16);
          const cp = enc.beginComputePass({ label: 'claude-reaction' });
          if (med) cp.setBindGroup(1, med);
          cp.setPipeline(med ? advectM : advect); cp.setBindGroup(0, simBg[cur]); cp.dispatchWorkgroups(gx, gy); cur = 1 - cur;
          const n = Math.max(1, Math.round(params.steps as number)) * ticks;
          cp.setPipeline(med ? step2M : step2);
          for (let i = 0; i + 1 < n; i += 2) { cp.setBindGroup(0, simBg[cur]); cp.dispatchWorkgroups(gx, gy); cur = 1 - cur; }
          if (n & 1) { cp.setPipeline(med ? stepM : step); cp.setBindGroup(0, simBg[cur]); cp.dispatchWorkgroups(gx, gy); cur = 1 - cur; }
          cp.end();
        }

        const pal = (ins.palette as Palette | undefined)?.stops ?? Array.from({ length: 6 }, (_, i) => oklch(0.35 + i * 0.1, 0.13, audio.pal + i / 9));
        const bps = (audio.bpm > 0 ? audio.bpm : 120) / 60;
        df.fill(0);
        df.set([W, H, Math.min(8, pal.length), params.glow as number, kick, audio.rms, (time * bps / 16) * (params.cycle as number), params.relief as number], 0);
        pal.slice(0, 8).forEach((s, i) => df.set(s, 8 + i * 4));
        df.set([params.show as number, params.picture as number, 0, 0], 40);
        device.queue.writeBuffer(drawU, 0, df);
        const rp = enc.beginRenderPass({ colorAttachments: [{ view: out.out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
        if (med) { rp.setPipeline(drawM); rp.setBindGroup(0, drawBgM[cur]); rp.setBindGroup(1, med); }
        else { rp.setPipeline(draw); rp.setBindGroup(0, drawBg[cur]); }
        rp.draw(3); rp.end();
      },
      // off screen for a while (the engine evicts the scene): drop the grid; the next frame starts a fresh field
      release: () => { for (const b of bufs) b.destroy(); bufs = []; W = H = 0; lastTick = -Infinity; },
      dispose: () => { for (const b of bufs) b.destroy(); simU.destroy(); drawU.destroy(); initU.destroy(); },
      status: () => `${W}x${H} cells`,
    };
  },
});
