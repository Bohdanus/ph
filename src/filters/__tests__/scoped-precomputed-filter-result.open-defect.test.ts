import { describe, expect, it } from 'vitest';

import type { FilterAlgorithm, FilterRaster } from '../filter-registry.ts';
import {
  createScopedPrecomputedFilterSlot,
  type ScopedPrecomputedOffer,
  type ScopedPrecomputedTake,
} from '../precomputed-filter-result.ts';

/**
 * Open defect (low severity): the scoped slot reads its held entry once and then calls caller-supplied code (a property
 * getter on the parameter object or on the offered result) before it commits the hand-over, so a getter that re-enters
 * the slot defeats "handed to exactly one owner exactly once" and "an occupied slot is never overwritten". Plain data
 * cannot do this; `session-identity.ts` already treats getters as a threat. Each case is `it.fails`: it passes while the
 * defect exists and starts failing when the slot re-checks its entry after the last caller code has run, at which
 * point it should be turned into an ordinary test.
 */

const algorithm = { cpu: () => new Uint8ClampedArray(0) } as unknown as FilterAlgorithm;
const observation = { sessionId: 'A', revision: 1, branchRevision: 0, activationEpoch: 0, active: true, closed: false };
const token = { kind: 'presentation', sessionId: 'A', revision: 1, branchRevision: 0, activationEpoch: 0 } as never;
const pixel = (): FilterRaster => ({ width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) });
const result = (params: Record<string, number> = { radius: 2 }) => ({
  algorithm,
  input: pixel(),
  output: new Uint8ClampedArray([20, 30, 40, 255]),
  params,
});

function reentrantParams(onRead: () => void): Record<string, number> {
  const params: Record<string, number> = {};
  Object.defineProperty(params, 'radius', {
    enumerable: true,
    get() {
      onRead();
      return 2;
    },
  });
  return params;
}

describe('scoped precomputed filter slot: re-entrancy through caller getters', () => {
  it.fails('hands the output to one taker when a parameter getter takes again', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const offer = slot.offer(result(), token, observation);
    if (!offer.ok) throw new Error('Expected an accepted offer');
    let inner: ScopedPrecomputedTake | undefined;
    const params = reentrantParams(() => {
      inner = slot.take(offer.handle, observation, algorithm, pixel(), { radius: 2 });
    });
    const outer = slot.take(offer.handle, observation, algorithm, pixel(), params);
    expect([inner?.ok, outer.ok].filter(Boolean)).toHaveLength(1);
  });

  it.fails('does not report a clear as done while the same take still hands the output over', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const offer = slot.offer(result(), token, observation);
    if (!offer.ok) throw new Error('Expected an accepted offer');
    let cleared: boolean | undefined;
    const params = reentrantParams(() => {
      cleared = slot.clear(offer.handle);
    });
    const outer = slot.take(offer.handle, observation, algorithm, pixel(), params);
    expect(cleared === true && outer.ok).toBe(false);
  });

  it.fails('refuses an offer that would overwrite one made re-entrantly while its parameters were being copied', () => {
    const slot = createScopedPrecomputedFilterSlot();
    let inner: ScopedPrecomputedOffer | undefined;
    const params = reentrantParams(() => {
      inner = slot.offer(result(), token, observation);
    });
    const outer = slot.offer(result(params), token, observation);
    expect(inner?.ok === true && outer.ok).toBe(false);
  });
});
