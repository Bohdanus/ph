import { rgba8Bytes, type WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder, type HolderLease, type PendingHolder } from '../engine/memory/workspace-holder-lease.ts';
import { finishDisposals } from './disposal-errors.ts';
import type { BitmapSource } from './general-types.ts';
import { pageView } from './open-physical-scope.ts';

type Canvas = OffscreenCanvas | HTMLCanvasElement;

/**
 * One physical backing, not another byte counter. The shared ledger grants the
 * pending bytes; the exact holder (or still-pending grant) is retained until
 * retirement is confirmed. A failed cleanup stays reachable through the
 * existing page's retirement questions, including across provider replacement.
 */
class Backing {
  private pending?: PendingHolder;
  private lease?: HolderLease;
  private raster?: BitmapSource;
  private retired = false;
  private releasing = false;
  private unregister?: () => void;

  constructor(ledger: WorkspaceMemoryLedger | null, bytes: number) {
    if (!ledger) return;
    const grant = reserveForHolder(ledger, bytes);
    if (!grant.ok) throw new Error(`Durable composition refused: ${grant.message}`);
    this.pending = grant.pending;
  }

  bind(raster: BitmapSource): void {
    this.raster = raster;
    if (!this.pending) return;
    const acquired = this.pending.acquire(raster);
    if (!acquired.ok) throw new Error(`Durable composition refused: ${acquired.message}`);
    this.lease = acquired.lease;
    this.pending = undefined;
  }

  /** No result was made, or an exact backing was already bound. */
  release = (): void => {
    if (this.releasing) throw new Error('Composition backing retirement is already running');
    this.releasing = true;
    const failures: unknown[] = [];
    try {
      if (!this.retired) {
        try {
          const raster = this.raster;
          if (!raster) {
            this.retired = true;
          } else if (typeof (raster as ImageBitmap).close === 'function') {
            (raster as ImageBitmap).close();
            this.retired = true;
          } else {
            const canvas = raster as Canvas;
            // Keep reset diagnostics even if the dimension did change. A
            // positive-sized backing must not be credited on a failed reset.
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
              failures.push(error);
            }
            this.retired = canvas.width === 0 || canvas.height === 0;
            if (!this.retired && failures.length === 0) {
              failures.push(new Error('Composition canvas did not reset'));
            }
          }
        } catch (error) {
          failures.push(error);
        }
      }
      if (this.retired) {
        try {
          this.lease?.release();
          this.lease = undefined;
          this.pending?.fail();
          this.pending = undefined;
          this.raster = undefined;
          this.unregister?.();
          this.unregister = undefined;
        } catch (error) {
          failures.push(error);
          this.retainDebt();
        }
      } else {
        this.retainDebt();
      }
    } finally {
      this.releasing = false;
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'Multiple resource disposals failed');
  };

  private retainDebt(): void {
    if (this.unregister) return;
    this.unregister = pageView().registerQuestion('durable composition: unretired backing', () => {
      try {
        this.release();
        return false;
      } catch {
        return this.unregister !== undefined;
      }
    });
  }
}

/** Pre-admit the frame and the native result together before the first canvas.
 * The two reservations stay distinct so retirement of either cannot credit
 * the other. The no-createImageBitmap path aliases the frame and needs no copy.
 */
export function reserveCompositionBacking(
  ledger: WorkspaceMemoryLedger | null,
  width: number,
  height: number,
  converts: boolean
) {
  const bytes = rgba8Bytes(Math.max(1, Math.ceil(width)), Math.max(1, Math.ceil(height)));
  const frame = new Backing(ledger, bytes);
  let result: Backing | undefined;
  try {
    if (converts) result = new Backing(ledger, bytes);
  } catch (error) {
    frame.release();
    throw error;
  }
  return { frame, result };
}
