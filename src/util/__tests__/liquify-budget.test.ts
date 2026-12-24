import { describe, expect, it, vi } from 'vitest';

import * as brush from '../liquify-brush.ts';
import { applyLiquifyDab, minJacobianDeterminant, type LiquifyDab } from '../liquify-brush.ts';
import { denseFieldFromSparse } from '../liquify-field-adapter.ts';
import * as dense from '../liquify-field.ts';
import { createLiquifyField, pushStroke, type LiquifyField } from '../liquify-field.ts';
import * as tiled from '../liquify-tiled-field.ts';
import { FreezeMask, LIQUIFY_TILE_SIZE, SparseDisplacementField } from '../liquify-tiled-field.ts';

/**
 * Work and memory limits of the Liquify modules (PEWORK-1384). Every limit is injected small, and default limits are
 * checked by arithmetic on doubles whose storage throws when touched: no test here allocates a large buffer, and a
 * missing guard fails at once instead of running for minutes.
 */

const twirl = (x: number, y: number, radius: number, radians = 0.3): LiquifyDab => ({
  mode: 'twirl_cw',
  center: { x, y },
  radius,
  radians,
});
const push = (from: { x: number; y: number }, to: { x: number; y: number }, radius: number): LiquifyDab => ({
  mode: 'push',
  previousCenter: from,
  center: to,
  radius,
  strength: 0.9,
});

