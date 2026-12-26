/**
 * PEWORK-577 slice 3: the one holder of what the workspace ledger charges for a workspace rather than for one of its
 * photos. There is one per workspace, found by its document canvas ref.
 *
 *  - The DISPLAY charge is a single entry for the four display canvases, read from their own backing sizes, so each axis
 *    is rounded as the canvas was. It is replaced, never added to, so two photos are never both charged for the canvases
 *    they share. It is a high watermark: while a photo is open the entry is not smaller than the largest size seen with
 *    that photo on screen, so switching between two open photos needs no recharge. It shrinks once the larger one is
 *    disposed while parked; disposed while on screen, it stays high until a recharge. That can overcount, as can a photo
 *    cropped smaller, which keeps its earlier size.
 *  - display-backing.ts (PEWORK-1477) charges, on the same ledger, an overlay it grew on a ratio change. This entry
 *    measures that canvas too, so after a recharge the grown overlay is counted twice: an overcount.
 *  - The other workspace holdings (clipboard, module caches, strings) are those of the last published admission. The next
 *    one replaces them, so entries do not accumulate. An admission still in flight holds its own.
 *  - Nothing stays charged for a workspace with neither a published admission nor one in flight.
 *
 * The photo part of a published admission is remembered per document too, so a later admission of the same photo replaces
 * it instead of adding a second holding.
 */
import { v4 as uuidv4 } from 'uuid';
import {
  acquireHolder,
  type HolderLease,
  type HolderLedger,
  type Refusal,
} from '../engine/memory/workspace-holder-lease.ts';
import { hasUnfreedDocumentSurfaces, isDocumentSurfacePending } from '../util/document-surfaces.ts';
import { displayRefs, liveDisplayCanvasBytes, type PhotoCensusSources } from './outgoing-photo-census.ts';

export type DisplayChargeRefusal = Readonly<{
  ok: false;
  reason: 'over-budget' | 'surfaces-pending' | 'release-unconfirmed' | 'display-unknown';
  detail: string;
}>;

export type DisplayChargeResult = Readonly<{ ok: true }> | DisplayChargeRefusal;

/**
 * Room held for the canvases somewhere else, a producer's scratch: `lend` returns it to the ledger and `takeBack`
 * reserves it again. Both run within one synchronous call, so nothing else can see or take the room in between.
 */
export type RoomLender = Readonly<{ lend: () => void; takeBack: () => void }>;

const CHARGED: DisplayChargeResult = Object.freeze({ ok: true });

const refuse = (reason: DisplayChargeRefusal['reason'], detail: string): DisplayChargeRefusal => ({
  ok: false,
  reason,
  detail,
});

/** Tries every lease: one that cannot be released must not strand the others. */
export function releaseLeases(leases: readonly (HolderLease | null)[]) {
  const faults: unknown[] = [];
  for (const lease of leases) {
    try {
      lease?.release();
    } catch (error) {
      faults.push(error);
    }
  }
  if (faults.length) throw faults[0];
}

const owners = new WeakMap<object, WorkspaceCharge>();
/** A fresh identity for every display entry taken: its canvases are never memory that another holder already has. */
const displayKey = (bytes: number) => `outgoing-display:${uuidv4()}:${bytes}`;

export class WorkspaceCharge {
  readonly ledger: HolderLedger;
  private display: HolderLease | null = null;
  private committed: readonly HolderLease[] = [];
  private readonly photos = new Map<string, () => void>();
  /** For each open photo of this workspace's admissions, the largest canvas bytes seen with it on screen. */
  private readonly marks = new Map<string, number>();
  /** The largest canvas bytes seen with any document on screen, for a photo tracked only after it left the screen. */
  private readonly seen = new Map<string, number>();
  private published = false;
  private claims = 0;
  private closed = false;

  constructor(ledger: HolderLedger) {
    this.ledger = ledger;
  }

  get displayBytes(): number {
    return this.display?.bytes ?? 0;
  }

  get isCharging(): boolean {
    return !this.closed && (this.published || this.claims > 0);
  }

