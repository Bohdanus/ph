/**
 * The bounded CPU content store (PH-06, PEWORK-85). It owns immutable tile bytes, counts who
 * references them and who is reading them, and keeps resident memory under a fixed budget.
 *
 * Three separate notions, kept apart on purpose:
 *  - REFERENCE: a tile map revision (or an open edit) names the content. Content with no
 *    reference is garbage and is freed. Maps hold references; leases do not.
 *  - PIN: a read lease is looking at the bytes. A pinned content is never evicted and is not
 *    freed while pinned, even if its last reference goes, so an operation that started reading a
 *    revision finishes on the bytes it started with.
 *  - RESIDENCY: whether the bytes are in memory right now. Content with a `ContentBacking` can be
 *    evicted to it and restored later; content with no backing is always resident. A missing
 *    resident copy is restored (asynchronously) or refused with a typed error; it is never
 *    replaced by other bytes and never read as zero. (Logical zero is a tile map entry that does
 *    not exist, which is a different thing and costs nothing here.)
 *
 * Aliasing. `put` copies the caller's bytes, and a lease hands out copies, so no buffer a caller
 * holds can change accepted content. `verify` recomputes every resident id to prove it.
 *
 * Memory. `residentBytes + reservedBytes` never exceeds `budgetBytes`. Space is checked (and,
 * when a backing exists, made by evicting least recently used unpinned content) BEFORE any
 * allocation, and a refusal changes nothing. A restore reserves its space before it asks the
 * backing for bytes.
 */
import {
  type ContentId,
  RasterStoreError,
  type TileContentMeta,
  contentIdOf,
  parseContentMeta,
  validatePayload,
} from './content';

/** Where evicted content goes and comes back from. `save` is synchronous; `load` may take time. */
export interface ContentBacking {
  has(id: ContentId): boolean;
  save(id: ContentId, payload: Uint8Array): void;
  load(id: ContentId): Promise<Uint8Array>;
  delete?(id: ContentId): void;
}

export type ContentStoreOptions = Readonly<{ budgetBytes: number; backing?: ContentBacking }>;

export type ContentStoreStats = Readonly<{
  budgetBytes: number;
  residentBytes: number;
  reservedBytes: number;
  contents: number;
  residentContents: number;
  pins: number;
  evictions: number;
  openEdits: number;
}>;

/** A read pin on one content. Hold it only while reading; release it on every path. */
export interface ReadLease {
  readonly id: ContentId;
  readonly meta: TileContentMeta;
  readonly owner: string;
  readonly released: boolean;
  /** A fresh copy of the bytes. */
  copy(): Uint8Array;
  readInto(target: Uint8Array, targetOffset?: number): void;
  /** Moves the pin's accounting to another owner without releasing it. */
  transferTo(owner: string): void;
  /** Idempotent. */
  release(): void;
}

type Record = {
  readonly id: ContentId;
  readonly meta: TileContentMeta;
  readonly byteLength: number;
  bytes: Uint8Array | null;
  refs: number;
  pins: number;
  lastUse: number;
  loading: Promise<void> | null;
  freed: boolean;
};

const MAX_RESTORE_ATTEMPTS = 4;

class Lease implements ReadLease {
  readonly id: ContentId;
  readonly meta: TileContentMeta;
  #owner: string;
  #record: Record | null;
  #store: ContentStore;
  constructor(store: ContentStore, record: Record, owner: string) {
    this.#store = store;
    this.#record = record;
    this.#owner = owner;
    this.id = record.id;
    this.meta = record.meta;
  }
  get owner(): string {
    return this.#owner;
  }
  get released(): boolean {
    return this.#record === null;
  }
  #live(): Record {
    if (this.#record === null) throw new RasterStoreError('released', `lease on ${this.id} was released`);
    return this.#record;
  }
  copy(): Uint8Array {
    return this.#live().bytes!.slice();
  }
  readInto(target: Uint8Array, targetOffset = 0): void {
    const bytes = this.#live().bytes!;
    if (targetOffset < 0 || targetOffset + bytes.length > target.length) {
      throw new RasterStoreError('length', 'target is too small for the content');
    }
    target.set(bytes, targetOffset);
  }
  transferTo(owner: string): void {
    this.#live();
    this.#store.moveOwner(this.#owner, owner);
    this.#owner = owner;
  }
  release(): void {
    const record = this.#record;
    if (record === null) return;
    this.#record = null;
    this.#store.unpin(record, this.#owner);
  }
}

export class ContentStore {
  readonly budgetBytes: number;
  readonly #backing: ContentBacking | undefined;
  readonly #records = new Map<ContentId, Record>();
  readonly #ownerPins = new Map<string, number>();
  #resident = 0;
  #reserved = 0;
  #pins = 0;
  #evictions = 0;
  #openEdits = 0;
  #clock = 0;

