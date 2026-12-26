/**
 * PEWORK-577 slice 3: the one holder of what the workspace ledger charges for a workspace rather than for one of its
 * photos. There is one per workspace, found by its document canvas ref.
 *
 *  - The DISPLAY charge is a single entry, the size of the four display canvases as they are. It is replaced, never added
 *    to, so two photos are never both charged for the canvases they share, and it is read from the canvases' own backing
 *    sizes, so each axis is rounded as the canvas was.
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

  /** The admission did not publish. With `restore`, the display entry goes back to what it was before it. */
  unclaim(restore?: number) {
    this.claims -= 1;
    if (this.closed) return;
    if (!this.isCharging) this.dropDisplay();
    else if (restore !== undefined) this.setDisplay(restore);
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

/** Makes `owner`'s display entry the size of the canvases as they are now, or changes nothing. */
export function chargeLiveDisplay(
  owner: WorkspaceCharge,
  sources: WorkspaceSources,
  lender?: RoomLender
): DisplayChargeResult {
  if (!owner.isCharging) return CHARGED;
  if (displayRefs(sources).some(isDocumentSurfacePending)) {
    return refuse('surfaces-pending', 'replacement canvases are staged and not yet on screen');
  }
  if (hasUnfreedDocumentSurfaces()) return refuse('release-unconfirmed', 'a replaced canvas could not be freed');
  const bytes = liveDisplayCanvasBytes(sources);
  if (bytes === null) return refuse('display-unknown', 'a display canvas cannot be measured');
  const refusal = owner.setDisplay(bytes, lender);
  return refusal ? refuse('over-budget', refusal.message) : CHARGED;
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
