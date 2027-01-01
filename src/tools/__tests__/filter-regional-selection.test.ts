// PEWORK-2070: a version 2 filter blends a packed selection over its reach only, with the bytes of the whole-raster blend.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { filter, type FilterToolArgs } from '../filter.ts';
import {
  applyFilterStackV2,
  applyFilterStackV2InPlace,
  runFilterCpu,
  type FilterStackV2,
} from '../../filters/filter-contract.ts';
import { createSelectionAlphaMask } from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';

const SIZE = { width: 64, height: 48 };

/** Deterministic noise, partly and fully transparent pixels with colour in them included. */
const seed = (() => {
  let state = 7;
  return Uint8ClampedArray.from({ length: SIZE.width * SIZE.height * 4 }, () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state >>> 24;
  });
})();

class PixelCanvas {
  static last: PixelCanvas | null = null;
  readonly buffer = seed.slice();
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    PixelCanvas.last = this;
  }
  getContext() {
    return {
      drawImage: () => {},
      getImageData: () => ({ data: this.buffer.slice() }),
      putImageData: (image: { data: Uint8ClampedArray }) => this.buffer.set(image.data),
    };
  }
}

/** Box Blur has no GPU form, so the processor runs it as it is; it reads pixels outside the selection. */
const boxStack: FilterStackV2 = {
  version: 2,
  edge: 'clamp',
  filters: [{ id: 'a', type: 'blur.box', algo: 1, enabled: true, params: { radius: 3 } }],
};

function selectionAt(x: number, y: number, featherRadius: number, antiAlias: boolean) {
  const [width, height] = [13, 9];
  const bits = Uint8Array.from({ length: width * height }, (_, index) => (index % 7 === 3 ? 0 : 1));
  const mask = encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height })!;
  return { points: [], rasterMask: { ...mask, x, y }, featherRadius, antiAlias };
}

const reference = (selection: ReturnType<typeof selectionAt>) =>
  applyFilterStackV2(
    seed,
    SIZE.width,
    SIZE.height,
    boxStack,
    createSelectionAlphaMask(selection, SIZE, selection),
    runFilterCpu
  );

describe('a version 2 filter through a packed selection', () => {
  beforeEach(() => vi.stubGlobal('OffscreenCanvas', PixelCanvas));
  afterEach(() => vi.unstubAllGlobals());

  const run = (selection: ReturnType<typeof selectionAt>) => {
    const bitmap = createMockImageBitmap(SIZE.width, SIZE.height) as unknown as BitmapSource;
    const args = { toolName: 'filter', stack: boxStack, selection } as unknown as FilterToolArgs;
    filter({ size: SIZE, bitmap })(args);
    return PixelCanvas.last!.buffer;
  };

  it.each([
    ['inside', 20, 15],
    ['at a fractional position', 20.4, 15.6],
    ['over the top left edge', -6, -4],
    ['over the bottom right edge', 58.5, 43.25],
  ])('%s: has the bytes of the whole-raster blend, hard, aliased and feathered', (_place, x, y) => {
    for (const [featherRadius, antiAlias] of [
      [0, true],
      [0, false],
      [2, true],
      [7, false],
      [250, true],
    ] as const) {
      const selection = selectionAt(x, y, featherRadius, antiAlias);
      const out = run(selection);

      expect(out, `feather ${featherRadius}, antiAlias ${antiAlias}`).toEqual(reference(selection));
      expect(out).not.toEqual(seed);
    }
  });

  it('leaves every byte alone when the selection reaches no pixel of the raster', () => {
    expect(run(selectionAt(400, 300, 2, true))).toEqual(seed);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])('a mask placed at %s takes nothing, and refuses nothing', (x) => {
    expect(run(selectionAt(x, 15, 2, true))).toEqual(seed);
  });
});

describe('a region that does not fit its raster or its mask', () => {
  it.each([
    ['over the right edge', { x: 60, y: 0, width: 5, height: 1 }, 5],
    ['at a negative row', { x: 0, y: -1, width: 2, height: 2 }, 4],
    ['at a fractional column', { x: 0.5, y: 0, width: 2, height: 2 }, 4],
    ['with a mask of another size', { x: 0, y: 0, width: 2, height: 2 }, 3],
  ])('%s: is refused before a byte is written', (_why, region, length) => {
    const pixels = seed.slice();

    expect(() =>
      applyFilterStackV2InPlace(
        pixels,
        SIZE.width,
        SIZE.height,
        boxStack,
        new Uint8Array(length).fill(255),
        runFilterCpu,
        region
      )
    ).toThrow(RangeError);
    expect(pixels).toEqual(seed);
  });
});