  constructor(options: ContentStoreOptions) {
    if (!Number.isSafeInteger(options.budgetBytes) || options.budgetBytes < 0) {
      throw new RasterStoreError('invalid-meta', 'budget must be a non-negative safe integer');
    }
    this.budgetBytes = options.budgetBytes;
    this.#backing = options.backing;
  }

  stats(): ContentStoreStats {
    let residentContents = 0;
    for (const record of this.#records.values()) if (record.bytes !== null) residentContents++;
    return {
      budgetBytes: this.budgetBytes,
      residentBytes: this.#resident,
      reservedBytes: this.#reserved,
      contents: this.#records.size,
      residentContents,
      pins: this.#pins,
      evictions: this.#evictions,
      openEdits: this.#openEdits,
    };
  }

  /** Outstanding pins per owner, for finding who forgot to release. */
  pinsByOwner(): ReadonlyMap<string, number> {
    return new Map(this.#ownerPins);
  }

  has(id: ContentId): boolean {
    return this.#records.has(id);
  }

  isResident(id: ContentId): boolean {
    return this.#records.get(id)?.bytes != null;
  }

  refsOf(id: ContentId): number {
    return this.#records.get(id)?.refs ?? 0;
  }

  metaOf(id: ContentId): TileContentMeta {
    return this.#need(id).meta;
  }

  /**
   * Stores a copy of `payload` and returns its id with ONE reference owned by the caller (give it
   * to a map or `release` it). Equal content is stored once: a second `put` adds a reference.
   * Refused, with nothing changed, when the payload is invalid or the budget cannot take it.
   */
  put(metaInput: TileContentMeta, payload: Uint8Array): ContentId {
    const meta = parseContentMeta(metaInput);
    if (typeof SharedArrayBuffer !== 'undefined' && payload.buffer instanceof SharedArrayBuffer) {
      throw new RasterStoreError('shared-buffer', 'content cannot be read from a shared buffer');
    }
    validatePayload(meta, payload);
    const id = contentIdOf(meta, payload);
    const existing = this.#records.get(id);
    if (existing) {
      existing.refs++;
      existing.lastUse = ++this.#clock;
      return id;
    }
    this.#makeRoom(payload.length);
    const record: Record = {
      id,
      meta,
      byteLength: payload.length,
      bytes: payload.slice(),
      refs: 1,
      pins: 0,
      lastUse: ++this.#clock,
      loading: null,
      freed: false,
    };
    this.#records.set(id, record);
    this.#resident += payload.length;
    return id;
  }

  retain(id: ContentId): void {
    this.#need(id).refs++;
  }

  release(id: ContentId): void {
    const record = this.#need(id);
    if (record.refs <= 0) throw new RasterStoreError('released', `${id} has no reference to release`);
    record.refs--;
    this.#collect(record);
  }

  /** A pin if the content is resident now, else null. Never waits and never allocates. */
  tryAcquire(id: ContentId, owner: string): ReadLease | null {
    const record = this.#records.get(id);
    if (!record || record.refs <= 0 || record.bytes === null) return null;
    return this.#pin(record, owner);
  }

  /** A pin, restoring the content from its backing first when it is not resident. */
  async acquire(id: ContentId, owner: string, signal?: AbortSignal): Promise<ReadLease> {
    for (let attempt = 0; attempt < MAX_RESTORE_ATTEMPTS; attempt++) {
      this.#checkAborted(signal);
      const record = this.#records.get(id);
      if (!record || record.refs <= 0) throw new RasterStoreError('unavailable', `${id} is not held by any reference`);
      if (record.bytes !== null) return this.#pin(record, owner);
      await this.#restore(record);
    }
    // The last restore has been awaited but nothing has looked at its result yet: the loop's own checks run at the top
    // of an attempt, and there is no further attempt. Look once more, with the same checks and no further load, so
    // content that is resident now is pinned instead of being refused as "evicted again".
    this.#checkAborted(signal);
    const last = this.#records.get(id);
    if (!last || last.refs <= 0) throw new RasterStoreError('unavailable', `${id} is not held by any reference`);
    if (last.bytes !== null) return this.#pin(last, owner);
    throw new RasterStoreError('unavailable', `${id} was evicted again before it could be pinned`);
  }

  /** Moves resident content to its backing, freeing memory. False if pinned, loading or already out. */
  evict(id: ContentId): boolean {
    if (!this.#backing) throw new RasterStoreError('no-backing', 'this store has no backing to evict to');
    const record = this.#need(id);
    if (record.bytes === null || record.pins > 0 || record.loading) return false;
    this.#evictRecord(record);
    return true;
  }

  /** Ids whose resident bytes no longer hash to their id. Always empty unless something aliased them. */
  verify(): ContentId[] {
    const bad: ContentId[] = [];
    for (const record of this.#records.values()) {
      if (record.bytes !== null && contentIdOf(record.meta, record.bytes) !== record.id) bad.push(record.id);
    }
    return bad;
  }

  /** Internal: tile edits count themselves so tests can show none is left open. */
  adjustOpenEdits(delta: 1 | -1): void {
    this.#openEdits += delta;
  }

  /** Internal: lease accounting. */
  moveOwner(from: string, to: string): void {
    this.#ownerCount(from, -1);
    this.#ownerCount(to, +1);
  }

  /** Internal: called by a lease on release. */
  unpin(record: Record, owner: string): void {
    record.pins--;
    this.#pins--;
    this.#ownerCount(owner, -1);
    this.#collect(record);
  }

  #need(id: ContentId): Record {
    const record = this.#records.get(id);
    if (!record) throw new RasterStoreError('unavailable', `unknown content ${id}`);
    return record;
  }

  #pin(record: Record, owner: string): ReadLease {
    record.pins++;
    record.lastUse = ++this.#clock;
    this.#pins++;
    this.#ownerCount(owner, +1);
    return new Lease(this, record, owner);
  }

  #ownerCount(owner: string, delta: number): void {
    const next = (this.#ownerPins.get(owner) ?? 0) + delta;
    if (next <= 0) this.#ownerPins.delete(owner);
    else this.#ownerPins.set(owner, next);
  }

  #checkAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new RasterStoreError('aborted', 'the read was cancelled');
  }

