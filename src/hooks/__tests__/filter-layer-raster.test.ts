import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Layer } from '../../contexts/layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import { READ_BAND_PIXELS, readLayerFilterRaster, readLayerFilterRasterInBands } from '../filter-layer-raster.ts';

const WIDTH = 7;
const HEIGHT = 11;
const SOURCE = Uint8ClampedArray.from({ length: WIDTH * HEIGHT * 4 }, (_, i) => (i * 37 + 11) % 256);

const stage = vi.hoisted(() => vi.fn(() => ({ bitmap: {}, rasterSize: { width: 7, height: 11 } })));

const reads: { y: number; height: number }[] = [];

vi.mock('../../tools/toolProcessors.ts', () => ({ findToolProcessor: () => ({}) }));
vi.mock('../../contexts/presentation-evaluator.ts', () => ({
  stageProcessorInputForTool: stage,
}));

class FakeContext {
  drawImage() {}
  getImageData(_x: number, y: number, width: number, height: number) {
    reads.push({ y, height });
    return { data: SOURCE.slice(y * width * 4, (y + height) * width * 4) };
  }
}
class FakeOffscreenCanvas {
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return new FakeContext();
  }
}

const layer = { id: 'a', bitmap: {} } as unknown as Layer;

beforeEach(() => {
  reads.length = 0;
  stage.mockClear();
  vi.stubGlobal('OffscreenCanvas', FakeOffscreenCanvas);
});
afterEach(() => vi.unstubAllGlobals());

/**
 * `readLayerFilterRasterInBands` (PEWORK-248 follow-up): the 12 MP readback was one 48 MB `getImageData` inside the
 * submit task (CI run 49239384203, 222 ms on a shared macOS runner), so it is read in bands of whole rows with a yield
 * between them. The bytes must be the ones the whole read gives, or the precomputed result would not match the
 * processor's own raster.
 */
