import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gaussianBlurRgba8 } from '../../../src/filters/gaussian.ts';
import type { AppModules, KernelOp } from '../filter-cost-page';

/**
 * `filter-cost-page.ts` is the in-page half of the benchmark: Vite serves it to Chrome, and the
 * runner hands it the running app's own modules through `bindAppModules`. Here the page is a Node
 * process, so the browser boundary is replaced with fakes: `OffscreenCanvas`, `ImageData`,
 * `createImageBitmap`, `requestAnimationFrame`, `document`, `window` and `navigator`, and the app
 * modules are plain objects. What is tested is this file's own logic: what each kernel op returns,
 * which buffers it copies, how a mismatch is counted, how a processor call is attributed, and how
 * the wait loops decide they are done. Nothing here measures a GPU or a paint.
 *
 * Every test imports a fresh copy of the module (`vi.resetModules`), because the module keeps its
 * bound app, the prepared source and the processor counter in module-level variables.
 */

const { prototypes, prototypeRun } = vi.hoisted(() => {
  type Run = (...args: unknown[]) => { output: Uint8ClampedArray; timings: Record<string, number> };
  return { prototypes: [] as object[], prototypeRun: { current: null as Run | null } };
});

// The WebGL2 class needs a real GL context; its own test covers it against a fake context. Here it
// is replaced by a recorder so `gaussian-webgl2` can be checked for how it USES the class.
vi.mock('../webgl2-gaussian-prototype.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../webgl2-gaussian-prototype.ts')>();
  class FakePrototype {
    readonly runs: unknown[][] = [];
    constructor() {
      prototypes.push(this);
    }
    run(...args: unknown[]) {
      this.runs.push(args);
      return prototypeRun.current!(...args);
    }
  }
  return { ...original, WebGL2GaussianPrototype: FakePrototype };
});

type PageModule = typeof import('../filter-cost-page');

let page: PageModule;

/** A fresh module graph: bound app, prepared source and processor counter all start empty. */
async function loadPage(): Promise<PageModule> {
  vi.resetModules();
  page = await import('../filter-cost-page');
  return page;
}

/** What `invertPixels` does to RGBA bytes in the fake app: invert R, G, B and leave alpha alone. */
function invertRgb(data: Uint8ClampedArray): void {
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255 - data[i]!;
    data[i + 1] = 255 - data[i + 1]!;
    data[i + 2] = 255 - data[i + 2]!;
  }
}

type FakeApp = {
  app: AppModules;
  invertPixels: ReturnType<typeof vi.fn>;
  invert: ReturnType<typeof vi.fn>;
  runner: { run: ReturnType<typeof vi.fn>; gaussianBlur: ReturnType<typeof vi.fn> };
  getWebGL2FilterRunner: ReturnType<typeof vi.fn>;
  toolProcessors: Record<string, { imageProcessor: (params: unknown) => (args: unknown) => unknown }>;
  timings: number[];
};

function createApp(): FakeApp {
  const invertPixels = vi.fn((data: Uint8ClampedArray, _mask: Uint8Array | null) => invertRgb(data));
  const invert = vi.fn();
  const runner = {
    run: vi.fn((pixels: Uint8ClampedArray) => {
      const out = new Uint8ClampedArray(pixels);
      invertRgb(out);
      return out;
    }),
    gaussianBlur: vi.fn((pixels: Uint8ClampedArray, width: number, height: number, radius: number) =>
      gaussianBlurRgba8(pixels, width, height, radius)
    ),
  };
  const getWebGL2FilterRunner = vi.fn(() => runner);
  const toolProcessors: FakeApp['toolProcessors'] = {
    invert: { imageProcessor: () => () => ['invert-result'] },
    filter: { imageProcessor: () => () => ['filter-result'] },
    brush: { imageProcessor: () => () => ['brush-result'] },
  };
  const timings: number[] = [];
  const app = {
    invert: { invert, invertPixels },
    runner: { getWebGL2FilterRunner },
    processors: { toolProcessors },
    history: { getUndoRedoTimings: () => timings },
  } as unknown as AppModules;
  return { app, invertPixels, invert, runner, getWebGL2FilterRunner, toolProcessors, timings };
}

/** `performance.now` reads, in order; the last value repeats. */
function clockReads(...values: number[]) {
  const spy = vi.spyOn(performance, 'now');
  for (const value of values) spy.mockReturnValueOnce(value);
  spy.mockReturnValue(values.at(-1)!);
  return spy;
}

describe('bindAppModules', () => {
  beforeEach(loadPage);

  it('is required before any kernel that needs the app, and before the processor counter', async () => {
    page.prepareSource(2, 2);
    await expect(page.runKernel({ kind: 'invert-cpu-kernel' })).rejects.toThrow('bindAppModules first');
    expect(() => page.installProcessorCounter()).toThrow('bindAppModules first');
    await expect(page.waitForHistoryNavigation()).rejects.toThrow('bindAppModules first');
  });

  it('hands the kernels the modules it was given', async () => {
    const { app, invertPixels } = createApp();
    page.bindAppModules(app);
    page.prepareSource(2, 2);
    await page.runKernel({ kind: 'invert-cpu-kernel' });
    expect(invertPixels).toHaveBeenCalledTimes(1);
  });

  it('uses the most recently bound modules', async () => {
    const first = createApp();
    const second = createApp();
    page.bindAppModules(first.app);
    page.bindAppModules(second.app);
    page.prepareSource(2, 2);
    await page.runKernel({ kind: 'invert-cpu-kernel' });
    expect(first.invertPixels).not.toHaveBeenCalled();
    expect(second.invertPixels).toHaveBeenCalledTimes(1);
  });
});

