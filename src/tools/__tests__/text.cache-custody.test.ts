/**
 * Which canvases of the text creator the release helper leaves alone (PEWORK-1600): exactly the ones its raster cache
 * has handed out, from the first creation on, and for as long as the object lives, whether the cache still holds it or
 * not. A canvas that never reached the cache is the caller's and is given back as any other.
 *
 * An evicted or cleared canvas stays marked on purpose: a layer may still hold it, and nothing here can tell. It is
 * left to the garbage collector, as every text raster was before replay began giving back what it owns.
 *
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';
import { clearTextRasterCache, text, textRasterCacheHoldings, type TextToolArgs } from '../text.ts';

const args = (words: string): TextToolArgs =>
  ({ toolName: 'text', text: words, fontFamily: 'serif', fontSize: 12, color: '#102030' }) as TextToolArgs;

const SIZE = { width: 6, height: 4 };
let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  clearTextRasterCache();
  made = installTrackedCanvas();
});
afterEach(() => {
  vi.unstubAllGlobals();
  clearTextRasterCache();
});

const render = (words: string) => text({ size: SIZE })(args(words))[0] as unknown as TrackedCanvas;

describe('text raster cache and the release helper', () => {
  it('leaves the canvas it handed out on the first creation, and every later hit, alone', () => {
    const first = render('a');
    releaseCanvas(first);
    expect([first.width, first.height]).toEqual([6, 4]);
    for (let hit = 0; hit < 3; hit++) {
      const again = render('a');
      expect(again).toBe(first);
      releaseCanvas(again);
    }
    expect(first.events.filter(({ kind }) => /^set-/.test(kind))).toEqual([]);
    expect(textRasterCacheHoldings()).toContain(first);
  });

  it('leaves an evicted canvas alone as well, since a layer may still hold it', () => {
    const oldest = render('word 0');
    for (let index = 1; index <= 256; index++) render(`word ${index}`);
    expect(textRasterCacheHoldings()).not.toContain(oldest);
    releaseCanvas(oldest);
    expect([oldest.width, oldest.height]).toEqual([6, 4]);
    // Asking for it again makes a new canvas, and the old one is not brought back into the cache.
    const remade = render('word 0');
    expect(remade).not.toBe(oldest);
    expect(textRasterCacheHoldings()).toContain(remade);
  });

  it('leaves a canvas alone after the cache was cleared', () => {
    const kept = render('cleared');
    clearTextRasterCache();
    expect(textRasterCacheHoldings()).toEqual([]);
    releaseCanvas(kept);
    expect([kept.width, kept.height]).toEqual([6, 4]);
  });

  it('retires a private nonempty raster if its 2D context is unavailable', () => {
    made = installTrackedCanvas({ nullContextAt: 0 });
    expect(() => render('no context')).toThrow('Unable to initialize text raster canvas');
    expect(zeroings(made[0]!)).toBe('1w/1h');
    expect(textRasterCacheHoldings()).toEqual([]);
  });

  it('still returns a releasable transparent raster for an intentionally empty edit', () => {
    made = installTrackedCanvas({ nullContextAt: 0 });
    const bare = render('');
    expect(textRasterCacheHoldings()).toEqual([]);
    releaseCanvas(bare);
    expect([bare.width, bare.height]).toEqual([0, 0]);
  });

  it('marks only what it caches: a render that throws leaves a canvas the caller gives back', () => {
    class Refusing extends TrackedCanvas {
      override getContext() {
        const context = super.getContext();
        (context as unknown as { setTransform: () => void }).setTransform = () => {
          throw new Error('transform refused');
        };
        return context;
      }
    }
    vi.stubGlobal('OffscreenCanvas', Refusing as unknown as typeof OffscreenCanvas);
    expect(() => render('refused')).toThrow('transform refused');
    const [abandoned] = made.slice(-1);
    expect(textRasterCacheHoldings()).toEqual([]);
    releaseCanvas(abandoned!);
    expect([abandoned!.width, abandoned!.height]).toEqual([0, 0]);
  });
});
