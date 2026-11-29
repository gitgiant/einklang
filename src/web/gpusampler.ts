// GPU ms of about ten frames a second, from timestamp queries (FrameProfiler on the engine's encoder),
// always on where the device has them: the render-scale controller, the frame report and the debug
// panel's GPU line all read these samples. Without timestamp-query it does nothing.
import { FrameProfiler } from './gpu/profile.ts';
import type { Engine } from './engine.ts';

export class GpuSampler<T = unknown> {
  readonly available: boolean;
  private prof: FrameProfiler | null = null;
  private device: GPUDevice;
  private sampling = false;
  private reading = false;
  private next = 0;
  private every: number;

  constructor(device: GPUDevice, every = 100) {
    this.device = device; this.every = every;
    this.available = device.features.has('timestamp-query');
  }

  /** Before drawing a frame with `engine`: now and then, have its passes timed. */
  before(engine: Engine, now: number): void {
    if (!this.available || this.reading || now < this.next) return;
    this.next = now + this.every;
    engine.profiler = this.prof ??= new FrameProfiler(this.device);
    this.sampling = true;
  }

  /** After drawing it: `cb` gets its GPU ms, the scale it drew at and `tag` (what it showed), once the GPU is done. */
  after(engine: Engine, tag: T, cb: (ms: number, scale: number, tag: T) => void): void {
    if (!this.sampling) return;
    this.sampling = false; this.reading = true;
    engine.profiler = null;
    const scale = engine.drawnScale;
    this.prof!.read().then((p) => {
      const ms = Object.values(p.gpu ?? {}).reduce((a, b) => a + b, 0);
      if (ms > 0) cb(ms, scale, tag);
    }).catch(() => { /* device lost */ }).finally(() => { this.reading = false; });
  }
}
