import { StrictMode, useLayoutEffect } from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import { prepareDocumentSurfaces, publishDocumentSurfaces, registerDocumentSurface } from '../document-surfaces.ts';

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
