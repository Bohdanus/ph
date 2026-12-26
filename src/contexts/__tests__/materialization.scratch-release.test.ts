// PEWORK-1493: a canvas replay paints and converts is given back once its pixels are owned by the result.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_AFFINE_PIXELS } from '../affine-transform.ts';
import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer } from '../durable-replay.ts';
import type { DurableLayerSource, DurableOperation } from '../history-model.ts';
import { materializeLayer, type MaterializationRequest } from '../materialization.ts';
import * as rasterProcessorBacking from '../raster-processor-backing.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';

type Fault = 'context' | 'draw' | 'release';

/** Surfaces in the order replay made them. */
let made: Surface[] = [];
let fault: { at: Fault; surface: number } | null = null;
const fails = (at: Fault, surface: number) => fault?.at === at && fault.surface === surface;

class Surface {
  private w: number;
  private h: number;
  readonly id: number;
  constructor(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.id = made.push(this);
  }
  get width() {
    return this.w;
  }
  set width(value: number) {
    if (value === 0 && fails('release', this.id)) throw new Error('width cannot be reset');
    this.w = value;
  }
  get height() {
    return this.h;
  }
  set height(value: number) {
    this.h = value;
  }
  getContext() {
    if (fails('context', this.id)) return null;
    const methods: Record<string, unknown> = {
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      drawImage: () => {
        if (fails('draw', this.id)) throw new Error('draw failed');
      },
    };
    return new Proxy(methods, { get: (target, key: string) => target[key] ?? (() => {}), set: () => true });
  }
}

type Conversion = Readonly<{ source: Surface; width: number; height: number; settle: () => void }>;
let conversions: Conversion[] = [];
let holding = false;
let refusal: Error | null = null;

const convert = vi.fn((source: Surface) => {
  const { width, height } = source;
  return new Promise((resolve, reject) => {
    const settle = () => (refusal ? reject(refusal) : resolve({ width, height, close: vi.fn() }));
    conversions.push({ source, width, height, settle });
    if (!holding) settle();
  });
});

beforeEach(() => {
  made = [];
  conversions = [];
  holding = false;
  refusal = null;
  fault = null;
  convert.mockClear();
  vi.stubGlobal('OffscreenCanvas', Surface);
  vi.stubGlobal('createImageBitmap', convert);
});
afterEach(() => vi.unstubAllGlobals());

const registries: AssetRegistry[] = [];
afterEach(() => registries.splice(0).forEach((registry) => registry.shutdown()));

function layerOf(source: DurableLayerSource, side: number, operations: DurableOperation[] = []): DurableReplayLayer {
  return Object.freeze({
    snapshot: Object.freeze({
      id: 'layer-1',
      name: 'Layer',
      isBedrock: false,
      visible: true,
      opacity: 1,
      fillOpacity: 1,
      locked: false,
      blendMode: 'source-over' as const,
      order: 0,
      pos: { x: 0, y: 0, width: side, height: side },
      source,
    }),
    operations: Object.freeze(operations),
  });
}
const blank = { kind: 'blank', color: '#ffffff', opacity: 1, size: { width: 10, height: 10 } } as DurableLayerSource;

/** The three places replay paints a canvas of its own, each with the surface it converts. */
const PATHS = ['copy', 'retained segment', 'frame render'] as const;
type Path = (typeof PATHS)[number];

function arrange(path: Path) {
  const registry = new AssetRegistry();
  registries.push(registry);
  // Too large for the affine evaluator, so a borrowed raster is copied without being evaluated.
  const side = Math.floor(Math.sqrt(MAX_AFFINE_PIXELS)) + 1;
  const borrowed = { width: side, height: side, close: vi.fn() };
  const layer =
    path === 'copy'
      ? layerOf(
          {
            kind: 'raster',
            assetId: registry.registerBaseline('doc', borrowed as unknown as ImageBitmap, { ownership: 'adopt' }),
            width: side,
            height: side,
          } as DurableLayerSource,
          side
        )
      : layerOf(
          blank,
          10,
          path === 'retained segment'
            ? [
                {
                  kind: 'apply-affine-transform',
                  layerId: 'layer-1',
                  transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
                } as DurableOperation,
              ]
            : []
        );
  // Read after any baseline is registered, which moves the document to its generation.
  const request: MaterializationRequest = {
    documentId: 'doc',
    baselineAssetGeneration: registry.getDocumentGeneration('doc'),
    operationSetRevision: 0,
    assetRegistry: registry,
    ...(path === 'frame render' ? { frame: { x: 0, y: 0, width: 30, height: 20 } } : {}),
  };
  // A blank source is a canvas too, made first; the one under test follows it.
  const target = path === 'copy' ? 1 : 2;
  return { run: () => materializeLayer(layer, request), target, borrowed };
}

const scratch = (target: number) => made[target - 1]!;
const size = ({ width, height }: { width: number; height: number }) => [width, height];

