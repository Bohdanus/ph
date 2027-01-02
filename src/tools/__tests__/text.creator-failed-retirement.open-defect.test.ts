/**
 * PEWORK-2399: source-level witness for a failed Text raster cache miss.
 *
 * The current creator allocates a private canvas before setup, then calls the
 * best-effort release helper when setup throws. This fixture makes the physical
 * reset unverifiable while preserving the original setup exception. It is a
 * qualification witness only: it does not add a cache budget or a second
 * custody authority.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearTextRasterCache, text, textRasterCacheHoldings, type TextToolArgs } from '../text.ts';

type ResetMode = 'ignore' | 'throw';

class FailedRetirementCanvas {
  #width: number;
  #height: number;
  readonly resets: string[] = [];

  constructor(
    width: number,
    height: number,
    private readonly resetMode: ResetMode
  ) {
    this.#width = width;
    this.#height = height;
  }

  get width() {
    return this.#width;
  }

  set width(value: number) {
    this.resets.push(`width:${value}`);
    if (this.resetMode === 'throw') throw new Error('width reset refused');
    // An ignored assignment is intentionally not physical retirement.
  }

  get height() {
    return this.#height;
  }

  set height(value: number) {
    this.resets.push(`height:${value}`);
    if (this.resetMode === 'throw') throw new Error('height reset refused');
    // An ignored assignment is intentionally not physical retirement.
  }

  getContext() {
    return {
      setTransform: () => {
        throw new Error('transform refused');
      },
    };
  }
}

const args = (value: string): TextToolArgs =>
  ({
    toolName: 'text',
    text: value,
    fontFamily: 'serif',
    fontSize: 12,
    color: '#102030',
  }) as TextToolArgs;

const render = (value: string) =>
  text({ size: { width: 50, height: 25 } })(args(value))[0] as unknown as FailedRetirementCanvas;

let made: FailedRetirementCanvas[];
let resetMode: ResetMode;

beforeEach(() => {
  made = [];
  resetMode = 'ignore';
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends FailedRetirementCanvas {
      constructor(width: number, height: number) {
        super(width, height, resetMode);
        made.push(this);
      }
    } as unknown as typeof OffscreenCanvas
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  clearTextRasterCache();
});

describe('Text creator failed retirement (PEWORK-2399)', () => {
  it('keeps the primary setup error and records an unresolved backing when reset is ignored', () => {
    resetMode = 'ignore';

    expect(() => render('unretired')).toThrow('transform refused');

    const [canvas] = made;
    expect(canvas).toBeDefined();
    expect(canvas!.resets).toEqual(['width:0', 'height:0']);
    expect([canvas!.width, canvas!.height]).toEqual([50, 25]);
    expect(textRasterCacheHoldings()).toEqual([]);
  });

  it('does not mask the primary setup error when physical reset throws', () => {
    resetMode = 'throw';

    expect(() => render('reset-failed')).toThrow('transform refused');

    const [canvas] = made;
    expect(canvas).toBeDefined();
    expect(canvas!.resets).toEqual(['width:0', 'height:0']);
    expect(textRasterCacheHoldings()).toEqual([]);
  });
});
