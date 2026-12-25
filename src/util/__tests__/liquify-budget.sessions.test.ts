/**
 * Liquify limits (PEWORK-1384): what the injected-limit tests in `liquify-budget.test.ts` do not pin.
 *
 * 1. Valid sessions are byte-identical to the code before the limits existed. Seeded random sessions of all nine brush
 *    modes (with a freeze mask and document bounds) are run and their displacement tiles and mask hashed. The expected
 *    hashes were recorded by running the same sessions on the modules as they were before PEWORK-1384, and are
 *    checked here against the current ones. Sessions on which the old code differs on purpose are left out of the
 *    table: a reconstruct dab used to snap a displacement smaller than 1/512 px to zero even on a frozen pixel or
 *    with rate 0, and now leaves it alone (`liquify-budget.test.ts` pins that case).
 * 2. A refused dab, stroke or materialisation never allocates a buffer: the typed-array constructors are watched, and
 *    a refusal must happen before any array over 4096 elements is made, while the field and mask stay as they were.
 * 3. The exact edges of the limits: the coordinate limit for a tile, a window, and a dab (admitted at the limit,
 *    refused one pixel past it), the run limit of a freeze dab (admitted at exactly its box area, refused one
 *    pixel less), a mask that exactly fits its tile budget, and the density a freeze dab is held to.
 * 4. Every non-finite or out-of-range input to every brush mode is refused up front with a RangeError and leaves the
 *    field untouched.
 *
 * Kills (found by mutation, 65 mutants of the four modules): the ones the card's own tests let through are a field
 * write that does not count the tiles the field already holds, a mask that allocates a tile for a thaw or a zero
 * write, a twirl, pucker or bloat dab that does not reserve the tiles it adds, and a dense stroke work limit that is
 * doubled. Also killed here, in addition to the card's tests: a dab position check missing or ignoring the window side
 * (in the displacement path and the freeze path), a tile position check that ignores the last pixel of a tile, a
 * window position check missing from a read or a write, a freeze dab that skips, raises or ignores a lowered run
 * limit, one that does not clamp density, one that reserves tiles when thawing, a push whose substep centres shift,
 * and an admission check that moves after the first allocation. A missing position check makes some of these
 * mutants loop instead of fail (the 1e300 cases cannot be interrupted), which is still a detection but a slow one.
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { applyLiquifyDab, LIQUIFY_MAX_RADIUS, type LiquifyDab, type LiquifyDabOptions } from '../liquify-brush.ts';
import { denseFieldFromSparse } from '../liquify-field-adapter.ts';
import { createLiquifyField, pushStroke, type LiquifyField } from '../liquify-field.ts';
import { FreezeMask, LiquifyBudgetError, LIQUIFY_TILE_SIZE, SparseDisplacementField } from '../liquify-tiled-field.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Session = { width: number; height: number; dabs: LiquifyDab[] };

function makeSession(seed: number): Session {
  const r = rng(seed * 7919 + 13);
  const width = 40 + Math.floor(r() * 120);
  const height = 40 + Math.floor(r() * 100);
  const modes = [
    'push',
    'twirl_cw',
    'twirl_ccw',
    'pucker',
    'bloat',
    'reconstruct',
    'smooth',
    'freeze',
    'thaw',
  ] as const;
  const dabs: LiquifyDab[] = [];
  const count = 6 + Math.floor(r() * 10);
  for (let i = 0; i < count; i++) {
    const mode = modes[Math.floor(r() * modes.length)];
    const radius = 4 + r() * 30;
    const x = r() * (width + 20) - 10;
    const y = r() * (height + 20) - 10;
    const base = { center: { x, y }, radius, ...(r() < 0.3 ? { density: r() } : {}) };
    if (mode === 'push') {
      dabs.push({
        ...base,
        mode,
        previousCenter: { x: x - (r() - 0.5) * radius * 1.5, y: y - (r() - 0.5) * radius * 1.5 },
        strength: 0.2 + r() * 0.8,
      });
    } else if (mode === 'twirl_cw' || mode === 'twirl_ccw') dabs.push({ ...base, mode, radians: r() * 0.6 });
    else if (mode === 'pucker' || mode === 'bloat') dabs.push({ ...base, mode, rate: r() * 0.3 });
    else if (mode === 'reconstruct' || mode === 'smooth') {
      dabs.push({ ...base, mode, rate: r() < 0.15 ? 0 : r() < 0.5 ? 1 : r() * 0.8 });
    } else dabs.push({ ...base, mode, strength: r() < 0.5 ? 1 : r() });
  }
  return { width, height, dabs };
}

function fnv(start: number, words: Iterable<number>): number {
  let value = start;
  for (const word of words) value = Math.imul(value ^ word, 0x01000193) >>> 0;
  return value;
}

function runSession(session: Session) {
  const field = new SparseDisplacementField();
  const mask = new FreezeMask();
  const bounds = { width: session.width, height: session.height };
  for (const dab of session.dabs) applyLiquifyDab(field, dab, { freeze: mask, bounds });
  let hash = 0x811c9dc5;
  const tiles = field.exportTiles();
  for (const key of [...tiles.keys()].sort()) {
    hash = fnv(
      hash,
      [...key].map((character) => character.charCodeAt(0))
    );
    hash = fnv(hash, new Uint32Array(tiles.get(key)!.buffer));
  }
  const samples: number[] = [];
  for (let y = 0; y < session.height; y++) {
    for (let x = 0; x < session.width; x++) samples.push(Math.round(mask.get(x, y) * 255));
  }
  return `${tiles.size}:${fnv(hash, samples).toString(16)}`;
}

/** Recorded on the modules as they were before PEWORK-1384, for sessions on which old and new agree. */
const BEFORE_THE_LIMITS: Record<number, string> = {
  1: '1:a1b93c9c',
  2: '1:e480ce21',
  4: '1:89d41007',
  5: '1:a8c5c368',
  6: '1:182d62e7',
  7: '1:4ce3e4c6',
  9: '1:d68015f4',
  10: '1:29eb5e41',
  11: '1:b098977b',
  12: '1:41a5512b',
  13: '1:793dc48d',
  14: '1:815ca931',
  15: '1:2d997b49',
  16: '1:8464c514',
  17: '1:e3811584',
  18: '1:18c4409e',
  20: '1:5a2a7aa',
  21: '1:f4211e9b',
  22: '1:8571f447',
  23: '1:2c79d5b0',
  24: '1:f608d3a',
  25: '1:4cb4c21e',
  26: '1:e6f0cc05',
  27: '1:f6da13ae',
};

