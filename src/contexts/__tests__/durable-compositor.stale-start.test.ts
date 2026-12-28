import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  PixelOffscreenCanvas,
  ownedBitmapFrom,
  pixelCanvases,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import { materializeDocument } from '../materialization.ts';

const afterMaterialize = vi.hoisted(() => ({ call: undefined as (() => void) | undefined }));

vi.mock('../materialization.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../materialization.ts')>();
  return {
    ...actual,
    materializeDocument: vi.fn(async (...args: Parameters<typeof actual.materializeDocument>) => {
      const owned = await actual.materializeDocument(...args);
      const invalidate = afterMaterialize.call;
      if (invalidate) queueMicrotask(invalidate);
      return owned;
    }),
  };
});

const frame = { x: 0, y: 0, width: 3, height: 2 };
const documentId = 'stale-composition';
const top: DurableReplayLayer = {
  snapshot: {
    id: 'top',
    name: 'Top',
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: frame,
    source: { kind: 'blank', color: '#cf1b35', opacity: 1, size: frame },
  },
  operations: [],
};

const replay: DurableReplayResult = {
  documentId,
  documentRevision: 1,
  branchRevision: 0,
  durableRevision: 1,
  cursor: -1,
  frame,
  totalSize: frame,
  layers: { top, hidden: { ...top, snapshot: { ...top.snapshot, id: 'hidden', visible: false } } },
  selections: { selections: [], activeSelectionId: null },
  activeLayerId: 'top',
};

let registry: AssetRegistry;
let copy: ReturnType<typeof vi.fn>;
let outputs: ImageBitmap[];

