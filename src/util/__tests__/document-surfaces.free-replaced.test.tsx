/**
 * PEWORK-1456, independent review: what `freeReplaced` does and does not do, with real calls and no mocks of the module.
 *
 *  - an ordinary publication (the default, File > Open) leaves the outgoing canvases as they were: a reader that reached
 *    one just before the swap still has the old picture, and the waiting callback still runs;
 *  - `freeReplaced: true` (second-photo opening) zeroes them BEFORE the waiting callback runs, and a canvas that cannot be
 *    zeroed means the callback never runs and the page-lifetime flag the memory census reads is set;
 *  - the flag is NOT set by an ordinary publication, even over a canvas that would refuse to be zeroed, because nothing was
 *    asked of it; it IS set by a failed free in either mode when the free was attempted (a staged canvas, a failed rollback).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hasUnfreedDocumentSurfaces,
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
  resetUnfreedDocumentSurfacesForTests,
} from '../document-surfaces.ts';

function group() {
  const refs = Array.from({ length: 3 }, () => ({
    current: document.createElement('canvas') as HTMLCanvasElement | null,
  }));
  const old = refs.map((ref) => ref.current!);
  for (const ref of refs) {
    ref.current!.width = 13;
    ref.current!.height = 17;
    registerDocumentSurface(ref, {
      current: () => ref.current,
      replace: (next) => {
        ref.current = next;
      },
    });
  }
  return { refs, old };
}

/** A canvas that keeps its backing store whatever is asked of it: setting the width to zero throws. */
function refuseRelease(canvas: HTMLCanvasElement) {
  const width = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  Object.defineProperty(canvas, 'width', {
    configurable: true,
    get: () => width.get!.call(canvas),
    set: (value: number) => {
      if (value === 0) throw new Error('release refused');
      width.set!.call(canvas, value);
    },
  });
  return canvas;
}

beforeEach(() => {
  resetUnfreedDocumentSurfacesForTests();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetUnfreedDocumentSurfacesForTests();
  vi.restoreAllMocks();
});

describe('an ordinary publication (the default)', () => {
  it('leaves the outgoing canvases with their size for a reader that still holds them, and runs the waiting callback once', () => {
    const { refs, old } = group();
    const reader = old[0]!;
    const settled = vi.fn();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
    publishDocumentSurfaces(refs[0]!, 'new');

    expect(refs.map((ref) => ref.current)).not.toContain(reader);
    expect([reader.width, reader.height]).toEqual([13, 17]);
    expect(old.map((canvas) => [canvas.width, canvas.height])).toEqual([
      [13, 17],
      [13, 17],
      [13, 17],
    ]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(hasUnfreedDocumentSurfaces()).toBe(false);
  });

  it('does not ask an outgoing canvas to give its memory back, so one that would refuse sets no flag and does not stop the callback', () => {
    const { refs, old } = group();
    refuseRelease(old[1]!);
    const settled = vi.fn();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
    publishDocumentSurfaces(refs[0]!, 'new');

    expect(settled).toHaveBeenCalledTimes(1);
    expect(hasUnfreedDocumentSurfaces()).toBe(false);
    expect(console.error).not.toHaveBeenCalled();
  });
});

describe('freeReplaced', () => {
  it('zeroes every outgoing canvas before the waiting callback runs', () => {
    const { refs, old } = group();
    const widthsWhenCallbackRan: number[][] = [];
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced: true }).whenSettled(() =>
      widthsWhenCallbackRan.push(old.map((canvas) => canvas.width))
    );
    publishDocumentSurfaces(refs[0]!, 'new');

    expect(widthsWhenCallbackRan).toEqual([[0, 0, 0]]);
    expect(hasUnfreedDocumentSurfaces()).toBe(false);
  });

  it('with an outgoing canvas that refuses: the callback never runs, the others are still zeroed, the flag is set and stays set', () => {
    const { refs, old } = group();
    refuseRelease(old[1]!);
    const settled = vi.fn();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced: true }).whenSettled(settled);
    publishDocumentSurfaces(refs[0]!, 'new');

    expect(settled).not.toHaveBeenCalled();
    expect([old[0]!.width, old[2]!.width]).toEqual([0, 0]);
    expect(refs.map((ref) => ref.current!.width)).toEqual([20, 20, 20]);
    expect(hasUnfreedDocumentSurfaces()).toBe(true);

    // Nothing later can confirm it: a clean publication afterwards leaves the flag as it was.
    const next = prepareDocumentSurfaces(refs, 'later', 21, 31, 1, { freeReplaced: true });
    publishDocumentSurfaces(refs[0]!, 'later');
    next.whenSettled(() => undefined);
    expect(hasUnfreedDocumentSurfaces()).toBe(true);
  });
});

describe('the flag follows an attempted free that failed, in either mode', () => {
  it.each([false, true])(
    'a staged canvas that cannot be freed when the publication is cancelled (freeReplaced %s)',
    (freeReplaced) => {
      const { refs } = group();
      const create = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementationOnce((tag: string) =>
        refuseRelease(create(tag) as HTMLCanvasElement)
      );
      const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced });
      staged.cancel();
      expect(hasUnfreedDocumentSurfaces()).toBe(true);
    }
  );

  it.each([false, true])(
    'a replacement that throws part-way and cannot be rolled back (freeReplaced %s)',
    (freeReplaced) => {
      const refs = Array.from({ length: 2 }, () => ({
        current: document.createElement('canvas') as HTMLCanvasElement | null,
      }));
      let replacements = 0;
      for (const ref of refs) {
        registerDocumentSurface(ref, {
          current: () => ref.current,
          replace: (next) => {
            replacements += 1;
            // the second replacement throws, and so does every rollback
            if (replacements >= 2) throw new Error('owner refused');
            ref.current = next;
          },
        });
      }
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced });
      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('owner refused');
      expect(hasUnfreedDocumentSurfaces()).toBe(true);
    }
  );
});
