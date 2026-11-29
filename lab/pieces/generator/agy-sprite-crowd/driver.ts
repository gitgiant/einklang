import { definePiece, HOST_QUALITY, oklabToLinear, oklch, type Palette } from '../../../api/index.ts';
import { buildSpriteAtlas } from './sprites.ts';

const MAX_CROWD = 160;
const MAX_EMOTES = 48;
const TOTAL_SLOTS = MAX_CROWD + MAX_EMOTES;
const SPRITE_STRIDE = 64; // 16 floats per Sprite

export default definePiece({
  gpu({ device, shader, formats, media }) {
    const mod = shader('crowd.wgsl');
    const atlas = buildSpriteAtlas(device);
    const C = GPUShaderStage.COMPUTE;
    const V = GPUShaderStage.VERTEX;
    const F = GPUShaderStage.FRAGMENT;

    const layout = device.createBindGroupLayout({
      label: 'agy-sprite-crowd bgl',
      entries: [
        { binding: 0, visibility: C | V | F, buffer: { type: 'uniform' } },
        { binding: 1, visibility: C | V, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: C, buffer: { type: 'storage' } },
        { binding: 3, visibility: C | F, sampler: {} },
        { binding: 4, visibility: C | F, texture: {} }, // bg
        { binding: 5, visibility: C | F, texture: {} }, // luma
        { binding: 6, visibility: C, texture: {} },     // edges
        { binding: 7, visibility: F, texture: { sampleType: 'uint', viewDimension: '2d-array' } }, // sprite atlas
      ],
    });
    const pl = device.createPipelineLayout({ bindGroupLayouts: [layout] });

    const simPipe = device.createComputePipeline({
      label: 'agy-sprite-crowd sim',
      layout: pl,
      compute: { module: mod, entryPoint: 'cs_crowd' },
    });
    const bgPipe = device.createRenderPipeline({
      label: 'agy-sprite-crowd bg',
      layout: pl,
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_bg', targets: [{ format: formats.tex }] },
    });
    const alphaBlend: GPUBlendState = {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
    const shadowPipe = device.createRenderPipeline({
      label: 'agy-sprite-crowd shadows',
      layout: pl,
      vertex: { module: mod, entryPoint: 'vs_shadow' },
      fragment: { module: mod, entryPoint: 'fs_shadow', targets: [{ format: formats.tex, blend: alphaBlend }] },
    });
    const spritePipe = device.createRenderPipeline({
      label: 'agy-sprite-crowd sprites',
      layout: pl,
      vertex: { module: mod, entryPoint: 'vs_sprite' },
      fragment: { module: mod, entryPoint: 'fs_sprite', targets: [{ format: formats.tex, blend: alphaBlend }] },
    });

    const samp = device.createSampler({
      minFilter: 'linear',
      magFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
    });
    const dummy = device.createTexture({
      label: 'agy-sprite-crowd dummy',
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: dummy }, new Uint8Array([0, 0, 0, 255]), { bytesPerRow: 4 }, [1, 1]);

    const ubuf = device.createBuffer({
      size: 256,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      label: 'agy-sprite-crowd ubuf',
    });
    const udata = new Float32Array(64);
    const atlasView = atlas.createView({ dimension: '2d-array' });

    let states: GPUBuffer[] = [];
    let groups: GPUBindGroup[] = [];
    let boundTex: (GPUTexture | null)[] = [null, null, null];
    let current = 0;
    let lastTick = -Infinity;
    let lastSize = '';
    let lastPhase = 1;

    const ensureStates = () => {
      if (states.length === 2) return;
      states = [0, 1].map((i) =>
        device.createBuffer({
          size: TOTAL_SLOTS * SPRITE_STRIDE,
          usage: GPUBufferUsage.STORAGE,
          label: `agy-sprite-crowd state ${i}`,
        }),
      );
      boundTex = [null, null, null];
      groups = [];
      lastTick = -Infinity;
    };

    return {
      frame({ enc, in: ins, out, params, audio, past, tick, time, width, height }) {
        ensureStates();

        const bgTex = (ins.bg as GPUTexture | undefined) ?? dummy;
        const lumaTex = (ins.luma as GPUTexture | undefined) ?? dummy;
        const edgeTex = (ins.edges as GPUTexture | undefined) ?? dummy;
        const hasBg = ins.bg !== undefined;
        const hasLuma = ins.luma !== undefined;
        const hasEdges = ins.edges !== undefined;

        if (boundTex[0] !== bgTex || boundTex[1] !== lumaTex || boundTex[2] !== edgeTex || groups.length === 0) {
          boundTex = [bgTex, lumaTex, edgeTex];
          const bgView = bgTex.createView();
          const lumaView = lumaTex.createView();
          const edgeView = edgeTex.createView();
          groups = [0, 1].map((i) =>
            device.createBindGroup({
              layout,
              entries: [
                { binding: 0, resource: { buffer: ubuf } },
                { binding: 1, resource: { buffer: states[i] } },
                { binding: 2, resource: { buffer: states[1 - i] } },
                { binding: 3, resource: samp },
                { binding: 4, resource: bgView },
                { binding: 5, resource: lumaView },
                { binding: 6, resource: edgeView },
                { binding: 7, resource: atlasView },
              ],
            }),
          );
        }

        const bass = (audio.bands[0] + audio.bands[1] + audio.bands[2]) / 3;
        const mid = (audio.bands[4] + audio.bands[5] + audio.bands[6] + audio.bands[7] + audio.bands[8]) / 5;
        const high = (audio.bands[11] + audio.bands[12] + audio.bands[13] + audio.bands[14] + audio.bands[15]) / 5;

        let onsetPulse = 0;
        for (let a = 0; a < 10; a++) {
          if (past(a).onset) {
            onsetPulse = 1 - a / 10;
            break;
          }
        }
        const beatTrigger = audio.phase < lastPhase || audio.onset ? 1 : 0;
        lastPhase = audio.phase;
        const beatPulse = Math.max(Math.pow(1 - audio.phase, 3.5) * (0.4 + 0.6 * bass), onsetPulse * onsetPulse);

        const sizeKey = `${width}x${height}`;
        const elapsed = tick - lastTick;
        const reset = elapsed < 0 || elapsed > 45 || sizeKey !== lastSize;
        const dt = reset ? 1 / 60 : Math.min(3, Math.max(0, elapsed)) / 60;

        // Resolve console palette: wired console_pal signal overrides palette_mode enum
        let palIdx = Math.round(params.palette_mode as number);
        if (typeof ins.console_pal === 'number' && Number.isFinite(ins.console_pal)) {
          palIdx = Math.max(0, Math.min(3, Math.round(ins.console_pal * 3)));
        }

        // Choose brightness map source: if host media is picked and luma wired -> use luma;
        // if bg is wired without host media (fallback pixel landscape!) -> use bg luminance!
        const lumaSource = hasLuma && media.count() > 0 ? 1 : hasBg ? 2 : 0;
        const activeCount = Math.max(8, Math.min(MAX_CROWD, Math.round(params.count as number)));
        const rawPxScale = Math.max(2, Math.min(10, Math.round(params.pixel_scale as number)));
        const rawGridScale = Math.max(2, Math.min(12, Math.round(params.grid_scale as number)));
        // Exact integer magnification scaled to output height (1080p reference)
        const pxScale = Math.max(1, Math.round(rawPxScale * (height / 1080)));
        const gridScale = Math.max(1, Math.round(rawGridScale * (height / 1080)));

        udata.set([width, height, pxScale, time], 0);
        udata.set([dt, reset ? 1 : 0, activeCount, TOTAL_SLOTS], 4);
        udata.set([params.flock as number, params.jump as number, params.dance as number, params.speed as number], 8);
        udata.set([params.ground as number, params.outline as number, Math.round(params.screen_fx as number), params.grid as number], 12);
        udata.set([hasBg ? 1 : 0, lumaSource, hasEdges && media.count() > 0 ? 1 : 0, palIdx], 16);
        udata.set([bass, mid, high, audio.rms], 20);
        udata.set([audio.phase, beatPulse, onsetPulse, beatTrigger], 24);
        udata.set([HOST_QUALITY.density, gridScale, tick, 0], 28);

        const pal = (ins.palette as Palette | undefined)?.stops ??
          Array.from({ length: 8 }, (_, k) => oklch(0.2 + 0.72 * (k / 7), 0.17, audio.pal + k * 0.13));
        for (let k = 0; k < 8; k++) {
          const stop = pal[Math.min(pal.length - 1, Math.floor((k * pal.length) / 8))];
          const lin = oklabToLinear(stop);
          udata.set([Math.max(0, lin[0]), Math.max(0, lin[1]), Math.max(0, lin[2]), 1], 32 + k * 4);
        }

        device.queue.writeBuffer(ubuf, 0, udata);

        if (reset || elapsed > 0) {
          const cp = enc.beginComputePass({ label: 'agy-sprite-crowd sim' });
          cp.setPipeline(simPipe);
          cp.setBindGroup(0, groups[current]);
          cp.dispatchWorkgroups(Math.ceil(TOTAL_SLOTS / 64));
          cp.end();
          current = 1 - current;
        }
        lastTick = tick;
        lastSize = sizeKey;

        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: out.out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
          label: 'agy-sprite-crowd render',
        });
        rp.setBindGroup(0, groups[current]);
        rp.setPipeline(bgPipe);
        rp.draw(3);
        rp.setPipeline(shadowPipe);
        rp.draw(6, activeCount);
        rp.setPipeline(spritePipe);
        rp.draw(6, TOTAL_SLOTS);
        rp.end();
      },
      release() {
        for (const s of states) s.destroy();
        states = [];
        groups = [];
        boundTex = [null, null, null];
        lastTick = -Infinity;
      },
      dispose() {
        for (const s of states) s.destroy();
        states = [];
        ubuf.destroy();
        dummy.destroy();
        atlas.destroy();
      },
    };
  },
});