function hash(field: SparseDisplacementField): string {
  let value = 0x811c9dc5;
  const tiles = field.exportTiles();
  for (const key of [...tiles.keys()].sort()) {
    for (let i = 0; i < key.length; i++) value = Math.imul(value ^ key.charCodeAt(i), 0x01000193) >>> 0;
    const tile = tiles.get(key)!;
    for (const word of new Uint32Array(tile.buffer)) value = Math.imul(value ^ word, 0x01000193) >>> 0;
  }
  return `${tiles.size}:${value.toString(16)}`;
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A field whose first window read throws: reaching it means the dab was admitted. */
function admissionProbe(): SparseDisplacementField {
  const field = new SparseDisplacementField();
  vi.spyOn(field, 'readWindow').mockImplementation(() => {
    throw new Error('admitted');
  });
  return field;
}

describe('sparse tile budget', () => {
  it('defaults to exactly what any canvas inside the dense cap with sides up to 16384 px can need', () => {
    let most = 0;
    for (let columns = 1; columns <= 16384 / LIQUIFY_TILE_SIZE; columns++) {
      const narrowest = (columns - 1) * LIQUIFY_TILE_SIZE + 1;
      const tallest = Math.min(16384, Math.floor(dense.MAX_LIQUIFY_FIELD_PIXELS / narrowest));
      most = Math.max(most, columns * Math.ceil(tallest / LIQUIFY_TILE_SIZE));
    }
    expect(tiled.LIQUIFY_MAX_TILES).toBe(most);
    expect(new SparseDisplacementField().maxTiles).toBe(most);
    expect(new FreezeMask().maxTiles).toBe(most);
  });

  it('can be lowered but never raised, and NaN refuses instead of disabling the limit', () => {
    expect(new SparseDisplacementField({ maxTiles: 2 }).maxTiles).toBe(2);
    expect(new SparseDisplacementField({ maxTiles: Infinity }).maxTiles).toBe(tiled.LIQUIFY_MAX_TILES);
    expect(() => new SparseDisplacementField({ maxTiles: Number.NaN }).set(0, 0, 1, 1)).toThrow(
      tiled.LiquifyBudgetError
    );
  });

  it('refuses a set over the limit with a typed error, and still serves existing tiles and zero writes', () => {
    const field = new SparseDisplacementField({ maxTiles: 1 });
    field.set(0, 0, 1, 2);
    const before = hash(field);
    const error = caught(() => field.set(300, 0, 1, 1));
    expect(error).toBeInstanceOf(tiled.LiquifyBudgetError);
    expect(error).toBeInstanceOf(RangeError);
    expect(error).toMatchObject({ resource: 'tiles', requested: 2, limit: 1 });
    expect(hash(field)).toBe(before);
    field.set(300, 0, 0, 0);
    field.set(5, 5, 1, 1);
    expect(field.tileCount).toBe(1);
  });

  it('refuses a window write as a whole, counting only tiles that would hold data', () => {
    const field = new SparseDisplacementField({ maxTiles: 1 });
    const window = new Float32Array(4 * 1 * 2).fill(3);
    // Sites 254..257 straddle two tiles.
    expect(() => field.writeWindow(window, 254, 0, 4, 254, 0, 4, 1)).toThrow(tiled.LiquifyBudgetError);
    expect(field.tileCount).toBe(0);
    window.fill(0, 4);
    field.writeWindow(window, 254, 0, 4, 254, 0, 4, 1);
    expect(field.tileCount).toBe(1);
  });

  it('refuses an import over the limit and keeps the previous tiles', () => {
    const source = new SparseDisplacementField();
    source.set(0, 0, 1, 1);
    source.set(300, 0, 1, 1);
    const field = new SparseDisplacementField({ maxTiles: 1 });
    field.set(9, 9, 4, 4);
    const before = hash(field);
    expect(() => field.importTiles(source.exportTiles())).toThrow(tiled.LiquifyBudgetError);
    expect(hash(field)).toBe(before);
  });

  it('refuses a dense window larger than the whole tile budget, before allocating it', () => {
    const field = new SparseDisplacementField();
    const side = Math.ceil(Math.sqrt(320 * LIQUIFY_TILE_SIZE ** 2)) + 1;
    // Float32Array is replaced so that an unguarded request reports itself instead of taking 160 MiB.
    vi.stubGlobal(
      'Float32Array',
      class {
        constructor() {
          throw new Error('allocated');
        }
      }
    );
    try {
      expect(() => field.readWindow(0, 0, side, side)).toThrow(tiled.LiquifyBudgetError);
      expect(() => minJacobianDeterminant(field, 0, 0, side, side)).toThrow(tiled.LiquifyBudgetError);
      // A full dense-cap canvas plus the one-pixel Jacobian border stays readable.
      expect(() => minJacobianDeterminant(field, 0, 0, 4096, 4096)).toThrow('allocated');
      expect(() => minJacobianDeterminant(field, 0, 0, 16384, 1024)).toThrow('allocated');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('bounded geometry', () => {
  // Past 2^53 `x + 1 === x`, so a tile or pixel loop there never ends.
  it('refuses tiles and windows beyond the coordinate limit', () => {
    const field = new SparseDisplacementField();
    expect(() => field.set(1e300, 0, 1, 1)).toThrow(tiled.LiquifyBudgetError);
    expect(() => field.set(Number.NaN, 0, 1, 1)).toThrow(tiled.LiquifyBudgetError);
    const tile = new Float32Array(LIQUIFY_TILE_SIZE ** 2 * 2).fill(1);
    expect(() => field.importTiles(new Map([['1e300,0', tile]]))).toThrow(tiled.LiquifyBudgetError);
    expect(() => new FreezeMask().adjust(1e300, 0, 1)).toThrow(tiled.LiquifyBudgetError);
    expect(field.tileCount).toBe(0);
    expect(() => field.readWindow(1e300, 0, 1, 1)).toThrow(tiled.LiquifyBudgetError);
    expect(() => field.writeWindow(tile, 0, -1e300, 1, 0, -1e300, 1, 1)).toThrow(tiled.LiquifyBudgetError);
  });

  it('refuses a dab whose window lies beyond the limit, and skips it when the document clips it away', () => {
    const field = admissionProbe();
    expect(caught(() => applyLiquifyDab(field, twirl(1e300, 0, 10)))).toMatchObject({ resource: 'geometry' });
    expect(caught(() => applyLiquifyDab(field, twirl(2 ** 24, 0, 10)))).toMatchObject({ resource: 'geometry' });
    expect(() => applyLiquifyDab(field, twirl(2 ** 24 - 100, 0, 10))).toThrow('admitted');
    expect(applyLiquifyDab(field, twirl(1e300, 0, 10), { bounds: { width: 64, height: 64 } }).pixelsWritten).toBe(0);
  });

  it('refuses or clips a far freeze dab instead of looping over it', () => {
    const freeze = new FreezeMask();
    const dab: LiquifyDab = { mode: 'freeze', center: { x: 0, y: 1e300 }, radius: 10, strength: 1 };
    expect(caught(() => applyLiquifyDab(new SparseDisplacementField(), dab, { freeze }))).toMatchObject({
      resource: 'geometry',
    });
    const bounds = { width: 64, height: 64 };
    expect(applyLiquifyDab(new SparseDisplacementField(), dab, { freeze, bounds }).pixelsWritten).toBe(0);
    expect(freeze.tileCount).toBe(0);
  });
});

describe('dab admission', () => {
  it('refuses a push that runs out of tiles part-way before its first substep', () => {
    const field = new SparseDisplacementField({ maxTiles: 2 });
    applyLiquifyDab(field, twirl(100, 100, 20));
    const before = hash(field);
    const read = vi.spyOn(field, 'readWindow');
    // Three tiles along the drag: the first substeps fit, the last do not.
    const error = caught(() => applyLiquifyDab(field, push({ x: 100, y: 100 }, { x: 640, y: 100 }, 20)));
    expect(error).toMatchObject({ resource: 'tiles', requested: 3, limit: 2 });
    expect(read).not.toHaveBeenCalled();
    expect(hash(field)).toBe(before);
    // The same drag clipped to a document of two tiles is accepted.
    applyLiquifyDab(field, push({ x: 100, y: 100 }, { x: 640, y: 100 }, 20), { bounds: { width: 512, height: 256 } });
    expect(field.tileCount).toBe(2);
  });

  it('counts tiles the disk reaches, not the corners of its bounding box', () => {
    const field = new SparseDisplacementField({ maxTiles: 3 });
    // The box crosses both seams at 256, the disk stays clear of the tile at (1, 1).
    applyLiquifyDab(field, twirl(248, 248, 10));
    expect(field.tileCount).toBe(3);
  });

  it('still admits dabs that cannot add a tile when the field is full', () => {
    const field = new SparseDisplacementField({ maxTiles: 1 });
    applyLiquifyDab(field, twirl(128, 128, 20));
    const before = hash(field);
    const at = { center: { x: 256, y: 128 }, radius: 20 };
    for (const dab of [
      { ...at, mode: 'twirl_ccw', radians: 0 },
      { ...at, mode: 'pucker', rate: 0 },
      { ...at, mode: 'bloat', rate: 0 },
      { ...at, mode: 'smooth', rate: 0 },
      { ...at, mode: 'reconstruct', rate: 0.5 },
      { ...at, mode: 'push', previousCenter: { x: 200, y: 128 }, strength: 0 },
    ] as LiquifyDab[]) {
      expect(() => applyLiquifyDab(field, dab), dab.mode).not.toThrow();
      expect(hash(field), dab.mode).toBe(before);
    }
    expect(() => applyLiquifyDab(field, { ...at, mode: 'smooth', rate: 0.5 })).toThrow(tiled.LiquifyBudgetError);
  });

  it('refuses a freeze dab over the mask limit whole; thaw and zero strength need no tile', () => {
    const freeze = new FreezeMask({ maxTiles: 1 });
    const field = new SparseDisplacementField();
    const at = { center: { x: 256, y: 128 }, radius: 20 };
    expect(() => applyLiquifyDab(field, { ...at, mode: 'freeze', strength: 1 }, { freeze })).toThrow(
      tiled.LiquifyBudgetError
    );
    expect(freeze.tileCount).toBe(0);
    applyLiquifyDab(field, { ...at, mode: 'freeze', strength: 0 }, { freeze });
    applyLiquifyDab(field, { ...at, mode: 'thaw', strength: 1 }, { freeze });
    freeze.adjust(0, 0, 1);
    expect(() => freeze.adjust(256, 0, 1)).toThrow(tiled.LiquifyBudgetError);
    expect(freeze.tileCount).toBe(1);
  });

  it.each([
    ['maxPushSubsteps', { maxPushSubsteps: 4 }, brush.LiquifyPushBudgetError],
    ['maxPushWorkPixels', { maxPushWorkPixels: 5 * 30 * 30 - 1 }, brush.LiquifyPushBudgetError],
    ['maxRunPixels', { maxRunPixels: 5 * 30 * 30 - 1 }, tiled.LiquifyBudgetError],
    ['maxScratchBytes', { maxScratchBytes: 30 * 30 * 40 - 1 }, tiled.LiquifyBudgetError],
  ])('takes an injected %s, refuses one over it and admits exactly it', (name, limits, type) => {
    // Radius 10 plans 30 px windows; 4.5 substep lengths plan 5 substeps.
    const dab = push({ x: 50, y: 50 }, { x: 50 + (4.5 * 3.8) / 0.9, y: 50 }, 10);
    const field = new SparseDisplacementField();
    applyLiquifyDab(field, twirl(50, 50, 12));
    const before = hash(field);
    const read = vi.spyOn(field, 'readWindow');
    expect(caught(() => applyLiquifyDab(field, dab, { limits }))).toBeInstanceOf(type);
    expect(caught(() => applyLiquifyDab(field, dab, { limits: { [name]: Number.NaN } }))).toBeInstanceOf(type);
    expect(read).not.toHaveBeenCalled();
    expect(hash(field)).toBe(before);
    const exact = Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, value + 1]));
    expect(() => applyLiquifyDab(field, dab, { limits: exact })).not.toThrow();
  });

  it('cannot raise a limit by injection', () => {
    const limits = { maxPushSubsteps: Infinity, maxPushWorkPixels: Infinity, maxRunPixels: Infinity };
    const long = push({ x: 0, y: 0 }, { x: 1e6, y: 0 }, 1);
    expect(() => applyLiquifyDab(admissionProbe(), long, { limits })).toThrow(brush.LiquifyPushBudgetError);
    // 16 windows of 2058 px a side: 67.8 M pixels, inside the 2^27 plan and over the 2^26 that may run.
    const wide = push({ x: 0, y: 0 }, { x: (15.5 * 0.38 * 1024) / 0.9, y: 0 }, 1024);
    expect(caught(() => applyLiquifyDab(admissionProbe(), wide, { limits }))).toMatchObject({ resource: 'work' });
  });

  it('charges the run limit only for windows that touch the document', () => {
    const wide = push({ x: 0, y: 5000 }, { x: (15.5 * 0.38 * 1024) / 0.9, y: 5000 }, 1024);
    const result = applyLiquifyDab(new SparseDisplacementField(), wide, { bounds: { width: 64, height: 64 } });
    expect(result).toEqual({ pixelsWritten: 0, damping: 1 });
  });

  it('admits the largest brush across the whole diagonal of the largest document in one step', () => {
    const dab = push({ x: 0, y: 0 }, { x: 4095, y: 4095 }, brush.LIQUIFY_MAX_RADIUS);
    const bounds = { width: 4096, height: 4096 };
    expect(() => applyLiquifyDab(admissionProbe(), dab, { bounds })).toThrow('admitted');
    expect(brush.LIQUIFY_MAX_SCRATCH_BYTES).toBe((2 * 1024 + 10) ** 2 * 40);
  });

  it('runs an ordinary stroke across a 12 MP document with unchanged bytes', () => {
    const field = new SparseDisplacementField();
    const bounds = { width: 4000, height: 3000 };
    let previous = { x: 100, y: 100 };
    for (let k = 1; k <= 20; k++) {
      const center = { x: 100 + k * 190, y: 100 + k * 140 };
      applyLiquifyDab(field, push(previous, center, 40), { bounds });
      previous = center;
    }
    expect(hash(field)).toBe('32:c1b982e5');
  });
});

describe('no-op strokes', () => {
  it('leave displacements below the snap threshold alone when reconstruct has rate 0 or the pixel is frozen', () => {
    const field = new SparseDisplacementField();
    field.set(20, 20, 1 / 1024, 0);
    const before = hash(field);
    const dab = { mode: 'reconstruct', center: { x: 20, y: 20 }, radius: 8 } as const;
    const { pixelsWritten } = applyLiquifyDab(field, { ...dab, rate: 0 });
    expect(hash(field)).toBe(before);
    const freeze = new FreezeMask();
    freeze.adjust(20, 20, 1);
    applyLiquifyDab(field, { ...dab, rate: 1 }, { freeze });
    expect(hash(field)).toBe(before);
    // A real reconstruct still snaps it away, and reports the same footprint.
    expect(applyLiquifyDab(field, { ...dab, rate: 0.5 }).pixelsWritten).toBe(pixelsWritten);
    expect(field.tileCount).toBe(0);
  });
});

describe('dense field', () => {
  it('takes a lower pixel limit but never a higher one', () => {
    expect(() => createLiquifyField(5, 4, 19)).toThrow(RangeError);
    expect(createLiquifyField(5, 4, 20).data).toHaveLength(40);
    expect(() => createLiquifyField(5, 4, Number.NaN)).toThrow(RangeError);
    expect(() => createLiquifyField(4097, 4096, Infinity)).toThrow(RangeError);
  });

  it('materialises from sparse only within the injected limit', () => {
    const sparse = new SparseDisplacementField();
    sparse.set(3, 3, 1, 1);
    expect(() => denseFieldFromSparse(sparse, 5, 4, 19)).toThrow(/19 pixel field cap/);
    expect(denseFieldFromSparse(sparse, 5, 4, 20).dirty).toEqual({ x0: 3, y0: 3, x1: 4, y1: 4 });
  });

  it('finds a site outside the canvas before allocating the dense field', () => {
    const sparse = new SparseDisplacementField();
    sparse.set(3, 3, 1, 1);
    // With no room for the field either, the message says which check ran first.
    expect(() => denseFieldFromSparse(sparse, 3, 4, 0)).toThrow(/outside the 3x4 canvas/);
  });

  it('refuses a stroke whose dabs visit more pixels than the limit, before the first dab', () => {
    const field = createLiquifyField(32, 32);
    const stroke = { radius: 4, spacing: 1 };
    // Two dabs centred at x = 14 and 18, y = 16: 8 x 8 pixels each.
    const run = (maxWorkPixels: number) =>
      pushStroke(field, { x: 10, y: 16 }, { x: 18, y: 16 }, { ...stroke, maxWorkPixels });
    expect(() => run(127)).toThrow(RangeError);
    expect(() => run(Number.NaN)).toThrow(RangeError);
    expect(field.dirty).toBeNull();
    expect(dense.isIdentityField(field)).toBe(true);
    run(128);
    expect(field.dirty).toEqual({ x0: 10, y0: 12, x1: 22, y1: 20 });
  });

  it('bounds stroke work by default, and admits a default-spacing stroke of any radius on the largest canvas', () => {
    const field = {
      width: 4096,
      height: 4096,
      dirty: null,
      get data(): Float32Array {
        throw new Error('admitted');
      },
    } as LiquifyField;
    const corner = { x: 4096, y: 4096 };
    for (const radius of [6, 20, 300, 1024, 1449, 1800, 2047, 2048, 3000, 6000, 65536]) {
      expect(() => pushStroke(field, { x: 0, y: 0 }, corner, { radius }), `radius ${radius}`).toThrow('admitted');
    }
    const fine = { radius: 2048, spacing: 0.01, maxWorkPixels: Infinity };
    expect(() => pushStroke(field, { x: 0, y: 0 }, corner, fine)).toThrow(/pixels/);
  });
});

describe('findings from the second review', () => {
  const thaw: LiquifyDab = { mode: 'thaw', center: { x: 256, y: 256 }, radius: 20, strength: 1, density: -1 };
  const freeze: LiquifyDab = { mode: 'freeze', center: { x: 0, y: 0 }, radius: 20, strength: 1 };

  it('never allocates from a thaw dab, whatever its density', () => {
    const mask = new FreezeMask({ maxTiles: 1 });
    applyLiquifyDab(new SparseDisplacementField(), thaw, { freeze: mask });
    expect(mask.tileCount).toBe(0);
  });

  it.each([1, Number.NaN])('holds a freeze dab to the lowered run limit %s', (maxRunPixels) => {
    const mask = new FreezeMask();
    const run = () =>
      applyLiquifyDab(new SparseDisplacementField(), freeze, { freeze: mask, limits: { maxRunPixels } });
    expect(run).toThrow(tiled.LiquifyBudgetError);
    expect(mask.tileCount).toBe(0);
  });

  it('refuses the tile that would reach past the coordinate limit', () => {
    const field = new SparseDisplacementField();
    const last = 2 ** 24 / LIQUIFY_TILE_SIZE;
    const tile = new Float32Array(LIQUIFY_TILE_SIZE * LIQUIFY_TILE_SIZE * 2);
    expect(() => field.set(2 ** 24 + 255, 0, 1, 1)).toThrow(tiled.LiquifyBudgetError);
    expect(() => field.importTiles(new Map([[`${last},0`, tile]]))).toThrow(tiled.LiquifyBudgetError);
    expect(() => field.set(-(2 ** 24), 0, 1, 1)).not.toThrow();
  });
});
