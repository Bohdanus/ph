/**
 * PEWORK-1527: the planner's peak-memory arithmetic against an independent model, over seeded requests.
 *
 * The model is written from the stated behaviour and from the planner header's description of each run, not from the
 * planner's code. Per processor call it knows three phases that sit on top of the processor's canvas, ImageData and
 * browser staging (12N): building the selection's coverage (with a selection only: the result N is already held, and what
 * building it holds beside the result is 9N, so 10N in all), each run (its own allocations, plus the 4N result it reads
 * from the second run on), and the end (the last result and the `replaceByCoverage` output, 8N). A sliced filter's input
 * and output (8N) were computed before the call and are still held while the mask is built. The call's CPU peak is the
 * largest of those phases, each on top of the base. GPU bytes are the largest run, and `gpuChurnBytes` their sum. A
 * request over the stack cap is refused before one entry is built, and a figure that is not a safe integer is `overflow`.
 *
 * `PLAN_MODEL_SEEDS` sets the number of seeded requests (default 600, well under a second); 30000 take about ten seconds.
 * `PLAN_MODEL_BASE` shifts the first seed. Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_FILTER_STACK_LENGTH } from '../filter-stack.ts';
import { planFilterPeak, planFilterStackPeak } from '../filter-memory-plan.ts';
import { getFilterDefinition, registeredFilterTypes, type RegisteredFilterType } from '../filter-registry.ts';
import { gaussianWeights } from '../gaussian.ts';

afterEach(() => vi.restoreAllMocks());

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

type Figures = { ok: true; cpuBytes: number; gpuBytes: number; gpuChurnBytes: number };
type Refusal = { ok: false; reason: string };
type Params = Record<string, number>;

class Overflow extends Error {}
const safe = (value: bigint): bigint => {
  if (value > MAX_SAFE) throw new Overflow();
  return value;
};
const largest = (values: readonly bigint[]) => values.reduce((a, b) => (a > b ? a : b), 0n);

/** The units of a sliced studio job: pieces of about 3 ms of work, one row high where a row is more than that. */
function units(type: RegisteredFilterType, radius: number, width: number, height: number): bigint {
  let taps = 0;
  if (type === 'blur.surface') {
    for (let dy = -radius; dy <= radius; dy += 1)
      for (let dx = -radius; dx <= radius; dx += 1) taps += dx * dx + dy * dy <= radius * radius ? 1 : 0;
  }
  const nanoseconds = type === 'blur.surface' ? 200 + 16 * taps : 600 + 22 * radius;
  const pixels = Math.max(1, Math.floor(3e6 / nanoseconds));
  if (pixels >= width) {
    return BigInt(Math.ceil(height / Math.min(height, Math.max(1, Math.floor(pixels / width)))));
  }
  const narrowest = type === 'blur.surface' ? 1 : 2 * (2 * radius + 1);
  return BigInt(Math.ceil(width / Math.min(width, Math.max(pixels, narrowest)))) * BigInt(height);
}

/** What one entry's runner call holds, by the header's description of each path. */
function run(type: RegisteredFilterType, params: Params, raster: bigint, width: number, height: number) {
  switch (type) {
    case 'adjustment.invert':
      return { gpu: 3n * raster, cpu: raster, sliced: false };
    case 'blur.gaussian': {
      const taps = BigInt(gaussianWeights(params.radius).length);
      return { gpu: 5n * raster + 4n * taps, cpu: 4n * taps + raster, sliced: false };
    }
    case 'sharpen.unsharp-mask':
    case 'other.high-pass': {
      const taps = BigInt(gaussianWeights(params.radius).length);
      return { gpu: 5n * raster + 4n * taps, cpu: 4n * taps + 2n * raster, sliced: false };
    }
    case 'other.fringe-reduction':
      return { gpu: 11n * raster + 65_536n, cpu: 65_536n + raster, sliced: false };
    case 'noise.median':
    case 'blur.surface':
    case 'noise.dust-and-scratches': {
      const side = 2n * BigInt(params.radius) + 1n;
      const scratch = type === 'blur.surface' ? side * side * 16n + 2_048n : 4_096n + side * 4n;
      // One byte for each unit, to note which have run.
      return { gpu: 0n, cpu: 3n * raster + scratch + units(type, params.radius, width, height), sliced: true };
    }
    default:
      throw new Error(`the model does not know ${type}`);
  }
}