beforeEach(() => {
  registry = new AssetRegistry({ maxCacheEntries: 0 });
  outputs = [];
  afterMaterialize.call = undefined;
  vi.mocked(materializeDocument).mockClear();
  stubPixelOffscreenCanvas();
  copy = vi.fn(async (source: unknown) => {
    const read = readPixelSource(source);
    if (!read) throw new Error('Expected composed pixels');
    const bitmap = ownedBitmapFrom(read as ImageData);
    vi.spyOn(bitmap, 'close');
    outputs.push(bitmap);
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', copy);
});

afterEach(() => {
  registry.shutdown();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function request(signal?: AbortSignal) {
  return {
    documentId,
    baselineAssetGeneration: registry.getDocumentGeneration(documentId),
    operationSetRevision: 1,
    assetRegistry: registry,
    signal,
  };
}

it('composes a current document and gives up its held backing on release', async () => {
  const result = await composeDurableDocument(replay, request());
  expect(materializeDocument).toHaveBeenCalledTimes(1);
  expect(copy).toHaveBeenCalledTimes(1);
  expect(Array.from(readPixelSource(result.bitmap)!.data.slice(0, 4))).toEqual([207, 27, 53, 255]);
  expect(Object.keys(result.layers)).toEqual(['top']);
  expect(registry.censusHoldings().cache).toHaveLength(1);
  result.release();
  expect(registry.censusHoldings().cache).toEqual([]);
  expect(outputs[0]?.close).toHaveBeenCalledTimes(1);
});

it('composes a current affine layer at its translated pixel position', async () => {
  const result = await composeDurableDocument(
    {
      ...replay,
      layers: {
        ...replay.layers,
        top: {
          ...top,
          operations: [
            {
              kind: 'apply-affine-transform',
              layerId: 'top',
              transform: { a: 1, b: 0, c: 0, d: 1, e: 1, f: 0 },
            },
          ],
        },
      },
    },
    request()
  );
  expect(Object.keys(result.layers)).toEqual(['top']);
  // One layer materialization and one final composition.
  expect(copy).toHaveBeenCalledTimes(2);
  expect(Array.from(readPixelSource(result.bitmap)!.data.slice(0, 8))).toEqual([0, 0, 0, 0, 207, 27, 53, 255]);
  result.release();
  expect(registry.censusHoldings().cache).toEqual([]);
  expect(outputs.map((output) => vi.mocked(output.close).mock.calls.length)).toEqual([1, 1]);
});

it.each(['signal', 'generation'] as const)('refuses a stale %s before allocating composition scratch', async (kind) => {
  const controller = new AbortController();
  const captured = request(controller.signal);
  if (kind === 'signal') controller.abort();
  else registry.disposeDocument(documentId);

  await expect(composeDurableDocument(replay, captured)).rejects.toMatchObject({ name: 'AbortError' });
  expect(registry.censusHoldings().cache).toEqual([]);
  expect(copy).not.toHaveBeenCalled();
  // PEWORK-1739: validate authority before allocating a document-sized target.
  expect({ canvas: pixelCanvases.length, materialize: vi.mocked(materializeDocument).mock.calls.length }).toEqual({
    canvas: 0,
    materialize: 0,
  });
});

it.each(['signal', 'generation'] as const)(
  'refuses a stale %s after real materialization before starting the final bitmap',
  async (kind) => {
    const controller = new AbortController();
    const leaseCounts: number[] = [];
    const frameWrites: string[] = [];
    afterMaterialize.call = () => {
      leaseCounts.push(registry.censusHoldings().cache[0]?.retainCount ?? 0);
      const context = pixelCanvases[0]!.ctx;
      const clear = context.clearRect.bind(context);
      const draw = context.drawImage.bind(context);
      vi.spyOn(context, 'clearRect').mockImplementation((...args) => {
        frameWrites.push('clear');
        clear(...args);
      });
      vi.spyOn(context, 'drawImage').mockImplementation((...args) => {
        frameWrites.push('draw');
        draw(...args);
      });
      if (kind === 'signal') controller.abort();
      else registry.disposeDocument(documentId);
    };

    await expect(composeDurableDocument(replay, request(controller.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(materializeDocument).toHaveBeenCalledTimes(1);
    expect(leaseCounts).toEqual([1]);
    expect(registry.censusHoldings().cache).toEqual([]);
    // The final conversion is never started for authority that was already revoked.
    expect(copy).not.toHaveBeenCalled();
    expect(frameWrites).toEqual([]);
  }
);

it('does not start a final bitmap when the composition draw invalidates the document', async () => {
  let draws = 0;
  afterMaterialize.call = () => {
    const context = pixelCanvases[0]!.ctx;
    const draw = context.drawImage.bind(context);
    vi.spyOn(context, 'drawImage').mockImplementation((source, ...args) => {
      draw(source, ...args);
      draws++;
      registry.disposeDocument(documentId);
    });
  };

  await expect(composeDurableDocument(replay, request())).rejects.toMatchObject({ name: 'AbortError' });
  expect(draws).toBe(1);
  expect(registry.censusHoldings().cache).toEqual([]);
  expect(copy).not.toHaveBeenCalled();
});

const second: DurableReplayLayer = { ...top, snapshot: { ...top.snapshot, id: 'second', order: 1 } };
const twoVisible: DurableReplayResult = { ...replay, layers: { top, second, hidden: replay.layers.hidden! } };

it.each(['at once', 'while the next layer is awaited'] as const)(
  'draws no further layer once a layer draw revokes the authority, %s',
  async (when) => {
    let draws = 0;
    afterMaterialize.call = () => {
      const context = pixelCanvases[0]!.ctx;
      const draw = context.drawImage.bind(context);
      vi.spyOn(context, 'drawImage').mockImplementation((source, ...args) => {
        draw(source, ...args);
        draws++;
        if (when === 'at once') registry.disposeDocument(documentId);
        else queueMicrotask(() => registry.disposeDocument(documentId));
      });
    };

    await expect(composeDurableDocument(twoVisible, request())).rejects.toMatchObject({ name: 'AbortError' });
    expect(draws).toBe(1);
    expect(copy).not.toHaveBeenCalled();
    expect(registry.censusHoldings().cache).toEqual([]);
  }
);

it('composes both visible layers when nothing revokes the authority', async () => {
  let draws = 0;
  afterMaterialize.call = () => {
    const context = pixelCanvases[0]!.ctx;
    const draw = context.drawImage.bind(context);
    vi.spyOn(context, 'drawImage').mockImplementation((source, ...args) => {
      draw(source, ...args);
      draws++;
    });
  };

  const result = await composeDurableDocument(twoVisible, request());

  expect(draws).toBe(2);
  expect(Object.keys(result.layers)).toEqual(['top', 'second']);
  result.release();
  expect(registry.censusHoldings().cache).toEqual([]);
});

it.each([
  ['no 2D context', 'none', /2D canvas context is required/],
  ['a getContext that throws', 'throws', /getContext refused/],
] as const)('gives the scratch back, and materializes nothing, when it has %s', async (_name, mode, message) => {
  vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce((): never => {
    if (mode === 'throws') throw new Error('getContext refused');
    return null as never;
  });

  await expect(composeDurableDocument(replay, request())).rejects.toThrow(message);

  expect(vi.mocked(materializeDocument)).not.toHaveBeenCalled();
  expect(copy).not.toHaveBeenCalled();
  expect([pixelCanvases[0]!.width, pixelCanvases[0]!.height]).toEqual([1, 1]);
});

it('still resets the other side of the scratch, and keeps the abort, when one side will not reset', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const controller = new AbortController();
  afterMaterialize.call = () => {
    Object.defineProperty(pixelCanvases[0], 'width', {
      configurable: true,
      get: () => 3,
      set: () => {
        throw new Error('width refused');
      },
    });
    controller.abort();
  };

  await expect(composeDurableDocument(replay, request(controller.signal))).rejects.toMatchObject({
    name: 'AbortError',
  });

  expect(pixelCanvases[0]!.height).toBe(1);
  expect(logged).toHaveBeenCalledWith(
    'Durable composition: cleanup failed after the composition failed',
    expect.objectContaining({ message: 'width refused' })
  );
});
