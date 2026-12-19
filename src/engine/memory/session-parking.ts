/**
 * Experimental session parking protocol. The editor remains the authority for lifetime,
 * revisions, pins, and publication. Archive generations are immutable and never deleted here.
 * No production caller is enabled. In particular, browser storage may be evicted.
 */
import type { ArchiveRef } from './session-archive.ts';

export type ParkToken = Readonly<{ sessionId: string; lifetime: string; revision: number; branch: number }>;

export interface ParkArchive {
  head(sessionId: string): Promise<ArchiveRef | null>;
  write(sessionId: string, expectedGeneration: string | null, data: Blob, signal?: AbortSignal): Promise<ArchiveRef>;
}

export interface PinnedSnapshot {
  readonly token: ParkToken;
  /**
   * Produce an exact, versioned snapshot of layers, masks, selection and complete history,
   * including redo and immutable processor inputs. Reserve serialization peak before calling.
   * The returned Blob must be independent of the pinned editor resources.
   */
  serialize(signal?: AbortSignal): Promise<Blob>;
  /** Release only this pin. Must retain any uncertain resource charges. */
  release(): void | Promise<void>;
}

export interface ParkingOwner {
  /** Capture the accepted state and pin its dependencies synchronously. */
  pin(sessionId: string): PinnedSnapshot | null;
  isCurrent(token: ParkToken): boolean;
  /**
   * Synchronous compare-and-install. Recheck lifetime, revision, branch, policy and other
   * pins. Return false without changing anything on mismatch. On success the owner assumes
   * the archive reference and retires only its own resident references.
   *
   * Must refuse if this would discard the sole recoverable copy without an explicitly
   * approved storage-loss policy or independent durable backup. Browser storage can be evicted.
   */
  installParked(token: ParkToken, ref: ArchiveRef): boolean;
}

export type ParkOutcome =
  | Readonly<{ status: 'parked'; ref: ArchiveRef }>
  | Readonly<{ status: 'stale' | 'cancelled' | 'refused' }>
  | Readonly<{ status: 'failed'; error: unknown }>;

export type ParkResult = ParkOutcome
  | Readonly<{ status: 'release-uncertain'; error: unknown; result: ParkOutcome; pin: PinnedSnapshot }>
  | Readonly<{ status: 'install-uncertain'; error: unknown; ref: ArchiveRef; pin: PinnedSnapshot }>;

/**
 * The caller must reserve the full overlapping serialization, Blob, IDB and pin footprint
 * before entry and retain the charge through settlement. This function never frees an editor
 * on write failure, cancellation, stale completion or rejected installation.
 */
export async function parkSession(
  owner: ParkingOwner,
  archive: ParkArchive,
  sessionId: string,
  signal?: AbortSignal
): Promise<ParkResult> {
  if (signal?.aborted) return { status: 'cancelled' };
  const pin = owner.pin(sessionId);
  if (!pin) return { status: 'refused' };
  let result: ParkOutcome;
  try {
    const head = await archive.head(sessionId);
    if (signal?.aborted) result = { status: 'cancelled' };
    else if (!owner.isCurrent(pin.token)) result = { status: 'stale' };
    else {
      const data = await pin.serialize(signal);
      if (signal?.aborted) result = { status: 'cancelled' };
      else if (!owner.isCurrent(pin.token)) result = { status: 'stale' };
      else {
        const ref = await archive.write(sessionId, head?.generation ?? null, data, signal);
        // No await between the final check and the owner's synchronous compare-and-install.
        if (signal?.aborted) result = { status: 'cancelled' };
        else if (!owner.isCurrent(pin.token)) result = { status: 'stale' };
        else {
          try {
            result = owner.installParked(pin.token, ref) ? { status: 'parked', ref } : { status: 'refused' };
          } catch (error) {
            // Installation may have taken effect. Keep the pin and reference for reconciliation.
            return { status: 'install-uncertain', error, ref, pin };
          }
        }
      }
    }
  } catch (error) {
    result = signal?.aborted ? { status: 'cancelled' } : { status: 'failed', error };
  }
  try {
    await pin.release();
  } catch (error) {
    // Preserve the installation outcome. A failed release may have had a partial effect.
    return { status: 'release-uncertain', error, result, pin };
  }
  return result;
}