describe('prepareSource and releaseSource', () => {
  beforeEach(loadPage);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reports the size and byte length of the source it made', () => {
    expect(page.prepareSource(4, 8)).toEqual({ width: 4, height: 8, bytes: 128 });
    expect(page.prepareSource(3, 5)).toEqual({ width: 3, height: 5, bytes: 60 });
  });

  it('makes the same deterministic photo-like source every time', async () => {
    // Hand-derived from the generator (xorshift32 from 0x9e3779b9, noise = top 5 bits of the state):
    // every row below is x = 0..3 as R, G, B, A. R = x * 255 / 4 + noise, G = y * 255 / 8 + noise,
    // B = (x + y) * 127 / 12 + 2 * noise, all truncated; the one band in eight at y = 3 has alpha
    // (x + y) & 255, every other pixel is opaque.
    const EXPECTED_ROWS = [
      [17, 17, 34, 255, 63, 0, 10, 255, 154, 27, 75, 255, 192, 1, 33, 255],
      [6, 37, 22, 255, 88, 56, 71, 255, 153, 57, 83, 255, 219, 59, 98, 255],
      [8, 71, 37, 255, 84, 84, 73, 255, 153, 89, 94, 255, 216, 88, 102, 255],
      [13, 108, 57, 3, 70, 102, 56, 4, 139, 107, 76, 5, 194, 98, 69, 6],
      [14, 141, 70, 255, 85, 149, 96, 255, 141, 141, 91, 255, 212, 148, 116, 255],
      [4, 163, 60, 255, 68, 164, 73, 255, 152, 184, 124, 255, 193, 161, 88, 255],
      [19, 210, 101, 255, 80, 208, 108, 255, 144, 208, 118, 255, 207, 207, 127, 255],
      [25, 248, 124, 255, 90, 250, 138, 255, 139, 235, 119, 255, 194, 226, 111, 255],
    ];
    const { app, invertPixels } = createApp();
    page.bindAppModules(app);

    const seen: number[][] = [];
    invertPixels.mockImplementation((data: Uint8ClampedArray) => {
      seen.push(Array.from(data));
    });
    page.prepareSource(4, 8);
    await page.runKernel({ kind: 'invert-cpu-kernel' });
    page.prepareSource(4, 8);
    await page.runKernel({ kind: 'invert-cpu-kernel' });

    expect(seen).toHaveLength(2);
    expect(seen[0]).toEqual(EXPECTED_ROWS.flat());
    expect(seen[1]).toEqual(seen[0]);
  });

  it('puts the alpha sweep in the fourth of eight bands, whatever the image height', async () => {
    const { app, invertPixels } = createApp();
    page.bindAppModules(app);
    let alphas: number[] = [];
    invertPixels.mockImplementation((data: Uint8ClampedArray) => {
      alphas = Array.from({ length: data.length / 4 }, (_, i) => data[i * 4 + 3]!);
    });
    page.prepareSource(10, 16);
    await page.runKernel({ kind: 'invert-cpu-kernel' });
    // Height 16: band = floor(y * 8 / 16) = y / 2 rounded down, so rows 6 and 7 are band 3.
    const opaque = (row: number) => alphas.slice(row * 10, row * 10 + 10).every((alpha) => alpha === 255);
    expect([5, 6, 7, 8].map(opaque)).toEqual([true, false, false, true]);
    expect(alphas.slice(6 * 10, 7 * 10)).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(alphas.slice(7 * 10, 8 * 10)).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  });

  it('wraps the alpha sweep at 256', async () => {
    const { app, invertPixels } = createApp();
    page.bindAppModules(app);
    let row3: number[] = [];
    invertPixels.mockImplementation((data: Uint8ClampedArray) => {
      // Height 8: band 3 is row 3, 300 pixels wide.
      row3 = Array.from({ length: 300 }, (_, x) => data[(3 * 300 + x) * 4 + 3]!);
    });
    page.prepareSource(300, 8);
    await page.runKernel({ kind: 'invert-cpu-kernel' });
    expect(row3[0]).toBe(3);
    expect(row3[252]).toBe(255);
    expect(row3[253]).toBe(0);
    expect(row3[299]).toBe(46);
  });

  it('refuses a kernel before a source is prepared and after it is released', async () => {
    const { app } = createApp();
    page.bindAppModules(app);
    await expect(page.runKernel({ kind: 'invert-cpu-kernel' })).rejects.toThrow('prepareSource first');
    page.prepareSource(2, 2);
    await expect(page.runKernel({ kind: 'invert-cpu-kernel' })).resolves.toBeDefined();
    page.releaseSource();
    await expect(page.runKernel({ kind: 'invert-cpu-kernel' })).rejects.toThrow('prepareSource first');
  });

  it('discards the stored CPU reference when a new source is prepared', async () => {
    const { app } = createApp();
    page.bindAppModules(app);
    page.prepareSource(6, 6);
    await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
    expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 })).toHaveProperty('mismatches', 0);
    page.prepareSource(6, 6);
    expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 })).not.toHaveProperty('mismatches');
  });

  it('asks the engine for a garbage collection when one is exposed, and works when it is not', async () => {
    const gc = vi.fn();
    vi.stubGlobal('gc', gc);
    const { app } = createApp();
    page.bindAppModules(app);
    page.prepareSource(2, 2);
    expect(gc).toHaveBeenCalledTimes(1);
    await page.runKernel({ kind: 'invert-cpu-kernel' });
    expect(gc).toHaveBeenCalledTimes(2);
    page.dropReference();
    expect(gc).toHaveBeenCalledTimes(3);
    page.releaseSource();
    expect(gc).toHaveBeenCalledTimes(4);

    vi.stubGlobal('gc', undefined);
    expect(() => page.prepareSource(2, 2)).not.toThrow();
    expect(() => page.dropReference()).not.toThrow();
    expect(() => page.releaseSource()).not.toThrow();
  });
});

