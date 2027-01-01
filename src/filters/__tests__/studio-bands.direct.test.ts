import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  dustAndScratches,
  medianFilter,
  prepareStudioRegionKernel,
  studioFilterWorkingSetBytes,
  surfaceBlur,
  type StudioAlphaMode,
  type StudioImage8,
  type StudioRegion,
  type StudioRegionKernel,
} from '../../util/studio-filters.ts';
import {
  createStudioFilterJob,
  planStudioGrid,
  studioFilterWhole,
  type StudioFilterSpec,
  type StudioUnitRect,
} from '../studio-bands.ts';

/**
 * PEWORK-2245: a unit runs the util's kernel over its rectangle, straight from the input into the
 * job's output. The oracle here is a separate copy of what a unit did before: crop with replicated
 * edges, a mask over the unit, the util's public call, the centre copied back.
 */

type KernelCall = Readonly<{
  src: Uint8ClampedArray | Uint8Array;
  width: number;
  height: number;
  region: StudioRegion;
  out: Uint8ClampedArray;
}>;

const probe = vi.hoisted(() => ({
  calls: [] as unknown[],
  record: false,
  /** Writes part of the next unit, then throws. */
  failNext: false,
  /** A deliberately wrong kernel: its windows clamp at the unit's edges and not the raster's. */
  clampAtRegion: false,
}));

vi.mock('../../util/studio-filters.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/studio-filters.ts')>();
  const prepare: typeof actual.prepareStudioRegionKernel = (spec, alphaMode) => {
    const kernel = actual.prepareStudioRegionKernel(spec, alphaMode);
    return (src, width, height, region, out) => {
      if (probe.record) probe.calls.push({ src, width, height, region: { ...region }, out });
      if (probe.failNext) {
        probe.failNext = false;
        kernel(src, width, height, { ...region, y1: region.y0 + 1 }, out);
        throw new Error('injected unit failure');
      }
      if (!probe.clampAtRegion) return kernel(src, width, height, region, out);
      const w = region.x1 - region.x0;
      const h = region.y1 - region.y0;
      const crop = new Uint8ClampedArray(w * h * 4);
      const cropOut = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        const from = ((region.y0 + y) * width + region.x0) * 4;
        crop.set(src.subarray(from, from + w * 4), y * w * 4);
      }
      kernel(crop, w, h, { x0: 0, y0: 0, x1: w, y1: h }, cropOut);
      for (let y = 0; y < h; y++) {
        out.set(cropOut.subarray(y * w * 4, (y + 1) * w * 4), ((region.y0 + y) * width + region.x0) * 4);
      }
    };
  };
  return { ...actual, prepareStudioRegionKernel: prepare };
});

afterEach(() => {
  probe.calls = [];
  probe.record = false;
  probe.failNext = false;
  probe.clampAtRegion = false;
});

const ALPHA_MODES: readonly StudioAlphaMode[] = ['ignore-transparent', 'independent', 'preserve'];
const KINDS = ['median', 'surface-blur', 'dust-and-scratches'] as const;
type Kind = (typeof KINDS)[number];

const makeRandom = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
type Random = () => number;
const int = (rand: Random, lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));

/** The chance that a pixel is fully transparent: none, some, most, all. Its RGB is random either way. */
const CLEAR_SHARES = [0, 0.3, 0.9, 1] as const;

const randomImage = (rand: Random, width: number, height: number, clearShare: number): StudioImage8 => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    for (let c = 0; c < 3; c++) data[i * 4 + c] = int(rand, 0, 255);
    const roll = rand();
    data[i * 4 + 3] = roll < clearShare ? 0 : rand() < 0.5 ? 255 : int(rand, 1, 255);
  }
  return { width, height, data };
};

