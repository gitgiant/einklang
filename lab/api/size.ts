// Internal sizes for a piece's own frame-sized textures (sim grids, splat accumulators, MSAA
// targets): fitted into a fixed pixel area, so a 4K output costs what 1080p does. Sample the
// result up into the output with a filtering sampler (uv, not textureLoad at output pixels).
//
// HOST_QUALITY is the host's graphics settings (src/web/graphics.ts, ☰ → graphics), per device and
// never hashed: only what a host draws may follow it, never state another host must agree on. The
// lab, gate and tests never change it (the defaults are full quality, as before).

/** 1920x1080: at or under it a texture keeps the output's size (nothing changes there). */
export const GRID_PX = 1920 * 1080;

/** This host's quality knobs. Read them per frame (or per allocation); the defaults are what the gate measures. */
export const HOST_QUALITY = {
  /** gridSize's default area: 1280x720 (low) / 1920x1080 (medium, the default) / 2560x1440 (high). */
  gridPx: GRID_PX,
  /** Share of unhashed particles / instances to draw (1 = all); keep a stable subset (e.g. rand < density). */
  density: 1,
  /** core-post's bloom: 0 off, 1 half (chain at 1/8 size), 2 full (1/4 size). */
  post: 2 as 0 | 1 | 2,
};

/** `width` x `height` fitted into `maxPx` pixels: aspect kept, never larger than the output. */
export function gridSize(width: number, height: number, maxPx = HOST_QUALITY.gridPx): [number, number] {
  const k = Math.min(1, Math.sqrt(maxPx / Math.max(1, width * height)));
  return [Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k))];
}