describe('runKernel', () => {
  let fake: FakeApp;
  const events: string[] = [];

  beforeEach(async () => {
    events.length = 0;
    await loadPage();
    fake = createApp();
    page.bindAppModules(fake.app);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('invert-cpu-kernel', () => {
    it('inverts a copy with no mask and times only that call', async () => {
      page.prepareSource(4, 8);
      clockReads(100, 130.5);
      const result = await page.runKernel({ kind: 'invert-cpu-kernel' });
      expect(result).toEqual({ ms: 30.5 });
      expect(fake.invertPixels).toHaveBeenCalledTimes(1);
      const [data, mask] = fake.invertPixels.mock.calls[0]!;
      expect(mask).toBeNull();
      expect(data).toBeInstanceOf(Uint8ClampedArray);
      expect((data as Uint8ClampedArray).length).toBe(128);
    });

    it('never mutates the prepared source: the next run sees the same bytes', async () => {
      page.prepareSource(4, 8);
      const seen: number[][] = [];
      fake.invertPixels.mockImplementation((data: Uint8ClampedArray) => {
        seen.push(Array.from(data));
        invertRgb(data);
      });
      await page.runKernel({ kind: 'invert-cpu-kernel' });
      await page.runKernel({ kind: 'invert-cpu-kernel' });
      expect(seen[1]).toEqual(seen[0]);
    });
  });

  describe('invert-processor', () => {
    it('stages the bitmap before the clock starts, reads one pixel inside it, and closes the bitmap after', async () => {
      page.prepareSource(4, 8);
      const bitmap = { close: vi.fn(() => events.push('close')) };
      const getImageData = vi.fn(() => events.push('getImageData'));
      const canvas = { getContext: vi.fn(() => ({ getImageData })) };
      const imageDatas: unknown[] = [];
      vi.stubGlobal(
        'ImageData',
        class {
          data: Uint8ClampedArray;
          width: number;
          height: number;
          constructor(data: Uint8ClampedArray, width: number, height: number) {
            this.data = data;
            this.width = width;
            this.height = height;
            imageDatas.push(this);
          }
        }
      );
      vi.stubGlobal(
        'createImageBitmap',
        vi.fn(async () => {
          events.push('createImageBitmap');
          return bitmap;
        })
      );
      const process = vi.fn(() => {
        events.push('process');
        return [canvas];
      });
      fake.invert.mockImplementation(() => process);
      const now = vi.spyOn(performance, 'now');
      now.mockImplementationOnce(() => (events.push('now'), 50)).mockImplementationOnce(() => (events.push('now'), 82));

      const result = await page.runKernel({ kind: 'invert-processor' });

      expect(events).toEqual(['createImageBitmap', 'now', 'process', 'getImageData', 'now', 'close']);
      expect(result).toEqual({ ms: 32 });
      expect(fake.invert).toHaveBeenCalledWith({ bitmap, size: { width: 4, height: 8 } });
      expect(process).toHaveBeenCalledWith({ toolName: 'invert' });
      expect(canvas.getContext).toHaveBeenCalledWith('2d');
      expect(getImageData).toHaveBeenCalledWith(0, 0, 1, 1);
      // The bitmap was made from a COPY of the source at the prepared size.
      const imageData = imageDatas[0] as { data: Uint8ClampedArray; width: number; height: number };
      expect([imageData.width, imageData.height, imageData.data.length]).toEqual([4, 8, 128]);
    });
  });

  describe('invert-webgl2-runner', () => {
    it('runs the one-filter invert stack on the whole image and compares against the CPU kernel', async () => {
      page.prepareSource(4, 8);
      clockReads(10, 25);
      const result = await page.runKernel({ kind: 'invert-webgl2-runner' });
      expect(result).toEqual({ ms: 15, mismatches: 0, maxDelta: 0 });
      expect(fake.runner.run).toHaveBeenCalledTimes(1);
      const [pixels, width, height, stack, mask] = fake.runner.run.mock.calls[0]!;
      expect([(pixels as Uint8ClampedArray).length, width, height, mask]).toEqual([128, 4, 8, null]);
      expect(stack).toEqual({ version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: true }] });
    });

    it('counts the bytes that differ from the CPU kernel and reports the largest difference', async () => {
      page.prepareSource(4, 8);
      fake.runner.run.mockImplementation((pixels: Uint8ClampedArray) => {
        const out = new Uint8ClampedArray(pixels);
        invertRgb(out);
        // Three bytes off by 10, 3 and 3; the biggest comes first so a "last delta wins" bug shows.
        out[0] = out[0]! > 128 ? out[0]! - 10 : out[0]! + 10;
        out[1] = out[1]! > 128 ? out[1]! - 3 : out[1]! + 3;
        out[100] = out[100]! > 128 ? out[100]! - 3 : out[100]! + 3;
        return out;
      });
      const result = await page.runKernel({ kind: 'invert-webgl2-runner' });
      expect(result).toMatchObject({ mismatches: 3, maxDelta: 10 });
    });

    it('fails when the app has no WebGL2 runner', async () => {
      page.prepareSource(2, 2);
      fake.getWebGL2FilterRunner.mockReturnValue(null);
      await expect(page.runKernel({ kind: 'invert-webgl2-runner' })).rejects.toThrow('no WebGL2 runner');
    });
  });

  describe('gaussian kernels', () => {
    it('gaussian-cpu returns only the time, and keeps the output as the reference only on request', async () => {
      page.prepareSource(6, 6);
      clockReads(5, 9);
      const kept = await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
      expect(kept).toEqual({ ms: 4 });
      expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 })).toMatchObject({
        mismatches: 0,
        maxDelta: 0,
      });

      // keepReference false replaces the stored reference with nothing.
      await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: false });
      expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 })).not.toHaveProperty('mismatches');
    });

    it('compares a result only with a reference of the same radius', async () => {
      page.prepareSource(6, 6);
      await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
      const other = await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 3 });
      expect(other).not.toHaveProperty('mismatches');
      expect(other).not.toHaveProperty('maxDelta');
      const same = await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 });
      expect(same).toMatchObject({ mismatches: 0, maxDelta: 0 });
    });

    it('replaces the reference when another radius is kept', async () => {
      page.prepareSource(6, 6);
      await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
      await page.runKernel({ kind: 'gaussian-cpu', radius: 3, keepReference: true });
      expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 })).not.toHaveProperty('mismatches');
      expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 3 })).toHaveProperty('mismatches', 0);
    });

    it('dropReference forgets the stored reference', async () => {
      page.prepareSource(6, 6);
      await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
      page.dropReference();
      expect(await page.runKernel({ kind: 'gaussian-cpu-uint16', radius: 2 })).not.toHaveProperty('mismatches');
    });

    it('gaussian-cpu rejects a radius outside [0, 64] with the reference RangeError', async () => {
      page.prepareSource(2, 2);
      await expect(page.runKernel({ kind: 'gaussian-cpu', radius: 65, keepReference: false })).rejects.toThrow(
        RangeError
      );
    });

    it('gaussian-webgl2-runner blurs the source through the runner and compares with the reference', async () => {
      page.prepareSource(6, 6);
      await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
      clockReads(1, 4);
      const exact = await page.runKernel({ kind: 'gaussian-webgl2-runner', radius: 2 });
      expect(exact).toEqual({ ms: 3, mismatches: 0, maxDelta: 0 });
      const [pixels, width, height, radius] = fake.runner.gaussianBlur.mock.calls[0]!;
      expect([(pixels as Uint8ClampedArray).length, width, height, radius]).toEqual([144, 6, 6, 2]);

      fake.runner.gaussianBlur.mockImplementation((src: Uint8ClampedArray, w: number, h: number, r: number) => {
        const out = gaussianBlurRgba8(src, w, h, r);
        out[7] = out[7]! > 128 ? out[7]! - 9 : out[7]! + 9;
        out[30] = out[30]! > 128 ? out[30]! - 2 : out[30]! + 2;
        return out;
      });
      expect(await page.runKernel({ kind: 'gaussian-webgl2-runner', radius: 2 })).toMatchObject({
        mismatches: 2,
        maxDelta: 9,
      });
    });

    it('gaussian-webgl2-runner has no comparison without a reference of that radius, and needs a runner', async () => {
      page.prepareSource(6, 6);
      expect(await page.runKernel({ kind: 'gaussian-webgl2-runner', radius: 2 })).not.toHaveProperty('mismatches');
      await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
      expect(await page.runKernel({ kind: 'gaussian-webgl2-runner', radius: 3 })).not.toHaveProperty('mismatches');
      fake.getWebGL2FilterRunner.mockReturnValue(null);
      await expect(page.runKernel({ kind: 'gaussian-webgl2-runner', radius: 2 })).rejects.toThrow('no WebGL2 runner');
    });

    describe('gaussian-webgl2 (the prototype class)', () => {
      const timings = { uploadMs: 1, computeMs: 2, readbackMs: 3, totalMs: 6 };

      beforeEach(() => {
        prototypes.length = 0;
        prototypeRun.current = (...args) => {
          const [src, width, height, radius] = args as [Uint8ClampedArray, number, number, number];
          return { output: gaussianBlurRgba8(src, width, height, radius), timings };
        };
      });

      it('reports the class’s own total as ms, hands back its stage timings, and passes the run arguments through', async () => {
        page.prepareSource(6, 6);
        const op: KernelOp = { kind: 'gaussian-webgl2', radius: 2, readback: 'uint' };
        const result = await page.runKernel(op);
        expect(result).toEqual({ ms: 6, gpu: timings });
        const runs = (prototypes[0] as { runs: unknown[][] }).runs;
        expect(runs).toHaveLength(1);
        const [pixels, width, height, radius, readback] = runs[0]!;
        expect([(pixels as Uint8ClampedArray).length, width, height, radius, readback]).toEqual([144, 6, 6, 2, 'uint']);
      });

      it('creates the class once and reuses it until the source is released', async () => {
        page.prepareSource(6, 6);
        await page.runKernel({ kind: 'gaussian-webgl2', radius: 1, readback: 'unorm' });
        await page.runKernel({ kind: 'gaussian-webgl2', radius: 2, readback: 'unorm' });
        expect(prototypes).toHaveLength(1);

        page.releaseSource();
        page.prepareSource(6, 6);
        await page.runKernel({ kind: 'gaussian-webgl2', radius: 1, readback: 'unorm' });
        expect(prototypes).toHaveLength(2);
      });

      it('compares the GPU bytes with the stored reference of the same radius', async () => {
        page.prepareSource(6, 6);
        await page.runKernel({ kind: 'gaussian-cpu', radius: 2, keepReference: true });
        expect(await page.runKernel({ kind: 'gaussian-webgl2', radius: 2, readback: 'unorm' })).toMatchObject({
          mismatches: 0,
          maxDelta: 0,
        });

        prototypeRun.current = (...args) => {
          const [src, width, height, radius] = args as [Uint8ClampedArray, number, number, number];
          const output = gaussianBlurRgba8(src, width, height, radius);
          output[11] = output[11]! > 128 ? output[11]! - 1 : output[11]! + 1;
          return { output, timings };
        };
        expect(await page.runKernel({ kind: 'gaussian-webgl2', radius: 2, readback: 'unorm' })).toMatchObject({
          mismatches: 1,
          maxDelta: 1,
        });
        expect(await page.runKernel({ kind: 'gaussian-webgl2', radius: 5, readback: 'unorm' })).not.toHaveProperty(
          'mismatches'
        );
      });
    });
  });
});

