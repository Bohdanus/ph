import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as P from './pixel-history.harness.ts';
import { processorPresentationBounds } from '../presentation-evaluator.ts';
import { paintBucket, type FillToolArgs } from '../../tools/fill.ts';
import { cloneStamp, type CloneStampToolArgs } from '../../tools/cloneStamp.ts';

import { bitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

beforeEach(() => {
  P.installCanvasGlobals();
});
afterEach(() => {
  P.releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const params = { density: 1, base: { x: 10, y: 8, w: 4, h: 2 } };
const pixels = (hook: P.Hook) => Array.from(P.bytesOf(P.shownRaster(P.topLayer(hook))));
const first = { x: 0, y: 0 };
const source = { x: 2, y: 0 };

async function paint(hook: P.Hook, kind: 'paint-bucket' | 'clone-stamp', mode: 'all-layers' | 'current-and-below') {
  const layerBounds = processorPresentationBounds(P.topLayer(hook));
  const args =
    kind === 'paint-bucket'
      ? ({
          toolName: kind,
          sampleAllLayers: true,
          tolerance: 0,
          contiguous: true,
          alpha: 1,
          color: '#0000ff',
          pos: first,
          layerBounds,
        } satisfies FillToolArgs)
      : ({
          toolName: kind,
          sample: mode,
          size: 1,
          hardness: 100,
          alpha: 1,
          flow: 100,
          source,
          aligned: true,
          samplingOffset: source,
          points: [first],
          layerBounds,
        } satisfies CloneStampToolArgs);
  let committed = false;
  await P.run(async () => {
    committed = await hook.result.current.layers.updateLayerByTool({ id: P.topLayerId(hook), toolArgs: args });
  });
  expect(committed).toBe(true);
}

describe('composite reads after switching off a preceding Move (PEWORK-1720)', () => {
  it.each([
    ['paint-bucket', 'all-layers', [0, 0, 255, 255]],
    ['clone-stamp', 'all-layers', [12, 20, 30, 255]],
    ['clone-stamp', 'current-and-below', [12, 20, 30, 255]],
  ] as const)('rebases %s in %s mode and preserves the recorded operation', async (kind, mode, firstPixel) => {
    const moved = P.open('composite-moved', params);
    const straight = P.open('composite-straight', params);
    const original = pixels(moved.hook);
    expect(await P.exec(moved, { a: 'do', spec: { k: 'move', x: 20, y: 3 } })).toBe(true);
    const move = moved.hook.result.current.store.history[1]!.id;
    const movedPos = processorPresentationBounds(P.topLayer(moved.hook));
    expect(movedPos.x).not.toBe(params.base.x);
    await paint(moved.hook, kind, mode);
    await paint(straight.hook, kind, mode);

    const recorded = JSON.stringify(moved.hook.result.current.store.history[2]!.args);
    const painted = pixels(moved.hook);
    const expected = [...firstPixel, ...original.slice(4)];
    expect(painted).toEqual(expected);
    expect(pixels(straight.hook)).toEqual(expected);

    await P.toggle(moved.hook, move);
    expect(P.sameDoc(P.docSnap(moved.hook), P.docSnap(straight.hook))).toBeNull();
    expect(await P.durableDifference(moved.hook, 'composite-moved')).toEqual([]);

    await P.undo(moved.hook);
    expect(pixels(moved.hook)).toEqual(original);
    await P.redo(moved.hook);
    expect(pixels(moved.hook)).toEqual(expected);
    await P.toggle(moved.hook, move);
    expect(processorPresentationBounds(P.topLayer(moved.hook))).toEqual(movedPos);
    expect(pixels(moved.hook)).toEqual(painted);
    expect(JSON.stringify(moved.hook.result.current.store.history[2]!.args)).toBe(recorded);
  });
});

it.each([
  { x: 0, y: 0 },
  { x: -3.25, y: 2.25 },
  // The recorded extent is 4 wide and the staged one 8. The fill projects its raster over the staged extent, so only
  // its first pixel lies over the clicked red (PEWORK-1742); the Clone Stamp reads the staged position alone.
])('samples at staged $x,$y, the fill over the staged extent', (origin) => {
  stubPixelOffscreenCanvas();
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const blue = [0, 0, 255, 255];
  const colors = [...red, ...red, ...green, ...green];
  const bitmap = (values: number[]) =>
    bitmapFrom({ data: new Uint8ClampedArray(values), width: values.length / 4, height: 1, colorSpace: 'srgb' });
  const size = { width: 4, height: 1 };
  const maskBytes = [...colors, ...new Array<number>(16).fill(0)];
  const documentSample = Object.freeze({ bitmap: bitmap(maskBytes), x: origin.x - 0.25, y: origin.y - 0.25 });
  const stagedOrigin = { ...origin, width: 8, height: 1 };
  const processorInput = {
    bitmap: bitmap(colors),
    size,
    documentSample,
    layerOrigin: stagedOrigin,
    layerExtent: { width: 8, height: 1 },
  };
  const layerBounds = Object.freeze({ x: origin.x + 4, y: origin.y + 1, ...size });
  const [fill] = paintBucket(processorInput)({
    toolName: 'paint-bucket',
    sampleAllLayers: true,
    tolerance: 0,
    contiguous: true,
    alpha: 1,
    color: '#0000ff',
    pos: first,
    layerBounds,
  });
  const [clone] = cloneStamp(processorInput)({
    toolName: 'clone-stamp',
    sample: 'all-layers',
    size: 1,
    hardness: 100,
    alpha: 1,
    flow: 100,
    source,
    aligned: true,
    samplingOffset: source,
    points: [first],
    layerBounds,
  });
  expect(Array.from(readPixelSource(fill)!.data)).toEqual([...blue, ...red, ...green, ...green]);
  expect(Array.from(readPixelSource(clone)!.data)).toEqual([...green, ...red, ...green, ...green]);
  expect(Array.from(readPixelSource(documentSample.bitmap)!.data)).toEqual(maskBytes);
  expect(layerBounds.x).toBe(origin.x + 4);
});
