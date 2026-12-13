/**
 * The render worker's tile store (PEWORK-88 slice 6). Pure bookkeeping, no GPU objects.
 *
 * It maps a tile id to the ONE version of it the worker holds, and that version's array. A
 * lookup must name the exact version: another version is a miss, never a substitute, so a
 * reference can never render content it does not name. Every hit returns the same array object,
 * which is what lets the GPU compositor's identity-keyed residency hit across renders.
 *
 * Memory: the arrays held here never exceed `budgetBytes`. Entries are evicted least recently
 * used first (a hit or a store counts as a use). An array larger than the whole budget is not
 * kept at all. Arrays may outlive their entry while a composite that resolved them is waiting or
 * running, or while the GPU compositor still has them resident; those holders have their own
 * bounds.
 */
import type { TileId } from '../contracts/worker-protocol';

export type TileStoreStats = { entries: number; bytes: number; evictions: number };

type Entry = { version: number; array: Float32Array };

export class WorkerTileStore {
  readonly budgetBytes: number;
  /** Insertion order is recency order: the first entry is the least recently used. */
  private readonly entries = new Map<TileId, Entry>();
  private bytes = 0;
  private evictions = 0;

  constructor(budgetBytes: number) {
    if (!Number.isSafeInteger(budgetBytes) || budgetBytes < 0) {
      throw new Error('tile store budget must be a non-negative safe integer');
    }
    this.budgetBytes = budgetBytes;
  }

  get stats(): TileStoreStats {
    return { entries: this.entries.size, bytes: this.bytes, evictions: this.evictions };
  }

  /** The array stored for exactly `id@version`, marking it most recently used; else undefined. */
  get(id: TileId, version: number): Float32Array | undefined {
    const entry = this.entries.get(id);
    if (!entry || entry.version !== version) return undefined;
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry.array;
  }

  /**
   * Keeps `array` as `id@version`, replacing whatever the store held for `id` (any version: the
   * latest upload wins), then evicts least recently used entries until the budget holds.
   */
  put(id: TileId, version: number, array: Float32Array): void {
    this.remove(id);
    if (array.byteLength > this.budgetBytes) return;
    this.entries.set(id, { version, array });
    this.bytes += array.byteLength;
    for (const [victim] of this.entries) {
      if (this.bytes <= this.budgetBytes) break;
      this.remove(victim);
      this.evictions++;
    }
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  private remove(id: TileId): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.bytes -= entry.array.byteLength;
  }
}