  /** Frees a record nobody references or pins. */
  #collect(record: Record): void {
    if (record.refs > 0 || record.pins > 0 || record.freed) return;
    record.freed = true;
    this.#records.delete(record.id);
    if (record.bytes !== null) {
      this.#resident -= record.byteLength;
      record.bytes = null;
    }
    this.#backing?.delete?.(record.id);
  }

  #evictRecord(record: Record): void {
    const backing = this.#backing!;
    if (!backing.has(record.id)) {
      // Save first and change nothing until it has worked: a failing backing leaves the content resident.
      try {
        backing.save(record.id, record.bytes!);
      } catch (error) {
        throw new RasterStoreError('unavailable', `could not save ${record.id} to its backing: ${String(error)}`);
      }
    }
    this.#resident -= record.byteLength;
    record.bytes = null;
    this.#evictions++;
  }

  /**
   * Makes `needed` bytes available, evicting least recently used unpinned content when a backing
   * exists. Checks that enough can be freed BEFORE evicting anything, so a refusal evicts nothing.
   */
  #makeRoom(needed: number): void {
    const free = this.budgetBytes - this.#resident - this.#reserved;
    if (needed <= free) return;
    const candidates: Record[] = [];
    let evictable = 0;
    if (this.#backing) {
      for (const record of this.#records.values()) {
        if (record.bytes !== null && record.pins === 0 && !record.loading) {
          candidates.push(record);
          evictable += record.byteLength;
        }
      }
    }
    if (free + evictable < needed) {
      throw new RasterStoreError(
        'budget',
        `need ${needed} bytes, ${free} free and ${evictable} evictable of ${this.budgetBytes}`
      );
    }
    candidates.sort((a, b) => a.lastUse - b.lastUse);
    let available = free;
    for (const record of candidates) {
      if (available >= needed) break;
      this.#evictRecord(record);
      available += record.byteLength;
    }
  }

  async #restore(record: Record): Promise<void> {
    if (record.loading) return record.loading;
    const backing = this.#backing;
    if (!backing || !backing.has(record.id)) {
      throw new RasterStoreError('unavailable', `${record.id} is not resident and has no backing copy`);
    }
    this.#makeRoom(record.byteLength);
    this.#reserved += record.byteLength;
    const run = (async () => {
      // Yield first so `record.loading` is assigned before any synchronous failure reaches `finally`.
      await Promise.resolve();
      try {
        let loaded: Uint8Array;
        try {
          loaded = (await backing.load(record.id)).slice();
        } catch (error) {
          throw new RasterStoreError('unavailable', `could not load ${record.id}: ${String(error)}`);
        }
        if (loaded.length !== record.byteLength || contentIdOf(record.meta, loaded) !== record.id) {
          throw new RasterStoreError('corrupt', `${record.id} came back from its backing with different bytes`);
        }
        if (record.freed) throw new RasterStoreError('unavailable', `${record.id} was released while loading`);
        record.bytes = loaded;
        this.#resident += record.byteLength;
      } finally {
        this.#reserved -= record.byteLength;
        record.loading = null;
      }
    })();
    record.loading = run;
    return run;
  }
}
