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
 * when a backing exists, made by evicting least recently used unpinned content) BEFORE the bytes
 * it is for are allocated. A restore reserves its space before it asks the backing for bytes. The
 * one allocation outside the budget is the copy handed to `ContentBacking.save`: one content's
 * bytes for as long as that call runs.
 *
 * Refusals. When too little can be freed the refusal comes before any eviction and changes
 * nothing, unless a callback took the room during an earlier one. When the backing fails part-way, contents already evicted stay evicted: each was saved
 * first, so it is restorable, and its saved copy is not deleted. The content that failed stays
 * resident.
 *
 * Re-entrancy. A backing callback may call back into the store. Nothing decided before a callback
 * is trusted after it: room is planned again after each eviction, and a record is evicted only if
 * it is still unpinned and holds the bytes that were saved. While a callback runs for an id, that
 * id is neither evicted nor deleted by a nested call.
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
  /** True only for content that is completely saved and can be loaded. */
  has(id: ContentId): boolean;
  /**
   * `payload` is the backing's own copy, so it may be kept. It must still be unchanged (and not
   * detached) on return, and `has` must then be true; otherwise the save is refused.
   */
  save(id: ContentId, payload: Uint8Array): void;
  /** Must not wait on this store for the same id: that restore is waiting for it. */
  load(id: ContentId): Promise<Uint8Array>;
  /** Takes effect before it returns. Also called for content the backing does not hold. */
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

const unavailable = (message: string, cause: unknown): RasterStoreError => {
  const error = new RasterStoreError('unavailable', `${message}: ${String(cause)}`);
  error.cause = cause;
  return error;
};

/** Runs `release` for every item even if one throws, then throws the first error. */
export function releaseEach<T>(items: Iterable<T>, release: (item: T) => void): void {
  let first: { error: unknown } | null = null;
  for (const item of items) {
    try {
      release(item);
    } catch (error) {
      first ??= { error };
    }
  }
  if (first) throw first.error;
}