type Entry = { type: RegisteredFilterType; params: Params };

/** The model of one processor call over enabled entries (version 2) or `count` enabled Inverts (version 1). */
function model(
  version: 1 | 2,
  entries: readonly Entry[],
  count: number,
  width: number,
  height: number,
  selected: boolean
): Figures | Refusal {
  try {
    const pixels = safe(BigInt(width) * BigInt(height));
    const raster = safe(4n * pixels);
    const base = 3n * raster; // canvas, ImageData, staging
    const phases: bigint[] = [];
    const gpuRuns: bigint[] = [];
    if (version === 1) {
      if (count === 0) return { ok: true, cpuBytes: Number(raster), gpuBytes: 0, gpuChurnBytes: 0 };
      gpuRuns.push(raster + (selected ? pixels : 0n) + BigInt(Math.min(count, 2)) * raster + raster);
      phases.push(raster);
    } else {
      if (entries.length === 0) return { ok: true, cpuBytes: Number(raster), gpuBytes: 0, gpuChurnBytes: 0 };
      for (const [index, entry] of entries.entries()) {
        const one = run(entry.type, entry.params, raster, width, height);
        if (one.sliced && entries.length !== 1) return { ok: false, reason: 'no-live-path' };
        gpuRuns.push(one.gpu);
        phases.push(one.cpu + (index >= 1 ? raster : 0n));
      }
      if (selected) phases.push(2n * raster);
    }
    // A sliced run's input and output were computed before the call and stay offered while the mask is built.
    if (selected)
      phases.push(
        9n * pixels +
          (entries.some((entry) => run(entry.type, entry.params, raster, width, height).sliced) ? 2n * raster : 0n)
      );
    const cpu = safe(base + (selected ? pixels : 0n) + largest(phases));
    let churn = 0n;
    for (const gpu of gpuRuns) churn = safe(churn + gpu);
    return { ok: true, cpuBytes: Number(cpu), gpuBytes: Number(largest(gpuRuns)), gpuChurnBytes: Number(churn) };
  } catch (error) {
    if (error instanceof Overflow) return { ok: false, reason: 'overflow' };
    throw error;
  }
}

