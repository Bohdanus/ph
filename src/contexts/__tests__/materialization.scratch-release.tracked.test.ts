// PEWORK-1493: each canvas replay paints and converts is given back exactly once, only after its conversion settled, never when it
// is the result and never when it is borrowed or shared. The surfaces discard their pixels when resized, as a browser's do, and the
// conversion cuts its bitmap from the pixels the canvas has when it completes, so a canvas given back early or used afterwards
// changes the bytes that are compared here.
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { DurableLayerSource, DurableOperation } from '../history-model.ts';
import { materializeLayer } from '../materialization.ts';
import {
  releasedAfterLastUse,
  setCanvasFaults,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import {
  alphaAt,
  blank,
  borrowedBitmap,
  frameOf,
  lentSurface,
  installConversions,
  layerOf,
  opaqueCount,
  rawPixels,
  RefusingCanvas,
  requestOn,
  scaleBy,
  setDrawFailsAt,
  type PixelBitmap,
} from './materialization-scratch.harness.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  registries.splice(0).forEach((registry) => registry.shutdown());
});

const registries: AssetRegistry[] = [];

/** The three places replay paints a canvas of its own, each with the canvas it converts and the bytes it must hold. */
const PATHS = ['copy', 'retained segment', 'frame render'] as const;
type Path = (typeof PATHS)[number];

function arrange(path: Path, faults: Parameters<typeof installConversions>[0] = {}) {
  const installed = installConversions(faults);
  vi.stubGlobal('OffscreenCanvas', RefusingCanvas);
  setDrawFailsAt(-1);
  const registry = new AssetRegistry();
  registries.push(registry);
  let layer: DurableReplayLayer;
  let borrowed: PixelBitmap | null = null;
  let expectedOpaque: number;
  let frame: ReturnType<typeof frameOf> | undefined;
  if (path === 'copy') {
    // The bitmap is 6 x 5 but the layer's place is beyond the affine cap, so replay copies the raster as it is.
    borrowed = borrowedBitmap(6, 5);
    const assetId = registry.registerBaseline('doc', borrowed as unknown as ImageBitmap, { ownership: 'borrow' });
    layer = layerOf('layer-1', { kind: 'raster', assetId, width: 6, height: 5 } as DurableLayerSource, {
      width: 9000,
      height: 9000,
    });
    expectedOpaque = 30;
  } else if (path === 'retained segment') {
    layer = layerOf('layer-1', blank(10), { width: 10, height: 10 }, [scaleBy(2)]);
    expectedOpaque = 400;
  } else {
    layer = layerOf('layer-1', blank(10), { width: 10, height: 10 });
    frame = frameOf(30, 20);
    expectedOpaque = 100;
  }
  const request = requestOn(registry, frame ? { frame } : {});
  // The canvas the path converts: the copy is the first canvas made, the others follow the blank source.
  const target = path === 'copy' ? 0 : 1;
  return { ...installed, registry, layer, request, borrowed, expectedOpaque, target, frame };
}

const bytesOf = (bitmap: unknown) => Array.from(rawPixels(bitmap));

