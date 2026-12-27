/**
 * PLACE IN: src/util/__tests__/document-surfaces.failure-paths.test.tsx (no registration needed under src/).
 *
 * The staged display canvases of a new document, and the moment they are settled (on screen or given back), for each
 * way that moment can arrive or be disturbed: a replacement that throws part-way, a rollback that throws too, a canvas that
 * cannot be resized to zero when it is given back, a group with nothing to stage, a second staging while the first is
 * pending, a waiter that registers another waiter, and the real surface component being unmounted before the layout effect
 * that would have published.
 *
 * Kills: a settle left out of any of the end states, the settled flag never set, waiters dropped or run twice or out of
 * order, a rollback that stops the original error from being the one reported, and a given-back canvas left with pixels.
 */
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import {
  isDocumentSurfacePending,
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
} from '../document-surfaces.ts';

type Ref = { current: HTMLCanvasElement | null };

/** Three registered surfaces whose owners record every canvas they were asked to show. */
function group() {
  const refs: Ref[] = Array.from({ length: 3 }, () => ({ current: document.createElement('canvas') }));
  const old = refs.map((ref) => ref.current!);
  const shown: HTMLCanvasElement[][] = refs.map(() => []);
  const failures: ((next: HTMLCanvasElement) => void)[] = refs.map(() => () => undefined);
  for (const [index, ref] of refs.entries()) {
    ref.current!.width = 13;
    ref.current!.height = 17;
    registerDocumentSurface(ref, {
      current: () => ref.current,
      replace(next) {
        ref.current = next;
        shown[index]!.push(next);
        failures[index]!(next);
      },
    });
  }
  return { refs, old, shown, failures };
}

const backing = (canvas: HTMLCanvasElement) => [canvas.width, canvas.height];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('a replacement that throws part-way', () => {
  it('rolls every shown canvas back, gives the staged ones back with no pixels, settles once, and accepts another staging', () => {
    const { refs, old, shown, failures } = group();
    const failure = new Error('the second surface could not be replaced');
    failures[1] = () => {
      throw failure;
    };
    const settled = vi.fn();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 2);
    staged.whenSettled(settled);

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow(failure);

    expect(refs.map((ref) => ref.current)).toEqual(old);
    // Each owner was shown the staged canvas first and its old canvas again: the rollback, in reverse order of showing.
    expect(shown.map((list) => list.length)).toEqual([2, 2, 0]);
    for (const list of shown.slice(0, 2)) expect(list[1]).toBe(old[shown.indexOf(list)]);
    for (const list of shown.slice(0, 2)) expect(backing(list[0]!)).toEqual([0, 0]);
    expect(settled).toHaveBeenCalledTimes(1);
    staged.cancel();
    expect(settled).toHaveBeenCalledTimes(1);
    prepareDocumentSurfaces(refs, 'next', 21, 31, 1).cancel();
  });

  it('reports the first failure when the rollback fails as well, and still settles and clears the pending state', () => {
    const { refs, shown, failures } = group();
    const first = new Error('first failure');
    failures[1] = () => {
      // The staged canvas fails; so does showing the old one again.
      if (shown[1]!.length === 1) throw first;
      throw new Error('rollback failure');
    };
    failures[0] = () => {
      if (shown[0]!.length > 1) throw new Error('rollback failure of the first');
    };
    const settled = vi.fn();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow(first);
    expect(settled).toHaveBeenCalledTimes(1);
    prepareDocumentSurfaces(refs, 'next', 21, 31, 1).cancel();
  });
});

describe('giving staged canvases back', () => {
  // PEWORK-1456: whoever waits holds memory for these canvases, so it keeps it when freeing them is not confirmed.
  it('does not settle when a canvas cannot be resized to zero, and does not throw', () => {
    const { refs } = group();
    const settled = vi.fn();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    staged.whenSettled(settled);
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
      ...descriptor,
      set() {
        throw new Error('cannot resize');
      },
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(() => staged.cancel()).not.toThrow();
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'width', descriptor);
    }
    expect(settled).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalledWith('A document canvas could not be freed; memory held for it stays charged');
    logged.mockRestore();
    prepareDocumentSurfaces(refs, 'next', 21, 31, 1).cancel();
  });

  it('gives back a canvas with no backing pixels', () => {
    const { refs } = group();
    const made: HTMLCanvasElement[] = [];
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const element = create(tag, options);
      if (tag === 'canvas') made.push(element as HTMLCanvasElement);
      return element;
    }) as typeof document.createElement);
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 2);
    expect(made.map(backing)).toEqual([
      [40, 60],
      [40, 60],
      [40, 60],
    ]);
    staged.cancel();
    expect(made.map(backing)).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
  });
});