function seeded(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TYPES = registeredFilterTypes().filter((type) => type !== 'blur.box'); // Box Blur has no live path
const GRID_VALUE = (
  rand: () => number,
  schema: { min: number; max: number; step: number; type: string; decimals?: number }
) => {
  const steps = Math.round((schema.max - schema.min) / schema.step);
  const scale = schema.type === 'integer' ? 1 : schema.decimals === 1 ? 10 : 100;
  return Math.round((schema.min + Math.floor(rand() * (steps + 1)) * schema.step) * scale) / scale;
};
const paramsFor = (rand: () => number, type: RegisteredFilterType): Params => {
  const out: Params = {};
  for (const schema of getFilterDefinition(type).params) out[schema.key] = GRID_VALUE(rand, schema);
  return out;
};
const pick = <T>(rand: () => number, items: readonly T[]) => items[Math.floor(rand() * items.length)];

function plain(outcome: ReturnType<typeof planFilterPeak>): Figures | Refusal {
  if (!outcome.ok) return { ok: false, reason: outcome.reason };
  return { ok: true, cpuBytes: outcome.cpuBytes, gpuBytes: outcome.gpuBytes, gpuChurnBytes: outcome.gpuChurnBytes };
}

describe('planFilterPeak against a model of the peak', () => {
  const seeds = Number(process.env.PLAN_MODEL_SEEDS ?? 600);
  const base = Number(process.env.PLAN_MODEL_BASE ?? 1);

  it(`agrees over ${seeds} seeded requests, with and without a selection, version 1 and 2`, () => {
    for (let seed = base; seed < base + seeds; seed++) {
      const rand = seeded(seed);
      const version = pick(rand, [1, 2] as const);
      const type: RegisteredFilterType = version === 1 ? 'adjustment.invert' : pick(rand, TYPES);
      const params = version === 1 ? {} : paramsFor(rand, type);
      const side = () => (rand() < 0.7 ? 1 + Math.floor(rand() * 400) : 1 + Math.floor(rand() * 8000));
      const [width, height] = [side(), side()];
      const hasSelection = rand() < 0.5;
      const stackLength = rand() < 0.35 ? 1 : 1 + Math.floor(rand() * MAX_FILTER_STACK_LENGTH);
      const entries: Entry[] = Array.from({ length: stackLength }, () => ({ type, params }));
      const expected = model(version, version === 1 ? [] : entries, stackLength, width, height, hasSelection);
      const real = plain(planFilterPeak({ type, version, params, width, height, hasSelection, stackLength }));
      expect(
        real,
        `seed ${seed}: ${JSON.stringify({ type, version, params, width, height, hasSelection, stackLength })}`
      ).toEqual(expected);
    }
  });

  it('agrees on dimensions whose byte counts approach and pass 2^53', () => {
    const rand = seeded(7);
    for (let i = 0; i < 400; i++) {
      const version = pick(rand, [1, 2] as const);
      const exponent = 20 + Math.floor(rand() * 12);
      const width = 2 ** exponent + Math.floor(rand() * 3) - 1;
      const height = Math.max(
        1,
        Math.floor(2 ** (53 - exponent) / (2 + Math.floor(rand() * 30))) + Math.floor(rand() * 5) - 2
      );
      const hasSelection = rand() < 0.5;
      const stackLength = pick(rand, [1, 2, 16]);
      const request = {
        type: 'adjustment.invert',
        version,
        params: {},
        width,
        height,
        hasSelection,
        stackLength,
      } as const;
      const entries = Array.from({ length: stackLength }, () => ({ type: 'adjustment.invert' as const, params: {} }));
      expect(plain(planFilterPeak(request)), JSON.stringify(request)).toEqual(
        model(version, version === 1 ? [] : entries, stackLength, width, height, hasSelection)
      );
    }
  });

  it('puts the exact edge of the safe integers on the mask phase: 22N with a selection, 16N without', () => {
    const edge = (hasSelection: boolean, per: number) => {
      const width = Math.floor(Number.MAX_SAFE_INTEGER / per);
      const request = { type: 'adjustment.invert', params: {}, width, height: 1, hasSelection, stackLength: 1 };
      return [planFilterPeak(request), planFilterPeak({ ...request, width: width + 1 })] as const;
    };
    const [selectedAt, selectedOver] = edge(true, 22);
    expect(selectedAt).toMatchObject({ ok: true });
    expect(selectedOver).toMatchObject({ ok: false, reason: 'overflow' });
    const [plainAt, plainOver] = edge(false, 16);
    expect(plainAt).toMatchObject({ ok: true });
    expect(plainOver).toMatchObject({ ok: false, reason: 'overflow' });
  });

  it('never lowers a figure for a selection, and adds to the GPU only the version 1 mask texture', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = seeded(seed + 5000);
      const version = pick(rand, [1, 2] as const);
      const type: RegisteredFilterType = version === 1 ? 'adjustment.invert' : pick(rand, TYPES);
      const params = version === 1 ? {} : paramsFor(rand, type);
      const [width, height] = [1 + Math.floor(rand() * 600), 1 + Math.floor(rand() * 600)];
      const stackLength = pick(rand, [1, 1, 2]);
      const request = { type, version, params, width, height, stackLength };
      const without = planFilterPeak({ ...request, hasSelection: false });
      const withSelection = planFilterPeak({ ...request, hasSelection: true });
      if (!without.ok || !withSelection.ok) continue;
      expect(withSelection.cpuBytes, `seed ${seed}`).toBeGreaterThanOrEqual(without.cpuBytes);
      // Version 2 builds the coverage on the CPU. A version 1 stack uploads it as an R8UI texture, N bytes, as before.
      const maskTexture = version === 1 ? width * height : 0;
      expect(withSelection.gpuBytes, `seed ${seed}`).toBe(without.gpuBytes + maskTexture);
      expect(withSelection.gpuChurnBytes, `seed ${seed}`).toBe(without.gpuChurnBytes + maskTexture);
    }
  });
});

