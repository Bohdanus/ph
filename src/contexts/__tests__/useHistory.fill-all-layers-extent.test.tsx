// An All Layers fill records the document bounds of the raster it was clicked on. With an earlier Resize switched off the
// layer is replayed at its old extent, and the fill has to project its raster pixels over THAT extent (PEWORK-1742):
// with the recorded width the first pixel landed beside the region it was clicked in, and was left unfilled.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as P from './pixel-history.harness.ts';
import type { ToolArgs } from '../tool-types.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

beforeEach(() => P.installCanvasGlobals());
afterEach(() => {
  P.releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const BLUE = [0, 0, 255, 255];

const bucket = (layerBounds: { x: number; y: number; width: number; height: number }, pos: { x: number; y: number }) =>
  ({
    toolName: 'paint-bucket',
    color: '#0000ff',
    alpha: 1,
    tolerance: 0,
    contiguous: true,
    sampleAllLayers: true,
    layerBounds,
    pos,
  }) as unknown as ToolArgs;

const pixels = (hook: P.Hook) => {
  const raster = P.shownRaster(P.topLayer(hook));
  return { width: raster.width, height: raster.height, data: Array.from(P.bytesOf(raster)) };
};

const fill = async (hook: P.Hook, ...click: Parameters<typeof bucket>) => {
  await P.run(async () => {
    expect(await hook.result.current.layers.updateLayerByTool({ id: 'raster', toolArgs: bucket(...click) })).toBe(true);
  });
};

describe('an All Layers fill replayed after the resize before it was switched off', () => {
  // `column` is the clicked pixel; with the negative origin it is the first one inside the document.
  it.each([
    { name: 'a positive origin', x: 10, column: 0 },
    { name: 'a negative origin', x: -2, column: 2 },
  ])('fills what a fill on the unresized layer fills: $name', async ({ x, column }) => {
    const y = 8;
    const base = { x, y, w: 4, h: 2 };
    const unresized = { x, y, width: 4, height: 2 };
    const resized = { x, y, width: 8, height: 2 };
    const seed = { x: column, y: 0 };

    const straight = P.mount('fill-extent-straight', base);
    const original = pixels(straight);
    await fill(straight, unresized, seed);
    const expected = pixels(straight);
    expect(expected.data).toEqual(
      Object.assign([...original.data], Object.fromEntries(BLUE.map((v, i) => [column * 4 + i, v])))
    );

    const hook = P.mount('fill-extent-resized', base);
    await P.perform(hook, { k: 'resize', x, y, w: 8, h: 2 });
    const resizeId = hook.result.current.store.history.at(-1)!.id;
    await fill(hook, resized, seed);
    const withResize = pixels(hook);
    const operations = JSON.stringify(P.topLayer(hook).operations.at(-1));

    await P.toggle(hook, resizeId);
    expect(pixels(hook)).toEqual(expected);
    expect(JSON.stringify(P.topLayer(hook).operations.at(-1))).toBe(operations);
    // With no operation left on the layer the durable comparison covers its pixels, not only its bounds.
    expect(P.topLayer(hook).operations.some(({ enabled }) => enabled)).toBe(false);
    expect(await P.durableDifference(hook, 'fill-extent-resized')).toEqual([]);

    await P.undo(hook);
    await P.redo(hook);
    expect(pixels(hook)).toEqual(expected);

    await P.toggle(hook, resizeId);
    expect(pixels(hook)).toEqual(withResize);
  });
});
