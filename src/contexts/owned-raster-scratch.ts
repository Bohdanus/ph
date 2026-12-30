import type { HolderLease, PendingHolder } from '../engine/memory/workspace-holder-lease.ts';
import type { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { FreshBacking } from './physical-backing-custody.ts';
import { beginHeavyResource, pageView, type HeavyRelease } from './open-physical-scope.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import type { ClipboardCanvas } from '../util/selection.ts';

/** Cleanup failed after the exact backing was registered for retry; its caller must not publish the result. */
export class OwnedRasterScratchRetirementError extends Error {
  constructor(cause: unknown) {
    super('Private backing retirement remains unsettled', { cause });
    this.name = 'OwnedRasterScratchRetirementError';
  }
}

type ScratchRecord = {
  borrow: (owner: HeavyRelease) => (() => void) | null;
};
const exactScratch = new WeakMap<object, ScratchRecord>();

export type OwnedRasterScratch = Readonly<{
  canvas: ClipboardCanvas;
  /** Confirm dimensions and optionally materialize the operation's already-held peak reservation. */
  confirm(pending?: PendingHolder): void;
  /** Refuse publication if this scratch crossed into a different workspace-ledger authority. */
  assertCurrent(): void;
  /** Give back only this private canvas; a failed reset remains a page-scoped receipt. */
  release(): void;
  /** Transfer a confirmed raster's ledger hold to its non-destructive shared owner. */
  prepareTransfer(): () => HolderLease | undefined;
  transfer(): HolderLease | undefined;
  readonly confirmed: boolean;
  readonly settled: boolean;
  readonly retirementTracked: boolean;
}>;

/** Unlike a bytes-only probe, the exact source's live held allocation covers the source part of an append. */
export function borrowOwnedScratch(source: object, owner: HeavyRelease): (() => void) | null | undefined {
  return exactScratch.get(source)?.borrow(owner);
}

/**
 * Reserve, start and bind one exact canvas before its dimensions are inspected or changed. `reserve: false` is for a
 * child of a composite selection reservation: its physical identity is still exclusive, while the parent already holds
 * the whole numerical peak until the child and destination settle.
 */
export function allocateOwnedRasterScratch(
  owner: HeavyRelease,
  width: number,
  height: number,
  options: Readonly<{
    reserve?: boolean;
    borrowed?: readonly object[];
    ledger?: WorkspaceMemoryLedger | null;
    onBound?: (resource: Readonly<{ release(): void; readonly settled: boolean }>) => void;
  }> = {}
): OwnedRasterScratch {
  const producer = beginHeavyResource(owner);
  if (!producer) throw new Error('Scratch has no live operation authority');
  const ledger = options.ledger === undefined ? getWorkspaceLedger() : options.ledger;
  if (ledger !== getWorkspaceLedger()) {
    producer.finish();
    throw new Error('Scratch reservation belongs to a different workspace ledger');
  }
  let backing: FreshBacking | undefined;
  let canvas: ClipboardCanvas | undefined;
  let releaseRequested = false;
  let borrowers = 0;
  let releaseStarted = false;
  let confirmed = false;

  const finishProducer = () => producer.finish();
  const assertCurrent = () => {
    if (!producer.current()) throw new Error('Scratch authority ended');
    if (ledger !== getWorkspaceLedger()) throw new Error('Scratch workspace ledger changed during production');
  };
  const settle = () => {
    if (releaseStarted) return;
    releaseStarted = true;
    try {
      backing?.release();
    } catch (error) {
      if (backing?.retirementTracked && !backing.settled) throw new OwnedRasterScratchRetirementError(error);
      throw error;
    }
  };
  const release = () => {
    releaseRequested = true;
    if (borrowers === 0) settle();
  };
  const prepareTransfer = (): (() => HolderLease | undefined) => {
    if (!confirmed || releaseRequested || borrowers > 0 || !canvas)
      throw new Error('Scratch cannot transfer without a confirmed owner and no active readers');
    assertCurrent();
    const transferBacking = backing?.prepareTransfer();
    let transferred = false;
    return () => {
      if (transferred) return undefined;
      transferred = true;
      exactScratch.delete(canvas as ClipboardCanvas);
      releaseStarted = true;
      const lease = transferBacking?.();
      finishProducer();
      return lease;
    };
  };

  try {
    for (const source of options.borrowed ?? []) pageView().noteBacking(source);
    backing = new FreshBacking(ledger, width, height, 0, { reserve: options.reserve !== false });
    backing.whenSettled(finishProducer);
    producer.start();

    if (typeof OffscreenCanvas !== 'undefined') {
      // OffscreenCanvas allocates in its constructor; reserve and start the owner first, then bind the exact returned
      // identity before reading it or permitting any subsequent canvas operation.
      canvas = new OffscreenCanvas(width, height);
      backing.bind(canvas);
      options.onBound?.({
        release,
        get settled() {
          return backing?.settled ?? false;
        },
      });
      assertCurrent();
    } else {
      canvas = document.createElement('canvas');
      backing.bind(canvas);
      options.onBound?.({
        release,
        get settled() {
          return backing?.settled ?? false;
        },
      });
      assertCurrent();
      canvas.width = width;
      assertCurrent();
      canvas.height = height;
    }
    assertCurrent();
    if (canvas.width !== width || canvas.height !== height) throw new Error('Scratch authority or geometry invalid');
    assertCurrent();

    const record: ScratchRecord = {
      borrow(candidate) {
        if (candidate !== owner || releaseRequested || !producer.current() || ledger !== getWorkspaceLedger())
          return null;
        borrowers += 1;
        let done = false;
        return () => {
          if (done) return;
          done = true;
          borrowers -= 1;
          if (releaseRequested && borrowers === 0) settle();
        };
      },
    };
    exactScratch.set(canvas, record);

    return {
      canvas,
      confirm(pending) {
        if (confirmed) throw new Error('Scratch was already confirmed');
        assertCurrent();
        backing?.confirm(pending);
        assertCurrent();
        confirmed = true;
      },
      assertCurrent,
      release,
      prepareTransfer,
      transfer() {
        return prepareTransfer()();
      },
      get confirmed() {
        return confirmed;
      },
      get settled() {
        return backing?.settled ?? false;
      },
      get retirementTracked() {
        return backing?.retirementTracked ?? false;
      },
    };
  } catch (error) {
    // Keep the original constructor/authority error. FreshBacking's exact retirement receipt retries its own cleanup;
    // `whenSettled` keeps this owner child alive until that receipt confirms release.
    try {
      if (backing) backing.release();
      else finishProducer();
    } catch {
      // The exact backing remains in the page retirement ledger.
    }
    throw error;
  }
}

/** A private canvas that an asynchronous consumer can borrow until its native result settles. */
export function createOwnedRasterScratch(
  owner: HeavyRelease,
  width: number,
  height: number,
  borrowed: readonly object[],
  draw: (canvas: ClipboardCanvas) => void
): OwnedRasterScratch {
  const scratch = allocateOwnedRasterScratch(owner, width, height, { borrowed });
  try {
    draw(scratch.canvas);
    scratch.confirm();
    return scratch;
  } catch (error) {
    try {
      scratch.release();
    } catch {
      // The exact backing remains in the page retirement ledger.
    }
    throw error;
  }
}