describe('the stack cap is checked before one entry is built', () => {
  const request = (stackLength: unknown, version?: 1 | 2) => ({
    type: 'adjustment.invert',
    version,
    params: {},
    width: 10,
    height: 10,
    hasSelection: false,
    stackLength,
  });

  function planWithoutBuildingEntries(stackLength: unknown, version?: 1 | 2) {
    const input = request(stackLength, version);
    // Keep the sentinel active only inside the planner. Vitest and its reporters also use Array.from.
    const from = vi.spyOn(Array, 'from').mockImplementation(() => {
      throw new RangeError('an entry per unit would be built');
    });
    try {
      const outcome = planFilterPeak(input);
      return { outcome, arrayFromCalls: from.mock.calls.length };
    } finally {
      from.mockRestore();
    }
  }

  it.each([1, 2] as const)('plans every length up to the cap, and none above it (version %i)', (version) => {
    for (const stackLength of [1, 2, MAX_FILTER_STACK_LENGTH - 1, MAX_FILTER_STACK_LENGTH]) {
      expect(planFilterPeak(request(stackLength, version)).ok, `length ${stackLength}`).toBe(true);
    }
    for (const stackLength of [
      MAX_FILTER_STACK_LENGTH + 1,
      MAX_FILTER_STACK_LENGTH + 2,
      65_536,
      2 ** 31,
      2 ** 32,
      2 ** 40,
      Number.MAX_SAFE_INTEGER,
    ]) {
      const { outcome, arrayFromCalls } = planWithoutBuildingEntries(stackLength, version);
      expect(outcome, `length ${stackLength}`).toMatchObject({ ok: false, reason: 'invalid-request' });
      expect(arrayFromCalls, `length ${stackLength}`).toBe(0);
    }
  });

  it.each([
    0,
    -1,
    -0,
    1.5,
    MAX_FILTER_STACK_LENGTH + 0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '16',
    null,
    undefined,
    16n,
    true,
    [],
    {},
  ])('refuses %s as not a stack length, building nothing', (stackLength) => {
    const { outcome, arrayFromCalls } = planWithoutBuildingEntries(stackLength);
    expect(outcome).toMatchObject({ ok: false, reason: 'invalid-request' });
    expect(arrayFromCalls).toBe(0);
  });
});

