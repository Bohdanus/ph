/**
 * PH-03 (PEWORK-84): a pending operation holds the document claim after pointer-up, and only its
 * own ticket releases it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cancelDocumentOperation,
  claimDocumentGesture,
  isDocumentGestureOpen,
  isDocumentOperationHeld,
  readDocumentGesture,
  refuseWhileOperationHeld,
  releaseDocumentGesture,
  releaseDocumentOperation,
  resetDocumentGestures,
  subscribeDocumentGesture,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
} from '../document-gesture';

describe('document-gesture: operation-held claims', () => {
  afterEach(() => {
    resetDocumentGestures();
  });

  it('transfers the open claim without ever opening the gate, and returns the ticket', () => {
    claimDocumentGesture('paint-stroke', 3);
    const observed: boolean[] = [];
    const unsubscribe = subscribeDocumentGesture(() => observed.push(isDocumentGestureOpen()));

    const ticket = transferDocumentGestureToOperation('paint-stroke', 3, { abort: () => {} });

    expect(typeof ticket).toBe('symbol');
    expect(isDocumentGestureOpen()).toBe(true);
    expect(isDocumentOperationHeld()).toBe(true);
    expect(readDocumentGesture()).toEqual({ kind: 'paint-stroke', pointerId: 3 });
    return Promise.resolve().then(() => {
      // Subscribers only ever saw an open gate.
      expect(observed.every(Boolean)).toBe(true);
      unsubscribe();
    });
  });

  it('refuses a transfer for another kind or pointer, with no claim, or when already transferred', () => {
    const hold = { abort: vi.fn() };
    expect(transferDocumentGestureToOperation('paint-stroke', 3, hold)).toBeNull();

    claimDocumentGesture('paint-stroke', 3);
    expect(transferDocumentGestureToOperation('brush-stroke', 3, hold)).toBeNull();
    expect(transferDocumentGestureToOperation('paint-stroke', 4, hold)).toBeNull();
    expect(isDocumentOperationHeld()).toBe(false);

    expect(transferDocumentGestureToOperation('paint-stroke', 3, hold)).not.toBeNull();
    expect(transferDocumentGestureToOperation('paint-stroke', 3, hold)).toBeNull();
    expect(hold.abort).not.toHaveBeenCalled();
  });

  it('tells a listener each time a command is refused for the held edit, and stops when it unsubscribes', () => {
    claimDocumentGesture('paint-stroke', 3);
    transferDocumentGestureToOperation('paint-stroke', 3, { abort: () => {} });
    const told = vi.fn();
    const unsubscribe = subscribeHeldOperationRefusal(told);

    expect(refuseWhileOperationHeld()).toBe(true);
    expect(refuseWhileOperationHeld()).toBe(true);
    expect(told).toHaveBeenCalledTimes(2);

    unsubscribe();
    expect(refuseWhileOperationHeld()).toBe(true);
    expect(told).toHaveBeenCalledTimes(2);
  });

  it('a release by kind and pointer cannot free an operation-held claim, even a null pointer one', () => {
    claimDocumentGesture('paint-stroke', null);
    const ticket = transferDocumentGestureToOperation('paint-stroke', null, { abort: () => {} })!;

    releaseDocumentGesture('paint-stroke', null);
    expect(isDocumentGestureOpen()).toBe(true);

    releaseDocumentOperation(ticket);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('only the holding ticket releases: a settled or foreign ticket is ignored', () => {
    claimDocumentGesture('paint-stroke', 1);
    const first = transferDocumentGestureToOperation('paint-stroke', 1, { abort: () => {} })!;
    releaseDocumentOperation(first);
    expect(isDocumentGestureOpen()).toBe(false);

    claimDocumentGesture('paint-stroke', 2);
    const second = transferDocumentGestureToOperation('paint-stroke', 2, { abort: () => {} })!;
    // The old operation's late release must not free the newer operation's claim.
    releaseDocumentOperation(first);
    expect(isDocumentGestureOpen()).toBe(true);
    releaseDocumentOperation(Symbol('forged'));
    expect(isDocumentGestureOpen()).toBe(true);
    releaseDocumentOperation(second);
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a pointer gesture is not an operation: cancel does nothing and reports so', () => {
    claimDocumentGesture('paint-stroke', 1);
    expect(isDocumentOperationHeld()).toBe(false);
    expect(cancelDocumentOperation()).toBe(false);
    expect(isDocumentGestureOpen()).toBe(true);
  });

  it('cancel aborts the operation and frees the claim once, whether or not the abort released it', () => {
    claimDocumentGesture('paint-stroke', 1);
    let ticket: symbol | null = null;
    const abort = vi.fn(() => releaseDocumentOperation(ticket!));
    ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort });

    expect(cancelDocumentOperation()).toBe(true);
    expect(abort).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(cancelDocumentOperation()).toBe(false);
  });

  it('cancel frees the claim even when the operation forgets to, or its abort throws', () => {
    claimDocumentGesture('paint-stroke', 1);
    transferDocumentGestureToOperation('paint-stroke', 1, { abort: () => {} });
    expect(cancelDocumentOperation()).toBe(true);
    expect(isDocumentGestureOpen()).toBe(false);

    claimDocumentGesture('paint-stroke', 2);
    transferDocumentGestureToOperation('paint-stroke', 2, {
      abort: () => {
        throw new Error('rollback failed');
      },
    });
    expect(() => cancelDocumentOperation()).toThrow('rollback failed');
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('a reset drops the claim first, then asks the operation to abort; the late release is ignored', () => {
    claimDocumentGesture('paint-stroke', 1);
    const open: boolean[] = [];
    let ticket: symbol | null = null;
    ticket = transferDocumentGestureToOperation('paint-stroke', 1, {
      abort: () => {
        open.push(isDocumentGestureOpen());
        releaseDocumentOperation(ticket!);
      },
    });

    resetDocumentGestures();
    expect(open).toEqual([false]);
    expect(isDocumentGestureOpen()).toBe(false);

    // A newer gesture claimed after the reset is not freed by the old ticket.
    claimDocumentGesture('paint-stroke', 9);
    releaseDocumentOperation(ticket!);
    expect(isDocumentGestureOpen()).toBe(true);
  });

  it('a reset survives an operation whose abort throws', () => {
    claimDocumentGesture('paint-stroke', 1);
    transferDocumentGestureToOperation('paint-stroke', 1, {
      abort: () => {
        throw new Error('boom');
      },
    });
    expect(() => resetDocumentGestures()).not.toThrow();
    expect(isDocumentGestureOpen()).toBe(false);
  });
});