describe('readLayerFilterRasterInBands', () => {
  it('returns exactly the bytes the whole read returns, for every band height', async () => {
    const whole = readLayerFilterRaster(layer);
    expect(whole.data).toEqual(SOURCE);
    for (const bandPixels of [1, WIDTH, WIDTH + 1, WIDTH * 3, WIDTH * 4 + 2, WIDTH * HEIGHT, WIDTH * HEIGHT * 5]) {
      reads.length = 0;
      const banded = await readLayerFilterRasterInBands(layer, () => Promise.resolve(), bandPixels);
      expect(banded.width, `${bandPixels}`).toBe(WIDTH);
      expect(banded.height).toBe(HEIGHT);
      expect(banded.data, `${bandPixels} pixels per band`).toEqual(SOURCE);
    }
  });

  it('reads whole-row bands that tile the raster once, and yields between them but not after the last', async () => {
    let yields = 0;
    await readLayerFilterRasterInBands(
      layer,
      () => {
        yields += 1;
        return Promise.resolve();
      },
      WIDTH * 4
    );
    expect(reads).toEqual([
      { y: 0, height: 3 },
      { y: 3, height: 4 },
      { y: 7, height: 4 },
    ]);
    expect(yields).toBe(2);
  });

  it('leaves no short band at the end, which the browser would read differently from the whole (PEWORK-2058)', async () => {
    // 11 rows at 10 a band would leave one row over.
    await readLayerFilterRasterInBands(layer, () => Promise.resolve(), WIDTH * 10);
    expect(reads).toEqual([
      { y: 0, height: 5 },
      { y: 5, height: 6 },
    ]);
  });

  it.each([NaN, Infinity, -Infinity])('rejects nonfinite budget %s before staging', async (budget) => {
    const yieldBetween = vi.fn(() => Promise.resolve());
    await expect(readLayerFilterRasterInBands(layer, yieldBetween, budget)).rejects.toThrow('bandPixels');
    expect(stage).not.toHaveBeenCalled();
    expect(reads).toEqual([]);
    expect(yieldBetween).not.toHaveBeenCalled();
  });

  it('preserves default and tiny budget bytes and yield behavior', async () => {
    const yieldBetween = vi.fn(() => Promise.resolve());
    expect((await readLayerFilterRasterInBands(layer, yieldBetween)).data).toEqual(SOURCE);
    expect(yieldBetween).not.toHaveBeenCalled();
    reads.length = 0;
    expect((await readLayerFilterRasterInBands(layer, yieldBetween, 0.5)).data).toEqual(SOURCE);
    expect(reads).toHaveLength(HEIGHT);
    expect(yieldBetween).toHaveBeenCalledTimes(HEIGHT - 1);
  });

  it('reads at least one row per band however small the budget is', async () => {
    await readLayerFilterRasterInBands(layer, () => Promise.resolve(), 0);
    expect(reads).toHaveLength(HEIGHT);
    expect(reads.every((band) => band.height === 1)).toBe(true);
  });

  it('keeps each band near the pixel budget: a 4000 x 3000 raster is read in 12 bands, not one', () => {
    const rows = Math.max(1, Math.floor(READ_BAND_PIXELS / 4000));
    expect(rows).toBe(262);
    expect(Math.ceil(3000 / rows)).toBe(12);
  });

  it.each([1, 2])('stops reading after abort at yield %i', async (boundary) => {
    const controller = new AbortController();
    const reason = new Error('cancelled');
    let release!: () => void;
    let yields = 0;
    const pending = readLayerFilterRasterInBands(
      layer,
      () => {
        yields += 1;
        if (yields !== boundary) return Promise.resolve();
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      WIDTH * 4,
      controller.signal
    );
    // Let earlier resolved yields settle without an unbounded polling loop.
    for (let step = 0; step < boundary; step++) await Promise.resolve();
    expect(release).toBeTypeOf('function');
    expect(reads).toHaveLength(boundary);
    controller.abort(reason);
    release();
    await expect(pending).rejects.toBe(reason);
    expect(reads).toHaveLength(boundary);
    expect(yields).toBe(boundary);
  });

  it('reports cancellation when the scheduler rejects during abort', async () => {
    const controller = new AbortController();
    const pending = readLayerFilterRasterInBands(
      layer,
      () => {
        controller.abort();
        return Promise.reject(new Error('scheduler stopped'));
      },
      WIDTH * 4,
      controller.signal
    );
    await expect(pending).rejects.toBe(controller.signal.reason);
    expect(reads).toHaveLength(1);
  });

  it('does not yield after a non-final read aborts', async () => {
    const controller = new AbortController();
    const original = FakeContext.prototype.getImageData;
    const spy = vi.spyOn(FakeContext.prototype, 'getImageData').mockImplementation(function (
      this: FakeContext,
      ...args
    ) {
      const result = original.apply(this, args);
      controller.abort();
      return result;
    });
    const yieldBetween = vi.fn(() => Promise.resolve());
    try {
      await expect(readLayerFilterRasterInBands(layer, yieldBetween, WIDTH * 4, controller.signal)).rejects.toBe(
        controller.signal.reason
      );
      expect(reads).toHaveLength(1);
      expect(yieldBetween).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('does not return a raster if the final read aborts', async () => {
    const controller = new AbortController();
    const original = FakeContext.prototype.getImageData;
    const spy = vi.spyOn(FakeContext.prototype, 'getImageData').mockImplementation(function (
      this: FakeContext,
      ...args
    ) {
      const result = original.apply(this, args);
      controller.abort();
      return result;
    });
    try {
      await expect(
        readLayerFilterRasterInBands(layer, () => Promise.resolve(), WIDTH * HEIGHT, controller.signal)
      ).rejects.toBe(controller.signal.reason);
      expect(reads).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects before staging an already aborted run', async () => {
    const controller = new AbortController();
    const reason = new Error('already cancelled');
    controller.abort(reason);
    const empty = { id: 'b' } as unknown as Layer;
    const yieldBetween = vi.fn(() => Promise.resolve());
    await expect(readLayerFilterRasterInBands(empty, yieldBetween, WIDTH * 4, controller.signal)).rejects.toBe(reason);
    expect(reads).toEqual([]);
    expect(yieldBetween).not.toHaveBeenCalled();
  });

  it('preserves successful reads and propagates unrelated yield failures', async () => {
    const controller = new AbortController();
    const result = await readLayerFilterRasterInBands(layer, () => Promise.resolve(), WIDTH * 4, controller.signal);
    expect(result.data).toEqual(SOURCE);
    reads.length = 0;
    const failure = new Error('scheduler failed');
    await expect(
      readLayerFilterRasterInBands(layer, () => Promise.reject(failure), WIDTH * 4, controller.signal)
    ).rejects.toBe(failure);
    expect(reads).toHaveLength(1);
  });

  it('a read that throws stops the run without a second yield', async () => {
    const yieldBetween = vi.fn(() => Promise.resolve());
    const empty = { id: 'b' } as unknown as Layer;
    await expect(readLayerFilterRasterInBands(empty, yieldBetween)).rejects.toThrow(/no pixels to filter/);
    expect(yieldBetween).not.toHaveBeenCalled();
  });
});

/**
 * PEWORK-2058: the readers gave back neither the surface staging made for them nor the canvas they read from, on success
 * or on any failure.
 */
describe('a raster that fits one band (PEWORK-2298)', () => {
  /** Runs one banded read, noting the array each `getImageData` handed out and each plane allocated beside them. */
  const run = async (bandPixels: number) => {
    const handedOut: Uint8ClampedArray[] = [];
    const planes: number[] = [];
    const read = vi.spyOn(FakeContext.prototype, 'getImageData');
    read.mockImplementation((_x, y, width, height) => {
      const data = SOURCE.slice(y * width * 4, (y + height) * width * 4);
      handedOut.push(data);
      return { data };
    });
    const Real = Uint8ClampedArray;
    vi.stubGlobal(
      'Uint8ClampedArray',
      new Proxy(Real, {
        construct: (target, args) => {
          planes.push(args[0] as number);
          return Reflect.construct(target, args) as object;
        },
      })
    );
    try {
      const raster = await readLayerFilterRasterInBands(layer, () => Promise.resolve(), bandPixels);
      return { raster, handedOut, planes };
    } finally {
      vi.stubGlobal('Uint8ClampedArray', Real);
      read.mockRestore();
    }
  };

  it('returns the array the readback made, allocating no plane beside it', async () => {
    const { raster, handedOut, planes } = await run(WIDTH * HEIGHT);

    expect(handedOut).toHaveLength(1);
    expect(raster.data).toBe(handedOut[0]);
    expect(raster.data).toEqual(SOURCE);
    expect(planes).toEqual([]);
  });

  it('still fills one plane from the bands of a raster a row over the budget', async () => {
    const { raster, handedOut, planes } = await run(WIDTH * (HEIGHT - 1));

    expect(handedOut).toHaveLength(2);
    expect(raster.data).not.toBe(handedOut[0]);
    expect(raster.data).toEqual(SOURCE);
    expect(planes).toEqual([SOURCE.length]);
  });
});

describe('the canvases a filter readback makes', () => {
  const made: FakeOffscreenCanvas[] = [];
  const surface = () => ({ width: WIDTH, height: HEIGHT });
  const own = surface();
  const ownLayer = { id: 'a', bitmap: own } as unknown as Layer;
  let privateStage = surface();

  const size = ({ width, height }: { width: number; height: number }) => [width, height];
  const staging = (mode: 'borrowed' | 'private') =>
    stage.mockImplementation(() => ({
      bitmap: mode === 'borrowed' ? own : privateStage,
      rasterSize: { width: WIDTH, height: HEIGHT },
    }));

  beforeEach(() => {
    resetOpenPhysicalScopeForTests();
    made.length = 0;
    privateStage = surface();
    staging('private');
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends FakeOffscreenCanvas {
        constructor(width: number, height: number) {
          super(width, height);
          made.push(this);
        }
      }
    );
  });
  afterEach(() => {
    stage.mockImplementation(() => ({ bitmap: {}, rasterSize: { width: 7, height: 11 } }));
    vi.restoreAllMocks();
  });

  const expectAllGivenBack = () => {
    expect(made).toHaveLength(1);
    expect(size(made[0]!)).toEqual([0, 0]);
    expect(size(privateStage)).toEqual([0, 0]);
    expect(size(own)).toEqual([WIDTH, HEIGHT]);
  };
  const yields = () => Promise.resolve();

  it('gives back both after a whole read', () => {
    expect(readLayerFilterRaster(ownLayer).data).toEqual(SOURCE);
    expectAllGivenBack();
  });

  it('gives back the staged surface before the first yield, and the read canvas after the last band', async () => {
    const seen: number[][][] = [];
    const banded = await readLayerFilterRasterInBands(
      ownLayer,
      () => {
        seen.push([size(privateStage), size(made[0]!)]);
        return Promise.resolve();
      },
      WIDTH * 6
    );

    expect(seen).toEqual([
      [
        [0, 0],
        [WIDTH, HEIGHT],
      ],
    ]);
    expect(banded.data).toEqual(SOURCE);
    expectAllGivenBack();
  });

  it('gives back nothing of the layer’s own when staging made nothing', async () => {
    staging('borrowed');

    await readLayerFilterRasterInBands(ownLayer, yields, WIDTH * 4);

    expect(size(made[0]!)).toEqual([0, 0]);
    expect(size(own)).toEqual([WIDTH, HEIGHT]);
  });

  it.each([
    ['the run is cancelled between bands', 'abort'],
    ['the scheduler rejects', 'reject'],
  ] as const)('gives back both when %s', async (_name, how) => {
    const controller = new AbortController();
    const fail = () => {
      if (how === 'abort') controller.abort();
      return how === 'reject' ? Promise.reject(new Error('scheduler')) : Promise.resolve();
    };

    await expect(readLayerFilterRasterInBands(ownLayer, fail, WIDTH * 4, controller.signal)).rejects.toThrow();

    expectAllGivenBack();
  });

  it.each([
    ['a read throws', 'getImageData'],
    ['the draw throws', 'drawImage'],
  ] as const)('gives back both, and keeps the first error, when %s', async (_name, call) => {
    vi.spyOn(FakeContext.prototype, call).mockImplementation(() => {
      throw new Error('native');
    });

    await expect(readLayerFilterRasterInBands(ownLayer, yields)).rejects.toThrow('native');
    expectAllGivenBack();
  });

  it('gives back both when there is no context to draw into', () => {
    vi.spyOn(FakeOffscreenCanvas.prototype, 'getContext').mockReturnValue(null as unknown as FakeContext);

    expect(() => readLayerFilterRaster(ownLayer)).toThrow('2D canvas context');
    expectAllGivenBack();
  });

  it.each([
    ['whole', async () => readLayerFilterRaster(ownLayer)],
    ['banded', () => readLayerFilterRasterInBands(ownLayer, yields, WIDTH * 4)],
  ])('returns nothing from a %s read whose own canvas it could not give back', async (_, read) => {
    let stuck = true;
    const native = FakeContext.prototype.getImageData;
    vi.spyOn(FakeContext.prototype, 'getImageData').mockImplementation(function (this: FakeContext, x, y, w, h) {
      let width = WIDTH;
      Object.defineProperty(made.at(-1)!, 'width', {
        configurable: true,
        get: () => width,
        set: (value: number) => {
          if (stuck) throw new Error('refused');
          width = value;
        },
      });
      return native.call(this, x, y, w, h);
    });

    await expect(read()).rejects.toThrow('could not be freed');
    expect(pageView().hasUnsettledMemory()).toBe(true);

    stuck = false;
    expect(pageView().retryUnsettledMemory()).toBe(false);
  });

  it('reads nothing beside a surface it could not give back, and reads again once it can', async () => {
    let stuck = true;
    let width = WIDTH;
    Object.defineProperty(privateStage, 'width', {
      get: () => width,
      set: (value: number) => {
        if (stuck) throw new Error('refused');
        width = value;
      },
    });
    const between = vi.fn(yields);
    stage.mockClear();

    expect(() => readLayerFilterRaster(ownLayer)).toThrow('could not be freed');
    expect(reads).toEqual([]);
    expect(size(made[0]!)).toEqual([0, 0]);
    expect(pageView().holdHeavy('other work')).toBeNull();

    // While it is still owed, the next run does not stage or make anything at all.
    await expect(readLayerFilterRasterInBands(ownLayer, between, 1)).rejects.toThrow('could not be freed');
    expect(stage).toHaveBeenCalledTimes(1);
    expect(made).toHaveLength(1);
    expect(between).not.toHaveBeenCalled();

    stuck = false;
    privateStage = surface();
    expect(readLayerFilterRaster(ownLayer).data).toEqual(SOURCE);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
