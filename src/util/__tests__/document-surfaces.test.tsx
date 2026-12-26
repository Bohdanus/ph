import { StrictMode, useLayoutEffect } from 'react';
import { render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import {
  leftSurfacesUnfreed,
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
} from '../document-surfaces.ts';

function group() {
  const refs = Array.from({ length: 3 }, () => ({
    current: document.createElement('canvas') as HTMLCanvasElement | null,
  }));
  const old = refs.map((ref) => ref.current!);
  for (const [i, ref] of refs.entries()) {
    ref.current!.width = 13;
    ref.current!.height = 17;
    ref.current!.dataset.testid = 'surface-' + i;
    registerDocumentSurface(ref, {
      current: () => ref.current,
      replace: (next) => {
        ref.current = next;
      },
    });
  }
  return { refs, old };
}

/** A canvas whose backing store will not go away: the resize to zero throws, or is ignored. */
function refuseRelease(canvas: HTMLCanvasElement, how: 'throws' | 'is ignored') {
  let width = canvas.width;
  Object.defineProperty(canvas, 'width', {
    configurable: true,
    get: () => width,
    set: (value: number) => {
      if (value !== 0) width = value;
      else if (how === 'throws') throw new Error('release refused');
    },
  });
  return canvas;
}

/** The next canvas created refuses its release. */
function refuseNextStagedRelease(how: 'throws' | 'is ignored' = 'throws') {
  const create = document.createElement.bind(document);
  return vi
    .spyOn(document, 'createElement')
    .mockImplementationOnce((tag: string) => refuseRelease(create(tag) as HTMLCanvasElement, how));
}

describe('document surface preparation', () => {
  it('keeps outgoing nodes and dimensions until the committed identity publishes final DPR backing', () => {
    const { refs, old } = group();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 2);
    expect(refs.map((ref) => ref.current)).toEqual(old);
    expect(old.map((c) => [c.width, c.height])).toEqual([
      [13, 17],
      [13, 17],
      [13, 17],
    ]);
    publishDocumentSurfaces(refs[0], 'new');
    for (const [i, ref] of refs.entries()) {
      expect(ref.current).not.toBe(old[i]);
      expect([ref.current!.width, ref.current!.height]).toEqual([40, 60]);
      expect(ref.current!.dataset.testid).toBe('surface-' + i);
    }
    publishDocumentSurfaces(refs[0], 'new');
    expect(refs.map((ref) => ref.current!.width)).toEqual([40, 40, 40]);
    expect(old.map((c) => [c.width, c.height])).toEqual([
      [13, 17],
      [13, 17],
      [13, 17],
    ]);
  });

  it('cancels staging idempotently and permits another import', () => {
    const { refs, old } = group();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    staged.cancel();
    staged.cancel();
    expect(refs.map((ref) => ref.current)).toEqual(old);
    prepareDocumentSurfaces(refs, 'next', 21, 31, 1).cancel();
  });

  it('cancels superseded pending publication without touching the newer document surfaces', () => {
    const { refs, old } = group();
    prepareDocumentSurfaces(refs, 'superseded', 20, 30, 1);
    publishDocumentSurfaces(refs[0], 'newer');
    expect(refs.map((ref) => ref.current)).toEqual(old);
    prepareDocumentSurfaces(refs, 'next', 21, 31, 1).cancel();
  });

  it.each<[string, (refs: ReturnType<typeof group>['refs'], staged: { cancel(): void }) => void]>([
    ['published', (refs) => publishDocumentSurfaces(refs[0], 'new')],
    ['superseded', (refs) => publishDocumentSurfaces(refs[0], 'newer')],
    ['cancelled', (_refs, staged) => staged.cancel()],
    [
      'refused because a live canvas changed',
      (refs) => {
        refs[1].current = document.createElement('canvas');
        expect(() => publishDocumentSurfaces(refs[0], 'new')).toThrow('owner changed');
      },
    ],
    [
      'unregistered',
      (refs) => {
        const owner = { current: () => refs[2].current, replace: () => undefined };
        registerDocumentSurface(refs[2], owner)();
      },
    ],
  ])('reports staged canvases as settled once, only when they are %s', (_how, end) => {
    const { refs } = group();
    const settled = vi.fn();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    staged.whenSettled(settled);
    expect(settled).not.toHaveBeenCalled();
    end(refs, staged);
    expect(settled).toHaveBeenCalledTimes(1);
    staged.cancel();
    expect(settled).toHaveBeenCalledTimes(1);
    staged.whenSettled(settled);
    expect(settled).toHaveBeenCalledTimes(2);
  });

  it('refuses unmanaged live canvases before they can be resized', () => {
    const old = document.createElement('canvas');
    const original = [old.width, old.height];
    expect(() => prepareDocumentSurfaces([{ current: old }], 'new', 20, 30, 1)).toThrow('owner is unavailable');
    expect([old.width, old.height]).toEqual(original);
  });

  it.each([
    [10001, 10000, 1],
    [5000, 4800, 3],
    [Number.MAX_VALUE, 2, 2],
    [20, 30, NaN],
  ])('rejects unsafe backing dimensions (%s, %s, DPR %s) before allocation', (width, height, ratio) => {
    const { refs } = group();
    const create = vi.spyOn(document, 'createElement');
    expect(() => prepareDocumentSurfaces(refs, 'new', width, height, ratio)).toThrow();
    expect(create).not.toHaveBeenCalled();
    create.mockRestore();
  });

  it('restores every replaced node and clears pending state when a later owner throws after replacing', () => {
    const { refs, old } = group();
    const failure = new Error('partial DOM publication');
    registerDocumentSurface(refs[2], {
      current: () => refs[2].current,
      replace(next) {
        refs[2].current = next;
        if (next !== old[2]) throw failure;
      },
    });
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    expect(() => publishDocumentSurfaces(refs[0], 'new')).toThrow(failure);
    expect(refs.map((ref) => ref.current)).toEqual(old);
    prepareDocumentSurfaces(refs, 'next', 21, 31, 1).cancel();
  });

  describe('when a canvas is not known to be freed', () => {
    let reported: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    const ends: [string, (refs: ReturnType<typeof group>['refs'], staged: { cancel(): void }) => void][] = [
      ['cancelled', (_refs, staged) => staged.cancel()],
      ['superseded', (refs) => publishDocumentSurfaces(refs[0], 'newer')],
      [
        'refused because a live canvas changed',
        (refs) => {
          refs[1].current = document.createElement('canvas');
          expect(() => publishDocumentSurfaces(refs[0], 'new')).toThrow('owner changed');
        },
      ],
      [
        'unregistered',
        (refs) => registerDocumentSurface(refs[2], { current: () => refs[2].current, replace: () => undefined })(),
      ],
    ];
    it.each(
      ends.flatMap(([how, end]) => (['throws', 'is ignored'] as const).map((fault) => [how, fault, end] as const))
    )('never settles staged canvases that are %s when a release %s, and still frees the others', (_how, fault, end) => {
      const { refs } = group();
      const settled = vi.fn();
      const create = refuseNextStagedRelease(fault);
      const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
      const next = create.mock.results.map((result) => result.value as HTMLCanvasElement);
      staged.whenSettled(settled);
      end(refs, staged);
      staged.whenSettled(settled);
      expect(settled).not.toHaveBeenCalled();
      expect(next.slice(0, 3).map((canvas) => canvas.width)).toEqual([20, 0, 0]);
      expect(reported).toHaveBeenCalledTimes(1);
    });

    it('never settles a publication whose outgoing canvas could not be freed', () => {
      const { refs, old } = group();
      const settled = vi.fn();
      refuseRelease(old[1], 'throws');
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced: true }).whenSettled(settled);
      publishDocumentSurfaces(refs[0], 'new');
      expect(settled).not.toHaveBeenCalled();
      expect(refs.map((ref) => ref.current!.width)).toEqual([20, 20, 20]);
      expect([old[0].width, old[2].width]).toEqual([0, 0]);
    });

    it.each([
      [false, 800],
      [true, 0],
    ])('with freeReplaced %s leaves a replaced canvas %i wide', (freeReplaced, width) => {
      const { refs } = group();
      const old = refs[0]!.current!;
      old.width = 800;
      const settled = vi.fn();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced }).whenSettled(settled);
      publishDocumentSurfaces(refs[0], 'new');
      expect(old.width).toBe(width);
      expect(settled).toHaveBeenCalledTimes(1);
    });

    it('says so when preparing fails and a staged canvas stays', () => {
      const { refs } = group();
      refuseNextStagedRelease();
      registerDocumentSurface(refs[1], { current: () => null, replace: () => undefined });
      const failure = () => {
        try {
          prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
        } catch (error) {
          return error as Error;
        }
      };
      const unfreed = failure();
      expect(unfreed?.message).toContain('owner is unavailable');
      expect(leftSurfacesUnfreed(unfreed)).toBe(true);
      // The next attempt fails the same way, but frees what it staged.
      const freed = failure();
      expect(freed?.message).toContain('owner is unavailable');
      expect(leftSurfacesUnfreed(freed)).toBe(false);
    });

    it('keeps the outgoing canvas and never settles when rolling back throws after the DOM changed', () => {
      const { refs, old } = group();
      const failure = new Error('partial DOM publication');
      registerDocumentSurface(refs[1], {
        current: () => refs[1].current,
        replace(next) {
          if (next === old[1]) throw new Error('rollback failed');
          refs[1].current = next;
        },
      });
      registerDocumentSurface(refs[2], {
        current: () => refs[2].current,
        replace(next) {
          refs[2].current = next;
          if (next !== old[2]) throw failure;
        },
      });
      const settled = vi.fn();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
      expect(() => publishDocumentSurfaces(refs[0], 'new')).toThrow(failure);
      expect(settled).not.toHaveBeenCalled();
      expect(old.map((canvas) => canvas.width)).toEqual([13, 13, 13]);
      expect(refs[1].current!.width).toBe(20);
    });
  });

  it('settles once after a complete rollback, with every staged canvas freed and no outgoing one touched', () => {
    const { refs, old } = group();
    const create = vi.spyOn(document, 'createElement');
    registerDocumentSurface(refs[2], {
      current: () => refs[2].current,
      replace(next) {
        refs[2].current = next;
        if (next !== old[2]) throw new Error('partial DOM publication');
      },
    });
    const settled = vi.fn();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
    const next = create.mock.results.map((result) => result.value as HTMLCanvasElement);
    create.mockRestore();
    expect(() => publishDocumentSurfaces(refs[0], 'new')).toThrow('partial DOM');
    expect(settled).toHaveBeenCalledTimes(1);
    expect(next.map((canvas) => canvas.width)).toEqual([0, 0, 0]);
    expect(old.map((canvas) => canvas.width)).toEqual([13, 13, 13]);
  });

  it('has a single canvas owner under StrictMode, including updated props in the replacement commit', () => {
    const ref = { current: null as HTMLCanvasElement | null };
    function Harness({ id, transform }: { id: string; transform: string }) {
      useLayoutEffect(() => {
        publishDocumentSurfaces(ref, id);
      }, [id]);
      return <DocumentSurface surfaceRef={ref} data-testid="surface" className={id} style={{ transform }} />;
    }
    const view = render(
      <StrictMode>
        <Harness id="old" transform="scale(2)" />
      </StrictMode>
    );
    const old = ref.current!;
    prepareDocumentSurfaces([ref], 'new', 20, 30, 1);
    view.rerender(
      <StrictMode>
        <Harness id="new" transform="scale(1)" />
      </StrictMode>
    );
    expect(ref.current).not.toBe(old);
    expect(ref.current!.className).toBe('new');
    expect(ref.current!.style.transform).toBe('scale(1)');
    expect(view.container.querySelectorAll('canvas')).toHaveLength(1);
    prepareDocumentSurfaces([ref], 'pending-at-unmount', 22, 32, 1);
    view.unmount();
    expect(ref.current).toBeNull();
    expect(() => prepareDocumentSurfaces([ref], 'after-unmount', 20, 30, 1)).not.toThrow();
  });
});