describe('valid sessions are unchanged by the limits', () => {
  it.each(Object.entries(BEFORE_THE_LIMITS))(
    'seeded session %s gives the same displacement and mask bytes',
    (seed, expected) => {
      expect(runSession(makeSession(Number(seed)))).toBe(expected);
    }
  );

  it('covers all nine brush modes', () => {
    const seen = new Set(
      Object.keys(BEFORE_THE_LIMITS).flatMap((seed) => makeSession(Number(seed)).dabs.map((dab) => dab.mode))
    );
    expect([...seen].sort()).toEqual(
      ['bloat', 'freeze', 'pucker', 'push', 'reconstruct', 'smooth', 'thaw', 'twirl_ccw', 'twirl_cw'].sort()
    );
  });
});

/** Watches the typed-array constructors the Liquify modules use and records any array over `limit` elements. */
function watchAllocations(limit = 4096): { big: string[] } {
  const big: string[] = [];
  type Constructor = new (...args: unknown[]) => object;
  for (const name of ['Float32Array', 'Float64Array', 'Int32Array', 'Uint8Array'] as const) {
    const Original = globalThis[name] as unknown as Constructor;
    vi.stubGlobal(
      name,
      class extends Original {
        constructor(...args: unknown[]) {
          if (typeof args[0] === 'number' && args[0] > limit) big.push(`${name}(${args[0]})`);
          super(...args);
        }
      }
    );
  }
  return { big };
}