describe.each(PATHS)('the canvas of the %s', (path) => {
  it('is given back once, after the conversion read it, and the bitmap holds what was drawn', async () => {
    const { canvases, request, layer, expectedOpaque, target, borrowed } = arrange(path);

    const result = await materializeLayer(layer, request);

    const scratch = canvases[target]!;
    expect(canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'))).toEqual([scratch]);
    expect(zeroings(scratch)).toBe('1w/1h');
    expect(releasedAfterLastUse(scratch)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
    expect(result.bitmap).not.toBe(scratch);
    expect(opaqueCount(result.bitmap)).toBe(expectedOpaque);
    if (borrowed) {
      expect(bytesOf(result.bitmap)).toEqual(Array.from(borrowed.pixels));
      expect(borrowed.close).not.toHaveBeenCalled();
    }
    // Everything else replay made: the blank source is the layer's own raster until the result replaces it and is then given back
    // once, after the draw read it. A copy of a registered raster has no canvas but its own.
    for (const other of canvases.filter((canvas) => canvas !== scratch)) {
      expect(['0w/0h', '1w/1h']).toContain(zeroings(other));
      if (zeroings(other) === '1w/1h') expect(releasedAfterLastUse(other)).toBe(true);
    }
    if (path !== 'copy') expect(zeroings(canvases[0]!)).toBe('1w/1h');
    result.lease.release();
  });

  it('keeps its pixels while the conversion is pending, so a conversion still reading it sees the picture', async () => {
    const { canvases, conversions, request, layer, expectedOpaque, target } = arrange(path);
    conversions.hold = true;

    const pending = materializeLayer(layer, request);
    await vi.waitFor(() => expect(conversions.list).toHaveLength(1));

    const scratch = canvases[target]!;
    expect(conversions.list[0]!.canvas).toBe(scratch);
    expect(zeroings(scratch)).toBe('0w/0h');
    expect(opaqueCount({ pixels: scratch.ctx.pixels })).toBe(expectedOpaque);

    conversions.list[0]!.settle();
    const result = await pending;
    expect(opaqueCount(result.bitmap)).toBe(expectedOpaque);
    expect(zeroings(scratch)).toBe('1w/1h');
    expect(releasedAfterLastUse(scratch)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
    result.lease.release();
  });

  it('is the result itself, whole and not given back, where there is no createImageBitmap', async () => {
    const { canvases, request, layer, expectedOpaque, target } = arrange(path);
    vi.stubGlobal('createImageBitmap', undefined);

    const result = await materializeLayer(layer, request);

    const scratch = canvases[target]!;
    expect(result.bitmap).toBe(scratch);
    expect(zeroings(scratch)).toBe('0w/0h');
    expect(scratch.released).toBe(false);
    expect(opaqueCount({ pixels: scratch.ctx.pixels })).toBe(expectedOpaque);
    expect(usesAfterRelease(canvases)).toEqual([]);
    result.lease.release();
  });

  it.each([
    ['no 2d context', { nullContextAt: 0 }, /2D canvas context/],
    ['a draw that throws', null, /draw failed/],
  ] as const)(
    'is given back once when it has %s, with that error, and nothing is cached',
    async (_name, faults, error) => {
      const { canvases, conversions, request, layer, registry, target, borrowed } = arrange(path, faults ?? {});
      if (faults) setCanvasFaults({ nullContextAt: target });
      else setDrawFailsAt(target);

      await expect(materializeLayer(layer, request)).rejects.toThrow(error);

      expect(zeroings(canvases[target]!)).toBe('1w/1h');
      expect(conversions.list).toEqual([]);
      expect(usesAfterRelease(canvases)).toEqual([]);
      expect(registry.censusHoldings().cache).toEqual([]);
      if (borrowed) expect(borrowed.close).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['at once', false],
    ['late, after the canvas sat in a held conversion', true],
  ])('is given back once, after the conversion refused %s, with the conversion’s own error', async (_name, late) => {
    const { canvases, conversions, request, layer, registry, target } = arrange(path);
    const refusal = new Error('conversion refused');
    if (late) conversions.hold = true;
    else conversions.refusal = refusal;

    const outcome = materializeLayer(layer, request).then(
      () => 'resolved' as const,
      (reason: unknown) => reason
    );
    if (late) {
      await vi.waitFor(() => expect(conversions.list).toHaveLength(1));
      expect(zeroings(canvases[target]!)).toBe('0w/0h');
      conversions.list[0]!.fail(refusal);
    }

    expect(await outcome).toBe(refusal);
    expect(zeroings(canvases[target]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[target]!)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
    expect(registry.censusHoldings().cache).toEqual([]);
  });

  it('is given back after the conversion when the request was aborted while it was pending, and not before', async () => {
    const aborting = new AbortController();
    const { canvases, conversions, request, layer, target } = arrange(path);
    conversions.hold = true;

    const outcome = materializeLayer(layer, { ...request, signal: aborting.signal }).then(
      () => 'resolved' as const,
      (reason: unknown) => reason
    );
    await vi.waitFor(() => expect(conversions.list).toHaveLength(1));
    aborting.abort();
    expect(zeroings(canvases[target]!)).toBe('0w/0h');
    conversions.list[0]!.settle();

    expect(await outcome).toMatchObject({ name: 'AbortError' });
    expect(zeroings(canvases[target]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[target]!)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('answers its result when it cannot be given back, and keeps the conversion’s error when that fails too', async () => {
    const first = arrange(path, { throwOnResize: true });
    const result = await materializeLayer(first.layer, first.request);
    expect(opaqueCount(result.bitmap)).toBe(first.expectedOpaque);
    expect(first.canvases[first.target]!.events.filter(({ kind }) => kind === 'set-width:0')).toHaveLength(1);
    expect(first.canvases[first.target]!.events.filter(({ kind }) => kind === 'set-height:0')).toHaveLength(1);
    result.lease.release();

    const second = arrange(path, { throwOnResize: true });
    const refusal = new Error('conversion refused');
    second.conversions.refusal = refusal;
    await expect(materializeLayer(second.layer, second.request)).rejects.toBe(refusal);
  });
});

describe('two replays converting at once', () => {
  it('each give their canvases back after their own conversion, whatever order the conversions settle in', async () => {
    const { canvases, conversions, registry } = arrange('frame render');
    conversions.hold = true;
    const frame = frameOf(30, 20);
    const first = layerOf('layer-1', blank(10), { width: 10, height: 10 }, [scaleBy(2)]);
    const second = layerOf('layer-2', blank(12), { width: 12, height: 12 }, [scaleBy(2, 'layer-2')]);
    const request = requestOn(registry, { frame });

    const both = Promise.all([materializeLayer(first, request), materializeLayer(second, request)]);
    await vi.waitFor(() => expect(conversions.list).toHaveLength(2));
    const [firstRetained, secondRetained] = conversions.list;

    // The later one finishes first; the earlier one is still being read and must still hold its picture.
    secondRetained!.settle();
    await vi.waitFor(() => expect(conversions.list).toHaveLength(3));
    expect(zeroings(firstRetained!.canvas)).toBe('0w/0h');
    expect(opaqueCount({ pixels: firstRetained!.canvas.ctx.pixels })).toBe(400);
    expect(zeroings(secondRetained!.canvas)).toBe('1w/1h');

    // Whatever is pending settles, newest first, until both replays are done.
    for (let guard = 0; guard < 8; guard++) {
      const waiting = conversions.list.filter(({ settled }) => !settled);
      if (!waiting.length) break;
      waiting[waiting.length - 1]!.settle();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
    }
    const [one, two] = await both;

    expect(opaqueCount(one.bitmap)).toBe(400);
    expect(opaqueCount(two.bitmap)).toBe(480);
    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted).toHaveLength(4);
    for (const canvas of converted) {
      expect(zeroings(canvas)).toBe('1w/1h');
      expect(releasedAfterLastUse(canvas)).toBe(true);
    }
    expect(usesAfterRelease(canvases)).toEqual([]);
    one.lease.release();
    two.lease.release();
  });
});

describe('a layer that goes through more than one of the canvases', () => {
  function chain() {
    const installed = installConversions();
    vi.stubGlobal('OffscreenCanvas', RefusingCanvas);
    setDrawFailsAt(-1);
    const registry = new AssetRegistry();
    registries.push(registry);
    // A blank source, scaled (a retained segment) and shown in a frame (a frame render): two canvases are converted.
    const layer = layerOf('layer-1', blank(10), { width: 10, height: 10 }, [scaleBy(2)]);
    return { ...installed, registry, layer, request: requestOn(registry, { frame: frameOf(30, 20) }) };
  }

  it('gives each canvas back once after its own conversion and closes the layer’s intermediate bitmap once', async () => {
    const { canvases, conversions, layer, request } = chain();

    const result = await materializeLayer(layer, request);

    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted.map((canvas) => canvas.index)).toEqual([1, 2]);
    for (const canvas of converted) {
      expect(zeroings(canvas)).toBe('1w/1h');
      expect(releasedAfterLastUse(canvas)).toBe(true);
    }
    // The blank source went when the first result replaced it.
    expect(zeroings(canvases[0]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[0]!)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
    // 20 x 20 of white, inside a frame of 30 x 20.
    expect(opaqueCount(result.bitmap)).toBe(400);
    expect(alphaAt(result.bitmap, 19, 19)).toBe(255);
    expect(alphaAt(result.bitmap, 20, 5)).toBe(0);
    expect(conversions.produced[0]!.close).toHaveBeenCalledTimes(1);
    expect(conversions.produced[1]).toBe(result.bitmap);
    expect(conversions.produced[1]!.close).not.toHaveBeenCalled();
    result.lease.release();
  });

  it('gives back the first canvas and closes its bitmap when the next canvas cannot be made, and caches nothing', async () => {
    const { canvases, conversions, registry, layer, request } = chain();
    const refusal = new RangeError('The canvas is too large');
    conversions.onSettle = () => setCanvasFaults({ throwOnConstruct: true });

    await expect(materializeLayer(layer, request)).rejects.toThrow(refusal.message);

    expect(canvases).toHaveLength(2);
    expect(zeroings(canvases[1]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[1]!)).toBe(true);
    expect(conversions.produced).toHaveLength(1);
    expect(conversions.produced[0]!.close).toHaveBeenCalledTimes(1);
    expect(usesAfterRelease(canvases)).toEqual([]);
    expect(registry.censusHoldings().cache).toEqual([]);
  });

  it('gives back the first canvas and closes its bitmap when the second conversion refuses', async () => {
    const { canvases, conversions, registry, layer, request } = chain();
    const refusal = new Error('second conversion refused');
    conversions.onSettle = (conversion) => {
      if (conversion.canvas.index === 1) setTimeout(() => (conversions.refusal = refusal), 0);
    };

    await expect(materializeLayer(layer, request)).rejects.toBe(refusal);

    expect(canvases.map(zeroings)).toEqual(['1w/1h', '1w/1h', '1w/1h']);
    expect(conversions.produced).toHaveLength(1);
    expect(conversions.produced[0]!.close).toHaveBeenCalledTimes(1);
    expect(usesAfterRelease(canvases)).toEqual([]);
    expect(registry.censusHoldings().cache).toEqual([]);
  });

  it('is told apart from a canvas the caller lends: a shared frame surface is drawn on and never given back', async () => {
    const { canvases, registry } = chain();
    const pixelGridFrame = frameOf(40, 30);
    const shared = lentSurface(40, 30);
    const layer = layerOf('layer-1', blank(10), { width: 10, height: 10 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry, { pixelGridFrame }), shared.surface);

    expect(shared.tracked.events.some(({ kind }) => kind === 'draw-from' || kind === 'draw')).toBe(true);
    expect(zeroings(shared.tracked)).toBe('0w/0h');
    expect([shared.tracked.width, shared.tracked.height]).toEqual([40, 30]);
    expect(shared.tracked.released).toBe(false);
    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted).toHaveLength(1);
    expect(zeroings(converted[0]!)).toBe('1w/1h');
    expect(usesAfterRelease(canvases)).toEqual([]);
    result.lease.release();
  });

  it('is told apart from the surface it makes for itself: that one is shrunk, not given back through the release', async () => {
    const { canvases, registry } = chain();
    const layer = layerOf('layer-1', blank(10), { width: 10, height: 10 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry, { pixelGridFrame: frameOf(40, 30) }));

    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted).toHaveLength(1);
    expect(zeroings(converted[0]!)).toBe('1w/1h');
    const owned = canvases.filter((canvas) => canvas.constructedAs[0] === 40);
    expect(owned).toHaveLength(1);
    expect(zeroings(owned[0]!)).toBe('0w/0h');
    expect([owned[0]!.width, owned[0]!.height]).toEqual([1, 1]);
    result.lease.release();
  });
});

describe('the copy made before a raster processor', () => {
  it('is the size of the raster, holds its pixels when the processor reads it, and is given back once after its conversion', async () => {
    const { canvases, conversions, registry } = arrange('copy');
    const borrowed = borrowedBitmap(6, 5);
    const assetId = registry.registerBaseline('doc', borrowed as unknown as ImageBitmap, { ownership: 'borrow' });
    let seen: number[] = [];
    vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation(((params: { bitmap: PixelBitmap }) => () => {
      seen = Array.from(params.bitmap.pixels);
      const pixels = new Uint8ClampedArray(params.bitmap.pixels);
      pixels.set([100, 1, 2, 255], 4);
      return [{ width: params.bitmap.width, height: params.bitmap.height, pixels, close: vi.fn() }];
    }) as never);
    const operation = {
      kind: 'apply-raster-processor',
      layerId: 'layer-1',
      processorId: 'brush',
      version: toolProcessors.brush.replay.version,
      args: {},
    } as DurableOperation;
    const layer = layerOf(
      'layer-1',
      { kind: 'raster', assetId, width: 6, height: 5 } as DurableLayerSource,
      { width: 6, height: 5 },
      [operation]
    );

    const result = await materializeLayer(layer, requestOn(registry));

    expect(canvases).toHaveLength(1);
    expect(Array.from(canvases[0]!.constructedAs)).toEqual([6, 5]);
    expect(zeroings(canvases[0]!)).toBe('1w/1h');
    expect(releasedAfterLastUse(canvases[0]!)).toBe(true);
    expect(usesAfterRelease(canvases)).toEqual([]);
    // The processor was handed the raster's own pixels, not a blank copy, and its answer is the layer.
    expect(seen).toEqual(Array.from(borrowed.pixels));
    const expected = Array.from(borrowed.pixels);
    expected.splice(4, 4, 100, 1, 2, 255);
    expect(bytesOf(result.bitmap)).toEqual(expected);
    expect(conversions.produced[0]!.close).toHaveBeenCalledTimes(1);
    expect(borrowed.close).not.toHaveBeenCalled();
    result.lease.release();
  });
});

describe('a frame render that copies the surface the retained segment rasterized', () => {
  it('draws from the shared surface before anything is given back, and never gives that surface back', async () => {
    const { canvases, registry } = arrange('retained segment');
    const frame = frameOf(40, 30);
    const shared = lentSurface(40, 30);
    const layer = layerOf('layer-1', blank(10), { width: 10, height: 10, x: 0.5, y: 0.25 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry, { frame, pixelGridFrame: frame }), shared.surface);

    expect(shared.tracked.events.filter(({ kind }) => kind === 'draw-from').length).toBeGreaterThan(0);
    expect(zeroings(shared.tracked)).toBe('0w/0h');
    expect(shared.tracked.released).toBe(false);
    // 20 x 20 of white from the layer's own place, on the grid of the frame.
    expect(opaqueCount(result.bitmap)).toBe(400);
    expect(alphaAt(result.bitmap, 0, 0)).toBe(255);
    expect(alphaAt(result.bitmap, 19, 19)).toBe(255);
    expect(alphaAt(result.bitmap, 20, 5)).toBe(0);
    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted).toHaveLength(2);
    for (const canvas of converted) {
      expect(zeroings(canvas)).toBe('1w/1h');
      expect(releasedAfterLastUse(canvas)).toBe(true);
    }
    expect(usesAfterRelease(canvases)).toEqual([]);
    result.lease.release();
  });
});

describe('the pixels a retained segment keeps', () => {
  const wide = { kind: 'blank', color: '#ffffff', opacity: 1, size: { width: 12, height: 4 } } as DurableLayerSource;

  it('is made as wide and as high as the layer after its transform, and holds all of it', async () => {
    const { canvases, registry } = arrange('retained segment');
    const layer = layerOf('layer-1', wide, { width: 12, height: 4 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry));

    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted.map((canvas) => Array.from(canvas.constructedAs))).toEqual([[24, 8]]);
    expect(opaqueCount(result.bitmap)).toBe(24 * 8);
    expect(alphaAt(result.bitmap, 23, 7)).toBe(255);
    result.lease.release();
  });

  it('is cut on the pixel grid of a frame from the layer own place, whatever the shared surface held before', async () => {
    const { canvases, registry } = arrange('retained segment');
    const frame = frameOf(40, 30, 2, 3);
    const shared = lentSurface(40, 30);
    // Left behind by an earlier layer: opaque everywhere, with a half-transparent brush still set.
    const stale = shared.surface.getContext('2d') as OffscreenCanvasRenderingContext2D;
    stale.fillStyle = '#ff0000';
    stale.fillRect(0, 0, 40, 30);
    stale.globalAlpha = 0.25;
    const layer = layerOf('layer-1', wide, { width: 12, height: 4, x: 6, y: 9 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry, { frame, pixelGridFrame: frame }), shared.surface);

    // The frame shows 24 x 8 of white from (4, 6) to (27, 13): none of the red that was there, and not blended with the old alpha.
    const raw = rawPixels(result.bitmap);
    for (let y = 0; y < 30; y++) {
      for (let x = 0; x < 40; x++) {
        const inside = x >= 4 && x <= 27 && y >= 6 && y <= 13;
        const at = (y * 40 + x) * 4;
        expect(Array.from(raw.slice(at, at + 4))).toEqual(inside ? [255, 255, 255, 255] : [0, 0, 0, 0]);
      }
    }
    const converted = canvases.filter((canvas) => canvas.events.some(({ kind }) => kind === 'convert-read'));
    expect(converted).toHaveLength(2);
    for (const canvas of converted) expect(usesAfterRelease([canvas])).toEqual([]);
    result.lease.release();
  });

  it('shows only the part of a layer inside the frame when the layer begins before it', async () => {
    const { registry } = arrange('retained segment');
    const frame = frameOf(10, 10, 0, 0);
    const shared = lentSurface(10, 10);
    const layer = layerOf('layer-1', wide, { width: 12, height: 4, x: -6, y: 2 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry, { frame, pixelGridFrame: frame }), shared.surface);

    // The frame shows the part of the layer inside it: columns 0 to 9 of rows 2 to 9.
    expect(opaqueCount(result.bitmap)).toBe(10 * 8);
    expect(alphaAt(result.bitmap, 0, 2)).toBe(255);
    expect(alphaAt(result.bitmap, 9, 9)).toBe(255);
    expect(alphaAt(result.bitmap, 0, 1)).toBe(0);
    result.lease.release();
  });
});

describe('a retained segment published on the pixel grid of a frame, without the frame being shown', () => {
  const wide = { kind: 'blank', color: '#ffffff', opacity: 1, size: { width: 12, height: 4 } } as DurableLayerSource;

  it('keeps the whole layer when it straddles the frame edge, the part outside from the bounded pass', async () => {
    const { registry } = arrange('retained segment');
    const frame = frameOf(10, 10, 0, 0);
    const shared = lentSurface(10, 10);
    const layer = layerOf('layer-1', wide, { width: 12, height: 4, x: -6, y: 2 }, [scaleBy(2)]);

    const result = await materializeLayer(layer, requestOn(registry, { pixelGridFrame: frame }), shared.surface);

    expect(result.bounds).toMatchObject({ x: -6, y: 2, width: 24, height: 8 });
    expect(opaqueCount(result.bitmap)).toBe(24 * 8);
    expect(alphaAt(result.bitmap, 0, 0)).toBe(255);
    expect(alphaAt(result.bitmap, 23, 7)).toBe(255);
    result.lease.release();
  });

  it('agrees, where it overlaps the frame, with the same layer shown in that frame', async () => {
    const frame = frameOf(16, 12, 3, 5);
    for (const [x, y] of [
      [4, 6],
      [4.5, 6.25],
      [-1.5, 3.75],
      [9.25, 8.5],
    ] as const) {
      const { registry } = arrange('retained segment');
      const sharedA = lentSurface(16, 12);
      const sharedB = lentSurface(16, 12);
      const layer = layerOf('layer-1', wide, { width: 12, height: 4, x, y }, [scaleBy(2)]);

      const published = await materializeLayer(layer, requestOn(registry, { pixelGridFrame: frame }), sharedA.surface);
      const shown = await materializeLayer(
        layer,
        requestOn(registry, { frame, pixelGridFrame: frame }),
        sharedB.surface
      );

      const origin = published.bounds;
      const width = (published.bitmap as unknown as { width: number }).width;
      const shownPixels = rawPixels(shown.bitmap);
      const publishedPixels = rawPixels(published.bitmap);
      let compared = 0;
      for (let row = 0; row < 12; row++) {
        for (let column = 0; column < 16; column++) {
          const at = column + frame.x - origin.x;
          const down = row + frame.y - origin.y;
          if (at < 0 || down < 0 || at >= width || down >= origin.height) continue;
          const mine = (down * width + at) * 4;
          const theirs = (row * 16 + column) * 4;
          expect(Array.from(publishedPixels.slice(mine, mine + 4))).toEqual(
            Array.from(shownPixels.slice(theirs, theirs + 4))
          );
          compared++;
        }
      }
      expect(compared).toBeGreaterThan(0);
      published.lease.release();
      shown.lease.release();
    }
  });
});

describe('a canvas of no size or too large to make', () => {
  it('is refused before a scratch canvas is made for a layer of no size', async () => {
    const { canvases, conversions, registry } = arrange('retained segment');
    const layer = layerOf('layer-1', blank(0), { width: 0, height: 0 });

    await expect(materializeLayer(layer, requestOn(registry))).rejects.toThrow(/degenerate bounds/);

    expect(conversions.list).toEqual([]);
    expect(canvases.filter((canvas) => canvas.constructedAs[0] !== 1)).toEqual([]);
    expect(usesAfterRelease(canvases)).toEqual([]);
  });

  it('leaves nothing to give back when the canvas cannot be made at all', async () => {
    const { canvases, conversions, registry } = arrange('retained segment', { throwOnConstruct: true });
    const layer = layerOf('layer-1', blank(10), { width: 10, height: 10 }, [scaleBy(2)]);

    await expect(materializeLayer(layer, requestOn(registry))).rejects.toThrow('The canvas is too large');

    expect(canvases).toEqual([]);
    expect(conversions.list).toEqual([]);
    expect(registry.censusHoldings().cache).toEqual([]);
  });
});
