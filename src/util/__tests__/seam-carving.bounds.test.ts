import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSliced } from '../../filters/sliced-runner.ts';
import {
  SEAM_CARVE_BLOCKING_MAX_WORK,
  SEAM_CARVE_LIMITS,
  SEAM_CARVE_MAX_PIXELS,
  SeamCarveError,
  admitSeamCarve,
  applySeamRecord,
  carveSeams,
  createSeamCarveJob,
  createSeamEnlargeJob,
  enlargeSeams,
  estimateSeamCarveMemory,
  estimateSeamCarveWork,
  findSeam,
  insertSeams,
  resizeFromOrder,
  type SeamCarveOptions,
  type SeamImage,
  type SeamRecord,
} from '../seam-carving.ts';

/** Bounds on Content-Aware Scale (PEWORK-1381): refusal before allocation, sliced runs, and unchanged output. */

const SMALL: readonly [number, number] = [37, 29];
const LARGE: readonly [number, number] = [300, 260];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function scene([width, height]: readonly [number, number], masks: boolean) {
  const r = mulberry32(1381);
  const data = new Uint8ClampedArray(width * height * 4).map(() => Math.floor(r() * 256));
  const image: SeamImage = { data, width, height };
  const opts: SeamCarveOptions = { recordOrder: true };
  if (masks) {
    opts.protect = new Uint8Array(width * height).map(() => (r() < 0.2 ? Math.floor(r() * 256) : 0));
    opts.remove = new Uint8Array(width * height).map(() => (r() < 0.1 ? 255 : 0));
    opts.protectWeight = (red, _g, _b, _a, x, y) => ((x * 7 + y * 3) % 11 === 0 ? red / 255 : 0);
  }
  return { image, opts };
}

const digest = (...buffers: ArrayBufferView[]) => {
  const h = createHash('sha256');
  for (const b of buffers) h.update(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
  return h.digest('hex').slice(0, 16);
};

const refusal = (fn: () => unknown): SeamCarveError => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(SeamCarveError);
    return e as SeamCarveError;
  }
  throw new Error('expected a refusal');
};

/** An image that throws if its pixels are read: proof that a refusal came first. `length` stays readable. */
const unreadable = (width: number, height: number): SeamImage => ({
  width,
  height,
  data: new Proxy({} as Uint8ClampedArray, {
    get(_t, key) {
      if (key === 'length') return width * height * 4;
      throw new Error(`pixels were read (${String(key)})`);
    },
  }),
});

afterEach(() => vi.unstubAllGlobals());

describe('output is unchanged for admitted inputs', () => {
  // Digests taken from the implementation before PEWORK-1381 (commit 21c25cd42): pixels, record, order map,
  // replay, threshold resize and enlargement of 9 seams.
  it.each([
    ['37x29 vertical forward', '611919fcf3272524'],
    ['37x29 vertical forward masks', '60098d65cd32ff5c'],
    ['37x29 vertical backward', 'd9c6dd028d219ace'],
    ['37x29 vertical backward masks', '50c93137d1be8b41'],
    ['37x29 horizontal forward', 'aafa56cb129798d1'],
    ['37x29 horizontal forward masks', 'f823069074c4e33b'],
    ['37x29 horizontal backward', '14feede446d4b7ea'],
    ['37x29 horizontal backward masks', '89a59176623ff75a'],
    ['300x260 vertical forward', '72fa6a29f0cd05e0'],
    ['300x260 vertical forward masks', 'a46609260efb86bb'],
    ['300x260 vertical backward', '876b34c490b7715a'],
    ['300x260 vertical backward masks', '2ff943bd815e889c'],
    ['300x260 horizontal forward', '3aea2689e6223e1b'],
    ['300x260 horizontal forward masks', '146621a72f38c3c8'],
    ['300x260 horizontal backward', '5e00072be927e92e'],
    ['300x260 horizontal backward masks', '6a54edd46a08437d'],
  ] as const)('%s', async (name, expected) => {
    const [size, axis, energy, masks] = name.split(' ');
    const { image, opts } = scene(size === '37x29' ? SMALL : LARGE, masks === 'masks');
    Object.assign(opts, { axis, energy });
    const all = (c: ReturnType<typeof carveSeams>, enlarged: ReturnType<typeof enlargeSeams>) =>
      digest(
        c.image.data,
        c.record.seams,
        c.order!,
        applySeamRecord(image, c.record).data,
        resizeFromOrder(image, c.order!, c.record.axis, 4).data,
        enlarged.data
      );
    expect(all(carveSeams(image, 9, opts), enlargeSeams(image, 9, opts))).toBe(expected);

    // The sliced jobs yield as often as they can, and still give the same bytes.
    let clock = 0;
    const run = { sliceBudgetMs: 1, now: () => (clock += 5) };
    const carved = await runSliced(createSeamCarveJob(image, 9, opts), run);
    const enlarged = await runSliced(createSeamEnlargeJob(image, 9, opts), run);
    if (carved.status !== 'done' || enlarged.status !== 'done') throw new Error('expected both runs to finish');
    expect(carved.slices).toBeGreaterThan(9);
    expect(all(carved.value, enlarged.value)).toBe(expected);
  });

  it('calls the protect hook once per source pixel in row-major order on both axes', () => {
    for (const axis of ['vertical', 'horizontal'] as const) {
      const seen: number[] = [];
      const { image } = scene(SMALL, false);
      carveSeams(image, 1, { axis, protectWeight: (_r, _g, _b, _a, x, y) => (seen.push(y * SMALL[0] + x), 0) });
      expect(seen).toEqual(Array.from({ length: SMALL[0] * SMALL[1] }, (_, i) => i));
    }
  });

  it('carves zero seams to a copy, and matches carveSeams without an order map', async () => {
    const { image } = scene(SMALL, false);
    const run = await runSliced(createSeamCarveJob(image, 0));
    if (run.status !== 'done') throw new Error('expected the run to finish');
    expect(run.value.order).toBeNull();
    expect(run.value.record.count).toBe(0);
    expect(digest(run.value.image.data)).toBe(digest(image.data));
  });
});

