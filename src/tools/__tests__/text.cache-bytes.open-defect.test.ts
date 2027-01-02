/**
 * PEWORK-2278: the styled-text raster cache is bounded by its entry count, not by the bytes its entries retain.
 *
 * Byte figures are nominal (width x height x 4) and come from geometry only: the canvas double keeps no pixels.
 * `TEST_THRESHOLD_BYTES` is this file's own number, not a product cap. No such policy exists yet.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { releaseCanvas } from '../../util/release-canvas.ts';
import { clearTextRasterCache, text, textRasterCacheHoldings, type TextToolArgs } from '../text.ts';

const TEST_THRESHOLD_BYTES = 64_000_000;
/** At DPR 2 this is a 2000 x 1000 backing: 8,000,000 nominal bytes. */
const LARGE = { width: 1000, height: 500 };
const SMALL = { width: 6, height: 4 };

const made: SyntheticCanvas[] = [];
let onConstruct: (canvas: SyntheticCanvas) => void = () => {};

class SyntheticCanvas {
  readonly sizeWrites: string[] = [];
  #width: number;
  #height: number;

  constructor(width: number, height: number) {
    this.#width = width;
    this.#height = height;
    onConstruct(this);
    made.push(this);
  }

  get width() {
    return this.#width;
  }
  set width(value: number) {
    this.sizeWrites.push(`width:${value}`);
    this.#width = value;
  }
  get height() {
    return this.#height;
  }
  set height(value: number) {
    this.sizeWrites.push(`height:${value}`);
    this.#height = value;
  }

  // The args here carry no rect, so the renderer draws nothing after the creator scales the context.
  getContext() {
    return { setTransform: () => {} };
  }
}

const args = (words: string): TextToolArgs =>
  ({ toolName: 'text', text: words, fontFamily: 'serif', fontSize: 12, color: '#102030' }) as TextToolArgs;

const render = (words: string, size = SMALL, backingScale = 1) =>
  text({ size, backingScale })(args(words))[0] as unknown as SyntheticCanvas;

const renderMany = (count: number, size = SMALL, backingScale = 1) =>
  Array.from({ length: count }, (_, index) => render(`word ${index}`, size, backingScale));

const heldCanvases = () =>
  textRasterCacheHoldings().filter((item) => typeof item !== 'string') as unknown as SyntheticCanvas[];

const nominalBytes = (canvases: readonly SyntheticCanvas[]) =>
  [...new Set(canvases)].reduce((total, canvas) => total + canvas.width * canvas.height * 4, 0);

beforeEach(() => {
  clearTextRasterCache();
  made.length = 0;
  onConstruct = () => {};
  vi.stubGlobal('OffscreenCanvas', SyntheticCanvas as unknown as typeof OffscreenCanvas);
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearTextRasterCache();
});

describe('text raster cache: what holds today', () => {
  it('allocates nothing on a hit', () => {
    const first = render('a', LARGE, 2);
    expect(render('a', LARGE, 2)).toBe(first);
    expect(made).toEqual([first]);
    expect(nominalBytes(heldCanvases())).toBe(8_000_000);
  });

  it('holds the sum of every distinct backing across dimensions and DPR 1 and 2', () => {
    const fractional = { width: 333.5, height: 100.25 };
    for (const size of [LARGE, fractional]) {
      for (const backingScale of [1, 2]) {
        render('same words', size, backingScale);
        render('same words', size, backingScale);
      }
    }
    expect(heldCanvases().map(({ width, height }) => [width, height])).toEqual([
      [1000, 500],
      [2000, 1000],
      [334, 101],
      [667, 201],
    ]);
    expect(nominalBytes(heldCanvases())).toBe(2_000_000 + 8_000_000 + 134_936 + 536_268);
  });

  it('keeps 256 entries, and the 257th evicts the least recently used one', () => {
    const canvases = renderMany(256);
    expect(heldCanvases()).toEqual(canvases);

    expect(render('word 0')).toBe(canvases[0]);
    const newest = render('word 256');

    const held = heldCanvases();
    expect(held).toHaveLength(256);
    expect(held).toContain(canvases[0]);
    expect(held).not.toContain(canvases[1]);
    expect(held.at(-1)).toBe(newest);
  });

  it('does not reset an evicted or cleared canvas that a holder still borrows', () => {
    const [evicted] = renderMany(257);
    expect(heldCanvases()).not.toContain(evicted);
    const cleared = render('cleared');
    clearTextRasterCache();
    expect(heldCanvases()).toEqual([]);

    for (const borrowed of [evicted!, cleared]) {
      releaseCanvas(borrowed);
      expect(borrowed.sizeWrites).toEqual([]);
      expect([borrowed.width, borrowed.height]).toEqual([6, 4]);
    }
  });
});

describe('text raster cache: no byte policy (PEWORK-2278)', () => {
  it('diagnostic: 256 large entries are all retained, about 2 GB nominal', () => {
    renderMany(256, LARGE, 2);
    expect(heldCanvases()).toHaveLength(256);
    expect(nominalBytes(heldCanvases())).toBe(2_048_000_000);
  });

  it.fails("keeps retained bytes within the test's threshold however large the entries are", () => {
    renderMany(256, LARGE, 2);
    expect(nominalBytes(heldCanvases())).toBeLessThanOrEqual(TEST_THRESHOLD_BYTES);
  });

  it('diagnostic: a miss creates its canvas while the full cache is still held', () => {
    renderMany(256, LARGE, 2);
    const heldAtConstruction: number[] = [];
    onConstruct = () => heldAtConstruction.push(heldCanvases().length);

    render('one more', LARGE, 2);

    expect(heldAtConstruction).toEqual([256]);
    expect(heldCanvases()).toHaveLength(256);
  });

  it.fails("makes room, or refuses, before creating a canvas that would pass the test's threshold", () => {
    renderMany(TEST_THRESHOLD_BYTES / 8_000_000, LARGE, 2);
    const heldPlusRequested: number[] = [];
    onConstruct = (canvas) => heldPlusRequested.push(nominalBytes([...heldCanvases(), canvas]));

    render('one more', LARGE, 2);

    expect(Math.max(0, ...heldPlusRequested)).toBeLessThanOrEqual(TEST_THRESHOLD_BYTES);
  });
});