describe('gpuInfo', () => {
  type Context = ReturnType<typeof makeGl>;
  const makeGl = (options: { debug: boolean; renderer: string; vendor: string }) => {
    const parameters = new Map<number, unknown>([
      [7937, 'GENERIC RENDERER'],
      [7936, 'GENERIC VENDOR'],
      [37446, options.renderer],
      [37445, options.vendor],
      [3379, 16384],
      [34024, 8192],
    ]);
    return {
      RENDERER: 7937,
      VENDOR: 7936,
      MAX_TEXTURE_SIZE: 3379,
      MAX_RENDERBUFFER_SIZE: 34024,
      getExtension: vi.fn((name: string) =>
        options.debug && name === 'WEBGL_debug_renderer_info'
          ? { UNMASKED_RENDERER_WEBGL: 37446, UNMASKED_VENDOR_WEBGL: 37445 }
          : null
      ),
      getParameter: vi.fn((parameter: number) => parameters.get(parameter)),
    };
  };

  function installGl(gl: Context | null) {
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext = vi.fn(() => gl);
      }
    );
    vi.stubGlobal('navigator', { userAgent: 'TestAgent/1.0', hardwareConcurrency: 12, deviceMemory: 16 });
  }

  beforeEach(loadPage);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('says WebGL2 is unavailable when there is no context', () => {
    installGl(null);
    expect(page.gpuInfo()).toEqual({ webgl2: false });
  });

  it('prefers the unmasked renderer and vendor when the debug extension exists', () => {
    installGl(makeGl({ debug: true, renderer: 'ANGLE (Apple, Apple M3 Pro, Metal)', vendor: 'Google Inc. (Apple)' }));
    expect(page.gpuInfo()).toEqual({
      webgl2: true,
      renderer: 'ANGLE (Apple, Apple M3 Pro, Metal)',
      vendor: 'Google Inc. (Apple)',
      unmasked: true,
      software: false,
      maxTextureSize: 16384,
      maxRenderbufferSize: 8192,
      userAgent: 'TestAgent/1.0',
      hardwareConcurrency: 12,
      deviceMemory: 16,
    });
  });

  it('falls back to the masked RENDERER and VENDOR without the extension', () => {
    installGl(makeGl({ debug: false, renderer: 'unused', vendor: 'unused' }));
    expect(page.gpuInfo()).toMatchObject({
      webgl2: true,
      renderer: 'GENERIC RENDERER',
      vendor: 'GENERIC VENDOR',
      unmasked: false,
      software: false,
    });
  });

  it('asks the context for the extension by its exact name', () => {
    const gl = makeGl({ debug: true, renderer: 'r', vendor: 'v' });
    installGl(gl);
    page.gpuInfo();
    expect(gl.getExtension).toHaveBeenCalledWith('WEBGL_debug_renderer_info');
  });

  it.each([
    ['ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)', 'Google Inc. (Google)'],
    ['llvmpipe (LLVM 15.0.7, 256 bits)', 'Mesa'],
    ['Microsoft Basic Render Driver', 'Microsoft'],
    ['Some Renderer', 'Software Rasterizer Project'],
    ['SOFTWARE GL', 'x'],
  ])('flags software GL: %s / %s', (renderer, vendor) => {
    installGl(makeGl({ debug: true, renderer, vendor }));
    expect(page.gpuInfo()).toMatchObject({ software: true });
  });

  it.each([
    ['ANGLE (NVIDIA, NVIDIA GeForce RTX 4090 Direct3D11 vs_5_0 ps_5_0, D3D11)', 'Google Inc. (NVIDIA)'],
    ['Mali-G78', 'ARM'],
  ])('does not flag hardware GL: %s / %s', (renderer, vendor) => {
    installGl(makeGl({ debug: true, renderer, vendor }));
    expect(page.gpuInfo()).toMatchObject({ software: false });
  });

  it('reports a missing deviceMemory as null', () => {
    installGl(makeGl({ debug: true, renderer: 'r', vendor: 'v' }));
    vi.stubGlobal('navigator', { userAgent: 'UA', hardwareConcurrency: 4 });
    expect(page.gpuInfo()).toMatchObject({ userAgent: 'UA', hardwareConcurrency: 4, deviceMemory: null });
  });
});

