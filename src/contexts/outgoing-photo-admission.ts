/**
 * PEWORK-577 slice 2: charges the photo already open to the workspace ledger in the same synchronous step that admits a
 * second one. Nothing in production passes an outgoing photo yet.
 *
 * WHAT IS CHARGED. Every holding of the census, by its own identity, so memory the ledger already holds is shared and
 * not charged again. Strings have no identity and the display canvases change size under theirs, so each owner's part of
 * those is held under a key that names its size: admissions that see the same size share it, and a changed size is held
 * beside the old one until that is released, which overcounts.
 *
 * WHAT IS NOT. Whatever the census leaves out (its header lists it), and anything the photo grows by after admission.
 *
 * The second photo's four live display canvases are NOT charged once its scratch drains after publication: the only
 * display charge left is the outgoing one, at the outgoing photo's size, so the shortfall can reach about 192 MB at
 * 12 MP and ratio 1. No caller may be wired to pass an outgoing photo until the canvases are re-accounted at drain
 * (PEWORK-577 slice 3 / PEWORK-1466).
 *
 * ORDER OF ROLLBACK. The grant's `rollback()` must run after the scratch has drained; before that it returns false and
 * releases nothing. A call placed only in a caller's `catch`, ahead of the `finally` that drains, would leave the outgoing
 * photo's charge stranded.
 */
import {
  takeOutgoingPhotoCensus,
  isPhotoCensusCurrent,
  type CensusOwner,
  type PhotoCensusSources,
} from './outgoing-photo-census.ts';
import { acquireHolder, type HolderLease, type HolderLedger } from '../engine/memory/workspace-holder-lease.ts';

/** The open photo as the caller saw it when the second file was picked. */
export type OutgoingPhoto = Readonly<{
  sources: PhotoCensusSources;
  documentId: string;
  generation: number;
  documentRevision: number;
}>;

export type OutgoingRefusal = Readonly<{
  ok: false;
  reason: 'outgoing-unknown' | 'outgoing-changed' | 'over-budget' | 'size-mismatch';
  detail: string;
}>;

/**
 * The ledger holders one admission took for the outgoing photo. `photo` goes back when that document is gone,
 * `workspace` (clipboard, module caches, display canvases) only with the workspace. Releases are idempotent.
 */
export type OutgoingCharge = Readonly<{
  ok: true;
  bytes: Readonly<Record<CensusOwner, number>>;
  releasePhoto: () => void;
  releaseWorkspace: () => void;
}>;

export type ObservedOutgoingPhoto = Readonly<{
  ok: true;
  /** Synchronous: the census is retaken, compared and charged without yielding. A refusal leaves the ledger unchanged. */
  charge: (ledger: HolderLedger) => OutgoingCharge | OutgoingRefusal;
}>;

const refused = (reason: OutgoingRefusal['reason'], detail: string): OutgoingRefusal => ({
  ok: false,
  reason,
  detail,
});

function isSamePhoto({ sources, documentId, generation, documentRevision }: OutgoingPhoto): boolean {
  const state = sources.store.getCurrentState();
  return (
    state.documentId === documentId &&
    state.documentRevision === documentRevision &&
    sources.registry.getDocumentGeneration(documentId) === generation
  );
}

/** Tries every lease: one that cannot be released must not strand the others. */
function releaseLeases(leases: readonly HolderLease[]) {
  const faults: unknown[] = [];
  for (const lease of leases) {
    try {
      lease.release();
    } catch (error) {
      faults.push(error);
    }
  }
  if (faults.length) throw faults[0];
}

/** Takes the census the later charge must still match. Allocates no raster and charges nothing. */
export function observeOutgoingPhoto(outgoing: OutgoingPhoto): ObservedOutgoingPhoto | OutgoingRefusal {
  const { sources, documentId, generation } = outgoing;
  if (!isSamePhoto(outgoing)) return refused('outgoing-changed', 'the photo is not the one that was picked beside');
  const census = takeOutgoingPhotoCensus(sources);
  if (!census.ok) return refused('outgoing-unknown', `${census.reason}: ${census.detail}`);
  if (census.documentId !== documentId || census.generation !== generation) {
    return refused('outgoing-changed', 'the census is of another document');
  }

  const charge = (ledger: HolderLedger): OutgoingCharge | OutgoingRefusal => {
    if (!isSamePhoto(outgoing) || !isPhotoCensusCurrent(census, sources)) {
      return refused('outgoing-changed', 'the photo changed after it was counted');
    }
    const leases: Record<CensusOwner, HolderLease[]> = { photo: [], workspace: [] };
    const bytes: Record<CensusOwner, number> = { photo: 0, workspace: 0 };
    const rollback = () => releaseLeases([...leases.photo, ...leases.workspace]);
    const unnamed = {
      photo: census.stringBytes.photo,
      workspace: census.stringBytes.workspace + census.displayBytes,
    };
    const wanted = [
      ...census.holdings,
      { identity: `outgoing-photo:${documentId}:${generation}:${unnamed.photo}`, bytes: unnamed.photo, owner: 'photo' },
      { identity: `outgoing-workspace:${unnamed.workspace}`, bytes: unnamed.workspace, owner: 'workspace' },
    ] as const;
    try {
      for (const { identity, bytes: size, owner } of wanted) {
        if (!size) continue;
        const held = acquireHolder(ledger, identity, size);
        if (!held.ok) {
          rollback();
          return refused(held.code === 'size-mismatch' ? 'size-mismatch' : 'over-budget', held.message);
        }
        leases[owner].push(held.lease);
        bytes[owner] += size;
      }
    } catch (error) {
      rollback();
      throw error;
    }
    return Object.freeze({
      ok: true,
      bytes: Object.freeze(bytes),
      releasePhoto: () => releaseLeases(leases.photo),
      releaseWorkspace: () => releaseLeases(leases.workspace),
    });
  };

  return Object.freeze({ ok: true, charge });
}