function hashOf(field: SparseDisplacementField): string {
  const tiles = field.exportTiles();
  let hash = 0x811c9dc5;
  for (const key of [...tiles.keys()].sort())
    hash = fnv(
      fnv(
        hash,
        [...key].map((c) => c.charCodeAt(0))
      ),
      new Uint32Array(tiles.get(key)!.buffer)
    );
  return `${tiles.size}:${hash.toString(16)}`;
}

function maskHash(mask: FreezeMask, width: number, height: number): string {
  const samples: number[] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) samples.push(Math.round(mask.get(x, y) * 255));
  return `${mask.tileCount}:${fnv(0x811c9dc5, samples).toString(16)}`;
}

const twirl = (x: number, y: number, radius: number): LiquifyDab => ({
  mode: 'twirl_cw',
  center: { x, y },
  radius,
  radians: 0.3,
});
const push = (from: { x: number; y: number }, to: { x: number; y: number }, radius: number): LiquifyDab => ({
  mode: 'push',
  previousCenter: from,
  center: to,
  radius,
  strength: 0.9,
});

describe('a refused request allocates no buffer and changes nothing', () => {
  it('refuses a dab, a push and a freeze dab before any window, scratch or tile array exists', () => {
    const field = new SparseDisplacementField({ maxTiles: 2 });
    applyLiquifyDab(field, twirl(100, 100, 30));
    const before = hashOf(field);
    const mask = new FreezeMask({ maxTiles: 1 });
    // Guards that are missing must fail at once, not loop: a field and a mask that complain when they are reached.
    const probe = admissionProbe();
    const reached = new FreezeMask();
    vi.spyOn(reached, 'adjust').mockImplementation(() => {
      throw new Error('reached the mask');
    });
    // Radius 30 plans windows of 70 x 70 pixels, 9800 floats: far over the 4096 watched for.
    const watch = watchAllocations(4096);
    const outcomes = [
      () => applyLiquifyDab(probe, twirl(1e300, 0, 30)),
      () => applyLiquifyDab(field, push({ x: 100, y: 100 }, { x: 640, y: 100 }, 30)),
      () => applyLiquifyDab(field, push({ x: 0, y: 0 }, { x: 5000, y: 0 }, 30), { limits: { maxScratchBytes: 100 } }),
      () => applyLiquifyDab(field, push({ x: 0, y: 0 }, { x: 5000, y: 0 }, 30), { limits: { maxRunPixels: 100 } }),
      () => applyLiquifyDab(field, push({ x: 0, y: 0 }, { x: 5000, y: 0 }, 30), { limits: { maxPushSubsteps: 3 } }),
      () =>
        applyLiquifyDab(
          field,
          { mode: 'freeze', center: { x: 256, y: 128 }, radius: 20, strength: 1 },
          { freeze: mask }
        ),
      () =>
        applyLiquifyDab(
          field,
          { mode: 'freeze', center: { x: 0, y: 1e300 }, radius: 10, strength: 1 },
          { freeze: reached }
        ),
    ];
    for (const [index, outcome] of outcomes.entries()) expect(outcome, `request ${index}`).toThrow(RangeError);
    vi.unstubAllGlobals();
    expect(watch.big).toEqual([]);
    expect(hashOf(field)).toBe(before);
    expect(mask.tileCount).toBe(0);
  });

  it('refuses a materialisation or a field before the dense array exists', () => {
    const outside = new SparseDisplacementField();
    outside.set(1500, 3, 1, 1);
    const inside = new SparseDisplacementField();
    inside.set(3, 3, 1, 1);
    // A 1000 x 1000 dense field is two million floats; a sparse tile window is 131072.
    const watch = watchAllocations(200_000);
    expect(() => denseFieldFromSparse(outside, 1000, 1000)).toThrow(RangeError);
    expect(() => denseFieldFromSparse(inside, 1000, 1000, 5)).toThrow(RangeError);
    expect(() => createLiquifyField(5000, 5000)).toThrow(RangeError);
    expect(() => createLiquifyField(1000, 1000, Number.NaN)).toThrow(RangeError);
    vi.unstubAllGlobals();
    expect(watch.big).toEqual([]);
    expect(denseFieldFromSparse(inside, 1000, 1000).dirty).toEqual({ x0: 3, y0: 3, x1: 4, y1: 4 });
  });

  it('refuses every mode that can add a tile before reading a window, when the field is full', () => {
    const at = { center: { x: 700, y: 100 }, radius: 20 };
    for (const dab of [
      { ...at, mode: 'twirl_cw', radians: 0.3 },
      { ...at, mode: 'twirl_ccw', radians: 0.3 },
      { ...at, mode: 'pucker', rate: 0.2 },
      { ...at, mode: 'bloat', rate: 0.2 },
      { ...at, mode: 'smooth', rate: 0.5 },
      { ...at, mode: 'push', previousCenter: { x: 680, y: 100 }, strength: 0.9 },
    ] as LiquifyDab[]) {
      const field = new SparseDisplacementField({ maxTiles: 1 });
      applyLiquifyDab(field, twirl(100, 100, 20));
      const before = hashOf(field);
      const read = vi.spyOn(field, 'readWindow');
      let error: unknown;
      try {
        applyLiquifyDab(field, dab);
      } catch (thrown) {
        error = thrown;
      }
      expect(error, dab.mode).toMatchObject({ resource: 'tiles', limit: 1 });
      expect(read, dab.mode).not.toHaveBeenCalled();
      expect(hashOf(field), dab.mode).toBe(before);
    }
  });

  it('reports which budget refused: tiles, scratch, work, geometry', () => {
    const field = new SparseDisplacementField({ maxTiles: 2 });
    applyLiquifyDab(field, twirl(100, 100, 20));
    const resource = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error instanceof LiquifyBudgetError ? error.resource : String(error);
      }
      return 'admitted';
    };
    expect(resource(() => applyLiquifyDab(field, push({ x: 100, y: 100 }, { x: 640, y: 100 }, 20)))).toBe('tiles');
    expect(resource(() => applyLiquifyDab(field, twirl(100, 100, 20), { limits: { maxScratchBytes: 100 } }))).toBe(
      'scratch'
    );
    expect(resource(() => applyLiquifyDab(field, twirl(100, 100, 20), { limits: { maxRunPixels: 100 } }))).toBe('work');
    expect(resource(() => applyLiquifyDab(field, twirl(2 ** 24, 100, 20)))).toBe('geometry');
  });
});