const oldUnit = (
  image: StudioImage8,
  spec: StudioFilterSpec,
  alphaMode: StudioAlphaMode,
  unit: StudioUnitRect,
  out: Uint8ClampedArray
): void => {
  const { width, height, data } = image;
  const apron = spec.radius;
  const unitW = unit.x1 - unit.x0;
  const unitH = unit.y1 - unit.y0;
  const padW = unitW + 2 * apron;
  const padH = unitH + 2 * apron;
  const pad = new Uint8ClampedArray(padW * padH * 4);
  const mask = new Uint8Array(padW * padH);
  for (let py = 0; py < padH; py++) {
    const sy = Math.min(height - 1, Math.max(0, unit.y0 - apron + py));
    for (let px = 0; px < padW; px++) {
      const sx = Math.min(width - 1, Math.max(0, unit.x0 - apron + px));
      for (let c = 0; c < 4; c++) pad[(py * padW + px) * 4 + c] = data[(sy * width + sx) * 4 + c];
    }
  }
  for (let py = apron; py < apron + unitH; py++) mask.fill(255, py * padW + apron, py * padW + apron + unitW);
  const crop = { width: padW, height: padH, data: pad };
  const options = { radius: spec.radius, alphaMode, mask };
  const filtered =
    spec.kind === 'median'
      ? medianFilter(crop, options)
      : spec.kind === 'surface-blur'
        ? surfaceBlur(crop, { ...options, threshold: spec.threshold })
        : dustAndScratches(crop, { ...options, threshold: spec.threshold });
  for (let y = 0; y < unitH; y++) {
    const from = ((y + apron) * padW + apron) * 4;
    out.set(filtered.data.subarray(from, from + unitW * 4), ((unit.y0 + y) * width + unit.x0) * 4);
  }
};

const randomSpec = (rand: Random, kind: Kind): StudioFilterSpec => {
  const thresholds = [1, 12.5, 40, 127.75, 255];
  const threshold = thresholds[int(rand, 0, thresholds.length - 1)]!;
  if (kind === 'median') return { kind, radius: rand() < 0.15 ? int(rand, 20, 40) : int(rand, 1, 6) };
  if (kind === 'surface-blur') return { kind, radius: int(rand, 1, 9), threshold };
  return { kind, radius: int(rand, 1, 16), threshold: rand() < 0.2 ? 0 : threshold };
};

const randomSize = (rand: Random): [number, number] => {
  const roll = rand();
  if (roll < 0.1) return [1, int(rand, 1, 40)];
  if (roll < 0.2) return [int(rand, 1, 40), 1];
  return [int(rand, 2, 19), int(rand, 2, 15)];
};

type Order = 'forwards' | 'reverse' | 'shuffled';
const unitOrder = (rand: Random, count: number, order: Order): number[] => {
  const indices = Array.from({ length: count }, (_, index) => index);
  if (order === 'reverse') indices.reverse();
  if (order === 'shuffled') {
    for (let i = indices.length - 1; i > 0; i--) {
      const j = int(rand, 0, i);
      [indices[i], indices[j]] = [indices[j]!, indices[i]!];
    }
  }
  return indices;
};

describe.each(KINDS)('%s units written from the whole raster', (kind) => {
  it.each(ALPHA_MODES)('equal the cropped units byte for byte, %s', (alphaMode) => {
    const rand = makeRandom(2245 + KINDS.indexOf(kind) * 10 + ALPHA_MODES.indexOf(alphaMode));
    let windowsPastTheImage = 0;
    for (let n = 0; n < 60; n++) {
      const [width, height] = randomSize(rand);
      const spec = randomSpec(rand, kind);
      const image = randomImage(rand, width, height, CLEAR_SHARES[n % CLEAR_SHARES.length]!);
      const before = image.data.slice();
      const unitWidth = int(rand, 1, width + 2);
      const unitHeight = int(rand, 1, height + 2);
      const order = (['forwards', 'reverse', 'shuffled'] as const)[n % 3]!;
      if (2 * spec.radius + 1 > Math.min(width, height)) windowsPastTheImage++;

      const job = createStudioFilterJob(image, spec, { alphaMode, unitWidth, unitHeight });
      const grid = planStudioGrid(width, height, unitWidth, unitHeight);
      const expected = new Uint8ClampedArray(image.data.length);
      for (const index of unitOrder(rand, job.unitCount, order)) {
        job.runUnit(index);
        oldUnit(image, spec, alphaMode, grid.rect(index), expected);
      }
      const label = `case ${n}: ${width}x${height} ${JSON.stringify(spec)} units ${unitWidth}x${unitHeight} ${order}`;
      expect(job.result(), label).toEqual(expected);
      expect(job.result(), label).toEqual(studioFilterWhole(image, spec, alphaMode).data);
      expect(image.data, label).toEqual(before);
    }
    expect(windowsPastTheImage).toBeGreaterThan(5);
  });

  it('would not, with a kernel that clamps at a unit edge', () => {
    const image = randomImage(makeRandom(7), 12, 9, 0);
    const spec: StudioFilterSpec =
      kind === 'median' ? { kind, radius: 2 } : { kind, radius: 2, threshold: kind === 'surface-blur' ? 255 : 0 };
    probe.clampAtRegion = true;
    const job = createStudioFilterJob(image, spec, { unitWidth: 5, unitHeight: 4 });
    for (let index = 0; index < job.unitCount; index++) job.runUnit(index);
    expect(job.result()).not.toEqual(studioFilterWhole(image, spec).data);
  });
});

