import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { pageView } from '../open-physical-scope.ts';
import { documentFrameSize, type DocumentFrame } from '../document-frame.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import type { AssetId, DurableLayerSnapshot } from '../history-model.ts';
import type { MaterializationRequest } from '../materialization.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';

const frame: DocumentFrame = { x: 0, y: 0, width: 40, height: 30 };
const documentId = 'cleanup-custody';

class ScratchCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    canvases.push(this);
  }
  private context?: Record<string, unknown>;
  getContext() {
    this.context ??= {
      save: vi.fn(),
      restore: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      // The compositor clears its own canvas once every layer has materialized.
      clearRect: vi.fn(() => {
        if (this === canvases[0]) composingStarted?.();
      }),
      getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
        data: new Uint8ClampedArray(width * height * 4),
        width,
        height,
      })),
      putImageData: vi.fn(),
      setTransform: vi.fn(),
      transform: vi.fn(),
      translate: vi.fn(),
      filter: 'none',
    };
    return this.context;
  }
}
const canvases: ScratchCanvas[] = [];
let composingStarted: (() => void) | undefined;
const frameSizedCanvases = () =>
  canvases.filter((canvas) => canvas.width === frame.width && canvas.height === frame.height);

function blankLayer(id: string, order: number): DurableReplayLayer {
  const pos = { x: 0, y: 0, width: 10, height: 10 };
  const snapshot: DurableLayerSnapshot = Object.freeze({
    id,
    name: id,
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    source: Object.freeze({
      kind: 'blank' as const,
      color: '#ffffff',
      opacity: 1,
      size: { width: pos.width, height: pos.height },
      isBedrock: false,
    }),
  });
  return Object.freeze({ snapshot, operations: Object.freeze([]) });
}