/** A field whose first window read throws: reaching it means the dab was admitted. */
function admissionProbe(): SparseDisplacementField {
  const field = new SparseDisplacementField();
  vi.spyOn(field, 'readWindow').mockImplementation(() => {
    throw new Error('admitted');
  });
  return field;
}

describe('the exact edges of the limits', () => {
  const LIMIT = 2 ** 24;

  it('admits a dab whose window ends on the coordinate limit and refuses one pixel more, on every side', () => {
    // A radius of 10 plans a window side of ceil(20) + 8 + 2 = 30.
    for (const [x, y] of [
      [LIMIT - 30, 0],
      [-(LIMIT - 30), 0],
      [0, LIMIT - 30],
      [0, -(LIMIT - 30)],
    ]) {
      expect(() => applyLiquifyDab(admissionProbe(), twirl(x, y, 10)), `at ${x},${y}`).toThrow('admitted');
    }
    for (const [x, y] of [
      [LIMIT - 29, 0],
      [-(LIMIT - 29), 0],
      [0, LIMIT - 29],
      [0, -(LIMIT - 29)],
    ]) {
      expect(() => applyLiquifyDab(admissionProbe(), twirl(x, y, 10)), `at ${x},${y}`).toThrow(LiquifyBudgetError);
    }
    // A freeze dab is held to the same position.
    const mask = new FreezeMask();
    const freeze = (x: number): LiquifyDab => ({ mode: 'freeze', center: { x, y: 0 }, radius: 10, strength: 0 });
    expect(() => applyLiquifyDab(new SparseDisplacementField(), freeze(LIMIT - 30), { freeze: mask })).not.toThrow();
    expect(() => applyLiquifyDab(new SparseDisplacementField(), freeze(LIMIT - 29), { freeze: mask })).toThrow(
      LiquifyBudgetError
    );
  });

  it('admits the last pixel of the last tile under the limit and refuses the first pixel past it, for a field, a mask and an import', () => {
    const last = LIMIT - 1;
    const field = new SparseDisplacementField();
    expect(() => field.set(last, 0, 1, 1)).not.toThrow();
    expect(() => field.set(0, last, 1, 1)).not.toThrow();
    expect(() => field.set(LIMIT, 0, 1, 1)).toThrow(LiquifyBudgetError);
    expect(() => field.set(0, LIMIT, 1, 1)).toThrow(LiquifyBudgetError);
    expect(() => field.set(-LIMIT, 0, 1, 1)).not.toThrow();
    expect(() => field.set(-LIMIT - 1, 0, 1, 1)).toThrow(LiquifyBudgetError);
    const mask = new FreezeMask();
    expect(() => mask.adjust(last, 0, 1)).not.toThrow();
    expect(() => mask.adjust(LIMIT, 0, 1)).toThrow(LiquifyBudgetError);
    expect(() => mask.adjust(-LIMIT, 0, 1)).not.toThrow();
    expect(() => mask.adjust(-LIMIT - 1, 0, 1)).toThrow(LiquifyBudgetError);
    const tile = new Float32Array(LIQUIFY_TILE_SIZE ** 2 * 2).fill(1);
    const lastTile = LIMIT / LIQUIFY_TILE_SIZE;
    const imported = new SparseDisplacementField();
    expect(() => imported.importTiles(new Map([[`${lastTile - 1},0`, tile]]))).not.toThrow();
    expect(() => imported.importTiles(new Map([[`${lastTile},0`, tile]]))).toThrow(LiquifyBudgetError);
    expect(() => imported.importTiles(new Map([[`${-lastTile},0`, tile]]))).not.toThrow();
    expect(() => imported.importTiles(new Map([[`${-lastTile - 1},0`, tile]]))).toThrow(LiquifyBudgetError);
  });

  it('admits a window that ends on the coordinate limit and refuses one that reaches past it, for a read and a write', () => {
    const field = new SparseDisplacementField();
    expect(() => field.readWindow(LIMIT - 2, 0, 2, 1)).not.toThrow();
    expect(() => field.readWindow(LIMIT - 1, 0, 2, 1)).toThrow(LiquifyBudgetError);
    expect(() => field.readWindow(0, LIMIT - 2, 1, 2)).not.toThrow();
    expect(() => field.readWindow(0, LIMIT - 1, 1, 2)).toThrow(LiquifyBudgetError);
    expect(() => field.readWindow(-LIMIT, 0, 1, 1)).not.toThrow();
    expect(() => field.readWindow(-LIMIT - 1, 0, 1, 1)).toThrow(LiquifyBudgetError);
    const window = new Float32Array(4);
    expect(() => field.writeWindow(window, LIMIT - 2, 0, 2, LIMIT - 2, 0, 2, 1)).not.toThrow();
    expect(() => field.writeWindow(window, LIMIT - 1, 0, 2, LIMIT - 1, 0, 2, 1)).toThrow(LiquifyBudgetError);
    expect(() => field.writeWindow(window, 0, LIMIT - 1, 1, 0, LIMIT - 1, 1, 2)).toThrow(LiquifyBudgetError);
  });

  it('holds a freeze dab to its own box: admitted at exactly its area, refused one pixel less, clipped box included', () => {
    const dab: LiquifyDab = { mode: 'freeze', center: { x: 50, y: 50 }, radius: 10, strength: 1 };
    const run = (maxRunPixels: number, bounds?: LiquifyDabOptions['bounds'], at = dab) => {
      const mask = new FreezeMask();
      const attempt = () =>
        applyLiquifyDab(new SparseDisplacementField(), at, { freeze: mask, bounds, limits: { maxRunPixels } });
      return { attempt, mask };
    };
    // Box 40..60 on both axes: 21 x 21.
    expect(run(441).attempt).not.toThrow();
    const refused = run(440);
    expect(refused.attempt).toThrow(LiquifyBudgetError);
    expect(refused.mask.tileCount).toBe(0);
    // Clipped to a document the box is 0..10 on both axes: 11 x 11.
    const corner: LiquifyDab = { ...dab, center: { x: 0, y: 0 } };
    expect(run(121, { width: 100, height: 100 }, corner).attempt).not.toThrow();
    expect(run(120, { width: 100, height: 100 }, corner).attempt).toThrow(LiquifyBudgetError);
  });

  it('counts the tiles a field already holds when a window write needs more, and admits a write that exactly fits', () => {
    const field = new SparseDisplacementField({ maxTiles: 2 });
    field.set(0, 0, 1, 1);
    const window = new Float32Array(4 * 1 * 2).fill(3);
    // Sites 510..513 straddle tiles 1 and 2, neither held: three tiles in all, one too many.
    expect(() => field.writeWindow(window, 510, 0, 4, 510, 0, 4, 1)).toThrow(LiquifyBudgetError);
    expect(field.tileCount).toBe(1);
    // Sites 254..257 straddle tile 0, held, and tile 1: two tiles in all.
    field.writeWindow(window, 254, 0, 4, 254, 0, 4, 1);
    expect(field.tileCount).toBe(2);
  });

  it('lets a full mask take a thaw dab, a zero-strength dab and a zero or negative adjust over tiles it does not hold', () => {
    const mask = new FreezeMask({ maxTiles: 1 });
    mask.adjust(0, 0, 1);
    const before = maskHash(mask, 600, 300);
    const field = new SparseDisplacementField();
    const at = { center: { x: 300, y: 128 }, radius: 20 };
    for (const dab of [
      { ...at, mode: 'thaw', strength: 1 },
      { ...at, mode: 'thaw', strength: 1, density: -1 },
      { ...at, mode: 'freeze', strength: 0 },
    ] as LiquifyDab[]) {
      expect(() => applyLiquifyDab(field, dab, { freeze: mask }), JSON.stringify(dab)).not.toThrow();
    }
    expect(() => mask.adjust(300, 0, -1)).not.toThrow();
    expect(() => mask.adjust(300, 0, 0)).not.toThrow();
    // Not even the coordinate limit applies to a write that cannot change anything.
    expect(() => mask.adjust(2 ** 24 + 1000, 0, -1)).not.toThrow();
    expect(maskHash(mask, 600, 300)).toBe(before);
    expect(mask.tileCount).toBe(1);
  });

  it('fits a freeze dab to a mask that has exactly the tiles it needs', () => {
    const dab: LiquifyDab = { mode: 'freeze', center: { x: 256, y: 128 }, radius: 20, strength: 1 };
    const mask = new FreezeMask({ maxTiles: 2 });
    applyLiquifyDab(new SparseDisplacementField(), dab, { freeze: mask });
    expect(mask.tileCount).toBe(2);
    // The same dab on tiles that are already there needs no more.
    expect(() => applyLiquifyDab(new SparseDisplacementField(), dab, { freeze: mask })).not.toThrow();
    expect(mask.tileCount).toBe(2);
  });

  it('holds the density of a freeze or thaw dab to 0..1, as every other mode is', () => {
    const read = (density: number, mode: 'freeze' | 'thaw' = 'freeze') => {
      const mask = new FreezeMask();
      applyLiquifyDab(
        new SparseDisplacementField(),
        { mode: 'freeze', center: { x: 20, y: 20 }, radius: 12, strength: 0.6 },
        { freeze: mask }
      );
      applyLiquifyDab(
        new SparseDisplacementField(),
        { mode, center: { x: 22, y: 20 }, radius: 12, strength: 0.5, density },
        { freeze: mask }
      );
      return maskHash(mask, 48, 48);
    };
    expect(read(2)).toBe(read(1));
    expect(read(-1)).toBe(read(0));
    expect(read(Number.MAX_VALUE)).toBe(read(1));
    expect(read(-5, 'thaw')).toBe(read(0, 'thaw'));
    expect(read(0.5)).not.toBe(read(1));
  });
});

