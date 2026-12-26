import { describe, expect, it } from 'vitest';

import type { FilterAlgorithm, FilterRaster } from '../filter-registry.ts';
import { createScopedPrecomputedFilterSlot } from '../precomputed-filter-result.ts';

/**
 * Guards of the scoped result slot (PEWORK-1530) that the first suite leaves open: a malformed token is a refusal and
 * not a throw, a raster size that is not a whole positive number is refused even when the byte lengths happen to line
 * up, and a current raster that is not a plain fixed `Uint8ClampedArray` is a mismatch that keeps the entry.
 */

const algorithm = { cpu: () => new Uint8ClampedArray(0) } as unknown as FilterAlgorithm;
const params = { radius: 2 };
const observation = { sessionId: 'A', revision: 1, branchRevision: 0, activationEpoch: 0, active: true, closed: false };
const token = { kind: 'presentation', sessionId: 'A', revision: 1, branchRevision: 0, activationEpoch: 0 } as never;
const pixel = (): FilterRaster => ({ width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) });
const output = (): Uint8ClampedArray => new Uint8ClampedArray([20, 30, 40, 255]);

/** A look-alike handle reads 'missing' on an empty slot and 'foreign' on a held one, so occupancy is visible without internals. */
function occupancy(slot: ReturnType<typeof createScopedPrecomputedFilterSlot>): 'empty' | 'held' {
  const probe = slot.take(Symbol('precomputed filter job'), observation, algorithm, pixel(), params);
  if (probe.ok) throw new Error('a look-alike handle must never take');
  return probe.reason === 'missing' ? 'empty' : 'held';
}

function hold(slot: ReturnType<typeof createScopedPrecomputedFilterSlot>) {
  const offer = slot.offer({ algorithm, input: pixel(), output: output(), params }, token, observation);
  if (!offer.ok) throw new Error('Expected an accepted offer');
  return offer.handle;
}

describe('scoped precomputed filter slot: guards the first suite leaves open', () => {
  it('refuses a malformed presentation token as stale, never as a throw, and holds nothing', () => {
    const valid = token as unknown as Record<string, unknown>;
    const malformed: unknown[] = [
      null,
      undefined,
      'presentation',
      { ...valid, revision: -1 },
      { ...valid, branchRevision: 1.5 },
      { ...valid, activationEpoch: Number.NaN },
      { ...valid, sessionId: '' },
      { ...valid, sessionId: 7 },
      new Proxy(valid, {
        get(target, key) {
          if (key === 'sessionId') throw new Error('token getter');
          return Reflect.get(target, key) as unknown;
        },
      }),
    ];
    for (const bad of malformed) {
      const slot = createScopedPrecomputedFilterSlot();
      expect(slot.offer({ algorithm, input: pixel(), output: output(), params }, bad as never, observation)).toEqual({
        ok: false,
        reason: 'stale',
      });
      expect(occupancy(slot)).toBe('empty');
    }
  });

  it('refuses a malformed observation as stale at offer and at take, and keeps the entry at take', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const handle = hold(slot);
    for (const bad of [
      undefined,
      null,
      { ...observation, revision: Number.NaN },
      { sessionId: 'A' },
      { ...observation, closed: 'no' },
    ]) {
      expect(slot.take(handle, bad as never, algorithm, pixel(), params)).toEqual({ ok: false, reason: 'stale' });
    }
    expect(slot.take(handle, observation, algorithm, pixel(), params)).toMatchObject({ ok: true });
  });

  it('refuses a raster size that is not a whole positive number, even when the byte lengths line up', () => {
    const cases: Array<[number, number, number]> = [
      [1.5, 2, 12],
      [2, 2.5, 20],
      [-1, -1, 4],
      [0.5, 8, 16],
    ];
    for (const [width, height, length] of cases) {
      const slot = createScopedPrecomputedFilterSlot();
      const input = { width, height, data: new Uint8ClampedArray(length) };
      expect(() =>
        slot.offer({ algorithm, input, output: new Uint8ClampedArray(length), params }, token, observation)
      ).toThrow(RangeError);
      expect(occupancy(slot)).toBe('empty');
    }
  });

  it('refuses to hold views that are not Uint8ClampedArray, and leaves the slot empty', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const asClamped = (a: Uint8Array) => a as unknown as Uint8ClampedArray;
    const wrongInput = { width: 1, height: 1, data: asClamped(new Uint8Array([10, 20, 30, 255])) };
    expect(() => slot.offer({ algorithm, input: wrongInput, output: output(), params }, token, observation)).toThrow(
      RangeError
    );
    expect(() =>
      slot.offer({ algorithm, input: pixel(), output: asClamped(new Uint8Array(4)), params }, token, observation)
    ).toThrow(RangeError);
    expect(occupancy(slot)).toBe('empty');
  });

  it('treats a current raster that is not a plain fixed Uint8ClampedArray as a mismatch and keeps the entry', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const handle = hold(slot);
    const same = [10, 20, 30, 255];
    const shared = new Uint8ClampedArray(new SharedArrayBuffer(4));
    shared.set(same);
    const notClamped = new Uint8Array(same) as unknown as Uint8ClampedArray;
    const plain = same.slice() as unknown as Uint8ClampedArray;
    const variants: Uint8ClampedArray[] = [shared, notClamped, plain];
    const resizable = Reflect.construct(ArrayBuffer, [4, { maxByteLength: 8 }]) as ArrayBuffer;
    if ('resizable' in resizable && resizable.resizable) {
      const view = new Uint8ClampedArray(resizable);
      view.set(same);
      variants.push(view);
    }
    for (const data of variants) {
      expect(slot.take(handle, observation, algorithm, { width: 1, height: 1, data }, params)).toEqual({
        ok: false,
        reason: 'mismatch',
      });
    }
    expect(occupancy(slot)).toBe('held');
    expect(slot.take(handle, observation, algorithm, pixel(), params)).toMatchObject({ ok: true });
  });
});
