// Goes to: src/util/__tests__/seam-carving.review.test.ts (a new file under src/: no registration entry is needed).
// Independent-review additions for the bounded Content-Aware Scale module. Every test passes on the current
// implementation; each one names the mutants of the module it kills.
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runSliced, type SlicedJob } from '../../filters/sliced-runner.ts';
import {
  SeamCarveError,
  admitSeamCarve,
  applySeamRecord,
  carveSeams,
  createSeamCarveJob,
  createSeamEnlargeJob,
  enlargeSeams,
  estimateSeamCarveMemory,
  estimateSeamCarveWork,
  insertSeams,
  resizeFromOrder,
  type SeamAxis,
  type SeamImage,
  type SeamOptions,
} from '../seam-carving.ts';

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

function noise(width: number, height: number, seed: number): SeamImage {
  const next = mulberry32(seed);
  return { width, height, data: new Uint8ClampedArray(width * height * 4).map(() => Math.floor(next() * 256)) };
}

const digest = (...buffers: Array<ArrayBufferView | null>) => {
  const hash = createHash('sha256');
  for (const buffer of buffers) {
    if (buffer) hash.update(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
    else hash.update('none');
  }
  return hash.digest('hex').slice(0, 16);
};

const refusal = (fn: () => unknown): SeamCarveError => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(SeamCarveError);
    return error as SeamCarveError;
  }
  throw new Error('expected a refusal');
};

/** An image that throws if a pixel is read; only its length is known. */
const unreadable = (width: number, height: number): SeamImage => ({
  width,
  height,
  data: new Proxy({} as Uint8ClampedArray, {
    get(_target, key) {
      if (key === 'length') return width * height * 4;
      throw new Error(`pixels were read (${String(key)})`);
    },
  }),
});

/** A clock that advances 5 ms a call, so a 1 ms budget gives one unit per slice. */
const steppingClock = () => {
  let now = 0;
  return () => (now += 5);
};

afterEach(() => vi.unstubAllGlobals());

