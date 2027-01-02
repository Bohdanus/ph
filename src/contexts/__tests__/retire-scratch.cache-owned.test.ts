/**
 * A canvas a cache keeps handing out is not the caller's to give back and a reset never takes on it: `retireScratch` leaves it as it
 * is and owes nothing, instead of telling the page of an obligation that no retry could ever settle.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { keepForCache } from '../../util/release-canvas.ts';
import { pageView } from '../open-physical-scope.ts';
import { retireScratch } from '../retire-scratch.ts';

const canvas = () => ({ width: 4, height: 3 });

afterEach(() => {
  pageView().retryUnsettledMemory();
});

describe('retireScratch', () => {
  it('gives back a canvas the caller made, and says so once it reads back empty', () => {
    const own = canvas();
    const settled = vi.fn();
    expect(retireScratch(own, settled)).toBe(true);
    expect([own.width, own.height]).toEqual([0, 0]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('leaves a canvas a cache keeps as it is, owes nothing for it, and says it is settled', () => {
    const kept = keepForCache(canvas());
    const settled = vi.fn();
    expect(retireScratch(kept, settled)).toBe(true);
    expect([kept.width, kept.height], 'not reset').toEqual([4, 3]);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(pageView().holdHeavy('probe')).not.toBeNull();
  });

  it('still owes a canvas of its own whose reset does not take', () => {
    const stuck = { width: 4, height: 3 };
    Object.defineProperty(stuck, 'width', { get: () => 4, set: () => undefined });
    expect(retireScratch(stuck)).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    // Settled by the retry once the reset takes.
    Object.defineProperty(stuck, 'width', { get: () => 0, set: () => undefined });
    Object.defineProperty(stuck, 'height', { value: 0, writable: true });
    pageView().retryUnsettledMemory();
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