describe('a group with nothing to stage, and a second staging', () => {
  it('has nothing to wait for when no surface has a canvas, and leaves nothing pending', () => {
    const refs: Ref[] = [{ current: null }, { current: null }, { current: null }];
    const settled = vi.fn();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    staged.whenSettled(settled);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(() => staged.cancel()).not.toThrow();
    expect(() => prepareDocumentSurfaces(refs, 'next', 20, 30, 1)).not.toThrow();
  });

  it('refuses a second staging before allocating and leaves the first able to publish', () => {
    const { refs, old } = group();
    const settledFirst = vi.fn();
    const first = prepareDocumentSurfaces(refs, 'first', 20, 30, 1);
    first.whenSettled(settledFirst);
    const made: HTMLCanvasElement[] = [];
    const create = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const element = create(tag, options);
      if (tag === 'canvas') made.push(element as HTMLCanvasElement);
      return element;
    }) as typeof document.createElement);
    expect(() => prepareDocumentSurfaces(refs, 'second', 21, 31, 1)).toThrow(
      'Another document surface publication is pending'
    );
    expect(made).toEqual([]);
    expect(settledFirst).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    publishDocumentSurfaces(refs[0]!, 'first');
    expect(settledFirst).toHaveBeenCalledTimes(1);
    expect(refs.map((ref) => ref.current)).not.toEqual(old);
    expect(refs.map((ref) => backing(ref.current!))).toEqual([
      [20, 30],
      [20, 30],
      [20, 30],
    ]);
  });
});