describe('admission', () => {
  const base = { width: 100, height: 50, count: 10 };

  it('counts work as the pixels every seam search visits, on both axes', () => {
    expect(estimateSeamCarveWork(5, 3, 2)).toBe(5 * 3 + 4 * 3);
    expect(estimateSeamCarveWork(5, 3, 2, 'horizontal')).toBe(3 * 5 + 2 * 5);
    expect(estimateSeamCarveWork(5, 3, 0)).toBe(0);
  });

  it('admits a request exactly at each limit and refuses one past it, with a reason that says what to change', () => {
    const memory = estimateSeamCarveMemory(100, 50, { count: 10 }).total;
    const work = estimateSeamCarveWork(100, 50, 10);
    const cases = [
      ['maxSeams', 10, 'too-many-seams', /Remove fewer columns/, {}],
      ['maxWorkingBytes', memory, 'too-much-memory', /Remove fewer columns, or reduce the image size first/, {}],
      ['maxWork', work, 'too-much-work', /Remove at most 9 columns at a time, or reduce the image size first/, {}],
      ['maxOutputPixels', 110 * 50, 'output-too-large', /Add fewer columns/, { enlarge: true }],
    ] as const;
    for (const [limit, value, code, advice, extra] of cases) {
      expect(() => admitSeamCarve({ ...base, ...extra, limits: { [limit]: value } })).not.toThrow();
      const error = refusal(() => admitSeamCarve({ ...base, ...extra, limits: { [limit]: value - 1 } }));
      expect(error.code).toBe(code);
      expect(error.message).toMatch(advice);
    }
    expect(refusal(() => admitSeamCarve({ ...base, maxPixels: 4999 })).message).toMatch(/Reduce the image size first/);
  });

  it('advises only a seam count that is itself admitted, and only a smaller image when none is', () => {
    const limits = { maxWork: 12_345 };
    const most = Number(
      /at most (\d+) rows/.exec(
        refusal(() => admitSeamCarve({ ...base, axis: 'horizontal', count: 40, limits })).message
      )?.[1]
    );
    expect(() => admitSeamCarve({ ...base, axis: 'horizontal', count: most, limits })).not.toThrow();
    expect(() => admitSeamCarve({ ...base, axis: 'horizontal', count: most + 1, limits })).toThrow(SeamCarveError);
    expect(refusal(() => admitSeamCarve({ ...base, limits: { maxWork: 10 } })).message).not.toMatch(/at most/);
  });

  it('advises only a smaller image when one seam alone needs too much memory', () => {
    const error = refusal(() => admitSeamCarve({ ...base, limits: { maxWorkingBytes: 1000 } }));
    expect(error.message).toMatch(/MB\. Reduce the image size first\.$/);
  });

  it('rejects a limit that is not a finite positive number instead of dropping the guard', () => {
    for (const bad of [NaN, 0, -1, Infinity]) {
      for (const key of ['maxOutputPixels', 'maxSeams', 'maxWorkingBytes', 'maxWork'] as const) {
        expect(refusal(() => admitSeamCarve({ ...base, limits: { [key]: bad } })).code).toBe('invalid-input');
      }
    }
  });

  it('treats an undefined limit as the default', () => {
    const limits = { maxWork: undefined };
    expect(refusal(() => admitSeamCarve({ width: 5000, height: 5000, count: 4000, limits })).code).toBe(
      'too-much-work'
    );
  });

  it('refuses in every entry point before a pixel is read or a buffer is allocated', () => {
    const image = unreadable(4000, 3000);
    const noAllocation = (name: string) =>
      class {
        constructor() {
          throw new Error(`${name} was allocated`);
        }
      };
    for (const name of ['Uint8ClampedArray', 'Uint8Array', 'Uint32Array', 'Int32Array', 'Float64Array'])
      vi.stubGlobal(name, noAllocation(name));
    const limits = { maxWork: 1000 };
    expect(refusal(() => carveSeams(image, 400, { limits })).code).toBe('too-much-work');
    expect(refusal(() => enlargeSeams(image, 400, { limits })).code).toBe('too-much-work');
    expect(refusal(() => findSeam(image, { limits })).code).toBe('too-much-work');
    expect(refusal(() => createSeamCarveJob(image, 400, { limits })).code).toBe('too-much-work');
    expect(refusal(() => createSeamEnlargeJob(image, 400, { limits })).code).toBe('too-much-work');
  });

  it('keeps the 12 MP, 400-seam transform for a sliced run and refuses it in one blocking call', () => {
    const image = unreadable(4000, 3000);
    expect(() => createSeamCarveJob(image, 400, { recordOrder: true })).not.toThrow();
    expect(() => createSeamEnlargeJob(image, 400)).not.toThrow();
    const error = refusal(() => carveSeams(image, 400));
    expect(error.code).toBe('too-much-work');
    expect(error.message).toMatch(/400 columns from a 4,000 x 3,000 image/);
  });

  it('admits any source up to the pixel cap with every map and mask, and still bounds a raised pixel cap', () => {
    const maps = { recordOrder: true, hasProtect: true, hasRemove: true } as const;
    for (const axis of ['vertical', 'horizontal'] as const)
      expect(() => admitSeamCarve({ width: 5000, height: 5000, count: 200, axis, ...maps })).not.toThrow();
    expect(5000 * 5000).toBe(SEAM_CARVE_MAX_PIXELS);
    expect(
      refusal(() =>
        admitSeamCarve({ width: 10_000, height: 6000, count: 1, ...maps, maxPixels: Number.MAX_SAFE_INTEGER })
      ).code
    ).toBe('too-much-memory');
    // One blocking seam at the cap ran before this change and still does.
    expect(estimateSeamCarveWork(5000, 5000, 1)).toBeLessThan(SEAM_CARVE_BLOCKING_MAX_WORK);
    expect(SEAM_CARVE_BLOCKING_MAX_WORK).toBeLessThan(SEAM_CARVE_LIMITS.maxWork);
  });
});

