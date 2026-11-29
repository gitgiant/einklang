import { definePiece, oklabToLinear, oklch, smooth01, TICKS_PER_BEAT, type Palette } from '../../../api/index.ts';

// U in iso.wgsl: 8 vec4 + 4 band vec4 + 8 palette vec4
const UBYTES = (8 + 4 + 8) * 16;

export default definePiece({
  gpu: ({ device, shader, media }) => {
    const mod = shader('iso.wgsl');
    const ubuf = device.createBuffer({ label: 'media-iso', size: UBYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const samp = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    const depthState = (write: boolean): GPUDepthStencilState => ({ format: 'depth24plus', depthWriteEnabled: write, depthCompare: write ? 'less' : 'always' });
    const sky = device.createRenderPipeline({
      label: 'media-iso sky', layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_sky', targets: [{ format: 'rgba16float' }] },
      depthStencil: depthState(false),
    });
    const blocks = device.createRenderPipeline({
      label: 'media-iso blocks', layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_block' },
      fragment: { module: mod, entryPoint: 'fs_block', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
      depthStencil: depthState(true),
    });
    const up = device.createRenderPipeline({
      label: 'media-iso upscale', layout: 'auto',
      vertex: { module: mod, entryPoint: 'vs_full' },
      fragment: { module: mod, entryPoint: 'fs_up', targets: [{ format: 'rgba16float' }] },
    });
    const dummy = (format: GPUTextureFormat) => {
      const t = device.createTexture({ label: `media-iso dummy ${format}`, size: [1, 1], format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      return t;
    };
    const noTex = dummy('rgba16float'), noMask = dummy('r16float');
    const skyBg = device.createBindGroup({ layout: sky.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubuf } }] });
    let low: GPUTexture | null = null, depth: GPUTexture | null = null, upBg: GPUBindGroup | null = null;
    let blockBg: GPUBindGroup | null = null, bgIn: GPUTexture | null = null, bgH: GPUTexture | null = null;
    const data = new Float32Array(UBYTES / 4);
    let info = '';
    return {
      frame({ enc, out, in: ins, params, audio, past, time, tick, sub, width, height }) {
        const P = (k: string) => params[k] as number;
        // ---- low-res target: a whole number of screen pixels per art pixel
        const scale = Math.max(1, Math.round(height / Math.max(60, P('pixels'))));
        const lw = Math.ceil(width / scale), lh = Math.ceil(height / scale);
        if (!low || low.width !== lw || low.height !== lh) {
          low?.destroy(); depth?.destroy();
          low = device.createTexture({ label: 'media-iso low', size: [lw, lh], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
          depth = device.createTexture({ label: 'media-iso depth', size: [lw, lh], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
          upBg = device.createBindGroup({ layout: up.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubuf } }, { binding: 4, resource: low.createView() }] });
        }
        // ---- inputs: the picture, or the island when there is none
        const tin = ins.in as GPUTexture | undefined, th = ins.height as GPUTexture | undefined;
        const src = Math.round(P('source'));
        const island = src === 2 || (src === 0 && (media.count() === 0 || (!tin && !th)));
        const tIn = tin ?? noTex, tH = th ?? noMask;
        if (!blockBg || bgIn !== tIn || bgH !== tH) {
          bgIn = tIn; bgH = tH;
          blockBg = device.createBindGroup({
            layout: blocks.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: ubuf } }, { binding: 1, resource: samp },
              { binding: 2, resource: tIn.createView() }, { binding: 3, resource: tH.createView() },
            ],
          });
        }
        // ---- grid and tile size: the diamond fits the frame, tiles an even number of art pixels wide
        const N = Math.round(P('cells')), M = Math.max(4, Math.round(N * height / width));
        const half = (N + M) / 2, hgt = P('height');
        const fit = Math.min((lw * 0.9) / half, (lh * 0.86) / (half / 2 + hgt * 0.75 + 1));
        const W = Math.max(2, 2 * Math.floor((fit * P('zoom')) / 2));
        const H = hgt * W, base = Math.max(3, Math.round(W * 0.8));
        // ---- clock: the fixed beat grid
        const beats = (tick + sub / 256) / TICKS_PER_BEAT;
        const bi = Math.floor(beats), ph = beats - bi;
        const turn = Math.round(P('turn'));
        let ang = 0;
        if (turn > 0) {
          const every = turn * 4, k = Math.floor(beats / every), local = beats - k * every;
          ang = (k - 1 + smooth01(local)) * Math.PI / 2;
        }
        const pan = P('pan');
        const panX = Math.round(Math.sin((beats / 64) * 2 * Math.PI) * lw * 0.035 * pan);
        const panY = Math.round(Math.sin((beats / 48) * 2 * Math.PI + 1.3) * lh * 0.03 * pan);
        // ---- audio: bass (short average), the last onset
        let bass = 0;
        for (let ago = 0; ago < 6; ago++) { const b = past(ago).bands; bass += (b[0] + b[1] + b[2]) / 3; }
        bass /= 6;
        let age = 99, seed = 0;
        for (let ago = 0; ago < 40; ago++) if (past(ago).onset) { age = ago / 60; seed = tick - ago; break; }
        const pal = (ins.palette as Palette | undefined)?.stops ?? Array.from({ length: 8 }, (_, i) => oklch(0.35 + i * 0.08, 0.13, audio.pal + 0.55 + i * 0.05));
        data.set([lw, lh, W, H], 0);
        data.set([N, M, ang, P('gap')], 4);
        data.set([panX, panY, time, island ? 1 : 0], 8);
        data.set([bass * P('bass'), Math.round(P('step')), P('ripple') * (0.4 + 0.6 * Math.min(1, audio.rms * 2.5)), ph], 12);
        data.set([bi, P('spectrum'), age, seed], 16);
        data.set([P('pop'), Math.round(P('colour')), Math.round(P('levels')), P('tint')], 20);
        data.set([P('sea'), base, P('outline'), th ? 1 : 0], 24);
        data.set([scale, (lw * scale - width) / 2, (lh * scale - height) / 2, Math.round(lh / 2 + H * 0.3 - base * 0.5)], 28);
        data.set(audio.bands.subarray(0, 16), 32);
        for (let i = 0; i < 8; i++) data.set([...oklabToLinear(pal[Math.min(pal.length - 1, Math.floor((i * pal.length) / 8))]).map((c) => Math.max(0, c)), 1], 48 + i * 4);
        device.queue.writeBuffer(ubuf, 0, data);
        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: low.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }],
          depthStencilAttachment: { view: depth!.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' },
        });
        rp.setPipeline(sky); rp.setBindGroup(0, skyBg); rp.draw(3);
        rp.setPipeline(blocks); rp.setBindGroup(0, blockBg); rp.draw(30, N * M);
        rp.end();
        const fp = enc.beginRenderPass({ colorAttachments: [{ view: out.out.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
        fp.setPipeline(up); fp.setBindGroup(0, upBg!); fp.draw(3);
        fp.end();
        info = `${island ? 'island' : 'picture'} ${N}x${M} tile ${W}px, ${lw}x${lh} art px`;
      },
      release: () => { low?.destroy(); depth?.destroy(); low = null; depth = null; upBg = null; },
      dispose: () => { ubuf.destroy(); noTex.destroy(); noMask.destroy(); low?.destroy(); depth?.destroy(); },
      status: () => info,
    };
  },
});