describe('admission details the bounds suite leaves open', () => {
  const base = { width: 100, height: 50, count: 10 };

  it('prices an enlargement with its order map, through admitSeamCarve and through the job (kills A06, A23, E15)', () => {
    const carve = estimateSeamCarveMemory(100, 50, { count: 10 }).total;
    const enlarge = estimateSeamCarveMemory(100, 50, { count: 10, recordOrder: true }).total;
    expect(enlarge).toBeGreaterThan(carve);
    expect(() => admitSeamCarve({ ...base, enlarge: true, limits: { maxWorkingBytes: enlarge } })).not.toThrow();
    expect(
      refusal(() => admitSeamCarve({ ...base, enlarge: true, limits: { maxWorkingBytes: enlarge - 1 } })).code
    ).toBe('too-much-memory');
    // The same limit admits the carve without an order map, and refuses the carve that asks for one.
    expect(() => admitSeamCarve({ ...base, limits: { maxWorkingBytes: enlarge - 1 } })).not.toThrow();
    const image = unreadable(100, 50);
    expect(refusal(() => createSeamEnlargeJob(image, 10, { limits: { maxWorkingBytes: enlarge - 1 } })).code).toBe(
      'too-much-memory'
    );
    expect(() => createSeamEnlargeJob(image, 10, { limits: { maxWorkingBytes: enlarge } })).not.toThrow();
    expect(
      refusal(() => createSeamCarveJob(image, 10, { recordOrder: true, limits: { maxWorkingBytes: enlarge - 1 } })).code
    ).toBe('too-much-memory');
    expect(() => createSeamCarveJob(image, 10, { limits: { maxWorkingBytes: enlarge - 1 } })).not.toThrow();
  });

  it('applies the output limit to an enlargement job and not to a carve job (kills A23)', () => {
    const image = unreadable(100, 50);
    const limits = { maxOutputPixels: 110 * 50 - 1 };
    expect(refusal(() => createSeamEnlargeJob(image, 10, { limits })).code).toBe('output-too-large');
    expect(refusal(() => enlargeSeams(image, 10, { limits })).code).toBe('output-too-large');
    expect(() => createSeamCarveJob(image, 10, { limits })).not.toThrow();
    expect(() => createSeamEnlargeJob(image, 10, { limits: { maxOutputPixels: 110 * 50 } })).not.toThrow();
  });

  it('counts a mask from the hook or from the remove map in the memory of the call (kills E13, E14)', () => {
    const image = unreadable(100, 50);
    const plain = estimateSeamCarveMemory(100, 50, { count: 10 }).total;
    const masked = estimateSeamCarveMemory(100, 50, { count: 10, hasProtect: true }).total;
    expect(masked).toBe(plain + 100 * 50);
    // Exactly the memory with one mask: a hook alone, or a remove map alone, fits; the same plus a second mask does not.
    const limits = { maxWorkingBytes: masked };
    expect(() => createSeamCarveJob(image, 10, { protectWeight: () => 0, limits })).not.toThrow();
    expect(() => createSeamCarveJob(image, 10, { remove: new Uint8Array(5000), limits })).not.toThrow();
    expect(
      refusal(() => createSeamCarveJob(image, 10, { protectWeight: () => 0, limits: { maxWorkingBytes: masked - 1 } }))
        .code
    ).toBe('too-much-memory');
    expect(
      refusal(() =>
        createSeamCarveJob(image, 10, { remove: new Uint8Array(5000), limits: { maxWorkingBytes: masked - 1 } })
      ).code
    ).toBe('too-much-memory');
    expect(
      refusal(() =>
        createSeamCarveJob(image, 10, { protect: new Uint8Array(5000), remove: new Uint8Array(5000), limits })
      ).code
    ).toBe('too-much-memory');
  });

  it('prices the seam record by the seam length of each axis (kills A19)', () => {
    expect(estimateSeamCarveMemory(100, 50, { count: 10 }).record).toBe(4 * 50 * 10);
    expect(estimateSeamCarveMemory(100, 50, { count: 10, axis: 'horizontal' }).record).toBe(4 * 100 * 10);
  });

  it('advises the largest count that fits even when it fits with no slack (kills A08, A09)', () => {
    const work = estimateSeamCarveWork(100, 50, 10);
    const tight = refusal(() => admitSeamCarve({ ...base, count: 20, limits: { maxWork: work } }));
    expect(tight.message).toMatch(/Remove at most 10 columns at a time/);
    const memoryOfOne = estimateSeamCarveMemory(100, 50, { count: 1 }).total;
    const exact = refusal(() => admitSeamCarve({ ...base, limits: { maxWorkingBytes: memoryOfOne } }));
    expect(exact.message).toMatch(/Remove fewer columns, or reduce the image size first\.$/);
    const none = refusal(() => admitSeamCarve({ ...base, limits: { maxWorkingBytes: memoryOfOne - 1 } }));
    expect(none.message).toMatch(/MB\. Reduce the image size first\.$/);
  });

  it('refuses a zero or fractional size as invalid input, whatever the count (kills A15)', () => {
    for (const [width, height] of [
      [0, 5],
      [5, 0],
      [0, 0],
      [2.5, 5],
      [5, 0.5],
    ] as const) {
      expect(refusal(() => admitSeamCarve({ width, height, count: 0 })).code).toBe('invalid-input');
    }
  });

  it('says what it is asked in the singular, and which verb, in the refusal text (kills E20, E21)', () => {
    expect(
      refusal(() => admitSeamCarve({ width: 100, height: 50, count: 1, limits: { maxWork: 10 } })).message
    ).toMatch(/^Removing 1 column from a 100 x 50 image would take too long\./);
    expect(
      refusal(() => admitSeamCarve({ width: 100, height: 50, count: 3, enlarge: true, limits: { maxSeams: 2 } }))
        .message
    ).toBe(
      'Adding 3 columns to a 100 x 50 image is more than the 2 columns Content-Aware Scale can change at a time. Add fewer columns.'
    );
    expect(
      refusal(() => admitSeamCarve({ width: 100, height: 50, count: 3, axis: 'horizontal', limits: { maxSeams: 2 } }))
        .message
    ).toBe(
      'Removing 3 rows from a 100 x 50 image is more than the 2 rows Content-Aware Scale can change at a time. Remove fewer rows.'
    );
  });

  it('checks the input of the enlargement entry points before it does anything (kills E11)', () => {
    const short: SeamImage = { width: 4, height: 4, data: new Uint8ClampedArray(10) };
    const good = noise(4, 4, 1);
    expect(refusal(() => createSeamEnlargeJob(short, 1)).code).toBe('invalid-input');
    expect(refusal(() => enlargeSeams(short, 1)).code).toBe('invalid-input');
    expect(refusal(() => createSeamEnlargeJob(good, 1, { protect: new Uint8Array(3) })).code).toBe('invalid-input');
    expect(refusal(() => createSeamEnlargeJob(good, 1, { remove: new Uint8Array(3) })).code).toBe('invalid-input');
  });
});

