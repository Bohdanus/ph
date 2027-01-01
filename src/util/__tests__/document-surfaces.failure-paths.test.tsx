/**
 * The staged display canvases of a new document, and the moment they are settled (on screen or given back), for each
 * way that moment can arrive or be disturbed: a replacement that throws part-way, a rollback that throws too, a canvas that
 * cannot be resized to zero when it is given back, a group with nothing to stage, a second staging while the first is
 * pending, a waiter that registers another waiter, and the real surface component being unmounted before the layout effect
 * that would have published, and an owner that is removed, replaced or cannot say what it shows while the publication runs.
 *
 * Kills: a settle left out of any of the end states, the settled flag never set, waiters dropped or run twice or out of
 * order, a rollback that stops the original error from being the one reported, a given-back canvas left with pixels, a
 * replacement or rollback that reaches an owner that is no longer registered or no longer shows what it did, and a
 * replacement that throws without the owner being asked to show its outgoing canvas again.
 */
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DocumentSurface } from '../../components/Main/DocumentSurface.tsx';
import {
  hasUnfreedDocumentSurfaces,
  isDocumentSurfacePending,
  prepareDocumentSurfaces,
  publishDocumentSurfaces,
  registerDocumentSurface,
  resetUnfreedDocumentSurfacesForTests,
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
  resetUnfreedDocumentSurfacesForTests();
});