describe('a selection is planned at the worst phase of building it', () => {
  const N = 1000;
  const plan = (over: Record<string, unknown>) => {
    const outcome = planFilterPeak({
      type: 'adjustment.invert',
      params: {},
      width: 100,
      height: 10,
      hasSelection: true,
      stackLength: 1,
      ...over,
    });
    if (!outcome.ok) throw new Error(outcome.detail);
    return outcome;
  };

  it.each([1, 2] as const)('holds the coverage, two distance planes and the result: 10N (version %i)', (version) => {
    const selected = plan({ version });
    const building = selected.items.filter(({ scope }) => scope === 'mask');
    expect(building.map(({ bytes }) => bytes).sort((a, b) => a - b)).toEqual([N, 8 * N]);
    expect(selected.items.find(({ label }) => label === 'selection coverage mask')?.bytes).toBe(N);
    // Canvas, ImageData and staging, then the result and what building it holds.
    expect(selected.cpuBytes).toBe(12 * N + 10 * N);
  });

  it('is the largest phase only while a run is smaller: a big run or the end can outweigh it', () => {
    // High Pass holds 8N beyond its taps and the end holds 8N: both below 9N, so the mask phase decides.
    expect(plan({ type: 'other.high-pass', params: { radius: 1 } }).cpuBytes).toBe(22 * N);
    // Median holds its offered input and output (8N) while the mask is built: 13N + 17N.
    const median = plan({ type: 'noise.median', params: { radius: 2 } });
    const withoutSelection = plan({ type: 'noise.median', params: { radius: 2 }, hasSelection: false });
    expect(median.cpuBytes).toBeGreaterThanOrEqual(withoutSelection.cpuBytes + N);
    expect(median.cpuBytes).toBeGreaterThanOrEqual(30 * N);
  });

  it('adds nothing when no entry is enabled, since the processor returns before it builds the mask', () => {
    const stack = {
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'a', type: 'adjustment.invert', algo: 1, enabled: false, params: {} }],
    };
    const outcome = planFilterStackPeak({ stack, width: 100, height: 10, hasSelection: true });
    expect(outcome).toMatchObject({ ok: true, cpuBytes: 4 * N });
    if (outcome.ok) expect(outcome.items.some(({ scope }) => scope === 'mask')).toBe(false);
    const v1 = { version: 1, filters: [{ id: 'a', type: 'adjustment.invert', enabled: false }] };
    expect(planFilterStackPeak({ stack: v1, width: 100, height: 10, hasSelection: true })).toMatchObject({
      ok: true,
      cpuBytes: 4 * N,
    });
  });

  it('the 25 megapixel product target, 5000 x 5000, with a selection: 22N, 550,000,000 bytes', () => {
    const big = planFilterPeak({
      type: 'adjustment.invert',
      params: {},
      width: 5000,
      height: 5000,
      hasSelection: true,
      stackLength: 1,
    });
    expect(big).toMatchObject({ ok: true, cpuBytes: 550_000_000, gpuBytes: 300_000_000 });
    const none = planFilterPeak({
      type: 'adjustment.invert',
      params: {},
      width: 5000,
      height: 5000,
      hasSelection: false,
      stackLength: 1,
    });
    expect(none).toMatchObject({ ok: true, cpuBytes: 400_000_000 });
  });
});

describe('planFilterStackPeak against the same model', () => {
  it('agrees over seeded stacks of mixed filters, enabled and disabled, with and without a selection', () => {
    const seeds = Number(process.env.PLAN_MODEL_SEEDS ?? 600);
    for (let seed = 1; seed <= Math.min(seeds, 600); seed++) {
      const rand = seeded(seed + 90_000);
      const version = rand() < 0.3 ? 1 : 2;
      const length = Math.floor(rand() * 7);
      const filters = Array.from({ length }, (_, index) => {
        if (version === 1) return { id: `a${index}`, type: 'adjustment.invert', enabled: rand() < 0.8 };
        const type =
          rand() < 0.5
            ? pick(rand, ['adjustment.invert', 'blur.gaussian', 'sharpen.unsharp-mask', 'other.high-pass'] as const)
            : pick(rand, TYPES);
        return {
          id: `a${index}`,
          type,
          algo: getFilterDefinition(type).algo,
          enabled: rand() < 0.85,
          params: paramsFor(rand, type),
        };
      });
      const stack = version === 1 ? { version: 1, filters } : { version: 2, edge: 'clamp', filters };
      const [width, height] = [1 + Math.floor(rand() * 500), 1 + Math.floor(rand() * 500)];
      const hasSelection = rand() < 0.5;
      const enabled = filters.filter((entry) => entry.enabled);
      const entries: Entry[] = enabled.map((entry) => ({
        type: entry.type as RegisteredFilterType,
        params: ('params' in entry ? entry.params : undefined) ?? {},
      }));
      const expected = model(version === 1 ? 1 : 2, entries, enabled.length, width, height, hasSelection);
      expect(plain(planFilterStackPeak({ stack, width, height, hasSelection })), `seed ${seed}`).toEqual(expected);
    }
  });
});
