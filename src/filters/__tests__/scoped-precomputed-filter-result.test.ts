import { MessageChannel } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';

import { capturePresentationToken, type SessionObservation } from '../../engine/workspace/session-identity.ts';
import { getFilterDefinition, type FilterAlgorithm, type FilterRaster } from '../filter-registry.ts';
import { createScopedPrecomputedFilterSlot, type ScopedPrecomputedOffer } from '../precomputed-filter-result.ts';

const algorithm = getFilterDefinition('noise.median').algorithms[1] as FilterAlgorithm;
const input: FilterRaster = { width: 1, height: 1, data: new Uint8ClampedArray([10, 20, 30, 255]) };
const output = new Uint8ClampedArray([20, 30, 40, 255]);
const params = { radius: 2 };
const result = { algorithm, input, output, params };
const observation = (sessionId: string, activationEpoch = 0): SessionObservation => ({
  sessionId,
  revision: 1,
  branchRevision: 0,
  activationEpoch,
  active: true,
  closed: false,
});
const a = observation('A');
const b = observation('B', 1);
const sameBytes = () => ({ ...input, data: input.data.slice() });

function handleOf(offer: ScopedPrecomputedOffer) {
  if (!offer.ok) throw new Error('Expected an accepted offer');
  return offer.handle;
}

// postMessage detaches synchronously; Node's channel works even in the jsdom test realm.
function detach(data: Uint8ClampedArray) {
  const { port1, port2 } = new MessageChannel();
  try {
    port1.postMessage(data, [data.buffer as ArrayBuffer]);
  } finally {
    port1.close();
    port2.close();
  }
}