describe('asking to be told when the canvases cannot be confirmed freed', () => {
  it('is never told when they are freed, whether the stage ends before or after it asked', () => {
    const { refs } = group();
    const settled = vi.fn();
    const doubtful = vi.fn();
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    stage.whenSettled(settled, doubtful);

    stage.cancel();

    expect(settled).toHaveBeenCalledOnce();
    expect(doubtful).not.toHaveBeenCalled();
    stage.whenSettled(settled, doubtful);
    expect(settled).toHaveBeenCalledTimes(2);
    expect(doubtful).not.toHaveBeenCalled();
  });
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

/**
 * Three surfaces whose owners can be unmounted from inside a replacement, as an unmount cleanup does: the owner is
 * unregistered and React empties the ref. Each owner records what it was asked to show, and runs a hook after showing it.
 */
function mountedGroup() {
  const refs: Ref[] = Array.from({ length: 3 }, () => ({ current: document.createElement('canvas') }));
  const old = refs.map((ref) => ref.current!);
  const shown: HTMLCanvasElement[][] = refs.map(() => []);
  const afterShowing: ((next: HTMLCanvasElement) => void)[] = refs.map(() => () => undefined);
  const unregister: (() => void)[] = [];
  /** An error `current()` throws while it is set. */
  const currentFaults: (Error | null)[] = refs.map(() => null);
  const ownerFor = (index: number) => ({
    current: () => {
      if (currentFaults[index]) throw currentFaults[index];
      return refs[index]!.current;
    },
    replace(next: HTMLCanvasElement) {
      refs[index]!.current = next;
      shown[index]!.push(next);
      afterShowing[index]!(next);
    },
  });
  for (const [index, ref] of refs.entries()) {
    ref.current!.width = 13;
    ref.current!.height = 17;
    unregister.push(registerDocumentSurface(ref, ownerFor(index)));
  }
  /** What unmounting a surface does: the owner goes, and its ref is emptied. */
  const unmount = (index: number) => {
    unregister[index]!();
    refs[index]!.current = null;
  };
  /** The owner goes but its ref still shows what it showed: only the registration says it is gone. */
  const detach = (index: number) => unregister[index]!();
  return { refs, old, shown, afterShowing, unmount, detach, currentFaults, ownerFor };
}

describe('owner authority during publication', () => {
  it('puts nothing into an owner that a replacement callback unmounted, rolls the others back, and gives the staged canvases back', () => {
    const { refs, old, shown, afterShowing, unmount } = mountedGroup();
    const settled = vi.fn();
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced: true });
    stage.whenSettled(settled);
    const staged = shown.map(() => undefined as HTMLCanvasElement | undefined);
    afterShowing[0] = (next) => {
      staged[0] = next;
      afterShowing[0] = () => undefined;
      unmount(1);
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('Document canvas owner changed during publication');

    // The unmounted owner was not asked to show anything, and its ref was not refilled.
    expect(shown[1]).toEqual([]);
    expect(refs[1]!.current).toBeNull();
    // The one that had been replaced was put back, and the staged canvas it showed is given back with no pixels.
    expect(shown[0]).toEqual([staged[0], old[0]]);
    expect(refs[0]!.current).toBe(old[0]);
    expect(backing(staged[0]!)).toEqual([0, 0]);
    // The third was never touched and keeps its surface.
    expect(shown[2]).toEqual([]);
    expect(refs[2]!.current).toBe(old[2]);
    expect(backing(old[2]!)).toEqual([13, 17]);
    // The unmounted owner's outgoing canvas belongs to it, not to this publication: it is not zeroed. Everything this publication
    // staged is confirmed back, so it settles once.
    expect(backing(old[1]!)).toEqual([13, 17]);
    expect(staged.every((canvas) => canvas === undefined || backing(canvas)[0] === 0)).toBe(true);
    expect(hasUnfreedDocumentSurfaces()).toBe(false);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(refs.some(isDocumentSurfacePending)).toBe(false);
  });

  it('accepts a fresh staging of the surfaces that remain, and publishes it, after such a stop', () => {
    const { refs, shown, afterShowing, unmount } = mountedGroup();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    afterShowing[0] = () => {
      afterShowing[0] = () => undefined;
      unmount(1);
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('owner changed during publication');

    const remaining = [refs[0]!, refs[2]!];
    const again = prepareDocumentSurfaces(remaining, 'again', 21, 31, 1);
    publishDocumentSurfaces(remaining[0]!, 'again');

    expect(remaining.map((ref) => backing(ref.current!))).toEqual([
      [21, 31],
      [21, 31],
    ]);
    expect(refs[1]!.current).toBeNull();
    expect(shown[1]).toEqual([]);
    expect(remaining.some(isDocumentSurfacePending)).toBe(false);
    again.cancel();
  });

  it('stops before an owner that a replacement callback acted on and then unmounted, whichever it is', () => {
    const { refs, old, shown, afterShowing, unmount } = mountedGroup();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    const acted = vi.fn();
    afterShowing[1] = () => {
      afterShowing[1] = () => undefined;
      acted();
      unmount(2);
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('owner changed during publication');

    expect(acted).toHaveBeenCalledTimes(1);
    expect(shown[2]).toEqual([]);
    expect(refs[2]!.current).toBeNull();
    // Both that had been replaced are put back, the latest first.
    expect(shown[0]!.at(-1)).toBe(old[0]);
    expect(shown[1]!.at(-1)).toBe(old[1]);
    expect(refs[0]!.current).toBe(old[0]);
    expect(refs[1]!.current).toBe(old[1]);
  });

  it('leaves an owner that was registered anew during the publication alone, and does not show the old owner anything', () => {
    const { refs, old, shown, afterShowing } = mountedGroup();
    prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    const fresh = { current: vi.fn(() => refs[1]!.current), replace: vi.fn() };
    afterShowing[0] = () => {
      afterShowing[0] = () => undefined;
      registerDocumentSurface(refs[1]!, fresh);
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('owner changed during publication');

    expect(shown[1]).toEqual([]);
    expect(fresh.replace).not.toHaveBeenCalled();
    expect(refs[1]!.current).toBe(old[1]);
    expect(refs[0]!.current).toBe(old[0]);
  });

  describe('rolling back an owner that was already replaced', () => {
    it('does not repopulate one that was unmounted after its own replacement, and keeps that stage unfreed', () => {
      const { refs, old, shown, afterShowing, unmount } = mountedGroup();
      const settled = vi.fn();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
      const failure = new Error('the third surface refused');
      afterShowing[1] = () => {
        unmount(0);
      };
      afterShowing[2] = () => {
        throw failure;
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow(failure);

      expect(shown[0]).toHaveLength(1);
      expect(refs[0]!.current).toBeNull();
      // The others that had been replaced are put back.
      expect(refs[1]!.current).toBe(old[1]);
      // What the unmounted owner last showed cannot be confirmed gone: that is the doubt, and it stays.
      expect(hasUnfreedDocumentSurfaces()).toBe(true);
      expect(settled).not.toHaveBeenCalled();
    });

    it('tells whoever asked to be told when that stage ends unfreed, at once if it already has, and never when it is freed', () => {
      const { refs, afterShowing, unmount } = mountedGroup();
      const settled = vi.fn();
      const doubtful = vi.fn();
      const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
      stage.whenSettled(settled, doubtful);
      afterShowing[1] = () => {
        unmount(0);
      };
      afterShowing[2] = () => {
        throw new Error('the third surface refused');
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the third surface refused');

      expect(hasUnfreedDocumentSurfaces()).toBe(true);
      expect(settled).not.toHaveBeenCalled();
      expect(doubtful).toHaveBeenCalledOnce();
      // Asked after the doubt is already known: told at once, still never settled.
      const late = vi.fn();
      stage.whenSettled(settled, late);
      expect(late).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
    });

    it('does not ask an owner that is no longer registered to show the outgoing canvas, even while its ref still holds the staged one', () => {
      const { refs, old, shown, afterShowing, detach } = mountedGroup();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
      afterShowing[1] = () => {
        detach(0);
      };
      afterShowing[2] = () => {
        throw new Error('the third surface refused');
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the third surface refused');

      expect(shown[0]).toHaveLength(1);
      expect(refs[0]!.current).not.toBe(old[0]);
      expect(refs[1]!.current).toBe(old[1]);
      expect(hasUnfreedDocumentSurfaces()).toBe(true);
    });

    it('does not ask an owner that unmounted itself while its own replacement threw to show anything again', () => {
      const { refs, shown, afterShowing, unmount } = mountedGroup();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
      afterShowing[0] = () => {
        unmount(0);
        throw new Error('the first surface unmounted and threw');
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the first surface unmounted and threw');

      expect(shown[0]).toHaveLength(1);
      expect(refs[0]!.current).toBeNull();
      expect(shown[1]).toEqual([]);
    });

    it('asks the owner whose own replacement threw to show the outgoing canvas again, though its current() never said it changed', () => {
      const ref: Ref = { current: document.createElement('canvas') };
      const outgoing = ref.current!;
      const failure = new Error('replaceChildren threw after the DOM changed');
      const owner = {
        current: () => ref.current,
        replace: vi.fn((canvas: HTMLCanvasElement) => {
          if (canvas !== outgoing && owner.replace.mock.calls.length === 1) throw failure;
          ref.current = canvas;
        }),
      };
      registerDocumentSurface(ref, owner);
      prepareDocumentSurfaces([ref], 'new', 20, 30, 1);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(ref, 'new')).toThrow(failure);

      expect(owner.replace).toHaveBeenCalledTimes(2);
      expect(owner.replace.mock.calls[1]).toEqual([outgoing]);
      expect(ref.current).toBe(outgoing);
      expect(hasUnfreedDocumentSurfaces()).toBe(false);
    });
  });

  describe('an owner whose current() throws', () => {
    it.each([
      ['in the check before the first replacement', 'before'],
      ['in the check before a later replacement', 'during'],
    ])('stops the publication, gives the staged canvases back and settles once when it throws %s', (_name, when) => {
      const { refs, old, shown, afterShowing, currentFaults } = mountedGroup();
      const settled = vi.fn();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
      const fault = new Error('current() failed');
      if (when === 'before') currentFaults[1] = fault;
      else {
        afterShowing[0] = () => {
          currentFaults[1] = fault;
        };
      }
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow(fault);

      expect(shown[1]).toEqual([]);
      expect(shown[2]).toEqual([]);
      expect(refs.map((ref, index) => (index === 0 ? ref.current === old[0] : ref.current === old[index]))).toEqual([
        true,
        true,
        true,
      ]);
      expect(hasUnfreedDocumentSurfaces()).toBe(false);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(refs.some(isDocumentSurfacePending)).toBe(false);
    });

    it('keeps the stage unfreed when it cannot say what it shows during the rollback', () => {
      const { refs, afterShowing, currentFaults } = mountedGroup();
      const settled = vi.fn();
      prepareDocumentSurfaces(refs, 'new', 20, 30, 1).whenSettled(settled);
      afterShowing[1] = () => {
        currentFaults[0] = new Error('current() failed');
        throw new Error('the second surface refused');
      };
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the second surface refused');

      expect(hasUnfreedDocumentSurfaces()).toBe(true);
      expect(settled).not.toHaveBeenCalled();
    });
  });

  it('does not overwrite a canvas other code put into a surface when it rolls back, and reports the original failure', () => {
    const { refs, shown, afterShowing } = mountedGroup();
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
    const settled = vi.fn();
    stage.whenSettled(settled);
    const other = document.createElement('canvas');
    const failure = new Error('the second surface refused');
    afterShowing[1] = () => {
      // Other code replaced the first surface's canvas, and then this one fails.
      refs[0]!.current = other;
      throw failure;
    };
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let thrown: unknown;
    try {
      publishDocumentSurfaces(refs[0]!, 'new');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(refs[0]!.current).toBe(other);
    expect(shown[0]).toHaveLength(1);
    expect(hasUnfreedDocumentSurfaces()).toBe(true);
    expect(settled).not.toHaveBeenCalled();
  });

  it('still publishes, settles once and runs its waiters when every owner stays', () => {
    const { refs, old, shown } = mountedGroup();
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced: true });
    const settled = vi.fn();
    stage.whenSettled(settled);

    publishDocumentSurfaces(refs[0]!, 'new');

    expect(refs.map((ref) => backing(ref.current!))).toEqual([
      [20, 30],
      [20, 30],
      [20, 30],
    ]);
    expect(shown.map((canvases) => canvases.length)).toEqual([1, 1, 1]);
    expect(old.map(backing)).toEqual([
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(hasUnfreedDocumentSurfaces()).toBe(false);
  });
});

// PEWORK-1673 (PEMSG-7687): an owner is outside code. What it says it shows, and whether it is still the registered one, are
// asked again after it has run, and nothing is reset while a surface may still be showing it.
describe('an owner that does not keep its side of a publication', () => {
  const staging = (refs: Ref[]) => {
    const settled = vi.fn();
    const doubtful = vi.fn();
    const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1, { freeReplaced: true });
    stage.whenSettled(settled, doubtful);
    return { stage, settled, doubtful };
  };
  const mute = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

  it('is stopped when its replacement does nothing: every outgoing canvas stays, and the staged ones go', () => {
    const { refs, old } = group();
    const offered: HTMLCanvasElement[] = [];
    registerDocumentSurface(refs[1]!, { current: () => refs[1]!.current, replace: (next) => offered.push(next) });
    const { settled, doubtful } = staging(refs);
    mute();

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('did not keep the replacement');

    expect(refs.map((ref) => ref.current)).toEqual(old);
    expect(old.map(backing)).toEqual([
      [13, 17],
      [13, 17],
      [13, 17],
    ]);
    expect(backing(offered[0]!)).toEqual([0, 0]);
    expect(settled).toHaveBeenCalledOnce();
    expect(doubtful).not.toHaveBeenCalled();
    expect(refs.some(isDocumentSurfacePending)).toBe(false);
  });

  it('is not shown anything when asking what it shows registered another owner for its ref', () => {
    const { refs, old } = group();
    const stale = vi.fn();
    const fresh = { current: () => refs[1]!.current, replace: vi.fn() };
    let asked = 0;
    registerDocumentSurface(refs[1]!, {
      // Asked when the canvases are staged, again before the first replacement, and once more just before its own.
      current: () => {
        if (++asked === 3) registerDocumentSurface(refs[1]!, fresh);
        return refs[1]!.current;
      },
      replace: stale,
    });
    staging(refs);
    mute();

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('owner changed during publication');

    expect(stale).not.toHaveBeenCalled();
    expect(fresh.replace).not.toHaveBeenCalled();
    expect(refs.map((ref) => ref.current)).toEqual(old);
  });

  it('does not lose a canvas that the owner now registered for its ref still shows', () => {
    const { refs, old, failures } = group();
    let onScreen: HTMLCanvasElement = old[0]!;
    registerDocumentSurface(refs[0]!, {
      // Keeps answering with what it first showed.
      current: () => old[0]!,
      replace: (next) => {
        onScreen = next;
        registerDocumentSurface(refs[0]!, { current: () => onScreen, replace: vi.fn() });
      },
    });
    failures[1] = () => {
      throw new Error('the second surface refused');
    };
    const { settled, doubtful } = staging(refs);
    mute();

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the second surface refused');

    expect(backing(onScreen)).toEqual([20, 30]);
    expect(hasUnfreedDocumentSurfaces()).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(doubtful).toHaveBeenCalledOnce();
  });

  it.each([
    ['its own replacement, before the others', 0, 0],
    ['its own replacement, the last one', 2, 2],
    ['a later replacement', 2, 0],
  ])('is not treated as published when it is removed during %s', (_when, during, removed) => {
    const { refs, old, shown, failures } = group();
    const unregister = registerDocumentSurface(refs[removed]!, {
      current: () => refs[removed]!.current,
      replace(next) {
        refs[removed]!.current = next;
        shown[removed]!.push(next);
        failures[removed]!(next);
      },
    });
    failures[during] = () => {
      failures[during] = () => undefined;
      unregister();
      refs[removed]!.current = null;
    };
    const { settled, doubtful } = staging(refs);
    mute();

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow(/owner (changed|did not keep)/);

    // Nothing this publication would have replaced is reset, and nothing goes back into the owner that is gone.
    expect(old.map(backing)).toEqual([
      [13, 17],
      [13, 17],
      [13, 17],
    ]);
    expect(refs[removed]!.current).toBeNull();
    expect(shown[removed]!.length).toBeLessThanOrEqual(1);
    refs.forEach((ref, index) => {
      if (index !== removed) expect(ref.current).toBe(old[index]);
    });
    expect(settled).not.toHaveBeenCalled();
    expect(doubtful).toHaveBeenCalledOnce();
  });

  it('is asked to show the outgoing canvas again when the new one reached the screen without the owner saying so', () => {
    const { refs, old } = group();
    let onScreen: HTMLCanvasElement = old[0]!;
    registerDocumentSurface(refs[0]!, {
      current: () => old[0]!,
      replace: (next) => {
        onScreen = next;
      },
    });
    const { settled } = staging(refs);
    mute();

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('did not keep the replacement');

    expect(onScreen).toBe(old[0]);
    expect(backing(onScreen)).toEqual([13, 17]);
    expect(settled).toHaveBeenCalledOnce();
  });

  it('keeps the stage unfreed when an owner that is gone still reports its outgoing canvas', () => {
    const { refs, old, failures } = group();
    const unregister: () => void = registerDocumentSurface(refs[0]!, {
      current: () => old[0]!,
      replace: () => unregister(),
    });
    failures[1] = () => {
      throw new Error('the second surface refused');
    };
    const { settled, doubtful } = staging(refs);
    mute();

    expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the second surface refused');

    expect(hasUnfreedDocumentSurfaces()).toBe(true);
    expect(settled).not.toHaveBeenCalled();
    expect(doubtful).toHaveBeenCalledOnce();
  });

  describe('when the log itself fails', () => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    const failingLog = () =>
      vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('the log sink failed');
      });
    const stopResizing = () =>
      Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
        ...descriptor,
        set() {
          throw new Error('cannot resize');
        },
      });
    afterEach(() => Object.defineProperty(HTMLCanvasElement.prototype, 'width', descriptor));

    it('still tells whoever asked that a canvas was not freed', () => {
      const { refs } = group();
      const { stage, settled, doubtful } = staging(refs);
      stopResizing();
      failingLog();

      expect(() => stage.cancel()).not.toThrow();

      expect(doubtful).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
    });

    it('still runs the waiters after one that failed', () => {
      const { refs } = group();
      const stage = prepareDocumentSurfaces(refs, 'new', 20, 30, 1);
      stage.whenSettled(() => {
        throw new Error('a waiter failed');
      });
      const after = vi.fn();
      stage.whenSettled(after);
      failingLog();

      expect(() => stage.cancel()).not.toThrow();

      expect(after).toHaveBeenCalledOnce();
    });

    it('still reports the publication failure and not the log failure', () => {
      const { refs, failures } = group();
      failures[1] = () => {
        stopResizing();
        throw new Error('the second surface refused');
      };
      const { doubtful } = staging(refs);
      failingLog();

      expect(() => publishDocumentSurfaces(refs[0]!, 'new')).toThrow('the second surface refused');

      expect(doubtful).toHaveBeenCalledOnce();
    });
  });
});
