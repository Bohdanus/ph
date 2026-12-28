/**
 * A text layer replayed more than once, driven through the real text creator, its raster cache and the real replay
 * (PEWORK-1600): the canvas the cache keeps is handed to replay as the source of the layer, and replay gives back the
 * rasters it owns once the next edit has replaced them. The cached canvas must come through every replay whole, and
 * every replay must produce what the same replay produces over a private copy of the text raster nobody else holds.
 *
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  installTrackedCanvas,
  releasedAfterLastUse,
  setCanvasFaults,
  TrackedCanvas,
  usesAfterRelease,
  zeroings,
} from '../../__tests__/fixtures/trackedCanvas.ts';
import { clearTextRasterCache, textRasterCacheHoldings } from '../../tools/text.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { DurableLayerSnapshot, DurableLayerSource, DurableOperation } from '../history-model.ts';
import { materializeLayer, type MaterializationRequest } from '../materialization.ts';

const SIZE = { width: 44, height: 30 };
const FRAME = { x: 0, y: 0, width: 64, height: 64 };

const textSource = (text: string): DurableLayerSource =>
  Object.freeze({
    kind: 'text' as const,
    toolName: 'text',
    args: Object.freeze({
      toolName: 'text',
      text,
      kind: 'paragraph',
      align: 'center',
      bold: true,
      italic: true,
      color: '#ff00aa',
      fontFamily: 'serif',
      fontSize: 13,
      lineHeight: 1.25,
      rect: { x1: 0, y1: 0, x2: SIZE.width, y2: SIZE.height },
    }),
    size: SIZE,
    sourcePos: Object.freeze({ x: 0, y: 0, ...SIZE }),
  }) as unknown as DurableLayerSource;

const affine = (e: number, f: number): DurableOperation =>
  Object.freeze({
    kind: 'apply-affine-transform' as const,
    layerId: 'text-layer',
    transform: Object.freeze({ a: 0.9, b: 0.3, c: -0.2, d: 1.1, e, f }),
  });

const blur: DurableOperation = Object.freeze({
  kind: 'apply-raster-processor' as const,
  layerId: 'text-layer',
  processorId: 'blur',
  version: 1,
  args: Object.freeze({ toolName: 'blur', radius: 2 }),
}) as DurableOperation;

function layerOf(text: string, operations: DurableOperation[]): DurableReplayLayer {
  const snapshot = Object.freeze({
    id: 'text-layer',
    name: 'Text',
    isBedrock: false,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over' as GlobalCompositeOperation,
    order: 0,
    pos: { x: 0, y: 0, ...SIZE },
    source: textSource(text),
  }) as DurableLayerSnapshot;
  return Object.freeze({ snapshot, operations: Object.freeze([...operations]) });
}

type Variant = { name: string; text: string; operations: DurableOperation[]; framed: boolean };

/** The edits a text layer goes through: each later one replays the same source with something more after it. */
const VARIANTS: readonly Variant[] = [
  { name: 'the source alone', text: 'Frame\nparity', operations: [], framed: false },
  { name: 'one transform', text: 'Frame\nparity', operations: [affine(3, 4)], framed: false },
  { name: 'a later transform', text: 'Frame\nparity', operations: [affine(3, 4), affine(5, 2)], framed: false },
  { name: 'a transform in a frame', text: 'Frame\nparity', operations: [affine(3, 4)], framed: true },
  {
    name: 'a later transform in a frame',
    text: 'Frame\nparity',
    operations: [affine(3, 4), affine(5, 2)],
    framed: true,
  },
  { name: 'a raster processor', text: 'Frame\nparity', operations: [blur], framed: false },
  { name: 'a transform then a processor', text: 'Frame\nparity', operations: [affine(3, 4), blur], framed: true },
  { name: 'the same source edited later', text: 'Frame\nparity', operations: [blur, affine(1, 1)], framed: false },
];

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installTrackedCanvas();
  clearTextRasterCache();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: TrackedCanvas) => source.transferToImageBitmap())
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearTextRasterCache();
});

const fnv = (data: ArrayLike<number>) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data[index]!, 0x01000193) >>> 0;
  return hash.toString(16);
};

/** The one canvas the text creator keeps for the layer's source, with some pixels on it so a reset shows. */
function warmCache(): TrackedCanvas {
  const [cached] = toolProcessors.text.imageProcessor({ size: SIZE })(
    (textSource('Frame\nparity') as unknown as { args: never }).args
  ) as unknown as [TrackedCanvas];
  for (let y = 4; y < 20; y++) {
    for (let x = 6; x < 30; x++) {
      const at = (y * cached.width + x) * 4;
      cached.ctx.pixels.set([255, 0, 170, 255], at);
    }
  }
  return cached;
}