describe('insertSeams on its own, at its limits', () => {
  const image: SeamImage = { width: 10, height: 4, data: new Uint8ClampedArray(160) };
  const order = Uint32Array.from({ length: 40 }, (_, index) => index % 10);

  it('admits a result exactly at the output limit (kills C01)', () => {
    expect(insertSeams(image, order, 'vertical', 2, { limits: { maxOutputPixels: 48 } }).width).toBe(12);
    expect(() => insertSeams(image, order, 'vertical', 2, { limits: { maxOutputPixels: 47 } })).toThrow(/up to 47/);
  });

  it('refuses a zero, negative or infinite output limit as invalid input (kills C05)', () => {
    for (const bad of [0, -1, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect(refusal(() => insertSeams(image, order, 'vertical', 1, { limits: { maxOutputPixels: bad } })).code).toBe(
        'invalid-input'
      );
    }
  });

  it('measures the result by the axis it grows (kills C02)', () => {
    const tall: SeamImage = { width: 4, height: 6, data: new Uint8ClampedArray(4 * 6 * 4) };
    // Every column holds 6 pixels, three of them on a seam (rank < 3).
    const rows = Uint32Array.from({ length: 24 }, (_, index) => Math.floor(index / 4));
    // horizontal: 3 seams of length 4 are added to a 4 x 6 image: 24 + 12 = 36 pixels.
    expect(refusal(() => insertSeams(tall, rows, 'horizontal', 3, { limits: { maxOutputPixels: 35 } })).code).toBe(
      'output-too-large'
    );
    expect(insertSeams(tall, rows, 'horizontal', 3, { limits: { maxOutputPixels: 36 } }).height).toBe(9);
  });

  it('can add as many seams as the dimension minus one (kills E12)', () => {
    const small = noise(5, 3, 7);
    const carved = carveSeams(small, 4, { recordOrder: true });
    const wide = insertSeams(small, carved.order as Uint32Array, 'vertical', 4);
    expect([wide.width, wide.height]).toEqual([9, 3]);
    expect(refusal(() => insertSeams(small, carved.order as Uint32Array, 'vertical', 5)).code).toBe('too-narrow');
  });
});

describe('the sliced jobs keep their result back until the last unit has run', () => {
  it('does not give a carve result before its last extraction band (kills B04, D11, E22)', () => {
    const job = createSeamCarveJob(noise(300, 260, 3), 1);
    for (let unit = 0; unit < job.unitCount - 1; unit++) job.runUnit(unit);
    expect(() => job.result()).toThrow(/not finished/);
    job.runUnit(job.unitCount - 1);
    expect(job.result().image.width).toBe(299);
  });

  it('does not give an enlargement before its last insertion band (kills B06, E23)', () => {
    const job = createSeamEnlargeJob(noise(300, 260, 4), 1);
    for (let unit = 0; unit < job.unitCount - 1; unit++) job.runUnit(unit);
    expect(() => job.result()).toThrow(/not finished/);
    job.runUnit(job.unitCount - 1);
    expect(job.result().width).toBe(301);
  });
});

describe('a cancelled run, at every unit, on both axes', () => {
  const SIZE: readonly [number, number] = [300, 260];

  function setup(axis: SeamAxis) {
    const image = noise(SIZE[0], SIZE[1], 21);
    const next = mulberry32(22);
    const opts: SeamOptions = {
      axis,
      protect: new Uint8Array(SIZE[0] * SIZE[1]).map(() => (next() < 0.1 ? 255 : 0)),
      remove: new Uint8Array(SIZE[0] * SIZE[1]).map(() => (next() < 0.05 ? 255 : 0)),
      protectWeight: (red) => (red > 240 ? 1 : 0),
    };
    const fingerprint = () => digest(image.data, opts.protect ?? null, opts.remove ?? null);
    return { image, opts, fingerprint };
  }

  const sweep = async (kind: 'carve' | 'enlarge', axis: SeamAxis) => {
    const { image, opts, fingerprint } = setup(axis);
    const before = fingerprint();
    const reference =
      kind === 'carve'
        ? (() => {
            const carved = carveSeams(image, 2, { ...opts, recordOrder: true });
            return digest(carved.image.data, carved.record.seams, carved.order);
          })()
        : digest(enlargeSeams(image, 2, opts).data);
    const make = (): SlicedJob<unknown> =>
      kind === 'carve'
        ? createSeamCarveJob(image, 2, { ...opts, recordOrder: true })
        : createSeamEnlargeJob(image, 2, opts);
    const fingerprintOf = (value: unknown) =>
      kind === 'carve'
        ? (() => {
            const carved = value as ReturnType<typeof carveSeams>;
            return digest(carved.image.data, carved.record.seams, carved.order);
          })()
        : digest((value as { data: Uint8ClampedArray }).data);
    const units = make().unitCount;
    // A job is cut into many units: that is what makes every abort point below a distinct one.
    expect(units).toBeGreaterThan(12);
    for (let abortIn = 0; abortIn < units; abortIn++) {
      const controller = new AbortController();
      const job = make();
      let ran = 0;
      let results = 0;
      let disposals = 0;
      const outcome = await runSliced(
        {
          unitCount: job.unitCount,
          runUnit: (unit) => {
            expect(unit).toBe(ran);
            ran += 1;
            job.runUnit(unit);
            if (unit === abortIn) controller.abort();
          },
          result: () => {
            results += 1;
            return job.result();
          },
          dispose: () => {
            disposals += 1;
            job.dispose();
          },
        },
        { signal: controller.signal, sliceBudgetMs: 1, now: steppingClock(), yieldToEventLoop: async () => {} }
      );
      const label = `${kind} ${axis}, abort in unit ${abortIn} of ${units}`;
      expect(outcome.status, label).toBe('cancelled');
      expect(results, label).toBe(0);
      expect(disposals, label).toBe(1);
      expect(ran, label).toBe(abortIn + 1);
      expect(fingerprint(), label).toBe(before);
      // The next run, from the same inputs, gives what a run that was never cancelled gives.
      const again = await runSliced(make(), {
        sliceBudgetMs: 1,
        now: steppingClock(),
        yieldToEventLoop: async () => {},
      });
      if (again.status !== 'done') throw new Error(`${label}: the run after the abort did not finish`);
      expect(fingerprintOf(again.value), label).toBe(reference);
    }
  };

  it('publishes nothing and leaves nothing behind, carving vertically', () => sweep('carve', 'vertical'));
  it('publishes nothing and leaves nothing behind, carving horizontally', () => sweep('carve', 'horizontal'));
  it('publishes nothing and leaves nothing behind, enlarging vertically', () => sweep('enlarge', 'vertical'));
  it('publishes nothing and leaves nothing behind, enlarging horizontally', () => sweep('enlarge', 'horizontal'));

  it('allocates nothing when the signal is already aborted', async () => {
    const image = noise(40, 30, 5);
    const job = createSeamCarveJob(image, 3, { recordOrder: true });
    const controller = new AbortController();
    controller.abort();
    for (const name of ['Uint8ClampedArray', 'Uint8Array', 'Uint32Array', 'Int32Array', 'Float64Array']) {
      vi.stubGlobal(
        name,
        class {
          constructor() {
            throw new Error(`${name} was allocated`);
          }
        }
      );
    }
    const outcome = await runSliced(job, { signal: controller.signal });
    expect(outcome).toMatchObject({ status: 'cancelled', unitsDone: 0 });
  });
});

describe('jobs cut into several bands agree with the one-pass operations', () => {
  it.each(['vertical', 'horizontal'] as const)(
    'replay, threshold and insertion reproduce the job output, %s',
    async (axis) => {
      const image = noise(600, 400, 31);
      const next = mulberry32(32);
      const opts: SeamOptions = {
        axis,
        protect: new Uint8Array(600 * 400).map(() => (next() < 0.1 ? 255 : 0)),
        remove: new Uint8Array(600 * 400).map(() => (next() < 0.03 ? 255 : 0)),
      };
      const fast = { sliceBudgetMs: 1, now: steppingClock(), yieldToEventLoop: async () => {} };
      const carveJob = createSeamCarveJob(image, 5, { ...opts, recordOrder: true });
      expect(carveJob.unitCount).toBeGreaterThan(30);
      const carved = await runSliced(carveJob, fast);
      if (carved.status !== 'done') throw new Error('expected the carve to finish');
      const { image: result, record, order } = carved.value;
      expect(digest(applySeamRecord(image, record).data)).toBe(digest(result.data));
      expect(digest(resizeFromOrder(image, order as Uint32Array, axis, 5).data)).toBe(digest(result.data));
      const enlarged = await runSliced(createSeamEnlargeJob(image, 5, opts), { ...fast, now: steppingClock() });
      if (enlarged.status !== 'done') throw new Error('expected the enlargement to finish');
      expect(digest(insertSeams(image, order as Uint32Array, axis, 5).data)).toBe(digest(enlarged.value.data));
    }
  );
});
