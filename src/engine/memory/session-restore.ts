/**
 * Experimental restore protocol. A verified archive is not an editable document until
 * every chunk has been consumed and the owner atomically installs the prepared candidate.
 */
import type { ArchiveRef } from './session-archive.ts';
import type { ParkToken } from './session-parking.ts';

export interface RestoreArchive {
  read(ref: ArchiveRef, signal?: AbortSignal): AsyncIterable<Blob>;
}

export interface RestoreCandidate {
  /**
   * Dispose all uninstalled resources, including ledger charges, only after actual drain.
   * If drain cannot be proven, retain those charges and reject for external reconciliation.
   */
  dispose(): void | Promise<void>;
}

export interface RestoreOwner<C extends RestoreCandidate> {
  /** Check parked lifetime, archive generation and activation request as appropriate. */
  isCurrent(token: ParkToken, ref: ArchiveRef): boolean;
  /**
   * Reserve the complete overlapping hydration peak before allocating. The candidate owns
   * retained charges on return. On rejection, unwind partial allocations and retain any
   * uncertain charges. Never publish from this method.
   */
  prepare(chunks: AsyncIterable<Blob>, signal?: AbortSignal): Promise<C>;
  /**
   * Synchronous, atomic compare-and-install. True transfers candidate ownership.
   * False leaves it with the caller. A throw has unknown effect and requires reconciliation.
   */
  install(token: ParkToken, ref: ArchiveRef, candidate: C): boolean;
}

export type RestoreResult<C> =
  | Readonly<{ status: 'restored' | 'stale' | 'cancelled' }>
  | Readonly<{ status: 'failed'; error: unknown }>
  | Readonly<{ status: 'dispose-uncertain' | 'install-uncertain'; error: unknown; candidate: C }>;

export async function restoreSession<C extends RestoreCandidate>(
  owner: RestoreOwner<C>,
  archive: RestoreArchive,
  token: ParkToken,
  ref: ArchiveRef,
  signal?: AbortSignal
): Promise<RestoreResult<C>> {
  if (signal?.aborted) return { status: 'cancelled' };
  if (token.sessionId !== ref.sessionId || !owner.isCurrent(token, ref)) return { status: 'stale' };
  let consumed = false;
  let bytes = 0;
  async function* verified(): AsyncGenerator<Blob> {
    for await (const chunk of archive.read(ref, signal)) {
      if (signal?.aborted) throw new Error('restore cancelled');
      bytes += chunk.size;
      if (!Number.isSafeInteger(bytes) || bytes > ref.bytes) throw new Error('archive length exceeded');
      yield chunk;
    }
    if (bytes !== ref.bytes) throw new Error('archive length mismatch');
    consumed = true;
  }
  const stream = verified();
  let candidate: C;
  try {
    candidate = await owner.prepare(stream, signal);
  } catch (error) {
    try {
      await stream.return(undefined);
    } catch (closeError) {
      return { status: 'failed', error: new AggregateError([error, closeError], 'Restore and stream cleanup failed') };
    }
    return signal?.aborted ? { status: 'cancelled' } : { status: 'failed', error };
  }
  let streamFailure: { error: unknown } | undefined;
  try {
    await stream.return(undefined);
  } catch (error) {
    streamFailure = { error };
  }
  let result: RestoreResult<C>;
  try {
    if (streamFailure) result = { status: 'failed', error: streamFailure.error };
    else if (!consumed) result = { status: 'failed', error: new Error('snapshot stream not fully consumed') };
    else if (signal?.aborted) result = { status: 'cancelled' };
    else if (!owner.isCurrent(token, ref)) result = { status: 'stale' };
    else {
      try {
        if (owner.install(token, ref, candidate)) return { status: 'restored' };
        result = { status: 'stale' };
      } catch (error) {
        // Never dispose a candidate that may already have been installed.
        return { status: 'install-uncertain', error, candidate };
      }
    }
  } catch (error) {
    result = { status: 'failed', error };
  }
  try {
    await candidate.dispose();
  } catch (error) {
    return { status: 'dispose-uncertain', error, candidate };
  }
  return result;
}
