/**
 * PEWORK-577/628: charges the photo already open to the workspace ledger in the same synchronous step that admits a second
 * one. The Add Photo provider supplies the outgoing photo behind the default-off second-photo gate; production does not yet
 * install reviewed decoder evidence that can enable that gate.
 *
 * WHAT IS CHARGED. Every holding of the census, by its own identity, so memory the ledger already holds is shared and
 * not charged again. Strings have no identity: each owner's are held under a key that names their size. The four display
 * canvases are one entry of the workspace's holder (workspace-memory-charge.ts), a high watermark over the open photos.
 *
 * WHAT IS NOT. Whatever the census leaves out (its header lists it), and anything a photo grows by after admission.
 *
 * WHO RELEASES WHAT. The photo part goes back when its document is disposed. The workspace part and the display entry
 * belong to the workspace's holder once the second photo is published (`commit`), until `releaseWorkspaceCharge`. A
 * second photo that was not published returns both parts with `rollback`.
 */
import {
  takeOutgoingPhotoCensus,
  isPhotoCensusCurrent,
  type CensusOwner,
  type PhotoCensusSources,
} from './outgoing-photo-census.ts';
import { acquireHolder, type HolderLease, type HolderLedger } from '../engine/memory/workspace-holder-lease.ts';
import {
  chargeLiveDisplay,
  forgetPhoto,
  releaseLeases,
  trackPublishedPhoto,
  workspaceChargeFor,
  type DisplayChargeResult,
  type RoomLender,
} from './workspace-memory-charge.ts';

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
 * What one admission took for the outgoing photo. It is open until it is settled once, by `abort`, `rollback` or
 * `commit`; after that the other two do nothing and answer false.
 */
export type OutgoingCharge = Readonly<{
  ok: true;
  /** What the admission counted, the display canvases at their size then included. */
  bytes: Readonly<Record<CensusOwner, number>>;
  /** For the photo's disposal. Idempotent. Its canvas size no longer holds the display entry up either. */
  releasePhoto: () => void;
  /** Undoes the charge exactly. Only within the synchronous block that made it. */
  abort: () => boolean;
  /** The second photo was not published: both parts go back. */
  rollback: () => boolean;
  /** The second photo was published under this id: the workspace part passes to the workspace's holder. */
  commit: (secondDocumentId: string) => boolean;
  /** Makes the display entry cover the canvases now on screen. See `chargeLiveDisplay`. */
  chargeDisplay: (lender?: RoomLender) => DisplayChargeResult;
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
    const releasePhotoLeases = () => releaseLeases(leases.photo);
    const releaseBoth = () => releaseLeases([...leases.photo, ...leases.workspace]);
    const { photo: photoStrings, workspace: workspaceStrings } = census.stringBytes;
    const wanted = [
      ...census.holdings,
      { identity: `outgoing-photo:${documentId}:${generation}:${photoStrings}`, bytes: photoStrings, owner: 'photo' },
      { identity: `outgoing-workspace:${workspaceStrings}`, bytes: workspaceStrings, owner: 'workspace' },
    ] as const;
    const workspace = workspaceChargeFor(sources, ledger);
    const before = { display: workspace.displayBytes, documentId, mark: workspace.markOf(documentId) };
    try {
      for (const { identity, bytes: size, owner } of wanted) {
        if (!size) continue;
        const held = acquireHolder(ledger, identity, size);
        if (!held.ok) {
          releaseBoth();
          return refused(held.code === 'size-mismatch' ? 'size-mismatch' : 'over-budget', held.message);
        }
        leases[owner].push(held.lease);
        bytes[owner] += size;
      }
      const display = workspace.setDisplay(workspace.sizeFor(census.displayBytes));
      if (display) {
        releaseBoth();
        return refused('over-budget', display.message);
      }
      bytes.workspace += census.displayBytes;
    } catch (error) {
      releaseBoth();
      throw error;
    }
    workspace.track(documentId, census.displayBytes);
    workspace.claim();

    let open = true;
    const settle = (action: () => void) => {
      if (!open) return false;
      open = false;
      action();
      return true;
    };
    /** The admission's own holdings go first, so the display entry is never restored while they still take room. */
    const giveBack = (undo?: typeof before) => () => {
      try {
        releaseBoth();
      } finally {
        workspace.unclaim(undo);
      }
    };
    return Object.freeze({
      ok: true,
      bytes: Object.freeze(bytes),
      releasePhoto: () => {
        try {
          releasePhotoLeases();
        } finally {
          forgetPhoto(workspace, sources, documentId);
        }
      },
      abort: () => settle(giveBack(before)),
      rollback: () => settle(giveBack()),
      commit: (secondDocumentId: string) =>
        settle(() => {
          trackPublishedPhoto(workspace, sources, secondDocumentId);
          workspace.publish(documentId, leases.workspace, releasePhotoLeases);
        }),
      chargeDisplay: (lender?: RoomLender) => chargeLiveDisplay(workspace, sources, lender),
    });
  };

  return Object.freeze({ ok: true, charge });
}