describe('sliced run', () => {
  it('allocates nothing until it runs, and cuts every pass into units of bounded size', () => {
    const job = createSeamCarveJob(unreadable(4000, 3000), 2);
    // 16 rows of 4,000 px per unit: 188 bands to fill, search and close each seam, and extract.
    expect(job.unitCount).toBe(188 * (1 + 2 * 2 + 1));
  });

  it('publishes nothing when the document, layer or dialog changes during the run', async () => {
    const { image, opts } = scene(LARGE, true);
    // The caller's fence: any change aborts the run that belongs to the old generation.
    const controller = new AbortController();
    let slices = 0;
    const onResult = vi.fn();
    const outcome = await runSliced(createSeamCarveJob(image, 20, opts), {
      signal: controller.signal,
      sliceBudgetMs: 1e-6,
      yieldToEventLoop: async () => {
        slices += 1;
        if (slices === 7) controller.abort();
      },
    });
    if (outcome.status === 'done') onResult(outcome.value);
    expect(outcome.status).toBe('cancelled');
    expect(slices).toBe(7);
    expect(onResult).not.toHaveBeenCalled();
  });

  it('refuses to hand over a result that is unfinished or already released', () => {
    const { image } = scene(SMALL, false);
    const job = createSeamCarveJob(image, 1);
    job.runUnit(0);
    expect(() => job.result()).toThrow(/not finished/);
    for (let i = 1; i < job.unitCount; i++) job.runUnit(i);
    expect(job.result().image.width).toBe(SMALL[0] - 1);
    job.dispose();
    expect(() => job.result()).toThrow(/not finished/);
  });
});

describe('replay', () => {
  it('is never refused by the work, memory, seam or output limits', () => {
    const width = 1000;
    const height = 1000;
    const count = 200;
    const image: SeamImage = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(9) };
    const seams = new Uint32Array(count * height);
    const record: SeamRecord = { axis: 'vertical', energy: 'forward', width, height, count, seamLength: height, seams };
    // Carving this again in one blocking call would be refused; the accepted record still replays.
    expect(refusal(() => carveSeams(image, count)).code).toBe('too-much-work');
    const replayed = applySeamRecord(image, record);
    expect([replayed.width, replayed.height]).toEqual([800, 1000]);
  });
});

describe('insertSeams called on its own', () => {
  it('refuses a result over the output limit before allocating it', () => {
    const image: SeamImage = { width: 10, height: 4, data: new Uint8ClampedArray(160) };
    const order = Uint32Array.from({ length: 40 }, (_, index) => index % 10);
    const limits = { limits: { maxOutputPixels: 47 } };
    expect(() => insertSeams(image, order, 'vertical', 2, limits)).toThrow(/supports a result of up to 47/);
    expect(insertSeams(image, order, 'vertical', 1, limits).width).toBe(11);
    expect(() => insertSeams(image, order, 'vertical', 1, { limits: { maxOutputPixels: Number.NaN } })).toThrow(
      /maxOutputPixels/
    );
  });
});