describe('scoped precomputed filter custody', () => {
  it('does not replace, take or clear a foreign result, even when pixels and params match', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const first = handleOf(slot.offer(result, capturePresentationToken(a), a));
    expect(slot.offer(result, capturePresentationToken(b), b)).toEqual({ ok: false, reason: 'occupied' });
    const foreign = Symbol('foreign');
    expect(slot.clear(foreign)).toBe(false);
    expect(slot.take(foreign, a, algorithm, sameBytes(), params)).toEqual({ ok: false, reason: 'foreign' });
    expect(slot.take(first, b, algorithm, sameBytes(), params)).toEqual({ ok: false, reason: 'stale' });
    expect(slot.take(first, a, algorithm, sameBytes(), params)).toEqual({ ok: true, output });
    expect(slot.take(first, a, algorithm, sameBytes(), params)).toEqual({ ok: false, reason: 'missing' });
  });

  it('fences A-B-A, changed revisions, closed sessions and a reopened document lifetime', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const first = handleOf(slot.offer(result, capturePresentationToken(a), a));
    for (const current of [
      observation('A', 2),
      { ...a, revision: 2 },
      { ...a, branchRevision: 1 },
      { ...a, closed: true },
      { ...a, active: false },
      observation('A-reopened', 2),
      null,
    ]) {
      expect(slot.take(first, current, algorithm, sameBytes(), params)).toEqual({ ok: false, reason: 'stale' });
    }
    expect(slot.clear(first)).toBe(true);
    const second = handleOf(slot.offer(result, capturePresentationToken(b), b));
    expect(slot.clear(first)).toBe(false);
    expect(slot.take(second, b, algorithm, sameBytes(), params)).toEqual({ ok: true, output });
  });

  it('refuses stale offers and leaves the slot free for a valid new job', () => {
    const slot = createScopedPrecomputedFilterSlot();
    expect(slot.offer(result, capturePresentationToken(a), b)).toEqual({ ok: false, reason: 'stale' });
    const id = handleOf(slot.offer(result, capturePresentationToken(b), b));
    expect(slot.clear(id)).toBe(true);
    expect(slot.clear(id)).toBe(false);
  });

  it('retains the independent byte and parameter checks and transfers the exact output once', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const mutableParams = { radius: 2 };
    const id = handleOf(slot.offer({ ...result, params: mutableParams }, capturePresentationToken(a), a));
    mutableParams.radius = 3;
    expect(slot.take(id, a, algorithm, sameBytes(), { radius: 3 })).toEqual({ ok: false, reason: 'mismatch' });
    const changed = sameBytes();
    changed.data[0] = 15;
    expect(slot.take(id, a, algorithm, changed, params)).toEqual({ ok: false, reason: 'mismatch' });
    const accepted = slot.take(id, a, algorithm, sameBytes(), params);
    expect(accepted.ok && accepted.output).toBe(output);
    expect(slot.clear(id)).toBe(false);
  });

  it('isolates workspace instances and rejects an invalid-length offer without retaining anything', () => {
    const first = createScopedPrecomputedFilterSlot();
    const second = createScopedPrecomputedFilterSlot();
    expect(() => first.offer({ ...result, output: new Uint8ClampedArray(1) }, capturePresentationToken(a), a)).toThrow(
      RangeError
    );
    const one = handleOf(first.offer(result, capturePresentationToken(a), a));
    const two = handleOf(second.offer(result, capturePresentationToken(a), a));
    expect(first.clear(two)).toBe(false);
    expect(second.clear(one)).toBe(false);
    expect(first.clear(one)).toBe(true);
    expect(second.clear(two)).toBe(true);
  });

  it('refuses detached held input, held output, or current bytes without throwing or transferring', () => {
    for (const target of ['input', 'output', 'current', 'both-inputs'] as const) {
      const slot = createScopedPrecomputedFilterSlot();
      const borrowed = sameBytes();
      const computed = output.slice();
      const current = sameBytes();
      const id = handleOf(slot.offer({ ...result, input: borrowed, output: computed }, capturePresentationToken(a), a));
      if (target === 'input' || target === 'both-inputs') detach(borrowed.data);
      if (target === 'output') detach(computed);
      if (target === 'current' || target === 'both-inputs') detach(current.data);
      expect(slot.take(id, a, algorithm, current, params)).toEqual({ ok: false, reason: 'mismatch' });
      expect(slot.clear(id)).toBe(true);
    }
  });

  it('captures input dimensions and view reference instead of following mutable descriptor fields', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const borrowed = sameBytes();
    const id = handleOf(slot.offer({ ...result, input: borrowed }, capturePresentationToken(a), a));
    borrowed.width = 2;
    borrowed.data = new Uint8ClampedArray([99, 99, 99, 255]);
    expect(slot.take(id, a, algorithm, sameBytes(), params)).toEqual({ ok: true, output });
  });

  it('rejects invalid raster geometry, shared or aliased bytes, and never occupies the slot', () => {
    const slot = createScopedPrecomputedFilterSlot();
    const token = capturePresentationToken(a);
    const resizable = Reflect.construct(ArrayBuffer, [4, { maxByteLength: 8 }]) as ArrayBuffer;
    const invalid = [
      { ...result, input: { ...input, width: 0 } },
      { ...result, input: { ...input, width: 1.5 } },
      { ...result, input: { ...input, width: Number.MAX_SAFE_INTEGER } },
      { ...result, input: { ...input, height: 2 } },
      { ...result, input: { ...input, data: new Uint8ClampedArray(new SharedArrayBuffer(4)) } },
      { ...result, input: { ...input, data: new Uint8ClampedArray(new ArrayBuffer(8), 0, 4) } },
      { ...result, output: new Uint8ClampedArray(new ArrayBuffer(8), 0, 4) },
      { ...result, output: input.data },
    ];
    // Older runtimes can ignore the second constructor argument; those cannot resize.
    if ('resizable' in resizable && resizable.resizable) {
      invalid.push({ ...result, output: new Uint8ClampedArray(resizable) });
    }
    for (const offer of invalid) {
      expect(() => slot.offer(offer, token, a)).toThrow(RangeError);
    }
    const id = handleOf(slot.offer(result, token, a));
    expect(slot.take(id, a, algorithm, { ...input, data: output }, params)).toEqual({ ok: false, reason: 'mismatch' });
    expect(slot.clear(id)).toBe(true);
  });
});
