/**
 * Threaded or single-threaded (PEWORK-211).
 *
 * `crossOriginIsolated` was false on a plain localhost server in the card's headless Chromium 158
 * run, and no tracked file in this repository configures a COOP or COEP header. SharedArrayBuffer
 * and threaded WASM are therefore treated as OFF unless the page itself reports
 * `crossOriginIsolated === true` AND exposes SharedArrayBuffer at startup. Deployed headers are
 * never taken as proof; the runtime answer is.
 *
 * Defaults (stated here so they are decided once):
 *  - single-threaded: ONE worker (the render worker) and ONE wasm thread. Without shared memory
 *    every tile crosses a worker boundary by copy or transfer, so fan-out to a pool buys little and
 *    costs memory. A caller may still start more workers deliberately; this is the default.
 *  - threaded: `hardwareConcurrency - 1` workers, at least 2 and at most 4, and as many wasm threads
 *    as workers. An unknown core count gets the minimum, 2.
 */
import type { CapabilitySnapshot } from './snapshot.ts';

export type IsolationMode = 'threaded' | 'single-threaded';

export type IsolationReason =
  | 'cross-origin-isolated-with-shared-array-buffer'
  | 'not-cross-origin-isolated'
  | 'cross-origin-isolation-unknown'
  | 'no-shared-array-buffer'
  | 'shared-array-buffer-unknown';

export type IsolationDecision = {
  mode: IsolationMode;
  workerPoolSize: number;
  wasmThreads: number;
  reason: IsolationReason;
};

export const SINGLE_THREADED_DEFAULTS = Object.freeze({ workerPoolSize: 1, wasmThreads: 1 });

export const THREADED_POOL_BOUNDS = Object.freeze({ min: 2, max: 4 });

/** Workers for a threaded page with `hardwareConcurrency` cores (null when unknown). */
export function threadedPoolSize(hardwareConcurrency: number | null): number {
  if (typeof hardwareConcurrency !== 'number' || !Number.isFinite(hardwareConcurrency)) {
    return THREADED_POOL_BOUNDS.min;
  }
  return Math.min(THREADED_POOL_BOUNDS.max, Math.max(THREADED_POOL_BOUNDS.min, Math.floor(hardwareConcurrency) - 1));
}

/** Threaded only when isolation is reported true and SharedArrayBuffer exists; otherwise single-threaded. */
export function decideIsolation(snapshot: CapabilitySnapshot | null | undefined): IsolationDecision {
  const isolated = snapshot?.crossOriginIsolated;
  const shared = snapshot?.sharedArrayBufferAvailable;
  const single = (reason: IsolationReason): IsolationDecision => ({
    mode: 'single-threaded',
    ...SINGLE_THREADED_DEFAULTS,
    reason,
  });
  if (isolated !== true)
    return single(isolated === false ? 'not-cross-origin-isolated' : 'cross-origin-isolation-unknown');
  if (shared !== true) return single(shared === false ? 'no-shared-array-buffer' : 'shared-array-buffer-unknown');
  const pool = threadedPoolSize(snapshot?.hardwareConcurrency ?? null);
  return {
    mode: 'threaded',
    workerPoolSize: pool,
    wasmThreads: pool,
    reason: 'cross-origin-isolated-with-shared-array-buffer',
  };
}