  /** What the display entry has to be when the canvases hold `bytes` now. */
  sizeFor(bytes: number): number {
    return Math.max(bytes, ...this.marks.values());
  }

  markOf(documentId: string): number | undefined {
    return this.marks.get(documentId);
  }

  /** Remembers a photo until `forget`; its disposal must be tied to that. */
  track(documentId: string, bytes: number) {
    if (!this.closed) this.marks.set(documentId, Math.max(bytes, this.marks.get(documentId) ?? 0));
  }

  seenOf(documentId: string): number {
    return this.seen.get(documentId) ?? 0;
  }

  /** The canvases hold `bytes` with this document on screen. It holds nothing up until the document is tracked. */
  observe(documentId: string, bytes: number) {
    this.seen.set(documentId, Math.max(bytes, this.seen.get(documentId) ?? 0));
    if (this.marks.has(documentId)) this.track(documentId, bytes);
  }

  forget(documentId: string): boolean {
    this.seen.delete(documentId);
    return this.marks.delete(documentId);
  }

  /**
   * Makes the display entry `bytes`. The caller has made sure the canvases the old entry stood for are gone. The new
   * entry is taken beside the old one where it fits; otherwise the old one, and the lender's room, are given up for it,
   * and both come back if it still does not fit. Null when done; a refusal leaves the byte counts as they were.
   */
  setDisplay(bytes: number, lender?: RoomLender): Refusal | null {
    const before = this.displayBytes;
    if (bytes === before) return null;
    if (bytes === 0) {
      this.dropDisplay();
      return null;
    }
    const take = () => acquireHolder(this.ledger, displayKey(bytes), bytes);
    const keep = (lease: HolderLease) => {
      const old = this.display;
      this.display = lease;
      old?.release();
    };
    const first = take();
    if (first.ok) {
      keep(first.lease);
      return null;
    }
    if (!this.display && !lender) return first;
    lender?.lend();
    let taken = false;
    try {
      this.dropDisplay();
      const second = take();
      if (!second.ok) return second;
      taken = true;
      keep(second.lease);
      return null;
    } finally {
      if (!taken) {
        try {
          this.restoreDisplay(before);
        } finally {
          lender?.takeBack();
        }
      }
    }
  }

  private dropDisplay() {
    const old = this.display;
    // Forgotten first: a release that throws leaves its bytes counted, which is the safe error, and is not tried again.
    this.display = null;
    old?.release();
  }

  private restoreDisplay(bytes: number) {
    if (!bytes || this.display) return;
    const held = acquireHolder(this.ledger, displayKey(bytes), bytes);
    if (!held.ok) throw new Error(`the display charge could not be taken back: ${held.message}`);
    this.display = held.lease;
  }

  /** An admission is in flight and relies on the display entry. */
  claim() {
    this.claims += 1;
  }

  /** The admission did not publish. With `undo`, the display entry and the photo's mark go back to what they were. */
  unclaim(undo?: Readonly<{ display: number; documentId: string; mark: number | undefined }>) {
    this.claims -= 1;
    if (this.closed) return;
    if (!this.isCharging) {
      this.marks.clear();
      this.seen.clear();
      this.dropDisplay();
    } else if (undo) {
      if (undo.mark === undefined) this.marks.delete(undo.documentId);
      else this.marks.set(undo.documentId, undo.mark);
      this.setDisplay(undo.display);
    }
  }

