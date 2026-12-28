import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  claimDocumentGesture,
  documentGestureEnd,
  isDocumentGestureOpen,
  readDocumentGesture,
  refuseWhileDocumentGestureOpen,
  releaseDocumentGesture,
  resetDocumentGestures,
  subscribeDocumentGesture,
} from '../document-gesture';
import { openPhysicalScope } from '../../contexts/open-physical-scope';

describe('document-gesture', () => {
  // The slot is module-level, which is the point of the module and also its one
  // hazard: a case that leaves a claim behind would gate every later assertion in
  // this file. Every case is therefore torn down, and `resetDocumentGestures` is
  // itself under test below rather than assumed.
  afterEach(() => {
    resetDocumentGestures();
  });

  it('refuses a claim while a topology command holds the page, and claims again once it gives it back (PEMSG-8104)', () => {
    const owner = {};
    expect(openPhysicalScope().beginTopology(owner)).toBe(true);
    expect(claimDocumentGesture('rectangular-selection', 1)).toBe(false);
    expect(isDocumentGestureOpen()).toBe(false);
    openPhysicalScope().endTopology(owner);
    expect(claimDocumentGesture('rectangular-selection', 1)).toBe(true);
  });

  it('the shared command helper refuses while a topology command holds the page, and not once it gives it back (PEMSG-8127)', () => {
    const owner = {};
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
    openPhysicalScope().beginTopology(owner);
    expect(refuseWhileDocumentGestureOpen()).toBe(true);
    openPhysicalScope().endTopology(owner);
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
  });

  it('reports no gesture before anything claims one', () => {
    expect(isDocumentGestureOpen()).toBe(false);
    expect(readDocumentGesture()).toBeNull();
  });

  it('opens on the first claim and records the kind and the pointer it was taken with', () => {
    expect(claimDocumentGesture('rectangular-selection', 7)).toBe(true);

    expect(isDocumentGestureOpen()).toBe(true);
    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 7 });
  });

  it('notifies subscribers after ownership changes without notifying inside the pointer handler', async () => {
    const listener = vi.fn();
    const unsubscribe = subscribeDocumentGesture(listener);
    claimDocumentGesture('elliptical-selection', 12);
    expect(listener).not.toHaveBeenCalled();

    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);

    releaseDocumentGesture('elliptical-selection', 12);
    expect(listener).toHaveBeenCalledTimes(1);

    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  it.each([new Error('observer failure'), undefined])(
    'settles a release waiter and notifies later subscribers despite an earlier fault: %s',
    async (failure) => {
      const queued: VoidFunction[] = [];
      const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation((callback) => {
        queued.push(callback);
      });
      const first = vi.fn(() => {
        throw failure;
      });
      const second = vi.fn(() => {
        throw new Error('later observer failure');
      });
      const last = vi.fn();
      let unsubscribeFirst: (() => void) | undefined;
      let unsubscribeSecond: (() => void) | undefined;
      let unsubscribeLast: (() => void) | undefined;
      let settled = false;
      let waiting: Promise<void> | undefined;
      try {
        expect(claimDocumentGesture('brush-stroke', 1)).toBe(true);
        expect(queued).toHaveLength(1);
        queued.shift()!();
        unsubscribeFirst = subscribeDocumentGesture(first);
        waiting = documentGestureEnd().then(() => {
          settled = true;
        });
        unsubscribeSecond = subscribeDocumentGesture(second);
        unsubscribeLast = subscribeDocumentGesture(last);

        releaseDocumentGesture('brush-stroke', 1);
        expect(isDocumentGestureOpen()).toBe(false);
        expect(first).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        expect(queued).toHaveLength(1);
        let thrown = false;
        let observed: unknown;
        try {
          queued.shift()!();
        } catch (error) {
          thrown = true;
          observed = error;
        }
        expect(thrown).toBe(true);
        expect(observed).toBe(failure);
        expect(first).toHaveBeenCalledOnce();
        expect(second).toHaveBeenCalledOnce();
        expect(last).toHaveBeenCalledOnce();
        await Promise.resolve();
        expect(settled).toBe(true);

        unsubscribeFirst();
        unsubscribeFirst = undefined;
        unsubscribeSecond();
        unsubscribeSecond = undefined;
        // A later claim and release remain coalesced, and there is no stale waiter.
        expect(claimDocumentGesture('brush-stroke', 2)).toBe(true);
        releaseDocumentGesture('brush-stroke', 2);
        expect(queued).toHaveLength(1);
        queued.shift()!();
        expect(last).toHaveBeenCalledTimes(2);
      } finally {
        unsubscribeFirst?.();
        unsubscribeSecond?.();
        unsubscribeLast?.();
        resetDocumentGestures();
        // Drain even on the red-before branch: a release waiter must not leak into another test.
        if (waiting && !settled && claimDocumentGesture('brush-stroke', 3)) {
          releaseDocumentGesture('brush-stroke', 3);
        }
        for (const callback of queued) callback();
        await waiting;
        queue.mockRestore();
      }
    }
  );

  it('does not settle the waiter while a new gesture is already open at the coalesced notification', async () => {
    expect(claimDocumentGesture('brush-stroke', 1)).toBe(true);
    let settled = false;
    const waiting = documentGestureEnd().then(() => {
      settled = true;
    });
    try {
      releaseDocumentGesture('brush-stroke', 1);
      expect(claimDocumentGesture('brush-stroke', 2)).toBe(true);
      await Promise.resolve();
      expect(settled).toBe(false);
      releaseDocumentGesture('brush-stroke', 2);
      await waiting;
      expect(settled).toBe(true);
    } finally {
      resetDocumentGestures();
      await waiting;
    }
  });

  it('tracks a live elliptical marquee as a document gesture', () => {
    expect(claimDocumentGesture('elliptical-selection', 11)).toBe(true);

    expect(readDocumentGesture()).toEqual({ kind: 'elliptical-selection', pointerId: 11 });

    releaseDocumentGesture('elliptical-selection', 11);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('refuses a second claim, so the document has one owner at a time', () => {
    expect(claimDocumentGesture('rectangular-selection', 1)).toBe(true);
    // A different kind and a different pointer, so nothing about the loser is
    // what the refusal depends on.
    expect(claimDocumentGesture('layer-transform', 2)).toBe(false);

    expect(readDocumentGesture()).toEqual({ kind: 'rectangular-selection', pointerId: 1 });
  });

  it('ignores a release that names a different kind', () => {
    claimDocumentGesture('polygon-selection', 3);

    releaseDocumentGesture('freehand-lasso', 3);

    expect(isDocumentGestureOpen()).toBe(true);
    expect(readDocumentGesture()).toEqual({ kind: 'polygon-selection', pointerId: 3 });
  });

  it('ignores a release that names a different pointer', () => {
    claimDocumentGesture('polygon-selection', 3);

    releaseDocumentGesture('polygon-selection', 4);

    expect(isDocumentGestureOpen()).toBe(true);
  });

  it('closes on a release that names the open claim exactly', () => {
    claimDocumentGesture('freehand-lasso', 5);

    releaseDocumentGesture('freehand-lasso', 5);

    expect(isDocumentGestureOpen()).toBe(false);
    expect(readDocumentGesture()).toBeNull();
  });

  it('treats a release with nothing open as a no-op, so abort routes can call it unconditionally', () => {
    expect(() => {
      releaseDocumentGesture('shape-draw', 1);
    }).not.toThrow();

    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('releases a null-pointer claim by kind, which is the synthetic-event case', () => {
    // A caller with no pointer id still closes the keyboard: the claim records
    // the identity it was given, and `null` is an identity, not "unknown". It is
    // the same distinction `usePointerPosition` draws with its `null` sentinel.
    expect(claimDocumentGesture('brush-stroke', null)).toBe(true);
    expect(readDocumentGesture()).toEqual({ kind: 'brush-stroke', pointerId: null });

    releaseDocumentGesture('brush-stroke', null);

    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('lets the next claim through after a release, so a second gesture is not blocked by the first', () => {
    claimDocumentGesture('rectangular-selection', 1);
    releaseDocumentGesture('rectangular-selection', 1);

    expect(claimDocumentGesture('rectangular-selection', 2)).toBe(true);
  });

  it('drops a claim left behind by a mount that never released it', () => {
    // This is what a leaked claim looks like: a surface torn down between claim
    // and commit. `resetDocumentGestures` is the only way out, and it is why the
    // keyboard provider calls it on mount.
    claimDocumentGesture('layer-transform', 9);
    expect(isDocumentGestureOpen()).toBe(true);

    resetDocumentGestures();

    expect(isDocumentGestureOpen()).toBe(false);
    expect(readDocumentGesture()).toBeNull();
  });

  it('hands back a copy, so a caller cannot mutate the open claim in place', () => {
    claimDocumentGesture('polygon-selection', 2);

    const read = readDocumentGesture();
    if (!read) throw new Error('expected an open claim');
    read.kind = 'shape-draw';
    read.pointerId = 99;

    expect(readDocumentGesture()).toEqual({ kind: 'polygon-selection', pointerId: 2 });
    // And the mutated copy can never be used to close someone else's claim.
    releaseDocumentGesture('shape-draw', 99);
    expect(isDocumentGestureOpen()).toBe(true);
  });
});