function replay(layers: Record<string, DurableReplayLayer>): DurableReplayResult {
  return Object.freeze({
    documentId,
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

function request(registry: AssetRegistry, signal?: AbortSignal): MaterializationRequest {
  return {
    documentId,
    baselineAssetGeneration: registry.getDocumentGeneration(documentId),
    operationSetRevision: 0,
    assetRegistry: registry,
    signal,
  };
}

/** Wraps every materialization lease so each release is counted and may be made to throw. */
function trackLeaseReleases(registry: AssetRegistry, failure?: Error) {
  const releases: ReturnType<typeof vi.fn>[] = [];
  const original = registry.materialize.bind(registry);
  vi.spyOn(registry, 'materialize').mockImplementation(async (input) => {
    const lease = await original(input);
    const release = vi.fn(() => {
      lease.release();
      if (failure) throw failure;
    });
    releases.push(release);
    return { ...lease, release };
  });
  return releases;
}

let allowFixtureDrain = false;
function bitmapWithClose(close: () => void): ImageBitmap {
  const bitmap = {
    width: frame.width,
    height: frame.height,
    close() {
      if (!allowFixtureDrain) close();
      bitmap.width = 0;
      bitmap.height = 0;
    },
  };
  return bitmap as unknown as ImageBitmap;
}

const twoLayers = () => replay({ a: blankLayer('a', 0), b: blankLayer('b', 1) });

afterEach(() => {
  // Preserve all exact refusal-count assertions above; lift the injected fault only at teardown.
  allowFixtureDrain = true;
  try {
    expect(pageView().retryUnsettledMemory()).toBe(false);
  } finally {
    allowFixtureDrain = false;
  }
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  canvases.length = 0;
  composingStarted = undefined;
});

function setup() {
  overrideCanvasFilterSupport(true);
  vi.stubGlobal('OffscreenCanvas', ScratchCanvas);
  return {
    registry: new AssetRegistry(),
    consoleError: vi.spyOn(console, 'error').mockImplementation(() => undefined),
  };
}

describe('durable composition cleanup custody', () => {
  it('keeps the abort, drains both layer leases and resets scratch when the composite close throws', async () => {
    const { registry, consoleError } = setup();
    const closeFailure = new Error('composite close failed');
    const close = vi.fn(() => {
      throw closeFailure;
    });
    const controller = new AbortController();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        controller.abort();
        return bitmapWithClose(close);
      })
    );
    const releases = trackLeaseReleases(registry);

    await expect(composeDurableDocument(twoLayers(), request(registry, controller.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });

    expect(close).toHaveBeenCalledTimes(1);
    expect(releases).toHaveLength(2);
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    expect(frameSizedCanvases()).toHaveLength(0);
    expect(consoleError).toHaveBeenCalledWith(
      'Durable composition: cleanup failed after the composition failed',
      closeFailure
    );
    registry.shutdown();
  });

  it('keeps the abort and still resets scratch when the layer release throws after a failed composition', async () => {
    const { registry, consoleError } = setup();
    const releaseFailure = new Error('layer release failed');
    const close = vi.fn();
    const controller = new AbortController();
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => {
        controller.abort();
        return bitmapWithClose(close);
      })
    );
    const releases = trackLeaseReleases(registry, releaseFailure);

    await expect(
      composeDurableDocument(replay({ a: blankLayer('a', 0) }), request(registry, controller.signal))
    ).rejects.toMatchObject({ name: 'AbortError' });

    expect(close).toHaveBeenCalledTimes(1);
    expect(releases).toHaveLength(1);
    expect(releases[0]).toHaveBeenCalledTimes(1);
    expect(frameSizedCanvases()).toHaveLength(0);
    expect(consoleError).toHaveBeenCalledWith(
      'Durable composition: cleanup failed after the composition failed',
      releaseFailure
    );
    registry.shutdown();
  });

  it('releases both layers once when the returned release hits a throwing close, then stays released', async () => {
    const { registry } = setup();
    const closeFailure = new Error('composite close failed');
    const close = vi.fn(() => {
      throw closeFailure;
    });
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => bitmapWithClose(close))
    );
    const releases = trackLeaseReleases(registry);

    const composite = await composeDurableDocument(twoLayers(), request(registry));
    expect(() => composite.release()).toThrow(closeFailure);

    expect(close).toHaveBeenCalledTimes(1);
    expect(releases).toHaveLength(2);
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);

    expect(() => composite.release()).not.toThrow();
    expect(close).toHaveBeenCalledTimes(1);
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    registry.shutdown();
  });

  it('reports every failure of the returned release together', async () => {
    const { registry } = setup();
    const closeFailure = new Error('composite close failed');
    const releaseFailure = new Error('layer release failed');
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () =>
        bitmapWithClose(() => {
          throw closeFailure;
        })
      )
    );
    trackLeaseReleases(registry, releaseFailure);

    const composite = await composeDurableDocument(replay({ a: blankLayer('a', 0) }), request(registry));
    let thrown: unknown;
    try {
      composite.release();
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([closeFailure, releaseFailure]);
    registry.shutdown();
  });

  it('leaves detached layers valid until the detached release, even when the composite close throws', async () => {
    const { registry } = setup();
    const closeFailure = new Error('composite close failed');
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () =>
        bitmapWithClose(() => {
          throw closeFailure;
        })
      )
    );
    const releases = trackLeaseReleases(registry);

    const composite = await composeDurableDocument(twoLayers(), request(registry));
    const taken = composite.takeLayers();
    expect(() => composite.release()).toThrow(closeFailure);
    for (const release of releases) expect(release).not.toHaveBeenCalled();

    taken.release();
    taken.release();
    expect(releases).toHaveLength(2);
    for (const release of releases) expect(release).toHaveBeenCalledTimes(1);
    registry.shutdown();
  });

  describe('direct affine source layer', () => {
    function affineRasterLayer(assetId: AssetId): DurableReplayLayer {
      const base = blankLayer('affine', 0).snapshot;
      return Object.freeze({
        snapshot: Object.freeze({
          ...base,
          source: Object.freeze({ kind: 'raster' as const, assetId, width: 10, height: 10 }),
        }),
        operations: Object.freeze([
          Object.freeze({
            kind: 'apply-affine-transform' as const,
            layerId: 'affine',
            transform: { a: 1, b: 0, c: 0, d: 1, e: 2, f: 1 },
          }),
        ]),
      });
    }

    /** Makes the lease taken for the direct draw throw on release, leaving materialization leases alone. */
    function failDirectDrawRelease(registry: AssetRegistry, failure: Error, afterResolve?: () => void) {
      let armed = false;
      composingStarted = () => {
        armed = true;
      };
      const resolve = registry.resolve.bind(registry);
      vi.spyOn(registry, 'resolve').mockImplementation(async (...args) => {
        const lease = await resolve(...args);
        if (!armed) return lease;
        afterResolve?.();
        return {
          ...lease,
          release: () => {
            lease.release();
            throw failure;
          },
        };
      });
    }

    it('keeps the abort when the borrowed source release also throws', async () => {
      const { registry, consoleError } = setup();
      vi.stubGlobal('createImageBitmap', undefined);
      const bitmap = { width: 10, height: 10, close: vi.fn() } as unknown as ImageBitmap;
      const assetId = registry.registerBaseline(documentId, bitmap, { ownership: 'adopt' });
      const releaseFailure = new Error('source release failed');
      const controller = new AbortController();
      failDirectDrawRelease(registry, releaseFailure, () => controller.abort());

      await expect(
        composeDurableDocument(replay({ affine: affineRasterLayer(assetId) }), request(registry, controller.signal))
      ).rejects.toMatchObject({ name: 'AbortError' });

      expect(consoleError).toHaveBeenCalledWith(
        'Durable composition: cleanup failed after the composition failed',
        releaseFailure
      );
      // The registry owns the borrowed bitmap; the direct draw must not close it.
      expect((bitmap as unknown as { close: ReturnType<typeof vi.fn> }).close).not.toHaveBeenCalled();
      registry.shutdown();
    });

    it('fails the composition with the release error and still drains the layer leases', async () => {
      const { registry } = setup();
      vi.stubGlobal('createImageBitmap', undefined);
      const bitmap = { width: 10, height: 10, close: vi.fn() } as unknown as ImageBitmap;
      const assetId = registry.registerBaseline(documentId, bitmap, { ownership: 'adopt' });
      const releaseFailure = new Error('source release failed');
      const releases = trackLeaseReleases(registry);
      failDirectDrawRelease(registry, releaseFailure);

      await expect(
        composeDurableDocument(replay({ affine: affineRasterLayer(assetId) }), request(registry))
      ).rejects.toBe(releaseFailure);

      expect(releases).toHaveLength(1);
      expect(releases[0]).toHaveBeenCalledTimes(1);
      expect(frameSizedCanvases()).toHaveLength(0);
      registry.shutdown();
    });
  });
});