describe.each(PATHS)('the canvas of the %s', (path) => {
  it('keeps its pixels until the conversion settles, then is given back', async () => {
    const { run, target, borrowed } = arrange(path);
    holding = true;
    const pending = run();
    await vi.waitFor(() => expect(conversions).toHaveLength(1));

    const [conversion] = conversions;
    expect(conversion!.source).toBe(scratch(target));
    expect(size(scratch(target))).toEqual([conversion!.width, conversion!.height]);

    conversion!.settle();
    const result = await pending;
    expect(size(scratch(target))).toEqual([0, 0]);
    expect(result.bitmap).not.toBe(scratch(target));
    expect(size(result.bitmap)).toEqual([conversion!.width, conversion!.height]);
    expect(borrowed.close).not.toHaveBeenCalled();
    result.lease.release();
  });

  it('is the result, untouched, where there is no createImageBitmap', async () => {
    vi.stubGlobal('createImageBitmap', undefined);
    const { run, target } = arrange(path);

    const result = await run();

    expect(result.bitmap).toBe(scratch(target));
    expect(result.bitmap.width).toBeGreaterThan(0);
    result.lease.release();
  });

  it.each(['context', 'draw'] as const)('is given back when its %s fails, and nothing is published', async (at) => {
    const { run, target } = arrange(path);
    fault = { at, surface: target };

    await expect(run()).rejects.toThrow(at === 'context' ? /2D canvas context/ : 'draw failed');

    expect(size(scratch(target))).toEqual([0, 0]);
    expect(conversions).toEqual([]);
  });

  it('is given back when the conversion rejects, with that error and nothing cached', async () => {
    const { run, target } = arrange(path);
    refusal = new Error('conversion refused');

    await expect(run()).rejects.toBe(refusal);
    expect(size(scratch(target))).toEqual([0, 0]);

    refusal = null;
    const again = await run();
    expect(conversions).toHaveLength(2);
    again.lease.release();
  });

  it('keeps the conversion’s error, or the result, when it cannot be reset', async () => {
    const first = arrange(path);
    fault = { at: 'release', surface: first.target };
    refusal = new Error('conversion refused');
    await expect(first.run()).rejects.toBe(refusal);
    expect(scratch(first.target).height).toBe(0);

    made = [];
    refusal = null;
    const second = arrange(path);
    const result = await second.run();
    expect(scratch(second.target).height).toBe(0);
    result.lease.release();
  });
});

// The fourth canvas of replay: the source-sized grid a raster edit keeps beside a layer shown smaller than its pixels.
describe('the backing grid of a raster edit on a downscaled layer', () => {
  afterEach(() => vi.restoreAllMocks());

  const refused = new Error('the edit failed');

  /** A 20x20 asset shown at 10x10, with one raster edit whose processor is replaced. */
  function arrangeEdit(edit: () => ImageBitmap, edits = 1, seen: (backing: Surface) => void = () => undefined) {
    const registry = new AssetRegistry();
    registries.push(registry);
    const source = { width: 20, height: 20, close: vi.fn() } as unknown as ImageBitmap;
    const assetId = registry.registerBaseline('doc', source, { ownership: 'borrow' });
    let backing: Surface | undefined;
    vi.spyOn(toolProcessors.blur, 'imageProcessor').mockImplementation(((params: { backing?: unknown }) => () => {
      backing = params.backing as Surface;
      seen(backing);
      return [edit()];
    }) as never);
    const operation = {
      kind: 'apply-raster-processor',
      layerId: 'layer-1',
      processorId: 'blur',
      version: 1,
      args: { toolName: 'blur', radius: 2 },
    } as unknown as DurableOperation;
    const layer = layerOf(
      { kind: 'raster', assetId, width: 20, height: 20 } as DurableLayerSource,
      10,
      Array.from({ length: edits }, () => operation)
    );
    const run = () =>
      materializeLayer(layer, {
        documentId: 'doc',
        baselineAssetGeneration: registry.getDocumentGeneration('doc'),
        operationSetRevision: 0,
        assetRegistry: registry,
      });
    return { run, backing: () => backing! };
  }
  const logical = () => ({ width: 10, height: 10, close: vi.fn() }) as unknown as ImageBitmap;

  it('keeps only the last of the grids when one edit follows another', async () => {
    const grids: Surface[] = [];
    const { run } = arrangeEdit(logical, 3, (backing) => grids.push(backing));

    const result = await run();

    expect(grids).toHaveLength(3);
    expect(result.bitmap).toBe(grids[2]);
    expect(grids.map(size)).toEqual([
      [0, 0],
      [0, 0],
      [20, 20],
    ]);
    result.lease.release();
  });

  it('is the result, untouched, when the edit is restored onto it', async () => {
    const { run, backing } = arrangeEdit(logical);

    const result = await run();

    expect(result.bitmap).toBe(backing());
    expect(size(result.bitmap)).toEqual([20, 20]);
    result.lease.release();
  });

  it('is given back when another raster is adopted instead', async () => {
    const other = logical();
    vi.spyOn(rasterProcessorBacking, 'restoreToolRasterBacking').mockReturnValue(other);
    const { run, backing } = arrangeEdit(logical);

    const result = await run();

    expect(result.bitmap).toBe(other);
    expect(size(backing())).toEqual([0, 0]);
    result.lease.release();
  });

  it.each(['the processor', 'the restoration'])('is given back when %s fails, keeping that error', async (step) => {
    if (step === 'the restoration') {
      vi.spyOn(rasterProcessorBacking, 'restoreToolRasterBacking').mockImplementation(() => {
        throw refused;
      });
    }
    const { run, backing } = arrangeEdit(() => {
      if (step === 'the processor') throw refused;
      return logical();
    });

    await expect(run()).rejects.toBe(refused);

    expect(size(backing())).toEqual([0, 0]);
  });
});