  /** The admission published: its workspace holdings, and its photo part, replace those of the one before. */
  publish(documentId: string, holdings: readonly HolderLease[], releasePhoto: () => void) {
    this.claims -= 1;
    if (this.closed) {
      releaseLeases(holdings);
      return;
    }
    const previous = this.committed;
    const previousPhoto = this.photos.get(documentId);
    this.committed = holdings;
    this.photos.set(documentId, releasePhoto);
    this.published = true;
    try {
      releaseLeases(previous);
    } finally {
      previousPhoto?.();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    const held = [this.display, ...this.committed];
    this.display = null;
    this.committed = [];
    this.marks.clear();
    this.seen.clear();
    releaseLeases(held);
  }
}

type WorkspaceSources = Pick<PhotoCensusSources, 'store'>;

/** The holder for this workspace on this ledger. A holder left from a replaced ledger is closed. */
export function workspaceChargeFor(sources: WorkspaceSources, ledger: HolderLedger): WorkspaceCharge {
  const key = sources.store.canvasRef;
  const existing = owners.get(key);
  if (existing && existing.ledger === ledger) return existing;
  const next = new WorkspaceCharge(ledger);
  owners.set(key, next);
  existing?.close();
  return next;
}

/** The canvases as they are, or why their size cannot be relied on. */
function measureCanvases(sources: WorkspaceSources): number | DisplayChargeRefusal {
  if (displayRefs(sources).some(isDocumentSurfacePending)) {
    return refuse('surfaces-pending', 'replacement canvases are staged and not yet on screen');
  }
  if (hasUnfreedDocumentSurfaces()) return refuse('release-unconfirmed', 'a replaced canvas could not be freed');
  return liveDisplayCanvasBytes(sources) ?? refuse('display-unknown', 'a display canvas cannot be measured');
}

/**
 * Makes `owner`'s display entry cover the canvases as they are now and every open photo it tracks, or leaves the ledger
 * as it was.
 */
export function chargeLiveDisplay(
  owner: WorkspaceCharge,
  sources: WorkspaceSources,
  lender?: RoomLender
): DisplayChargeResult {
  if (!owner.isCharging) return CHARGED;
  const bytes = measureCanvases(sources);
  if (typeof bytes !== 'number') return bytes;
  // Before the charge: the canvases are this size whether or not it fits.
  owner.observe(sources.store.getCurrentState().documentId, bytes);
  const refusal = owner.setDisplay(owner.sizeFor(bytes), lender);
  return refusal ? refuse('over-budget', refusal.message) : CHARGED;
}

/** A tracked photo was disposed: the display entry may shrink to what the screen and the other photos need. */
export function forgetPhoto(owner: WorkspaceCharge, sources: WorkspaceSources, documentId: string): void {
  if (!owner.forget(documentId) || !owner.isCharging) return;
  const bytes = measureCanvases(sources);
  if (typeof bytes !== 'number') return;
  const size = owner.sizeFor(bytes);
  if (size < owner.displayBytes) owner.setDisplay(size);
}

/**
 * Call once the second photo is published as `documentId`: the canvas size it was on screen with is then covered until
 * its document is disposed. It may have left the screen since.
 */
export function trackPublishedPhoto(
  owner: WorkspaceCharge,
  sources: Pick<PhotoCensusSources, 'store' | 'registry'>,
  documentId: string
): void {
  const { registry, store } = sources;
  const bytes = measureCanvases(sources);
  owner.track(documentId, Math.max(typeof bytes === 'number' ? bytes : 0, owner.seenOf(documentId)));
  try {
    const generation = registry.getDocumentGeneration(documentId);
    registry.attachDocumentRelease(documentId, () => forgetPhoto(owner, sources, documentId), generation);
    // Off screen, a recharge since may have left the entry below this photo's size. A refusal keeps it as it is.
    if (store.getCurrentState().documentId !== documentId) chargeLiveDisplay(owner, sources);
  } catch {
    // B is already published, so this cannot refuse it. Unwatched, its size can hold the entry up: an overcount.
  }
}

/**
 * Call after anything else resizes or replaces the display canvases (a photo switch, a close, a new display ratio). Does
 * nothing for a workspace that charges nothing. A refusal leaves the earlier size charged.
 */
export function rechargeWorkspaceDisplay(sources: WorkspaceSources): DisplayChargeResult {
  const owner = owners.get(sources.store.canvasRef);
  return owner ? chargeLiveDisplay(owner, sources) : CHARGED;
}

/** Call when the workspace goes: returns its display entry and workspace holdings. Photo parts go with their photos. */
export function releaseWorkspaceCharge(sources: WorkspaceSources): void {
  const key = sources.store.canvasRef;
  const owner = owners.get(key);
  owners.delete(key);
  owner?.close();
}
