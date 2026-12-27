import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument, DurableCompositionRefusal } from '../durable-compositor.ts';
import { documentFrameSize, type DocumentFrame } from '../document-frame.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import type { DurableLayerSnapshot, DurableLayerSource, DurableOperation } from '../history-model.ts';
import { materializeDocument, type MaterializationRequest } from '../materialization.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';

const frame: DocumentFrame = { x: 0, y: 0, width: 120, height: 80 };

type RecordingContext = CanvasRenderingContext2D & {
  alphaValues: number[];
  compositeValues: GlobalCompositeOperation[];
  setTransform: ReturnType<typeof vi.fn>;
};

const recordingContexts: RecordingContext[] = [];
const recordingCanvases: RecordingCanvas[] = [];

class RecordingCanvas {
  readonly width: number;
  readonly height: number;
  private readonly context: RecordingContext;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    const alphaValues: number[] = [];
    const compositeValues: GlobalCompositeOperation[] = [];
    const state = {
      alpha: 1,
      composite: 'source-over' as GlobalCompositeOperation,
    };
    const context = {
      alphaValues,
      compositeValues,
      save: vi.fn(),
      restore: vi.fn(),
      drawImage: vi.fn(),
      getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      })),
      fillRect: vi.fn(),
      clearRect: vi.fn(),
      putImageData: vi.fn(),
      translate: vi.fn(),
      transform: vi.fn(),
      setTransform: vi.fn(),
      filter: 'none',
    } as unknown as RecordingContext;
    Object.defineProperties(context, {
      globalAlpha: {
        get: () => state.alpha,
        set: (value: number) => {
          state.alpha = value;
          alphaValues.push(value);
        },
      },
      globalCompositeOperation: {
        get: () => state.composite,
        set: (value: GlobalCompositeOperation) => {
          state.composite = value;
          compositeValues.push(value);
        },
      },
    });
    this.context = context;
    recordingContexts.push(context);
    recordingCanvases.push(this);
  }

  getContext(): RecordingContext {
    return this.context;
  }
}

function source(width = 20, height = 20): DurableLayerSource {
  return Object.freeze({
    kind: 'blank' as const,
    color: '#ffffff',
    opacity: 1,
    size: { width, height },
    isBedrock: false,
  });
}

function layer(
  id: string,
  order: number,
  options: Readonly<{
    visible?: boolean;
    opacity?: number;
    fillOpacity?: number;
    blendMode?: GlobalCompositeOperation;
    operations?: readonly DurableOperation[];
    pos?: { x: number; y: number; width: number; height: number };
  }> = {}
): DurableReplayLayer {
  const pos = options.pos ?? { x: 0, y: 0, width: 20, height: 20 };
  const snapshot: DurableLayerSnapshot = Object.freeze({
    id,
    name: id,
    isBedrock: false,
    visible: options.visible ?? true,
    opacity: options.opacity ?? 1,
    fillOpacity: options.fillOpacity ?? 1,
    locked: false,
    blendMode: options.blendMode ?? 'source-over',
    order,
    pos,
    source: source(pos.width, pos.height),
  });
  return Object.freeze({ snapshot, operations: Object.freeze(options.operations ?? []) });
}

function refusedFilter(layerId: string): DurableOperation {
  return Object.freeze({
    kind: 'apply-filter',
    layerId,
    filter: Object.freeze({ toolName: 'blur', version: 1, args: Object.freeze({ radius: 3 }) }),
  });
}

function replay(layers: Record<string, DurableReplayLayer>): DurableReplayResult {
  return Object.freeze({
    documentId: 'test-document',
    documentRevision: 1,
    branchRevision: 0,
    durableRevision: 1,
    cursor: 0,
    frame,
    totalSize: documentFrameSize(frame),
    layers: Object.freeze(layers),
    selections: Object.freeze({ selections: Object.freeze([]), activeSelectionId: null }),
    activeLayerId: Object.keys(layers)[0] ?? null,
  });
}

function request(registry: AssetRegistry): MaterializationRequest {
  return {
    documentId: 'test-document',
    baselineAssetGeneration: registry.getDocumentGeneration('test-document'),
    operationSetRevision: 0,
    assetRegistry: registry,
  };
}

afterEach(() => {
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  recordingContexts.length = 0;
  recordingCanvases.length = 0;
});

