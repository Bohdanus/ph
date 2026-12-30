import { beginHeavyResource, pageView, type HeavyRelease } from './open-physical-scope.ts';
import { FreshBacking } from './physical-backing-custody.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

/**
 * One pilot factory for exclusively-owned synchronous temporary rasters.
 * A command must supply the actual live page capability. Not a new lock:
 * this child is pinned in the same heavy-operation entry. The consumer only
 * borrows the canvas for this callback; it cannot transfer its ownership.
 * Other result-producing/async APIs require their own explicit transfer protocol.
 */
export function withScopedOffscreenScratch<T extends boolean | number | string | undefined>(
  owner: HeavyRelease,
  width: number,
  height: number,
  peakExtraBytes: number,
  borrowed: readonly object[],
  consume: (canvas: OffscreenCanvas) => T
): T {
  const producer = beginHeavyResource(owner);
  if (!producer) throw new Error('Resource producer has no live operation authority');
  let backing: FreshBacking | undefined;
  let outcome: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    for (const source of borrowed) pageView().noteBacking(source);
    backing = new FreshBacking(getWorkspaceLedger(), width, height, peakExtraBytes);
    producer.start(); // the last callback-free check before native construction
    const canvas = new OffscreenCanvas(width, height);
    // Even if cancellation occurred during the factory, receive the exact result for retirement.
    backing.bind(canvas);
    if (!producer.current()) throw new Error('Resource producer is no longer current');
    if (canvas.width !== width || canvas.height !== height) throw new Error('Scratch geometry mismatch');
    if (!producer.current()) throw new Error('Resource producer is no longer current');
    const result = consume(canvas);
    if (!producer.current()) throw new Error('Resource producer is no longer current');
    backing.confirm(); // extra readback reservation is retained throughout consume()
    if (!producer.current()) throw new Error('Resource producer is no longer current');
    if (result !== undefined && typeof result !== 'boolean' && typeof result !== 'number' && typeof result !== 'string')
      throw new Error('Temporary scratch consumer cannot return an owned resource');
    outcome = { ok: true, value: result };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    backing?.release();
  } catch (cleanup) {
    // Preserve a primary fault by identity. The exact obligation was registered by FreshBacking.
    if (outcome.ok) outcome = { ok: false, error: cleanup };
  }
  try {
    // Cleanup is an external callback boundary too. A successful scalar may not
    // authorize subsequent tool work after its parent has been revoked.
    if (outcome.ok && !producer.current())
      outcome = { ok: false, error: new Error('Resource producer is no longer current') };
  } finally {
    if (!backing || backing.settled || backing.retirementTracked) producer.finish();
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
