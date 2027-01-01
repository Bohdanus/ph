/**
 * PEWORK-2119: before a selected stroke commits, a fractionally moved packed selection is asked whether it reaches the
 * stroke at all. The answer comes from the region the mask can reach, not from an alpha raster the size of the padded
 * stroke. The oracle below is that raster, written out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { paintSelectionOverlapsRaster, type PaintSelectionSnapshot } from '../draw.ts';
import * as selectionModule from '../../util/selection.ts';
import { encodeRasterSelectionMask, MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import type { Point, Size } from '../../contexts/general-types.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A packed snapshot at `origin`, selected wherever `selected` says so inside a `width` x `height` box. */
const packed = (
  origin: Point,
  width: number,
  height: number,
  { featherRadius = 0, antiAlias = true } = {},
  selected: (x: number, y: number) => boolean = () => true
): PaintSelectionSnapshot => {
  const bits = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) bits[y * width + x] = selected(x, y) ? 1 : 0;
  const encoded = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height });
  if (!encoded) throw new Error('the fixture mask selects nothing');
  return { points: [], rasterMask: { ...encoded, ...origin }, featherRadius, antiAlias };
};

/** The answer as it was: coverage for the whole padded stroke, then any of the stroke's own pixels. */
const wholeRaster = (selection: PaintSelectionSnapshot, { width, height }: Size): boolean => {
  const { featherRadius, antiAlias } = selection;
  const rasterMask = selection.rasterMask!;
  const padding = Math.max(antiAlias ? 1 : 0, Math.ceil(featherRadius));
  const expanded = { width: width + padding * 2, height: height + padding * 2 };
  const alpha = selectionModule.createSelectionAlphaMask(
    { points: [], rasterMask: { ...rasterMask, x: rasterMask.x + padding, y: rasterMask.y + padding } },
    expanded,
    { featherRadius, antiAlias }
  );
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) if (alpha[(y + padding) * expanded.width + x + padding]! > 0) return true;
  }
  return false;
};

const seeded = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 48271) % 2147483647;
    return state / 2147483647;
  };
};

/** The longest byte or float array allocated while `work` runs, and what it returned. */
const longestIn = <T>(work: () => T): [T, number] => {
  let longest = 0;
  const recording = <C extends Uint8ArrayConstructor | Float32ArrayConstructor>(Base: C): C =>
    new Proxy(Base, {
      construct(target, args, newTarget) {
        const array = Reflect.construct(target, args, newTarget) as { length: number };
        longest = Math.max(longest, array.length);
        return array;
      },
    });
  const originals = { Uint8Array, Float32Array };
  vi.stubGlobal('Uint8Array', recording(originals.Uint8Array));
  vi.stubGlobal('Float32Array', recording(originals.Float32Array));
  try {
    return [work(), longest];
  } finally {
    vi.stubGlobal('Uint8Array', originals.Uint8Array);
    vi.stubGlobal('Float32Array', originals.Float32Array);
  }
};

describe('PEWORK-2119 the overlap probe under a fractionally moved packed selection', () => {
  it('answers what the whole padded stroke answered, over random masks, placements and feathers', () => {
    const random = seeded(2119);
    const between = (low: number, high: number) => low + Math.floor(random() * (high - low));
    const oneOf = <T>(values: readonly T[]) => values[between(0, values.length)]!;
    let hits = 0;
    const differing: string[] = [];
    for (let index = 0; index < 3000; index++) {
      const size = { width: between(1, 26), height: between(1, 26) };
      const width = between(1, 9);
      const height = between(1, 9);
      const bits = Array.from({ length: width * height }, () => random() < 0.5);
      bits[0] = true;
      const fraction = oneOf([0.1, 0.125, 0.25, 0.5, 0.75, 0.9]);
      const options = {
        featherRadius: oneOf([0, 0.1, 0.25, 0.5, 1, 1.3, 2, 3, 5, 8, 12]),
        antiAlias: random() < 0.5,
      };
      const origin = { x: between(-9, 24) + fraction, y: between(-9, 24) + oneOf([0, fraction]) };
      const selection = packed(origin, width, height, options, (x, y) => bits[y * width + x]!);
      const expected = wholeRaster(selection, size);
      if (expected) hits++;
      if (paintSelectionOverlapsRaster(selection, size) !== expected) {
        differing.push(`${index}: ${JSON.stringify({ size, origin, width, height, ...options, expected })}`);
      }
    }
    expect(differing.slice(0, 3)).toEqual([]);
    // Both answers are well represented.
    expect(hits).toBeGreaterThan(600);
    expect(hits).toBeLessThan(2400);
  });

  it('answers for an old snapshot that carries no anti-alias flag as the whole padded stroke did', () => {
    for (const x of [-1.5, -0.5, 0.25, 1.5, 2.5]) {
      for (const featherRadius of [0, 1, 2]) {
        const selection = {
          ...packed({ x, y: 0.5 }, 1, 1, { featherRadius }),
          antiAlias: undefined as unknown as boolean,
        };
        const size = { width: 1, height: 1 };
        expect(paintSelectionOverlapsRaster(selection, size)).toBe(wholeRaster(selection, size));
      }
    }
  });

  it('builds only the region the mask reaches on a large stroke', () => {
    const size = { width: 4000, height: 3000 };
    const whole = vi.spyOn(selectionModule, 'createSelectionAlphaMask');
    const selection = packed({ x: 1800.5, y: 1200.25 }, 128, 128, { featherRadius: 250 });
    const [overlaps, longest] = longestIn(() => paintSelectionOverlapsRaster(selection, size));
    expect(overlaps).toBe(true);
    expect(longest).toBeLessThanOrEqual(629 * 629);
    expect(whole).not.toHaveBeenCalled();
  });

  it('builds nothing at all for a mask out of reach of the stroke', () => {
    const whole = vi.spyOn(selectionModule, 'createSelectionAlphaMask');
    const region = vi.spyOn(selectionModule, 'createSelectionRegionMask');
    const selection = packed({ x: 900.5, y: 900.5 }, 8, 8, { featherRadius: 3 });
    expect(paintSelectionOverlapsRaster(selection, { width: 100, height: 100 })).toBe(false);
    expect([whole.mock.calls.length, region.mock.calls.length]).toEqual([0, 0]);
  });

  it('keeps the whole padded stroke for a reach over the selection pixel limit', () => {
    // One row of selected pixels, as long as a packed mask may be, so that its feathered reach passes the limit.
    const selection = packed({ x: 0.5, y: 0 }, MAX_RASTER_SELECTION_PIXELS, 1, { featherRadius: 1 }, (x) => x === 0);
    const whole = vi.spyOn(selectionModule, 'createSelectionAlphaMask').mockReturnValue(new Uint8Array(0));
    const region = vi.spyOn(selectionModule, 'createSelectionRegionMask');
    paintSelectionOverlapsRaster(selection, { width: MAX_RASTER_SELECTION_PIXELS + 8, height: 1 });
    expect([whole.mock.calls.length, region.mock.calls.length]).toEqual([1, 0]);
  }, 60_000);
});