const SPECS: readonly StudioFilterSpec[] = [
  { kind: 'median', radius: 3 },
  { kind: 'surface-blur', radius: 3, threshold: 60 },
  { kind: 'dust-and-scratches', radius: 3, threshold: 20 },
];

describe.each(SPECS)('a $kind job', (spec) => {
  const image = randomImage(makeRandom(11), 13, 10, 0.3);
  const options = { unitWidth: 5, unitHeight: 4 };

  it('hands the kernel the input itself, each grid rectangle, and the array it returns', () => {
    probe.record = true;
    const job = createStudioFilterJob(image, spec, options);
    for (let index = 0; index < job.unitCount; index++) job.runUnit(index);
    const grid = planStudioGrid(13, 10, 5, 4);
    const calls = probe.calls as KernelCall[];
    expect(calls).toHaveLength(grid.count);
    calls.forEach((call, index) => {
      expect(call.src).toBe(image.data);
      expect(call.out).toBe(job.result());
      expect([call.width, call.height]).toEqual([13, 10]);
      expect(call.region).toEqual(grid.rect(index));
    });
  });

  it('keeps a unit that threw uncounted, and a retry gives the exact bytes', () => {
    const job = createStudioFilterJob(image, spec, options);
    job.runUnit(1);
    probe.failNext = true;
    expect(() => job.runUnit(0)).toThrow('injected unit failure');
    for (let index = 2; index < job.unitCount; index++) job.runUnit(index);
    expect(() => job.result()).toThrow(`Only ${job.unitCount - 1} of ${job.unitCount} units have run.`);
    job.runUnit(0);
    expect(job.result()).toEqual(studioFilterWhole(image, spec).data);
    expect(() => job.runUnit(0)).toThrow('Unit 0 has already run.');
  });

  it('keeps the spec it was made with, even changed before the first unit', () => {
    const live = { ...spec };
    const job = createStudioFilterJob(image, live, options);
    live.radius = 1;
    for (let index = 0; index < job.unitCount; index++) job.runUnit(index);
    expect(job.result()).toEqual(studioFilterWhole(image, spec).data);
    expect(job.result()).not.toEqual(studioFilterWhole(image, live).data);
  });

  it('refuses an unknown alpha mode on the first unit and counts nothing', () => {
    const job = createStudioFilterJob(image, spec, { ...options, alphaMode: 'sideways' as StudioAlphaMode });
    expect(() => job.runUnit(0)).toThrow('unknown alphaMode');
    expect(() => job.runUnit(0)).toThrow('unknown alphaMode');
    expect(() => job.result()).toThrow(`Only 0 of ${job.unitCount} units have run.`);
  });

  it('runs nothing after dispose, whether or not a unit had run', () => {
    for (const ranBefore of [0, 1]) {
      const job = createStudioFilterJob(image, spec, options);
      for (let index = 0; index < ranBefore; index++) job.runUnit(index);
      job.dispose();
      expect(() => job.runUnit(ranBefore)).toThrow('disposed');
      expect(() => job.result()).toThrow('disposed');
    }
  });
});