describe('ref custody', () => {
  it('refuses different-key overlaps and duplicate refs without allocating', () => {
    const { refs } = group();
    const [main, tool, overlay] = refs as [Ref, Ref, Ref];
    const first = prepareDocumentSurfaces(refs, 'first', 20, 30, 1);
    const create = vi.spyOn(document, 'createElement');

    expect(() => prepareDocumentSurfaces([tool, overlay], 'overlap', 20, 30, 1)).toThrow('publication is pending');
    expect(() => prepareDocumentSurfaces([main, main], 'duplicate', 20, 30, 1)).toThrow('Duplicate');
    expect(create).not.toHaveBeenCalled();
    expect(refs.every(isDocumentSurfacePending)).toBe(true);
    first.cancel();
    expect(refs.some(isDocumentSurfacePending)).toBe(false);

    const next = prepareDocumentSurfaces([tool, overlay], 'next', 21, 31, 1);
    first.cancel();
    expect(isDocumentSurfacePending(tool)).toBe(true);
    publishDocumentSurfaces(tool, 'next');
    expect(backing(tool.current!)).toEqual([21, 31]);
    expect(refs.some(isDocumentSurfacePending)).toBe(false);
    next.cancel();
  });

  it('rejects nested staging from an owner callback before allocating either group', () => {
    const { refs } = group();
    const [main, tool] = refs as [Ref, Ref];
    const create = vi.spyOn(document, 'createElement');
    const nested = vi.fn(() => {
      expect(() => prepareDocumentSurfaces([tool], 'nested', 21, 31, 1)).toThrow('publication is pending');
      expect(create).not.toHaveBeenCalled();
    });
    registerDocumentSurface(main, {
      current: () => {
        nested();
        return main.current;
      },
      replace(canvas) {
        main.current = canvas;
      },
    });

    prepareDocumentSurfaces(refs, 'outer', 20, 30, 1).cancel();
    expect(nested).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('does not reenter publication or release a stage from its own replacement callback', () => {
    const { refs, shown, failures } = group();
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    failures[0] = () => {
      failures[0] = () => undefined;
      stage.cancel();
      publishDocumentSurfaces(refs[0]!, 'new');
      expect(() => prepareDocumentSurfaces(refs.slice(1), 'nested', 21, 31, 1)).toThrow('publication is pending');
    };

    publishDocumentSurfaces(refs[0]!, 'new');
    expect(shown.map((canvases) => canvases.length)).toEqual([1, 1, 1]);
    expect(refs.map((ref) => backing(ref.current!))).toEqual([
      [20, 30],
      [20, 30],
      [20, 30],
    ]);
    expect(refs.some(isDocumentSurfacePending)).toBe(false);
  });

  it('releases canvases already acquired when attribute copying fails and allows retry', () => {
    const { refs, old } = group();
    old[1]!.setAttribute('class', 'overlay');
    const failure = new Error('attribute write failed');
    const made: HTMLCanvasElement[] = [];
    const create = document.createElement.bind(document);
    const spy = vi.spyOn(document, 'createElement').mockImplementation(((
      tag: string,
      options?: ElementCreationOptions
    ) => {
      const canvas = create(tag, options) as HTMLCanvasElement;
      made.push(canvas);
      if (made.length === 2)
        vi.spyOn(canvas, 'setAttribute').mockImplementation(() => {
          throw failure;
        });
      return canvas;
    }) as typeof document.createElement);

    expect(() => prepareDocumentSurfaces(refs, 'new', 20, 30, 1)).toThrow(failure);
    expect(made.map(backing)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(refs.map((ref) => ref.current)).toEqual(old);
    expect(refs.some(isDocumentSurfacePending)).toBe(false);
    spy.mockRestore();
    prepareDocumentSurfaces(refs, 'next', 20, 30, 1).cancel();
  });
});

describe('waiters', () => {
  it('drains callbacks after throwing waiters without replacing a publication failure', () => {
    const { refs, failures } = group();
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('publication refused');
    const callbackFailure = new Error('callback refused');
    failures[0] = () => {
      throw failure;
    };
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    const later = vi.fn();
    stage.whenSettled(() => {
      throw callbackFailure;
    });
    stage.whenSettled(() => {
      throw callbackFailure;
    });
    stage.whenSettled(later);

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow(failure);
    expect(later).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith('A document canvas settlement callback failed', expect.any(AggregateError));
    stage.whenSettled(() => {
      throw callbackFailure;
    });
    expect(logged).toHaveBeenLastCalledWith('A document canvas settlement callback failed', callbackFailure);
  });

  it('run once each, in the order they were given, and a waiter given during the run runs at once', () => {
    const { refs } = group();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    const order: string[] = [];
    staged.whenSettled(() => {
      order.push('first');
      staged.whenSettled(() => order.push('given during the run'));
    });
    staged.whenSettled(() => order.push('second'));
    expect(order).toEqual([]);
    staged.cancel();
    expect(order).toEqual(['first', 'given during the run', 'second']);
    staged.cancel();
    expect(order).toEqual(['first', 'given during the run', 'second']);
  });
});

describe('the real surface component', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it('settles staged canvases when it is unmounted before anything published them, and frees the pending state', () => {
    const refs: Ref[] = [{ current: null }, { current: null }, { current: null }];
    const view = render(
      <>
        <DocumentSurface surfaceRef={refs[0]!} data-testid="a" />
        <DocumentSurface surfaceRef={refs[1]!} data-testid="b" />
        <DocumentSurface surfaceRef={refs[2]!} data-testid="c" />
      </>
    );
    const settled = vi.fn();
    const staged = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    staged.whenSettled(settled);
    expect(settled).not.toHaveBeenCalled();
    view.unmount();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(refs.map((ref) => ref.current)).toEqual([null, null, null]);
    expect(() => prepareDocumentSurfaces(refs, 'after', 20, 30, 1)).not.toThrow();
  });

  it('settles the staged canvases when they are published into the mounted surfaces, which then show them', () => {
    const refs: Ref[] = [{ current: null }, { current: null }, { current: null }];
    const view = render(
      <>
        <DocumentSurface surfaceRef={refs[0]!} data-testid="a" />
        <DocumentSurface surfaceRef={refs[1]!} data-testid="b" />
        <DocumentSurface surfaceRef={refs[2]!} data-testid="c" />
      </>
    );
    const settled = vi.fn();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 2).whenSettled(settled);
    publishDocumentSurfaces(refs[0]!, 'new');
    expect(settled).toHaveBeenCalledTimes(1);
    expect(view.container.querySelectorAll('canvas')).toHaveLength(3);
    expect(refs.map((ref) => backing(ref.current!))).toEqual([
      [40, 60],
      [40, 60],
      [40, 60],
    ]);
    view.unmount();
  });
});