describe('durable document refusal and composition', () => {
  it.each(['cache pressure', 'document disposal'] as const)(
    'holds visible materializations while the final bitmap is pending across %s',
    async (interruption) => {
      vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
      const registry = new AssetRegistry({ maxCacheEntries: 0 });
      const baseline = { width: 20, height: 20, close: vi.fn() };
      const assetId = registry.registerBaseline('test-document', baseline as unknown as ImageBitmap, {
        ownership: 'borrow',
      });
      const raster = {
        width: 20,
        height: 20,
        close: vi.fn(() => {
          raster.width = 0;
          raster.height = 0;
        }),
      };
      const top = layer('top', 0);
      const input = replay({
        top: { ...top, snapshot: { ...top.snapshot, source: { kind: 'raster', assetId, width: 20, height: 20 } } },
      });
      const closeFinal = vi.fn();
      const final = { width: frame.width, height: frame.height, close: closeFinal } as unknown as ImageBitmap;
      let finish!: (value: ImageBitmap) => void;
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const nativeSizes: number[][] = [];
      const native = vi
        .fn(
          (canvas: RecordingCanvas) =>
            new Promise<ImageBitmap>((resolve) => {
              nativeSizes.push([canvas.width, canvas.height]);
              finish = resolve;
              signalStarted();
            })
        )
        .mockImplementationOnce(async (canvas) => {
          nativeSizes.push([canvas.width, canvas.height]);
          return raster as unknown as ImageBitmap;
        });
      vi.stubGlobal('createImageBitmap', native);
      const pending = composeDurableDocument(input, request(registry));
      await started;
      expect(nativeSizes).toEqual([
        [20, 20],
        [frame.width, frame.height],
      ]);

      // A zero-entry budget continuously puts pressure on the real cache.
      // An active frame must still hold its per-layer lease across the final await.
      expect(raster.close).not.toHaveBeenCalled();
      const holding = registry.censusHoldings().cache[0]!;
      expect(holding.retainCount).toBe(1);
      expect(holding.bitmap).toBe(raster);
      expect(holding.bitmap).not.toBe(baseline);
      if (interruption === 'document disposal') registry.disposeDocument('test-document');
      expect(registry.censusHoldings().cache[0]?.bitmap).toBe(holding.bitmap);
      expect(closeFinal).not.toHaveBeenCalled();
      expect(raster.close).not.toHaveBeenCalled();
      expect(raster.width).toBe(20);

      finish(final);
      if (interruption === 'document disposal') {
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
      } else {
        const composite = await pending;
        expect(composite.layers.top?.bitmap).toBe(raster);
        expect(closeFinal).not.toHaveBeenCalled();
        expect(raster.close).not.toHaveBeenCalled();
        composite.release();
        composite.release();
      }
      expect(registry.censusHoldings().cache).toEqual([]);
      expect(closeFinal).toHaveBeenCalledTimes(1);
      expect(raster.close).toHaveBeenCalledTimes(1);
      expect(raster.width).toBe(0);
      registry.shutdown();
      expect(baseline.close).not.toHaveBeenCalled();
    }
  );

  it('omits only a refused layer, logs its id and error, and releases successful leases', async () => {
    overrideCanvasFilterSupport(false);
    const registry = new AssetRegistry();
    const releaseSpies: ReturnType<typeof vi.fn>[] = [];
    const originalMaterialize = registry.materialize.bind(registry);
    vi.spyOn(registry, 'materialize').mockImplementation(async (input) => {
      const lease = await originalMaterialize(input);
      const release = vi.fn(lease.release);
      releaseSpies.push(release);
      return { ...lease, release };
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const layers = {
      'layer-good-a': layer('layer-good-a', 0),
      'layer-bad': layer('layer-bad', 1, { operations: [refusedFilter('layer-bad')] }),
      'layer-good-c': layer('layer-good-c', 2),
    };

    const result = await materializeDocument(replay(layers), request(registry));

    expect(Object.keys(result.layers)).toEqual(['layer-good-a', 'layer-good-c']);
    expect(consoleError).toHaveBeenCalledWith(
      'Unable to materialize durable layer layer-bad; skipping layer',
      expect.objectContaining({ message: expect.stringContaining('CanvasRenderingContext2D.filter') })
    );
    result.release();
    result.release();
    expect(releaseSpies).toHaveLength(2);
    for (const release of releaseSpies) expect(release).toHaveBeenCalledTimes(1);
    registry.shutdown();
  });

  it('refuses composition when a visible layer cannot materialize', async () => {
    overrideCanvasFilterSupport(false);
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const releaseSpies: ReturnType<typeof vi.fn>[] = [];
    const originalMaterialize = registry.materialize.bind(registry);
    vi.spyOn(registry, 'materialize').mockImplementation(async (input) => {
      const lease = await originalMaterialize(input);
      const release = vi.fn(lease.release);
      releaseSpies.push(release);
      return { ...lease, release };
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let error: unknown;
    try {
      await composeDurableDocument(
        replay({
          'layer-hidden': layer('layer-hidden', 0, { visible: false }),
          'layer-screen': layer('layer-screen', 1, {
            opacity: 0.75,
            blendMode: 'screen',
            pos: { x: 10, y: 12, width: 30, height: 18 },
          }),
          'layer-multiply': layer('layer-multiply', 2, { opacity: 0.5, blendMode: 'multiply' }),
          'layer-bad': layer('layer-bad', 3, { operations: [refusedFilter('layer-bad')] }),
        }),
        request(registry)
      );
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(DurableCompositionRefusal);
    const refusal = error as DurableCompositionRefusal;
    expect(refusal.code).toBe('materialization-refused');
    expect(refusal.missingLayerIds).toEqual(['layer-bad']);
    expect(refusal.unexpectedLayerIds).toEqual([]);

    const compositionCanvas = recordingCanvases.find(
      (canvas) => canvas.width === frame.width && canvas.height === frame.height
    );
    expect(compositionCanvas).toBeUndefined();

    expect(releaseSpies).toHaveLength(2);
    for (const release of releaseSpies) expect(release).toHaveBeenCalledTimes(1);

    registry.shutdown();
  });

  it('composes durable layer content with opacity multiplied by Fill opacity', async () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    overrideCanvasFilterSupport(true);
    try {
      const result = await composeDurableDocument(
        replay({
          'layer-filled': layer('layer-filled', 0, { opacity: 0.5, fillOpacity: 0.4 }),
        }),
        request(registry)
      );
      const compositionCanvas = result.bitmap as unknown as RecordingCanvas;
      expect(compositionCanvas.getContext().alphaValues.some((alpha) => Math.abs(alpha - 0.2) < 1e-12)).toBe(true);
      result.release();
    } finally {
      registry.shutdown();
    }
  });

  it('applies Fill opacity on the direct affine raster path', async () => {
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const bitmap = { width: 20, height: 20, close: vi.fn() } as unknown as ImageBitmap;
    const assetId = registry.registerBaseline('test-document', bitmap, { ownership: 'adopt' });
    const affineLayer: DurableReplayLayer = Object.freeze({
      snapshot: Object.freeze({
        ...layer('layer-affine', 0, { opacity: 0.5, fillOpacity: 0.4 }).snapshot,
        source: Object.freeze({ kind: 'raster' as const, assetId, width: 20, height: 20 }),
      }),
      operations: Object.freeze([
        Object.freeze({
          kind: 'apply-affine-transform' as const,
          layerId: 'layer-affine',
          transform: { a: 1, b: 0, c: 0, d: 1, e: 4, f: 3 },
        }),
      ]),
    });

    try {
      const result = await composeDurableDocument(replay({ 'layer-affine': affineLayer }), request(registry));
      const compositionCanvas = result.bitmap as unknown as RecordingCanvas;

      expect(compositionCanvas.getContext().alphaValues).toContain(0.2);
      result.release();
    } finally {
      registry.shutdown();
    }
  });

  it.each(['abort', 'document disposal'] as const)(
    'rejects stale composition during bitmap conversion after %s and releases its resources',
    async (invalidation) => {
      vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
      const registry = new AssetRegistry();
      let startConversion!: () => void;
      const conversionStarted = new Promise<void>((resolve) => {
        startConversion = resolve;
      });
      let resolveConvertedBitmap!: (bitmap: ImageBitmap) => void;
      const convertedBitmap = new Promise<ImageBitmap>((resolve) => {
        resolveConvertedBitmap = resolve;
      });
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(() => {
          startConversion();
          return convertedBitmap;
        })
      );
      const close = vi.fn();
      const bitmap = { width: frame.width, height: frame.height, close } as unknown as ImageBitmap;
      const controller = new AbortController();
      const releaseSpies: ReturnType<typeof vi.fn>[] = [];
      const originalMaterialize = registry.materialize.bind(registry);
      vi.spyOn(registry, 'materialize').mockImplementation(async (input) => {
        const lease = await originalMaterialize(input);
        const release = vi.fn(lease.release);
        releaseSpies.push(release);
        return { ...lease, release };
      });

      try {
        const composition = composeDurableDocument(replay({ 'layer-good': layer('layer-good', 0) }), {
          ...request(registry),
          signal: controller.signal,
        });
        await conversionStarted;
        const compositionCanvas = recordingCanvases.find(
          (candidate) => candidate.width === frame.width && candidate.height === frame.height
        );
        expect(compositionCanvas).toBeDefined();

        if (invalidation === 'abort') controller.abort();
        else registry.disposeDocument('test-document');
        resolveConvertedBitmap(bitmap);

        await expect(composition).rejects.toMatchObject({ name: 'AbortError' });
        expect(close).toHaveBeenCalledTimes(1);
        expect(releaseSpies).toHaveLength(1);
        expect(releaseSpies[0]).toHaveBeenCalledTimes(1);
        expect(compositionCanvas?.width).toBe(1);
        expect(compositionCanvas?.height).toBe(1);
      } finally {
        registry.shutdown();
      }
    }
  );

  it('handles AbortError signal in composeDurableDocument', async () => {
    overrideCanvasFilterSupport(false);
    const registry = new AssetRegistry();
    const controller = new AbortController();
    controller.abort();

    const abortRequest = {
      documentId: 'test-document',
      baselineAssetGeneration: registry.getDocumentGeneration('test-document'),
      operationSetRevision: 0,
      assetRegistry: registry,
      signal: controller.signal,
    };

    let error: unknown;
    try {
      await composeDurableDocument(replay({ 'layer-good': layer('layer-good', 0) }), abortRequest);
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(DOMException);
    expect((error as DOMException).name).toBe('AbortError');
    registry.shutdown();
  });

  it('refuses composition with renderer-incompatible code when OffscreenCanvas and createImageBitmap are unavailable', async () => {
    overrideCanvasFilterSupport(false);
    vi.stubGlobal('OffscreenCanvas', undefined);
    vi.stubGlobal('createImageBitmap', undefined);
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'canvas') throw new Error('No canvas implementation available');
      return originalCreateElement(tagName);
    });
    const registry = new AssetRegistry();

    let error: unknown;
    try {
      await composeDurableDocument(replay({ 'layer-good': layer('layer-good', 0) }), request(registry));
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('No canvas implementation available');
    registry.shutdown();
  });

  it('skips invisible layers during materialization', async () => {
    overrideCanvasFilterSupport(false);
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const originalMaterialize = registry.materialize.bind(registry);
    const mockMaterialize = vi.fn(async (input) => {
      const lease = await originalMaterialize(input);
      return { ...lease, release: vi.fn(lease.release) };
    });
    vi.spyOn(registry, 'materialize').mockImplementation(mockMaterialize);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await materializeDocument(
      replay({
        'layer-visible': layer('layer-visible', 0, { visible: true }),
        'layer-hidden': layer('layer-hidden', 1, { visible: false }),
      }),
      request(registry)
    );

    expect(Object.keys(result.layers)).toEqual(['layer-visible']);
    expect(result.layers['layer-hidden']).toBeUndefined();
    expect(mockMaterialize).toHaveBeenCalledTimes(1);
    result.release();
    registry.shutdown();
  });

  it('keeps the returned composition canvas at frame size when bitmap transfer is unavailable', async () => {
    overrideCanvasFilterSupport(false);
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const originalMaterialize = registry.materialize.bind(registry);
    vi.spyOn(registry, 'materialize').mockImplementation(async (input) => {
      const lease = await originalMaterialize(input);
      return { ...lease, release: vi.fn(lease.release) };
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await composeDurableDocument(replay({ 'layer-good': layer('layer-good', 0) }), request(registry));

    expect(result.bitmap).toBeInstanceOf(RecordingCanvas);
    expect((result.bitmap as unknown as RecordingCanvas).width).toBe(frame.width);
    expect((result.bitmap as unknown as RecordingCanvas).height).toBe(frame.height);

    result.release();
    registry.shutdown();
  });

  it('releases idempotently after takeLayers', async () => {
    overrideCanvasFilterSupport(false);
    vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
    vi.stubGlobal('createImageBitmap', undefined);
    const registry = new AssetRegistry();
    const releaseSpies: ReturnType<typeof vi.fn>[] = [];
    const originalMaterialize = registry.materialize.bind(registry);
    vi.spyOn(registry, 'materialize').mockImplementation(async (input) => {
      const lease = await originalMaterialize(input);
      const release = vi.fn(lease.release);
      releaseSpies.push(release);
      return { ...lease, release };
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await composeDurableDocument(replay({ 'layer-good': layer('layer-good', 0) }), request(registry));

    const taken = result.takeLayers();
    taken.release();
    taken.release();
    expect(releaseSpies).toHaveLength(1);
    expect(releaseSpies[0]).toHaveBeenCalledTimes(1);

    result.release();
    result.release();
    expect(releaseSpies[0]).toHaveBeenCalledTimes(1);

    registry.shutdown();
  });
});
