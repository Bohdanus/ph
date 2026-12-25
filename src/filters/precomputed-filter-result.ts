import {
  capturePresentationToken,
  checkPresentationToken,
  type PresentationToken,
  type SessionObservation,
} from '../engine/workspace/session-identity.ts';

import type { FilterAlgorithm, FilterParams, FilterRaster } from './filter-registry.ts';

/**
 * A one-shot hand-over of a filter result that was computed ahead of the commit (PEWORK-248).
 *
 * A history commit runs the `filter` processor, which is synchronous and, for Median, Surface Blur
 * and Dust and Scratches, would take seconds to minutes on the main thread. Their dialog runs the
 * same arithmetic first, in slices (`sliced-runner.ts`), then offers the finished bytes here and
 * commits through the ordinary path (`updateLayerByTool`, one `TOOL_ACTION`). The processor asks
 * `takePrecomputedFilterResult` before it computes and, on a match, uses the bytes instead of
 * running the algorithm again. Replay, redo and every later undo have no entry, so they run the
 * algorithm's `cpu` function, whose bytes these are.
 *
 * **A hit is exact by construction, not by trust.** The entry keeps the raster the result was
 * computed from and `takePrecomputedFilterResult` compares it, byte for byte, with the raster the
 * processor is about to filter, and the algorithm object and the parameters with the ones asked
 * for. Anything that differs is a miss and the processor computes as it always did, so a stale or
 * foreign entry can cost time but never changes a pixel.
 *
 * There is room for one entry. The dialog clears it when its commit returns, whatever the outcome,
 * and a hit consumes it, so the two rasters it holds (input and output) are not kept past the commit.
 */

export type PrecomputedFilterResult = Readonly<{
  algorithm: FilterAlgorithm;
  params: FilterParams;
  /** The straight-alpha RGBA8 raster `output` was computed from. Not copied: do not change it. */
  input: FilterRaster;
  /** `algorithm.cpu(input, params, 'clamp')`, whole raster, before the selection is applied. */
  output: Uint8ClampedArray;
}>;

let pending: PrecomputedFilterResult | null = null;

/** Keeps `result` for the next matching `takePrecomputedFilterResult`, replacing any entry already held. */
export function offerPrecomputedFilterResult(result: PrecomputedFilterResult): void {
  if (result.output.length !== result.input.data.length) {
    throw new RangeError('The precomputed output must be as long as its input.');
  }
  pending = result;
}

/** Drops the entry, if any. */
export function clearPrecomputedFilterResult(): void {
  pending = null;
}

/** Whether an entry is held; for tests and diagnostics. */
export function hasPrecomputedFilterResult(): boolean {
  return pending !== null;
}

const sameParams = (a: FilterParams, b: FilterParams): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && a[key] === b[key]);
};

/** Whether two RGBA8 buffers hold the same bytes, a word at a time where they are aligned. */
export function sameRasterBytes(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  if (a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0 && a.length % 4 === 0) {
    const wordsA = new Uint32Array(a.buffer, a.byteOffset, a.length / 4);
    const wordsB = new Uint32Array(b.buffer, b.byteOffset, b.length / 4);
    for (let i = 0; i < wordsA.length; i++) if (wordsA[i] !== wordsB[i]) return false;
    return true;
  }
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * The held result for exactly this algorithm, parameters and raster, handed over once; otherwise
 * null and the entry stays. A hit gives up the entry, so the caller owns the returned bytes.
 */
export function takePrecomputedFilterResult(
  algorithm: FilterAlgorithm,
  raster: FilterRaster,
  params: FilterParams
): Uint8ClampedArray | null {
  const entry = pending;
  if (entry === null) return null;
  if (entry.algorithm !== algorithm) return null;
  if (entry.input.width !== raster.width || entry.input.height !== raster.height) return null;
  if (!sameParams(entry.params, params)) return null;
  if (!sameRasterBytes(entry.input.data, raster.data)) return null;
  pending = null;
  return entry.output;
}


/** An opaque, one-shot job handle. Only the exact handle returned by offer can take or clear it. */
export type ScopedPrecomputedFilterHandle = symbol;

export type ScopedPrecomputedOffer =
  | Readonly<{ ok: true; handle: ScopedPrecomputedFilterHandle }>
  | Readonly<{ ok: false; reason: 'occupied' | 'stale' }>;

export type ScopedPrecomputedTake =
  | Readonly<{ ok: true; output: Uint8ClampedArray }>
  | Readonly<{ ok: false; reason: 'missing' | 'foreign' | 'stale' | 'mismatch' }>;

/**
 * A bounded slot for a workspace-owned live sliced-filter handover. The caller supplies the
 * current authoritative session observation at both boundaries. Only one result can be held;
 * a new job must wait for the owner to consume or clear the previous one.
 *
 * The slot does not own memory reservations or workers. A caller must keep its reservation
 * until its actual computation and transport have drained. A take transfers the output,
 * whereas clear drops only this slot's references; neither asserts physical reclamation.
 * Historical replay continues to use its explicit processor path, not this live handover.
 */
export function createScopedPrecomputedFilterSlot() {
  let entry: Readonly<{
    handle: ScopedPrecomputedFilterHandle;
    token: PresentationToken;
    result: PrecomputedFilterResult;
  }> | null = null;

  return {
    offer(
      result: PrecomputedFilterResult,
      token: PresentationToken,
      current: SessionObservation | null | undefined
    ): ScopedPrecomputedOffer {
      if (entry !== null) return { ok: false, reason: 'occupied' };
      let captured: PresentationToken;
      try {
        if (token.kind !== 'presentation') return { ok: false, reason: 'stale' };
        captured = capturePresentationToken(token);
      } catch {
        return { ok: false, reason: 'stale' };
      }
      if (!checkPresentationToken(captured, current).ok) return { ok: false, reason: 'stale' };
      if (result.output.length !== result.input.data.length) {
        throw new RangeError('The precomputed output must be as long as its input.');
      }
      const handle = Symbol('precomputed filter job');
      entry = { handle, token: captured, result: { ...result, params: Object.freeze({ ...result.params }) } };
      return { ok: true, handle };
    },

    take(
      handle: ScopedPrecomputedFilterHandle,
      current: SessionObservation | null | undefined,
      algorithm: FilterAlgorithm,
      raster: FilterRaster,
      params: FilterParams
    ): ScopedPrecomputedTake {
      const held = entry;
      if (held === null) return { ok: false, reason: 'missing' };
      if (held.handle !== handle) return { ok: false, reason: 'foreign' };
      if (!checkPresentationToken(held.token, current).ok) return { ok: false, reason: 'stale' };
      const result = held.result;
      if (
        result.algorithm !== algorithm ||
        result.input.width !== raster.width ||
        result.input.height !== raster.height ||
        !sameParams(result.params, params) ||
        !sameRasterBytes(result.input.data, raster.data)
      ) {
        return { ok: false, reason: 'mismatch' };
      }
      entry = null;
      return { ok: true, output: result.output };
    },

    clear(handle: ScopedPrecomputedFilterHandle): boolean {
      if (entry === null || entry.handle !== handle) return false;
      entry = null;
      return true;
    },
  };
}
