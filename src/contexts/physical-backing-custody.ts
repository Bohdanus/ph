import { rgba8Bytes, type WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type HolderLease, type PendingHolder } from '../engine/memory/workspace-holder-lease.ts';
import { finishDisposals } from './disposal-errors.ts';
import type { BitmapSource } from './general-types.ts';
import { isCurrentHeavyResource, pageView, type HeavyResource } from './open-physical-scope.ts';

/**
 * One exclusive fresh backing receipt, independent of the optional byte policy.
 * Shared ledger holders are not destructive ownership. Never replace a bound identity,
 * and never close an identity already known to the page or the numerical ledger.
 */
export class FreshBacking {
  #pending?: PendingHolder;
  #lease?: HolderLease;
  #raster?: BitmapSource;
  #state: 'reserved' | 'bound' | 'retiring' | 'settled' = 'reserved';
  #physicalRetired = false;
  readonly #receipt = {};

  readonly #ledger: WorkspaceMemoryLedger | null;
  readonly #width: number | undefined;
  readonly #height: number | undefined;

  constructor(
    ledger: WorkspaceMemoryLedger | null,
    width: number | undefined,
    height: number | undefined,
    peakExtraBytes = 0
  ) {
    this.#ledger = ledger;
    this.#width = width;
    this.#height = height;
    // A native decoder with no numerical policy may not know geometry yet.
    // Exclusivity is still bound before reading returned geometry.
    if (width === undefined || height === undefined) {
      if (ledger || width !== undefined || height !== undefined || peakExtraBytes !== 0)
        throw new Error('Unmeasured backing requires no numerical policy');
      return;
    }
    const bytes = rgba8Bytes(width, height);
    if (!ledger) return;
    const grant = reserveForHolder(ledger, bytes, peakExtraBytes);
    if (!grant.ok) throw new Error(grant.message);
    this.#pending = grant.pending;
  }

  /** Claim identity before any mutation or inspection of a potentially hostile result. */
  bind(raster: BitmapSource): void {
    if (this.#state !== 'reserved') throw new Error('Backing receipt was already bound or settled');
    if (this.#ledger?.hasAllocation(raster)) {
      pageView().noteBacking(raster);
      throw new Error('Native result aliases a ledger allocation; destructive custody refused');
    }
    if (!pageView().claimFreshBacking(raster)) {
      throw new Error('Native result aliases a known backing; destructive custody refused');
    }
    this.#raster = raster;
    this.#state = 'bound';
  }

  /** Validate both axes, then convert the reservation to the exact holder, before publication. */
  confirm(): void {
    if (this.#state !== 'bound' || !this.#raster) throw new Error('No private backing to confirm');
    const width = this.#raster.width;
    const height = this.#raster.height;
    rgba8Bytes(width, height);
    if (this.#width !== undefined && (width !== this.#width || height !== this.#height)) {
      throw new Error('Native result dimensions do not match the reserved backing');
    }
    if (this.#state !== 'bound') throw new Error('Backing custody changed during dimension validation');
    if (!this.#pending) return;
    const acquired = this.#pending.acquire(this.#raster);
    if (!acquired.ok) throw new Error(acquired.message);
    this.#lease = acquired.lease;
    this.#pending = undefined;
  }

  /** Physical retirement and accounting settlement are separate, ordered steps. */
  get settled(): boolean {
    return this.#state === 'settled';
  }

  /** True only when this exact backing's release is registered or settled. */
  get retirementTracked(): boolean {
    return pageView().retirementStarted(this.#receipt);
  }

  release = (): void => {
    if (this.#state === 'settled') return;
    this.#state = 'retiring';
    let failure: unknown;
    const settled = pageView().retire(this.#receipt, () => {
      try {
        if (!this.#physicalRetired) {
          const raster = this.#raster;
          if (raster) {
            if (typeof (raster as ImageBitmap).close === 'function') {
              (raster as ImageBitmap).close();
            } else {
              const canvas = raster as HTMLCanvasElement | OffscreenCanvas;
              // Preserve diagnostics after an effective reset, but never credit a positive or unreadable backing.
              try {
                finishDisposals([
                  () => {
                    canvas.width = 0;
                  },
                  () => {
                    canvas.height = 0;
                  },
                ]);
              } catch (error) {
                failure = error;
              }
              if (canvas.width !== 0 || canvas.height !== 0) return false;
            }
          }
          this.#physicalRetired = true;
        }
        this.#lease?.release();
        this.#lease = undefined;
        this.#pending?.fail();
        this.#pending = undefined;
        this.#raster = undefined;
        this.#state = 'settled';
        return true;
      } catch (error) {
        failure = error;
        return false;
      }
    });
    if (failure !== undefined) throw failure;
    if (!settled) throw new Error('Private backing retirement remains unsettled');
  };
}

/** Reserve both independent allocations before constructing the frame. */
export function reserveCompositionBacking(
  ledger: WorkspaceMemoryLedger | null,
  width: number,
  height: number,
  converts: boolean,
  resource: HeavyResource
) {
  if (!isCurrentHeavyResource(resource))
    throw new DOMException('Composition reservation has no live authority', 'AbortError');
  const w = Math.max(1, Math.ceil(width));
  const h = Math.max(1, Math.ceil(height));
  const frame = new FreshBacking(ledger, w, h);
  try {
    if (!isCurrentHeavyResource(resource))
      throw new DOMException('Composition reservation has no live authority', 'AbortError');
    return { frame, result: converts ? new FreshBacking(ledger, w, h) : undefined };
  } catch (error) {
    frame.release();
    throw error;
  }
}