describe('the prepared kernel refuses what the public filters refuse', () => {
  const prepare = (spec: StudioFilterSpec, alphaMode: StudioAlphaMode = 'preserve'): StudioRegionKernel =>
    prepareStudioRegionKernel(spec, alphaMode);

  it.each([
    [{ kind: 'median', radius: -1 }, 'medianFilter: radius'],
    [{ kind: 'median', radius: 101 }, 'medianFilter: radius'],
    [{ kind: 'surface-blur', radius: 65, threshold: 1 }, 'surfaceBlur: radius'],
    [{ kind: 'surface-blur', radius: 1.5, threshold: 1 }, 'surfaceBlur: radius'],
    [{ kind: 'surface-blur', radius: 1, threshold: 256 }, 'surfaceBlur: threshold'],
    [{ kind: 'dust-and-scratches', radius: 17, threshold: 1 }, 'dustAndScratches: radius'],
    [{ kind: 'dust-and-scratches', radius: 1, threshold: Number.NaN }, 'dustAndScratches: threshold'],
  ] as const)('%j', (spec, message) => {
    expect(() => prepare(spec)).toThrow(message);
  });

  it('and an unknown alpha mode', () => {
    for (const spec of SPECS) expect(() => prepare(spec, 'x' as StudioAlphaMode)).toThrow('unknown alphaMode');
  });
});

const TYPED_ARRAYS = [
  'Uint8Array',
  'Uint8ClampedArray',
  'Int32Array',
  'Uint32Array',
  'Float32Array',
  'Float64Array',
] as const;

/** The typed arrays `fn` constructs, as `Name:bytes`. */
const allocationsOf = (fn: () => void): string[] => {
  const seen: string[] = [];
  const g = globalThis as unknown as Record<string, new (...args: unknown[]) => { byteLength: number }>;
  const originals = TYPED_ARRAYS.map((name) => [name, g[name]!] as const);
  for (const [name, original] of originals) {
    g[name] = new Proxy(original, {
      construct(target, args, newTarget) {
        const made = Reflect.construct(target, args, newTarget) as { byteLength: number };
        seen.push(`${name}:${made.byteLength}`);
        return made;
      },
    });
  }
  try {
    fn();
  } finally {
    for (const [name, original] of originals) g[name] = original;
  }
  return seen;
};

const histograms = (radius: number): string[] => [
  ...Array<string>(4).fill('Uint32Array:1024'),
  `Int32Array:${(2 * radius + 1) * 4}`,
];

const SCRATCH: readonly (readonly [StudioFilterSpec, string[]])[] = [
  [{ kind: 'median', radius: 10 }, histograms(10)],
  [{ kind: 'dust-and-scratches', radius: 4, threshold: 20 }, histograms(4)],
  [
    { kind: 'surface-blur', radius: 16, threshold: 30 },
    ['Float64Array:2048', `Int32Array:${33 * 33 * 4}`, `Int32Array:${33 * 33 * 4}`, `Float64Array:${33 * 33 * 8}`],
  ],
];

describe.each(SCRATCH)('what a unit allocates: %j', (spec, expected) => {
  const image = randomImage(makeRandom(3), 64, 48, 0);

  it('is the kernel scratch the memory estimate charges, with no pad, mask or filtered raster', () => {
    const job = createStudioFilterJob(image, spec, { unitWidth: 32, unitHeight: 16 });
    const seen = allocationsOf(() => job.runUnit(3));
    expect(seen.sort()).toEqual([...expected].sort());
    const charged = studioFilterWorkingSetBytes(spec.kind, { width: 64, height: 48, radius: spec.radius });
    expect(seen.reduce((sum, item) => sum + Number(item.split(':')[1]), 0)).toBe(charged.scratchBytes);
    job.dispose();
  });

  it('the spy does see the cropped unit’s rasters', () => {
    const out = new Uint8ClampedArray(image.data.length);
    const unit = { x0: 0, y0: 0, x1: 32, y1: 16 };
    const seen = allocationsOf(() => oldUnit(image, spec, 'ignore-transparent', unit, out));
    const pad = (32 + 2 * spec.radius) * (16 + 2 * spec.radius);
    expect(seen).toContain(`Uint8ClampedArray:${pad * 4}`);
    expect(seen).toContain(`Uint8Array:${pad}`);
  });
});