/** Cleanup on the way out of a failure: the first error is the one to report, not this one's. */
export function cleanUp(run: () => void): void {
  try {
    run();
  } catch {
    // the caller is already throwing
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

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
  /** Ids an eviction or deletion is calling the backing about right now. */
  readonly #busy = new Set<ContentId>();
  /** Ids whose last save failed or was refused: `has` is not believed until a save succeeds. */
  readonly #unproven = new Set<ContentId>();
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
   * Refused, with nothing changed, when the payload is invalid or the budget cannot take it. If the
   * backing fails, or changes `payload`, while room is being made, nothing is stored but what was
   * already evicted stays evicted.
   */
  put(metaInput: TileContentMeta, payload: Uint8Array): ContentId {
    const meta = parseContentMeta(metaInput);
    if (typeof SharedArrayBuffer !== 'undefined' && payload.buffer instanceof SharedArrayBuffer) {
      throw new RasterStoreError('shared-buffer', 'content cannot be read from a shared buffer');
    }
    validatePayload(meta, payload);
    const byteLength = payload.length;
    const id = contentIdOf(meta, payload);
    if (this.#addReference(id)) return id;
    if (this.#makeRoom(byteLength, () => this.#records.has(id))) {
      // The backing was called, and may have stored this content or changed the caller's buffer.
      if (this.#addReference(id)) return id;
      if (payload.length !== byteLength || contentIdOf(meta, payload) !== id) {
        throw new RasterStoreError('mismatch', `the payload of ${id} changed while room was being made for it`);
      }
    }
    const record: Record = {
      id,
      meta,
      byteLength,
      bytes: new Uint8Array(payload), // not `slice`, which aliases when the caller passes a Node Buffer
      refs: 1,
      pins: 0,
      lastUse: ++this.#clock,
      loading: null,
      freed: false,
    };
    this.#records.set(id, record);
    this.#resident += byteLength;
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

  /**
   * Moves resident content to its backing, freeing memory. False if pinned, loading, already out or
   * in the middle of a backing call, including when the backing itself made it so during this call.
   */
  evict(id: ContentId): boolean {
    if (!this.#backing) throw new RasterStoreError('no-backing', 'this store has no backing to evict to');
    const record = this.#need(id);
    return this.#canEvict(record) && this.#evictRecord(record);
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

  #addReference(id: ContentId): boolean {
    const record = this.#records.get(id);
    if (!record) return false;
    record.refs++;
    record.lastUse = ++this.#clock;
    return true;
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
    this.#forget(record.id);
  }

  /** Deletes the backing copy of content the store no longer holds. */
  #forget(id: ContentId): void {
    // Busy: an eviction in progress calls this again when it ends, and a deletion in progress is already doing it.
    if (!this.#backing?.delete || this.#busy.has(id) || this.#records.has(id)) return;
    this.#busy.add(id);
    try {
      this.#delete(id);
    } finally {
      this.#busy.delete(id);
    }
  }

  /** `id` must be busy, so that nothing it calls back into can evict or delete the same content. */
  #delete(id: ContentId): void {
    this.#backing!.delete!(id);
    this.#unproven.delete(id); // whatever a failed save may have left is gone
  }

  #canEvict(record: Record): boolean {
    return record.bytes !== null && record.pins === 0 && !record.loading && !this.#busy.has(record.id);
  }

  /** Evicts a record that `#canEvict`. False, evicting nothing, if the backing pinned or freed it meanwhile. */
  #evictRecord(record: Record): boolean {
    const bytes = record.bytes!;
    this.#busy.add(record.id);
    let failed = true;
    try {
      if (this.#unproven.has(record.id) || !this.#backing!.has(record.id)) {
        if (record.bytes !== bytes || record.pins > 0) {
          failed = false;
          return false;
        }
        this.#save(record, bytes);
      }
      failed = false;
    } finally {
      this.#busy.delete(record.id);
      // Deletes only if the content was freed during the calls above.
      if (failed) cleanUp(() => this.#forget(record.id));
      else this.#forget(record.id);
    }
    if (record.bytes !== bytes || record.pins > 0) return false;
    this.#resident -= record.byteLength;
    record.bytes = null;
    this.#evictions++;
    return true;
  }

  /** Saves a copy of `bytes` and checks that the backing took it. Throws, leaving the content resident, if not. */
  #save(record: Record, bytes: Uint8Array): void {
    const { id } = record;
    const handed = bytes.slice();
    this.#unproven.add(id);
    try {
      try {
        this.#backing!.save(id, handed);
      } catch (error) {
        throw unavailable(`could not save ${id} to its backing`, error);
      }
      // Compared rather than hashed again: `bytes` is what was accepted, and it is still here.
      if (!sameBytes(handed, bytes)) {
        throw new RasterStoreError('corrupt', `the backing changed the bytes of ${id} while saving them`);
      }
      if (!this.#backing!.has(id)) {
        throw new RasterStoreError('unavailable', `the backing does not hold ${id} after saving it`);
      }
    } catch (error) {
      // Nothing was acknowledged, so a copy the backing now claims to hold is not one to keep: a later
      // save that did nothing would be taken at its word. Content freed meanwhile is left to `#forget`.
      cleanUp(() => {
        if (this.#backing!.delete && this.#records.has(id) && this.#backing!.has(id)) this.#delete(id);
      });
      throw error;
    }
    this.#unproven.delete(id);
  }

  /**
   * Makes `needed` bytes available, evicting least recently used unpinned content when a backing
   * exists. Checks that enough can be freed BEFORE each eviction, so a budget refusal evicts nothing
   * unless the backing took the room by re-entering. Stops early once `moot` says the room is no
   * longer wanted. True if the backing was called, so the caller must check its own state again.
   */
  #makeRoom(needed: number, moot: () => boolean): boolean {
    // Bounded, with slack for callbacks that store something meanwhile: only a backing that keeps
    // refilling the store reaches this.
    const limit = 2 * this.#records.size + 4;
    for (let tries = 0; ; tries++) {
      const free = this.budgetBytes - this.#resident - this.#reserved;
      if (needed <= free || moot()) return tries > 0;
      let evictable = 0;
      let oldest: Record | null = null;
      if (this.#backing) {
        for (const record of this.#records.values()) {
          if (!this.#canEvict(record)) continue;
          evictable += record.byteLength;
          if (oldest === null || record.lastUse < oldest.lastUse) oldest = record;
        }
      }
      if (oldest === null || free + evictable < needed || tries >= limit) {
        throw new RasterStoreError(
          'budget',
          `need ${needed} bytes, ${free} free and ${evictable} evictable of ${this.budgetBytes}`
        );
      }
      this.#evictRecord(oldest);
    }
  }

  #restore(record: Record): Promise<void> {
    if (record.loading) return record.loading;
    // Published before the backing is first called, so a nested acquire joins this restore instead of starting another.
    let follow!: (run: Promise<void>) => void;
    const loading = new Promise<void>((resolve) => {
      follow = resolve;
    });
    record.loading = loading;
    follow(this.#load(record));
    return loading;
  }

  async #load(record: Record): Promise<void> {
    const { id, meta, byteLength } = record;
    const backing = this.#backing;
    let reserved = 0;
    try {
      if (!backing || !backing.has(id)) {
        throw new RasterStoreError('unavailable', `${id} is not resident and has no backing copy`);
      }
      this.#makeRoom(byteLength, () => record.freed);
      if (record.freed) throw new RasterStoreError('unavailable', `${id} was released before it was loaded`);
      this.#reserved += byteLength;
      reserved = byteLength;
      let loaded: Uint8Array;
      try {
        const raw = await backing.load(id);
        // A bare ArrayBuffer would be viewed, not copied, so it counts as nothing loaded.
        loaded = ArrayBuffer.isView(raw) ? new Uint8Array(raw) : new Uint8Array(0);
      } catch (error) {
        throw unavailable(`could not load ${id}`, error);
      }
      if (loaded.length !== byteLength || contentIdOf(meta, loaded) !== id) {
        throw new RasterStoreError('corrupt', `${id} came back from its backing with different bytes`);
      }
      if (record.freed) throw new RasterStoreError('unavailable', `${id} was released while loading`);
      record.bytes = loaded;
      this.#resident += byteLength;
    } finally {
      this.#reserved -= reserved;
      record.loading = null;
    }
  }
}