describe('the processor counter', () => {
  let fake: FakeApp;
  let clock: number;
  let frames: Array<() => void>;
  const originalStackTraceLimit = Error.stackTraceLimit;

  beforeEach(async () => {
    await loadPage();
    fake = createApp();
    page.bindAppModules(fake.app);
    clock = 1_000;
    frames = [];
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Error.stackTraceLimit = originalStackTraceLimit;
  });

  /** Runs every callback queued so far, as one animation frame. */
  const runFrame = () => {
    clock += 16;
    for (const callback of frames.splice(0)) callback();
  };

  /** Calls the (possibly wrapped) `tool` processor with `stack` as the stack the wrapper sees. */
  function callProcessor(tool: string, size: { width: number; height: number }, stack?: string) {
    const processor = fake.toolProcessors[tool]!.imageProcessor({ size } as never) as unknown as (
      args: unknown
    ) => unknown;
    if (stack === undefined) return processor({ toolName: tool });
    const RealError = globalThis.Error;
    class StubError extends RealError {
      constructor(message?: string) {
        super(message);
        Object.defineProperty(this, 'stack', { value: stack, configurable: true });
      }
    }
    vi.stubGlobal('Error', StubError);
    try {
      return processor({ toolName: tool });
    } finally {
      vi.stubGlobal('Error', RealError);
    }
  }

  it('wraps invert and filter only, and leaves other tools alone', () => {
    const originals = Object.fromEntries(
      Object.entries(fake.toolProcessors).map(([tool, definition]) => [tool, definition.imageProcessor])
    );
    page.installProcessorCounter();
    expect(fake.toolProcessors.invert!.imageProcessor).not.toBe(originals.invert);
    expect(fake.toolProcessors.filter!.imageProcessor).not.toBe(originals.filter);
    expect(fake.toolProcessors.brush!.imageProcessor).toBe(originals.brush);
  });

  it('raises the stack trace limit so a caller frame survives', () => {
    Error.stackTraceLimit = 10;
    page.installProcessorCounter();
    expect(Error.stackTraceLimit).toBe(30);
  });

  it('returns exactly what the original processor returns, and passes the arguments through', () => {
    const result = ['a canvas'];
    const inner = vi.fn(() => result);
    const original = vi.fn(() => inner);
    fake.toolProcessors.invert!.imageProcessor = original;
    page.installProcessorCounter();

    const params = { size: { width: 4, height: 3 } };
    const processor = fake.toolProcessors.invert!.imageProcessor(params as never) as (args: unknown) => unknown;
    const args = { toolName: 'invert' };
    expect(processor(args)).toBe(result);
    expect(original).toHaveBeenCalledWith(params);
    expect(inner).toHaveBeenCalledWith(args);
  });

  it('records the tool, the start time, the duration and the pixel count of each call', () => {
    fake.toolProcessors.filter!.imageProcessor = () => () => {
      clock += 7;
      return [];
    };
    page.installProcessorCounter();
    clock = 2_000;
    callProcessor('filter', { width: 40, height: 25 });
    const [call] = page.takeProcessorCalls();
    expect(call).toMatchObject({ tool: 'filter', startedAt: 2_000, ms: 7, pixels: 1_000 });
  });

  it('records which tool made each call', () => {
    page.installProcessorCounter();
    callProcessor('invert', { width: 1, height: 1 });
    callProcessor('filter', { width: 1, height: 1 });
    callProcessor('brush', { width: 1, height: 1 });
    expect(page.takeProcessorCalls().map((call) => call.tool)).toEqual(['invert', 'filter']);
  });

  it('drains the recorded calls: a second take is empty', () => {
    page.installProcessorCounter();
    callProcessor('invert', { width: 2, height: 2 });
    expect(page.takeProcessorCalls()).toHaveLength(1);
    expect(page.takeProcessorCalls()).toEqual([]);
  });

  it('marks a call painted after the second animation frame, and not before', () => {
    page.installProcessorCounter();
    callProcessor('invert', { width: 2, height: 2 });
    // The call object stays live after it is taken: the paint callback still holds it.
    const [call] = page.takeProcessorCalls();
    expect(call!.paintedAt).toBeUndefined();
    runFrame();
    expect(call!.paintedAt).toBeUndefined();
    runFrame();
    expect(call!.paintedAt).toBe(1_032);
  });

  it('does not wrap twice when installed twice', () => {
    page.installProcessorCounter();
    page.installProcessorCounter();
    callProcessor('invert', { width: 2, height: 2 });
    expect(page.takeProcessorCalls()).toHaveLength(1);
  });

  describe('attributing a call to its caller by stack frame', () => {
    const HEADER = 'Error';
    // A checkout under a directory called `src` puts "/src/" in the wrapper's own path; the
    // benchmark-directory skip is what keeps that frame from being taken for an application frame.
    const WRAPPER = '    at wrapper (/home/dev/src/ph/e2e/bench/filter-cost-page.ts:1:1)';
    const frame = (path: string) => `    at fn (http://localhost:5199${path}:10:5)`;

    it.each([
      ['useLayer', '/src/contexts/useLayer.tsx', 'preview-or-commit (useLayer)'],
      ['materialization', '/src/contexts/materialization.ts', 'durable materialization'],
      ['a file under materialization', '/src/contexts/materialization/replay.ts', 'durable materialization'],
      ['useHistory', '/src/contexts/useHistory.tsx', 'legacy replay (useHistory)'],
      ['history-replay', '/src/contexts/history-replay.ts', 'legacy replay (useHistory)'],
      ['another application file', '/src/util/anything.ts', 'other'],
    ])('names %s as %s', (_name, path, expected) => {
      page.installProcessorCounter();
      callProcessor('invert', { width: 1, height: 1 }, [HEADER, WRAPPER, frame(path)].join('\n'));
      expect(page.takeProcessorCalls()[0]!.caller).toBe(expected);
    });

    it('takes the first application frame below the wrapper, not a later one', () => {
      page.installProcessorCounter();
      const stack = [
        HEADER,
        WRAPPER,
        frame('/src/contexts/useLayer.tsx'),
        frame('/src/contexts/materialization.ts'),
        frame('/src/contexts/useHistory.tsx'),
      ].join('\n');
      callProcessor('invert', { width: 1, height: 1 }, stack);
      expect(page.takeProcessorCalls()[0]!.caller).toBe('preview-or-commit (useLayer)');
    });

    it('stops at a generic application frame instead of looking further down', () => {
      page.installProcessorCounter();
      const stack = [HEADER, WRAPPER, frame('/src/util/helper.ts'), frame('/src/contexts/useLayer.tsx')].join('\n');
      callProcessor('invert', { width: 1, height: 1 }, stack);
      expect(page.takeProcessorCalls()[0]!.caller).toBe('other');
    });

    it('skips every frame from the benchmark directory', () => {
      page.installProcessorCounter();
      const stack = [
        HEADER,
        WRAPPER,
        frame('/home/dev/src/ph/e2e/bench/other-helper.ts'),
        frame('/src/contexts/useHistory.tsx'),
      ].join('\n');
      callProcessor('invert', { width: 1, height: 1 }, stack);
      expect(page.takeProcessorCalls()[0]!.caller).toBe('legacy replay (useHistory)');
    });

    it('never reads the first line of the stack, which is the error message', () => {
      page.installProcessorCounter();
      const stack = ['Error: /src/contexts/materialization.ts', WRAPPER, frame('/src/contexts/useLayer.tsx')].join(
        '\n'
      );
      callProcessor('invert', { width: 1, height: 1 }, stack);
      expect(page.takeProcessorCalls()[0]!.caller).toBe('preview-or-commit (useLayer)');
    });

    it('says "other" when no frame is an application frame', () => {
      page.installProcessorCounter();
      callProcessor(
        'invert',
        { width: 1, height: 1 },
        [HEADER, WRAPPER, frame('/node_modules/react/index.js')].join('\n')
      );
      expect(page.takeProcessorCalls()[0]!.caller).toBe('other');
    });

    it('says "other" when the engine gives no stack at all', () => {
      page.installProcessorCounter();
      const RealError = globalThis.Error;
      class NoStackError extends RealError {
        constructor(message?: string) {
          super(message);
          Object.defineProperty(this, 'stack', { value: undefined, configurable: true });
        }
      }
      vi.stubGlobal('Error', NoStackError);
      try {
        const processor = fake.toolProcessors.invert!.imageProcessor({ size: { width: 1, height: 1 } } as never);
        (processor as (args: unknown) => unknown)({ toolName: 'invert' });
      } finally {
        vi.stubGlobal('Error', RealError);
      }
      expect(page.takeProcessorCalls()[0]!.caller).toBe('other');
    });
  });
});

