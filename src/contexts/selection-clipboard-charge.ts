/**
 * PEWORK-1538: the clipboard's own hold, on the shared workspace ledger, of the raster it retains. The raster object is
 * the identity, so a census that adopts the same one shares its bytes, and each gives back only its own hold. The ledger
 * keeps the bytes until the last holder lets go.
 *
 * One per store. A copy hands it a lease before publishing the raster, and after every action the store tells it which
 * raster the clipboard names, so a replacement or a clear, whatever wrote it, lets the old one go.
 */
import { acquireHolder, type HolderLease, type HolderLedger } from '../engine/memory/workspace-holder-lease.ts';

function giveBack(lease: HolderLease): void {
  try {
    lease.release();
  } catch (error) {
    // The ledger cannot say whether it took effect, so the bytes stay counted. Nothing else must be stranded by it.
    console.error('Unable to release the clipboard memory charge', error);
  }
}

export class SelectionClipboardCharge {
  private readonly holds = new Map<object, HolderLease>();
  private closed = false;

  /** Takes `lease` over. A store that has gone retains nothing, and a raster already held keeps the hold it has. */
  hold(raster: object, lease: HolderLease): void {
    if (this.closed || this.holds.has(raster)) lease.release();
    else this.holds.set(raster, lease);
  }

  /**
   * A second hold on a raster held here, for a reader that may outlast a replacement. The ledger counts the object once,
   * so it costs no byte. Answers with how to give it back; nothing is taken for a raster that is not held. `null` when the
   * raster is held and the ledger refused the second hold: the reader would then rely on a pin it does not have, so it must not
   * go on (PEMSG-7607).
   */
  borrow(ledger: HolderLedger, raster: object): (() => void) | null {
    const held = this.holds.get(raster);
    if (!held) return () => undefined;
    const shared = acquireHolder(ledger, raster, held.bytes);
    if (!shared.ok) return null;
    return () => giveBack(shared.lease);
  }

  /** Lets go of every raster but `named`. */
  retain(named: object | null | undefined): void {
    for (const [raster, lease] of this.holds) {
      if (raster === named) continue;
      this.holds.delete(raster);
      giveBack(lease);
    }
  }

  open(): void {
    this.closed = false;
  }

  /** The store is going, and its clipboard with it. */
  close(): void {
    this.closed = true;
    this.retain(null);
  }
}