describe('every brush mode refuses non-finite and out-of-range input up front', () => {
  const valid: Record<string, LiquifyDab> = {
    push: { mode: 'push', center: { x: 30, y: 30 }, previousCenter: { x: 20, y: 30 }, radius: 10, strength: 0.5 },
    twirl_cw: { mode: 'twirl_cw', center: { x: 30, y: 30 }, radius: 10, radians: 0.3 },
    twirl_ccw: { mode: 'twirl_ccw', center: { x: 30, y: 30 }, radius: 10, radians: 0.3 },
    pucker: { mode: 'pucker', center: { x: 30, y: 30 }, radius: 10, rate: 0.2 },
    bloat: { mode: 'bloat', center: { x: 30, y: 30 }, radius: 10, rate: 0.2 },
    reconstruct: { mode: 'reconstruct', center: { x: 30, y: 30 }, radius: 10, rate: 0.5 },
    smooth: { mode: 'smooth', center: { x: 30, y: 30 }, radius: 10, rate: 0.5 },
    freeze: { mode: 'freeze', center: { x: 30, y: 30 }, radius: 10, strength: 0.5 },
    thaw: { mode: 'thaw', center: { x: 30, y: 30 }, radius: 10, strength: 0.5 },
  };

  it.each(Object.entries(valid))('%s', (mode, dab) => {
    const field = admissionProbe();
    const mask = new FreezeMask();
    const apply = (changed: unknown, options: LiquifyDabOptions = {}) =>
      applyLiquifyDab(field, changed as LiquifyDab, { freeze: mask, ...options });
    // The valid dab gets as far as the field (or the mask for freeze and thaw).
    if (mode === 'freeze' || mode === 'thaw') expect(() => apply(dab)).not.toThrow();
    else expect(() => apply(dab)).toThrow('admitted');
    const maskTiles = mask.tileCount;
    const badNumbers = [Number.NaN, Infinity, -Infinity];
    const paths: string[][] = [['radius'], ['center', 'x'], ['center', 'y'], ['density']];
    if (mode === 'push') paths.push(['previousCenter', 'x'], ['previousCenter', 'y'], ['strength']);
    else if (mode === 'twirl_cw' || mode === 'twirl_ccw') paths.push(['radians']);
    else if (mode === 'freeze' || mode === 'thaw') paths.push(['strength']);
    else paths.push(['rate']);
    for (const path of paths) {
      for (const bad of badNumbers) {
        const changed = structuredClone(dab) as Record<string, unknown>;
        let target = changed;
        for (const key of path.slice(0, -1)) target = target[key] as Record<string, unknown>;
        target[path[path.length - 1]] = bad;
        expect(() => apply(changed), `${mode} ${path.join('.')} = ${bad}`).toThrow(RangeError);
      }
    }
    for (const radius of [0, -1, -1e-9, LIQUIFY_MAX_RADIUS + 1, 1e300]) {
      expect(() => apply({ ...dab, radius }), `${mode} radius ${radius}`).toThrow(RangeError);
    }
    for (const bounds of [
      { width: Number.NaN, height: 10 },
      { width: 10, height: Infinity },
      { width: -1, height: 10 },
      { width: 10, height: -1 },
    ]) {
      expect(() => apply(dab, { bounds }), `${mode} bounds ${JSON.stringify(bounds)}`).toThrow(RangeError);
    }
    expect(mask.tileCount).toBe(maskTiles);
  });
});

describe('the default work limit of a dense stroke', () => {
  // A field whose data is never allocated: a stroke that is admitted reaches `data` and throws 'admitted'.
  const largest = {
    width: 4096,
    height: 4096,
    dirty: null,
    get data(): Float32Array {
      throw new Error('admitted');
    },
  } as LiquifyField;
  const across = (spacing: number) =>
    pushStroke(largest, { x: 0, y: 2048 }, { x: 4096, y: 2048 }, { radius: 1024, spacing });

  it('refuses a stroke of about 310 million pixels and admits one of about 200 million, around the 2^28 limit', () => {
    // With a radius of 1024 a dab covers about four million pixels, so 80 dabs (spacing 0.05) are over 2^28 = 268 M
    // and 51 dabs (spacing 0.08) are under it.
    expect(() => across(0.05)).toThrow(/pixels/);
    expect(() => across(0.08)).toThrow('admitted');
  });
});