describe('waiting for paints, history rows and undo/redo', () => {
  let fake: FakeApp;
  let clock: number;
  let frames: Array<() => void>;
  let rows: Array<{ querySelector: (selector: string) => object | null }>;
  const querySelectorAll = vi.fn();
  const listeners: Array<[string, () => void, boolean]> = [];
  const FRAME_MS = 16;

  const tick = () =>
    new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

  /** One animation frame: let pending promise work finish, run the queued callbacks, let their work finish. */
  async function frame(ms = FRAME_MS) {
    await tick();
    clock += ms;
    for (const callback of frames.splice(0)) callback();
    await tick();
  }

  async function frameCount(count: number, ms = FRAME_MS) {
    for (let i = 0; i < count; i++) await frame(ms);
  }

  /** Settles a promise by running frames; returns `{ value }` or `{ error }`. */
  function watch<T>(promise: Promise<T>) {
    const outcome: { done: boolean; value?: T; error?: unknown } = { done: false };
    promise.then(
      (value) => Object.assign(outcome, { done: true, value }),
      (error: unknown) => Object.assign(outcome, { done: true, error })
    );
    return outcome;
  }

  /** A History row; `current` marks it with the "Current state" element. */
  const historyRow = (current: boolean) => ({
    querySelector: (selector: string) => (current && selector === '[title="Current state"]' ? {} : null),
  });

  beforeEach(async () => {
    await loadPage();
    fake = createApp();
    page.bindAppModules(fake.app);
    clock = 1_000;
    frames = [];
    rows = [];
    listeners.length = 0;
    querySelectorAll.mockReset();
    querySelectorAll.mockImplementation(() => rows);
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback));
    vi.stubGlobal('document', { querySelectorAll });
    vi.stubGlobal('window', {
      addEventListener: (type: string, listener: () => void, capture: boolean) =>
        listeners.push([type, listener, capture]),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /** Simulates a pointerdown or keydown at the current clock reading. */
  const input = () => listeners[0]![1]();

  /** Makes one processor call at the current clock reading. */
  const processorCall = (tool: 'invert' | 'filter' = 'invert') => {
    (fake.toolProcessors[tool]!.imageProcessor({ size: { width: 2, height: 2 } } as never) as (a: unknown) => unknown)(
      {}
    );
  };

  describe('installInputClock', () => {
    it('listens for pointerdown and keydown in the capture phase on the window', () => {
      page.installInputClock();
      expect(listeners.map(([type, , capture]) => [type, capture])).toEqual([
        ['pointerdown', true],
        ['keydown', true],
      ]);
      expect(listeners[0]![1]).toBe(listeners[1]![1]);
    });
  });

  describe('afterNextPaint', () => {
    it('resolves with the clock reading after two animation frames, not one', async () => {
      const outcome = watch(page.afterNextPaint());
      await frame();
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome).toMatchObject({ done: true, value: 1_032 });
    });
  });

  describe('waitForProcessorPaint', () => {
    beforeEach(() => {
      page.installProcessorCounter();
      page.installInputClock();
    });

    it('returns input-to-paint and the calls once a painted call has stayed settled for three frames', async () => {
      input();
      clock = 1_100;
      processorCall();
      const outcome = watch(page.waitForProcessorPaint());
      await frameCount(3);
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(true);
      // The call (clock 1100) is painted two frames later (1132); the input was at 1000.
      const { inputToPaintMs, calls } = outcome.value!;
      expect(inputToPaintMs).toBe(132);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ tool: 'invert', startedAt: 1_100, paintedAt: 1_132, pixels: 4 });
    });

    it('empties the call list it returns, so the next interaction starts clean', async () => {
      input();
      processorCall();
      const outcome = watch(page.waitForProcessorPaint());
      await frameCount(8);
      expect(outcome.done).toBe(true);
      expect(page.takeProcessorCalls()).toEqual([]);
    });

    it('keeps a second call in the same interaction, which resets the quiet count', async () => {
      input();
      clock = 1_100;
      processorCall('invert');
      const outcome = watch(page.waitForProcessorPaint());
      // Frame 2 paints the first call, so the quiet count is 1 after frame 2 and 2 after frame 3.
      await frameCount(3);
      expect(outcome.done).toBe(false);
      processorCall('filter');
      // Frame 4 sees the unpainted second call (quiet back to 0); frame 5 paints it (quiet 1).
      await frameCount(2);
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(true);
      expect(outcome.value!.calls.map((call) => call.tool)).toEqual(['invert', 'filter']);
      // The second call began at 1148 and was painted two frames later, at 1180; the input was at 1000.
      expect(outcome.value!.calls.map((call) => call.paintedAt)).toEqual([1_132, 1_180]);
      expect(outcome.value!.inputToPaintMs).toBe(180);
    });

    it('ignores calls that began before the latest input', async () => {
      clock = 900;
      processorCall();
      clock = 1_000;
      input();
      const outcome = watch(page.waitForProcessorPaint());
      await frameCount(6);
      expect(outcome.done).toBe(false);
      // A deadline of 300 s: one 150 s frame twice over passes it.
      await frameCount(3, 150_000);
      expect(outcome.done).toBe(true);
      expect(outcome.error).toEqual(new Error('no processor call was painted'));
    });

    it('counts a call that began in the same millisecond as the input', async () => {
      clock = 1_000;
      input();
      processorCall();
      const outcome = watch(page.waitForProcessorPaint());
      await frameCount(4);
      expect(outcome.done).toBe(true);
      expect(outcome.value!.calls).toHaveLength(1);
      expect(outcome.value!.inputToPaintMs).toBe(32);
    });

    it('gives up after 300 seconds, not before, with its own message', async () => {
      const outcome = watch(page.waitForProcessorPaint());
      // 251 s since the call began: still waiting.
      await frame(250_000);
      expect(outcome.done).toBe(false);
      // 311 s: past the 300 s deadline.
      await frame(60_000);
      expect(outcome.error).toEqual(new Error('no processor call was painted'));
    });
  });

  describe('waitForHistoryRows', () => {
    const SELECTOR = '[title="Click to go back to this state"]';

    it('waits for the row count, then for the next paint, and measures from the last input', async () => {
      page.installInputClock();
      input();
      rows = [historyRow(true)];
      const outcome = watch(page.waitForHistoryRows(3));
      await frameCount(2);
      expect(outcome.done).toBe(false);
      rows = [historyRow(false), historyRow(false), historyRow(true)];
      await frame();
      // The rows appeared during this frame; two more frames paint them.
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(true);
      // The rows appear in frame 3 (clock 1048), and the paint two frames later is at 1080; input was at 1000.
      expect(outcome.value).toEqual({ inputToPaintMs: 80 });
      expect(querySelectorAll).toHaveBeenCalledWith(SELECTOR);
    });

    it('returns after the paint when the rows are already there', async () => {
      rows = [historyRow(true), historyRow(false)];
      const outcome = watch(page.waitForHistoryRows(2));
      await frameCount(2);
      expect(outcome.done).toBe(true);
    });

    it('names the row count it was waiting for when it times out', async () => {
      rows = [historyRow(true)];
      const outcome = watch(page.waitForHistoryRows(4));
      await frame(250_000);
      expect(outcome.done).toBe(false);
      await frame(60_000);
      expect(outcome.error).toEqual(new Error('History never reached 4 rows'));
    });
  });

  describe('waitForHistoryNavigation', () => {
    it('is finished by the recorded undo/redo timing and reports it with the row move', async () => {
      page.installProcessorCounter();
      page.installInputClock();
      input();
      rows = [historyRow(false), historyRow(true)];
      const outcome = watch(page.waitForHistoryNavigation());
      await frame();
      // The current row moves from index 1 to index 0 during frame 2.
      rows = [historyRow(true), historyRow(false)];
      await frame();
      fake.timings.push(42.5);
      await frameCount(4);
      expect(outcome.done).toBe(true);
      expect(outcome.value).toMatchObject({
        undoRedoMs: 42.5,
        timingsRecorded: 1,
        rowMovedMs: 1_032 - 1_000,
        inputToLastProcessorEndMs: null,
      });
      expect(outcome.value!.inputToPaintMs).toBe(outcome.value!.rowMovedMs);
    });

    it('uses the latest of several recorded timings, not the largest', async () => {
      page.installInputClock();
      input();
      fake.timings.push(5);
      rows = [historyRow(true), historyRow(false)];
      const outcome = watch(page.waitForHistoryNavigation());
      await frame();
      rows = [historyRow(false), historyRow(true)];
      await frame();
      // The last one pushed is neither the largest nor the smallest, so neither a max nor a min
      // nor the first new entry can pass for "the latest".
      fake.timings.push(12.5, 3, 11);
      await frameCount(5);
      expect(outcome.value).toMatchObject({ undoRedoMs: 11, timingsRecorded: 4 });
    });

    it('gives up on a recorded timing after more than half a second with no processor call', async () => {
      page.installInputClock();
      input();
      rows = [historyRow(true), historyRow(false)];
      const outcome = watch(page.waitForHistoryNavigation());
      await frame();
      rows = [historyRow(false), historyRow(true)];
      // Frame 2 moves the row (clock 1032). The quiet window is then 16 ms per frame: 31 frames
      // is 496 ms, which is not more than 500; the 32nd is 512 ms.
      await frame();
      await frameCount(31);
      expect(outcome.done).toBe(false);
      await frame();
      // Two more frames paint it.
      await frameCount(1);
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(true);
      expect(outcome.value).toEqual({
        undoRedoMs: null,
        timingsRecorded: 0,
        rowMovedMs: 32,
        inputToLastProcessorEndMs: null,
        inputToPaintMs: 32,
      });
    });

    it('restarts the quiet window at each processor call and reports where the last one ended and was painted', async () => {
      fake.toolProcessors.invert!.imageProcessor = () => () => {
        clock += 5;
        return [];
      };
      page.installProcessorCounter();
      page.installInputClock();
      input();
      rows = [historyRow(true), historyRow(false)];
      const outcome = watch(page.waitForHistoryNavigation());
      await frame();
      rows = [historyRow(false), historyRow(true)];
      await frame();
      // The row moved at 1032. After 20 more frames the clock is 1352, and a processor call
      // begins there and ends 5 ms later.
      await frameCount(20);
      processorCall('invert');
      // The quiet window restarts on the next frame (1368) and lapses 32 frames later; the final
      // two frames paint the result: 35 frames after the call in all.
      await frameCount(34);
      expect(outcome.done).toBe(false);
      await frame();
      expect(outcome.done).toBe(true);
      expect(outcome.value).toEqual({
        undoRedoMs: null,
        timingsRecorded: 0,
        rowMovedMs: 32,
        inputToLastProcessorEndMs: 357,
        // The call returns at 1357, and two frames of 16 ms later it is painted: 1389.
        inputToPaintMs: 389,
      });
    });

    it('fails when the current row never moves', async () => {
      rows = [historyRow(true), historyRow(false)];
      const outcome = watch(page.waitForHistoryNavigation());
      // The deadline is 120 s after the call: 61 s and 121 s are inside it, 181 s is past it.
      await frameCount(2, 60_000);
      expect(outcome.done).toBe(false);
      await frame(60_000);
      expect(outcome.error).toEqual(new Error('the current History row never moved'));
    });
  });
});

