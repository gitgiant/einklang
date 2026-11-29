// Internal sizes for a piece's own frame-sized textures (sim grids, splat accumulators, MSAA
// targets): fitted into a fixed pixel area, so a 4K output costs what 1080p does. Sample the
// result up into the output with a filtering sampler (uv, not textureLoad at output pixels).

/** 1920x1080: at or under it a texture keeps the output's size (nothing changes there). */
export const GRID_PX = 1920 * 1080;

/** `width` x `height` fitted into `maxPx` pixels: aspect kept, never larger than the output. */
export function gridSize(width: number, height: number, maxPx = GRID_PX): [number, number] {
  const k = Math.min(1, Math.sqrt(maxPx / Math.max(1, width * height)));
  return [Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k))];
}