async function replay(variant: Variant) {
  const registry = new AssetRegistry();
  const request: MaterializationRequest = {
    documentId: 'doc',
    baselineAssetGeneration: registry.getDocumentGeneration('doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
    ...(variant.framed ? { frame: FRAME, pixelGridFrame: FRAME } : {}),
  };
  try {
    const layer = await materializeLayer(layerOf(variant.text, variant.operations), request);
    try {
      const read = readPixelSource(layer.bitmap);
      return {
        bounds: layer.bounds,
        size: { width: layer.bitmap.width, height: layer.bitmap.height },
        pixels: read ? fnv(read.data) : 'unreadable',
        visible: read ? read.data.some((byte) => byte !== 0) : false,
      };
    } finally {
      layer.lease.release();
    }
  } finally {
    registry.shutdown();
  }
}

describe('a text layer replayed through the cache of the text creator', () => {
  it('refuses to replay an unpainted source after the text cache was cleared', async () => {
    const cached = warmCache();
    const marked = fnv(cached.ctx.pixels);
    clearTextRasterCache();

    const next = made.length;
    setCanvasFaults({ nullContextAt: next });
    await expect(replay(VARIANTS[0]!)).rejects.toThrow('Unable to initialize text raster canvas');
    expect(textRasterCacheHoldings()).toEqual([]);
    expect(zeroings(made[next]!)).toBe('1w/1h');
    expect([cached.width, cached.height]).toEqual([SIZE.width, SIZE.height]);
    expect(fnv(cached.ctx.pixels)).toBe(marked);

    setCanvasFaults({});
    await expect(replay(VARIANTS[0]!)).resolves.toMatchObject({ size: SIZE });
    expect(textRasterCacheHoldings().filter((entry) => entry instanceof TrackedCanvas)).toHaveLength(1);
  });

  it('gives every replay what it gives over a private copy of the text raster, and leaves the cached canvas whole', async () => {
    const cached = warmCache();
    const marked = fnv(cached.ctx.pixels);

    // The control: the creator answers with a copy nobody else holds, so whatever replay gives back harms nothing.
    const real = toolProcessors.text.imageProcessor;
    const spy = vi.spyOn(toolProcessors.text, 'imageProcessor').mockImplementation((params) => (args) => {
      const [shared] = real(params)(args) as unknown as [TrackedCanvas];
      const copy = new TrackedCanvas(shared.width, shared.height);
      copy.ctx.pixels.set(shared.ctx.pixels);
      return [copy as unknown as OffscreenCanvas];
    });
    const control: Awaited<ReturnType<typeof replay>>[] = [];
    for (const variant of VARIANTS) control.push(await replay(variant));
    spy.mockRestore();
    expect(releasedAfterLastUse(cached)).toBe(true);
    expect([cached.width, cached.height]).toEqual([SIZE.width, SIZE.height]);

    // Two passes over the same edits, as a layer that is edited and replayed again.
    for (let pass = 1; pass <= 2; pass++) {
      for (const [index, variant] of VARIANTS.entries()) {
        const answer = await replay(variant);
        expect(answer, `pass ${pass}: ${variant.name}`).toEqual(control[index]);
        expect([cached.width, cached.height], `pass ${pass}: ${variant.name}`).toEqual([SIZE.width, SIZE.height]);
        expect(fnv(cached.ctx.pixels), `pass ${pass}: ${variant.name}`).toBe(marked);
      }
    }
    expect(control.filter((answer) => answer.visible).length).toBeGreaterThan(VARIANTS.length / 2);
    expect(usesAfterRelease(made)).toEqual([]);
    expect(textRasterCacheHoldings()).toContain(cached);
  });

  it('hands out the same canvas on a repeat, framed or not, after a replay of it gave its rasters back', async () => {
    const cached = warmCache();
    for (const variant of VARIANTS) await replay(variant);
    const [again] = toolProcessors.text.imageProcessor({ size: SIZE })(
      (textSource('Frame\nparity') as unknown as { args: never }).args
    ) as unknown as [TrackedCanvas];
    expect(again).toBe(cached);
    expect([again.width, again.height]).toEqual([SIZE.width, SIZE.height]);
  });
});