// ---------------------------------------------------------------------------------------------
// roundTrips and makePhotoJpeg, against a fake that stores the pixels it is given.

describe('roundTrips', () => {
  type Store = { data: Uint8ClampedArray | null };
  const contextRequests: unknown[][] = [];
  let transform: (data: Uint8ClampedArray) => Uint8ClampedArray;
  const puts: Uint8ClampedArray[] = [];
  let fake: FakeApp;

  const identity = (data: Uint8ClampedArray) => data;

  beforeEach(async () => {
    await loadPage();
    fake = createApp();
    page.bindAppModules(fake.app);
    contextRequests.length = 0;
    puts.length = 0;
    transform = identity;

    class FakeCanvas implements Store {
      data: Uint8ClampedArray | null = null;
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
      getContext(...args: unknown[]) {
        contextRequests.push(args);
        return {
          putImageData: (imageData: { data: Uint8ClampedArray }) => {
            puts.push(imageData.data);
            this.data = new Uint8ClampedArray(imageData.data);
          },
          getImageData: () => ({ data: transform(new Uint8ClampedArray(this.data!)) }),
          drawImage: (bitmap: { data: Uint8ClampedArray }) => {
            this.data = new Uint8ClampedArray(bitmap.data);
          },
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    vi.stubGlobal(
      'ImageData',
      class {
        data: Uint8ClampedArray;
        width: number;
        height: number;
        constructor(data: Uint8ClampedArray, width: number, height: number) {
          this.data = data;
          this.width = width;
          this.height = height;
        }
      }
    );
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (source: { data: Uint8ClampedArray }) => ({
        data: new Uint8ClampedArray(source.data!),
        close: vi.fn(),
      }))
    );
    // The app's Invert processor in the fake: RGB inverted, alpha kept, returned as a canvas.
    fake.invert.mockImplementation(({ bitmap }: { bitmap: { data: Uint8ClampedArray } }) => () => {
      const canvas = new FakeCanvas(256, 256);
      canvas.data = new Uint8ClampedArray(bitmap.data);
      invertRgb(canvas.data);
      return [canvas];
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('feeds every (value, alpha) pair once: 256 alphas of 256 values each', async () => {
    await page.roundTrips();
    const source = puts[0]!;
    expect(source.length).toBe(256 * 256 * 4);
    const pixel = (alpha: number, value: number) =>
      Array.from(source.subarray((alpha * 256 + value) * 4, (alpha * 256 + value) * 4 + 4));
    expect(pixel(0, 0)).toEqual([0, 255, 0, 0]);
    expect(pixel(3, 10)).toEqual([10, 245, 70, 3]);
    expect(pixel(200, 255)).toEqual([255, 0, 249, 200]);
    expect(pixel(255, 255)).toEqual([255, 0, 249, 255]);
  });

  it('runs four paths in order and finds nothing changed when every path is lossless', async () => {
    const reports = await page.roundTrips();
    expect(reports.map((report) => report.path)).toEqual([
      'OffscreenCanvas 2D putImageData -> getImageData (default)',
      'OffscreenCanvas 2D putImageData -> getImageData (willReadFrequently)',
      'layer canvas -> createImageBitmap -> drawImage -> getImageData (app staging)',
      'Invert processor applied twice (should be the identity)',
    ]);
    for (const report of reports) {
      expect(report).toEqual({
        path: report.path,
        pixels: 65_536,
        changedSemiTransparent: 0,
        changedOpaque: 0,
        changedTransparentRgb: 0,
        maxRgbDelta: 0,
        worstAlpha: 0,
        alphaChanged: 0,
        stableAfterFirst: true,
      });
    }
  });

  it('asks for the default 2D context once and for willReadFrequently once on the putImageData paths', async () => {
    await page.roundTrips();
    // putGet is called twice per path (the round trip and its repeat).
    const requests = contextRequests.filter((args) => args[0] === '2d');
    const settings = requests.map((args) => args[1]);
    expect(settings.filter((entry) => entry === undefined).length).toBeGreaterThanOrEqual(2);
    expect(settings.filter((entry) => JSON.stringify(entry) === '{"willReadFrequently":true}')).toHaveLength(2);
  });

  it('sorts changes into transparent, semi-transparent and opaque, and finds the worst alpha and delta', async () => {
    // A lossy store: transparent pixels lose their colour (premultiplied storage), the red of every
    // value-128 pixel with 0 < alpha < 255 drops by 4, one opaque pixel changes by 2, and one
    // pixel's alpha goes from 7 to 8.
    transform = (data) => {
      for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3]!;
        if (alpha === 0) {
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
        } else if (alpha < 255 && data[i] === 128) {
          data[i] = 124;
        } else if (alpha === 255 && data[i] === 9) {
          data[i] = 11;
        } else if (alpha === 7 && data[i] === 5) {
          data[i + 3] = 8;
        }
      }
      return data;
    };
    const [first] = await page.roundTrips();
    expect(first).toEqual({
      path: 'OffscreenCanvas 2D putImageData -> getImageData (default)',
      pixels: 65_536,
      // The alpha=0 row: all 256 pixels have a non-zero colour, and all lose it.
      changedTransparentRgb: 256,
      // alpha 1..254, value 128: 254 pixels (alpha 7 / value 5 is a different pixel).
      changedSemiTransparent: 254,
      changedOpaque: 1,
      // Red 128 -> 124 is 4 at alpha up to 254; the opaque change is only 2. Alpha-0 loss is ignored.
      maxRgbDelta: 4,
      worstAlpha: 255,
      alphaChanged: 1,
      // The second pass finds nothing left to change in the first pass's output.
      stableAfterFirst: true,
    });
  });

  it('reports a path whose colour keeps drifting on every repeat as not stable', async () => {
    // Each read lowers the green of the first pixel by one: 255 -> 254 the first time, 253 on the repeat.
    transform = (data) => {
      data[1] = data[1]! - 1;
      return data;
    };
    const [first] = await page.roundTrips();
    expect(first!.stableAfterFirst).toBe(false);
  });

  it('reports a path whose alpha alone keeps drifting as not stable', async () => {
    // Pixel 5 (alpha 0, value 5) gains one alpha on every read; no colour channel changes.
    transform = (data) => {
      data[5 * 4 + 3] = data[5 * 4 + 3]! + 1;
      return data;
    };
    const [first] = await page.roundTrips();
    expect(first!.stableAfterFirst).toBe(false);
    expect(first!.alphaChanged).toBe(1);
    expect(first!.changedSemiTransparent + first!.changedOpaque + first!.changedTransparentRgb).toBe(0);
  });

  it.each([
    ['red', 0],
    ['green', 1],
    ['blue', 2],
  ])('sees a change in %s alone as a semi-transparent change of that size at that alpha', async (_name, channel) => {
    // Pixel (alpha 100, value 50): 9 off in one channel, once, so the repeat is stable.
    const index = (100 * 256 + 50) * 4 + channel;
    transform = (data) => {
      if (data[index]! > 100) data[index] = data[index]! - 9;
      else data[index] = data[index]! + 9;
      return data;
    };
    const [first] = await page.roundTrips();
    expect(first).toMatchObject({
      changedSemiTransparent: 1,
      changedOpaque: 0,
      changedTransparentRgb: 0,
      maxRgbDelta: 9,
      worstAlpha: 100,
      alphaChanged: 0,
    });
  });

  it('says a path that is stable after its first change is stable', async () => {
    transform = (data) => {
      data[8] = 77;
      return data;
    };
    const [first] = await page.roundTrips();
    expect(first!.stableAfterFirst).toBe(true);
    expect(first!.changedTransparentRgb).toBe(1);
  });

  it('fails on the processor path when the app modules were never bound', async () => {
    // A fresh module has no app bound; the canvas stubs from beforeEach are still installed.
    await loadPage();
    await expect(page.roundTrips()).rejects.toThrow('bindAppModules first');
  });

  it('runs the app’s invert processor four times: twice for the source and twice for its result', async () => {
    await page.roundTrips();
    expect(fake.invert).toHaveBeenCalledTimes(4);
    for (const [params] of fake.invert.mock.calls) {
      expect((params as { size: unknown }).size).toEqual({ width: 256, height: 256 });
    }
  });

  it('reports a processor that is not an identity when applied twice', async () => {
    fake.invert.mockImplementation(({ bitmap }: { bitmap: { data: Uint8ClampedArray } }) => () => {
      const canvas = { data: new Uint8ClampedArray(bitmap.data) };
      // Not an inversion at all: darkens every opaque pixel's red by one.
      for (let i = 0; i < canvas.data.length; i += 4) if (canvas.data[i + 3] === 255) canvas.data[i] -= 1;
      return [canvas];
    });
    const reports = await page.roundTrips();
    const processor = reports[3]!;
    // alpha-255 row: values 1..255 lose 1 in red twice (values 0 stay at 0): 255 pixels differ.
    expect(processor.changedOpaque).toBe(255);
    expect(processor.maxRgbDelta).toBe(2);
    expect(processor.worstAlpha).toBe(255);
    expect(processor.stableAfterFirst).toBe(false);
  });
});

describe('makePhotoJpeg', () => {
  const contexts: Array<{ calls: Array<[string, ...unknown[]]> }> = [];
  const blobRequests: unknown[] = [];
  let canvasSize: [number, number] | null;
  let jpegBytes: Uint8Array<ArrayBuffer>;

  beforeEach(async () => {
    await loadPage();
    contexts.length = 0;
    blobRequests.length = 0;
    canvasSize = null;
    jpegBytes = new Uint8Array(0);
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          canvasSize = [width, height];
        }
        getContext(kind: string) {
          expect(kind).toBe('2d');
          const calls: Array<[string, ...unknown[]]> = [];
          contexts.push({ calls });
          return new Proxy(
            {},
            {
              get: (_target, property: string) => {
                if (property === 'createLinearGradient') {
                  return (...args: unknown[]) => {
                    calls.push(['createLinearGradient', ...args]);
                    return { addColorStop: (...stop: unknown[]) => calls.push(['addColorStop', ...stop]) };
                  };
                }
                return (...args: unknown[]) => void calls.push([property, ...args]);
              },
              set: (_target, property: string, value: unknown) => {
                calls.push([`set ${property}`, value]);
                return true;
              },
            }
          );
        }
        async convertToBlob(options: unknown) {
          blobRequests.push(options);
          return new Blob([jpegBytes]);
        }
      }
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns the JPEG bytes as base64, including across the 32 KiB chunk boundary', async () => {
    jpegBytes = Uint8Array.from({ length: 0x8000 * 2 + 17 }, (_, i) => (i * 7 + (i >> 8)) & 255);
    const encoded = await page.makePhotoJpeg(200, 100);
    expect(encoded).toBe(Buffer.from(jpegBytes).toString('base64'));
  });

  it('returns an empty string for an empty blob', async () => {
    expect(await page.makePhotoJpeg(10, 10)).toBe('');
  });

  it('encodes at quality 0.9 as image/jpeg on a canvas of the requested size', async () => {
    jpegBytes = new Uint8Array([1, 2, 3]);
    expect(await page.makePhotoJpeg(320, 240)).toBe('AQID');
    expect(canvasSize).toEqual([320, 240]);
    expect(blobRequests).toEqual([{ type: 'image/jpeg', quality: 0.9 }]);
  });

  it('paints a three-stop horizontal gradient over the whole canvas, then 400 translucent circles', async () => {
    await page.makePhotoJpeg(200, 100);
    const { calls } = contexts[0]!;
    const named = (name: string) => calls.filter(([call]) => call === name);
    expect(named('createLinearGradient')).toEqual([['createLinearGradient', 0, 0, 200, 0]]);
    expect(named('addColorStop')).toEqual([
      ['addColorStop', 0, '#1d3557'],
      ['addColorStop', 0.5, '#a8dadc'],
      ['addColorStop', 1, '#e63946'],
    ]);
    expect(named('fillRect')).toEqual([['fillRect', 0, 0, 200, 100]]);
    expect(named('beginPath')).toHaveLength(400);
    expect(named('arc')).toHaveLength(400);
    expect(named('fill')).toHaveLength(400);

    // Circle 0 is at the origin with the minimum radius; circle 1 is at (0.729 w, 0.709 h) with
    // radius 20 + (7919 % 97) / 97 * w * 0.05 = 20 + 62 / 97 * 10.
    const arcs = named('arc');
    expect(arcs[0]).toEqual(['arc', 0, 0, 20, 0, Math.PI * 2]);
    const [, x, y, radius, start, end] = arcs[1]!;
    expect(x).toBeCloseTo(145.8, 6);
    expect(y).toBeCloseTo(70.9, 6);
    expect(radius).toBeCloseTo(20 + (62 / 97) * 10, 6);
    expect([start, end]).toEqual([0, Math.PI * 2]);
    const fills = calls.filter(([call]) => call === 'set fillStyle').map(([, value]) => value);
    expect(fills[0]).toBeInstanceOf(Object);
    expect(fills[1]).toBe('hsla(0, 60%, 30%, 0.35)');
    expect(fills[2]).toBe('hsla(37, 60%, 31%, 0.35)');
    expect(fills.at(-1)).toBe(`hsla(${(399 * 37) % 360}, 60%, ${30 + (399 % 50)}%, 0.35)`);
  });
});
