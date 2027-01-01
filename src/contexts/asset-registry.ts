import { v4 as uuidv4 } from 'uuid';

import { pageView } from './open-physical-scope.ts';
import { finishDisposals } from './disposal-errors.ts';
import type { AssetId } from './history-model.ts';
import type { BitmapSource } from './general-types.ts';

export type AssetOwnership = 'adopt' | 'borrow';

export type AssetRecord = Readonly<{
  id: AssetId;
  documentId: string;
  generation: number;
  width: number;
  height: number;
  byteSize: number;
  sourceType: 'image-bitmap' | 'html-image' | 'html-canvas' | 'offscreen-canvas' | 'unknown';
  ownership: AssetOwnership;
  disposed: boolean;
}>;

export type AssetLease = Readonly<{
  assetId: AssetId;
  generation: number;
  bitmap: BitmapSource;
  record: AssetRecord;
  release: () => void;
}>;

export type MaterializationLease<Metadata = undefined> = Readonly<{
  key: string;
  bitmap: BitmapSource;
  byteSize: number;
  metadata: Metadata;
  release: () => void;
}>;

export type DocumentAssetTransaction = Readonly<{
  commit: () => void;
  /** Releases exactly the baselines this transaction attached, and none that another transaction or an earlier registration holds. */
  rollback: () => void;
}>;

/** What one open transaction attached, so a rollback releases its own registrations and nothing a nested one made. */
type OpenAssetTransaction = {
  /** Assets whose baseline for the document this transaction attached (new, or new to the document). */
  readonly added: Set<AssetId>;
  /** Assets a transaction opened after this one registered through: they are not this transaction's to release. */
  readonly shared: Set<AssetId>;
};

type AssetEntry = {
  record: AssetRecord;
  bitmap: BitmapSource;
  baselineDocuments: Set<string>;
  /** Only outstanding resolve leases; baseline membership is accounted separately. */
  leases: number;
  disposed: boolean;
  /** The release groups that pay for this bitmap: one per document incarnation that has registered it. */
  charges: Set<ReleaseGroup>;
};

/** The releases (memory charges) of one document from its first attach until they run. A reopened id gets a new group. */
type ReleaseGroup = {
  readonly documentId: string;
  readonly releases: Array<() => void>;
  /** Failed closes of bitmaps this group pays for. The releases do not run while any is left. */
  owed: number;
  /** The group was told to run while owed, so the close that clears the last debt runs it. */
  due: boolean;
  ran: boolean;
};

/** A registry-owned bitmap whose close threw, and which may therefore still be alive. */
type FailedRetirement = {
  readonly bitmap: BitmapSource;
  readonly groups: readonly ReleaseGroup[];
  retrying: boolean;
};

type CacheEntry = {
  cacheKey: string;
  key: string;
  documentId?: string;
  bitmap: BitmapSource;
  byteSize: number;
  metadata: unknown;
  retainCount: number;
  lastUsed: number;
  invalidated: boolean;
};

type MaterializationResult<Metadata> = Readonly<{
  bitmap: BitmapSource;
  metadata: Metadata;
}>;

/** `documentId` is absent when the failure came from evicting a materialization that no document owns. */
export type DocumentReleaseFailure = Readonly<{ documentId?: string; error: unknown }>;

export type AssetRegistryOptions = Readonly<{
  /** Called for every failure recorded in `releaseFailures`. A throw from this callback is swallowed. */
  onReleaseError?: (failure: DocumentReleaseFailure) => void;
  maxCacheBytes?: number;
  maxCacheEntries?: number;
}>;

const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_CACHE_ENTRIES = 64;
const MAX_RELEASE_FAILURES = 32;

/**
 * A cache byte count or limit must be a non-negative safe integer. `NaN` would poison `cacheBytes` permanently
 * (every later comparison is false, so nothing is ever evicted), a negative size would under-count, and a value
 * past `Number.MAX_SAFE_INTEGER` loses the exactness that eviction arithmetic relies on. Zero is valid: a zero
 * byte budget evicts every released entry.
 */
function isValidByteCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function requireByteCount(name: string, value: number): void {
  if (!isValidByteCount(value)) {
    throw new RangeError(`${name} must be a non-negative safe integer, received ${String(value)}`);
  }
}

function bitmapDimension(bitmap: BitmapSource, dimension: 'width' | 'height'): number {
  const value = bitmap[dimension];
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(1, Math.ceil(value)) : 1;
}

/** RGBA8 bytes of a produced bitmap, or NaN when its sides are not both positive integers. */
function rasterByteCount(bitmap: BitmapSource): number {
  const { width, height } = bitmap as Readonly<{ width: number; height: number }>;
  const isSide = (side: number) => Number.isSafeInteger(side) && side > 0;
  return isSide(width) && isSide(height) ? width * height * 4 : Number.NaN;
}

function sourceType(bitmap: BitmapSource): AssetRecord['sourceType'] {
  if (typeof ImageBitmap !== 'undefined' && bitmap instanceof ImageBitmap) return 'image-bitmap';
  if (typeof HTMLImageElement !== 'undefined' && bitmap instanceof HTMLImageElement) return 'html-image';
  if (typeof HTMLCanvasElement !== 'undefined' && bitmap instanceof HTMLCanvasElement) return 'html-canvas';
  if (typeof OffscreenCanvas !== 'undefined' && bitmap instanceof OffscreenCanvas) return 'offscreen-canvas';
  return typeof (bitmap as { close?: unknown }).close === 'function' ? 'image-bitmap' : 'unknown';
}

function isOwnedImageBitmap(bitmap: BitmapSource): bitmap is ImageBitmap {
  return typeof (bitmap as { close?: unknown }).close === 'function';
}

function disposeOwnedBitmap(bitmap: BitmapSource) {
  if (isOwnedImageBitmap(bitmap)) pageView().runRelease(() => bitmap.close());
}

/** A closed ImageBitmap reports zero sides. Anything else, or sides that cannot be read, may still be alive. */
function reportsClosed(bitmap: BitmapSource): boolean {
  try {
    const { width, height } = bitmap as Readonly<{ width: unknown; height: unknown }>;
    return width === 0 && height === 0;
  } catch {
    return false;
  }
}

function immutableRasterCopy(bitmap: BitmapSource): BitmapSource {
  const width = bitmapDimension(bitmap, 'width');
  const height = bitmapDimension(bitmap, 'height');
  if (typeof OffscreenCanvas === 'undefined') {
    throw new Error('OffscreenCanvas is required to synchronously register a mutable raster source');
  }
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('A 2D canvas context is required to register a mutable raster source');
  context.drawImage(bitmap as CanvasImageSource, 0, 0, width, height);
  if (typeof canvas.transferToImageBitmap !== 'function') {
    throw new Error('transferToImageBitmap is required to synchronously register a mutable raster source');
  }
  return canvas.transferToImageBitmap();
}

/**
 * Runtime-only owner for external raster data and derived materializations.
 *
 * `registerBaseline` accepts an ImageBitmap or snapshots a mutable drawable
 * into a registry-owned immutable ImageBitmap before assigning an AssetId.
 * A mutable source object's identity represents that first snapshot while the
 * asset remains live; callers must use a new object to register revised pixels.
 * Of overlapping async captures, the copy that settles first is that snapshot.
 *
 * Likewise the first registration of an external ImageBitmap fixes its ownership
 * for every document sharing the asset; a later `ownership` is ignored. The one
 * production registrar, `registerRaster` in `history-adapter.ts`, always passes
 * `borrow` for layer rasters, which are not drawn into once published. A caller
 * that needs to adopt a shared bitmap, or to re-register a redrawn canvas, must
 * change this contract.
 */
class RuntimeAssetRegistry {
  readonly #assets = new Map<AssetId, AssetEntry>();
  readonly #externalIds = new WeakMap<object, AssetId>();
  readonly #documentGenerations = new Map<string, number>();
  readonly #documentInvalidationEpochs = new Map<string, number>();
  readonly #disposedDocuments = new Set<string>();
  /** Per document, the transactions still open, oldest first. A registration belongs to the newest. */
  readonly #openTransactions = new Map<string, OpenAssetTransaction[]>();
  readonly #documentReleases = new Map<string, ReleaseGroup>();
  /** Groups of disposed incarnations that a caller held back and has not settled. A reopened id does not join them. */
  readonly #awaitingSettlement = new Map<string, ReleaseGroup[]>();
  /** Exact ownership of what may still be alive. Unlike `#failedReleases` it is never trimmed. */
  readonly #failedRetirements = new Set<FailedRetirement>();
  /** Documents whose releases `disposeDocument` must leave attached until they are settled. */
  readonly #heldReleases = new Set<string>();
  readonly #failedReleases: DocumentReleaseFailure[] = [];
  readonly #onReleaseError: ((failure: DocumentReleaseFailure) => void) | undefined;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #pendingMaterializations = new Map<string, Promise<CacheEntry>>();
  #shutdownComplete = false;
  #cacheBytes = 0;
  #clock = 0;
  readonly #maxCacheBytes: number;
  readonly #maxCacheEntries: number;

  constructor(options: AssetRegistryOptions = {}, receiveTeardown?: (teardown: () => void) => void) {
    this.#maxCacheBytes = options.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.#maxCacheEntries = options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES;
    requireByteCount('maxCacheBytes', this.#maxCacheBytes);
    requireByteCount('maxCacheEntries', this.#maxCacheEntries);
    this.#onReleaseError = options.onReleaseError;
    receiveTeardown?.(() => this.#shutdown());
  }

  #nextGeneration(documentId: string): number {
    const next = (this.#documentGenerations.get(documentId) ?? 0) + 1;
    this.#documentGenerations.set(documentId, next);
    return next;
  }

  getDocumentGeneration(documentId: string): number {
    return this.#documentGenerations.get(documentId) ?? 0;
  }

  /**
   * Groups synchronous baseline registrations so a rejected durable
   * conversion cannot retain assets that no published document references.
   *
   * A transaction owns exactly the baselines it attached itself. Transactions nest (an edit accepted from a callback while an
   * outer one is open), and a registration belongs to the newest open one, so the outer rollback of a refused edit cannot release
   * what the nested, accepted edit registered. An asset the nested transaction registered through, even one the outer had already
   * attached, is shared and is left to the document; a refused outer then keeps it rather than risk closing a live asset.
   */
  beginDocumentAssetTransaction(documentId: string): DocumentAssetTransaction {
    const own: OpenAssetTransaction = { added: new Set(), shared: new Set() };
    const open = this.#openTransactions.get(documentId) ?? [];
    open.push(own);
    this.#openTransactions.set(documentId, open);
    const close = () => {
      const stack = this.#openTransactions.get(documentId);
      if (!stack) return;
      const index = stack.indexOf(own);
      if (index >= 0) stack.splice(index, 1);
      if (stack.length === 0) this.#openTransactions.delete(documentId);
    };

    let settled = false;
    return {
      commit: () => {
        if (settled) return;
        settled = true;
        close();
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        close();
        // Detach every baseline before invoking any potentially throwing close callback.
        const steps: Array<() => void> = [];
        for (const assetId of own.added) {
          const entry = this.#assets.get(assetId);
          if (own.shared.has(assetId) || !entry || !entry.baselineDocuments.delete(documentId)) continue;
          steps.push(() => this.#retireIfUnowned(entry));
        }
        finishDisposals(steps);
      },
    };
  }

  /** Records a registration with the transactions open for the document: `attached` when it made the baseline new to it. */
  #noteRegistration(documentId: string, assetId: AssetId, attached: boolean): void {
    const open = this.#openTransactions.get(documentId);
    if (!open || open.length === 0) return;
    const newest = open[open.length - 1]!;
    if (attached) newest.added.add(assetId);
    for (const older of open) if (older !== newest && older.added.has(assetId)) older.shared.add(assetId);
  }

  registerBaseline(
    documentId: string,
    bitmap: BitmapSource,
    options: Readonly<{ ownership?: AssetOwnership }> = {}
  ): AssetId {
    if (this.#shutdownComplete)
      throw new DOMException('Baseline registration refused after asset registry shutdown', 'AbortError');
    const originalSourceType = sourceType(bitmap);
    const requestedOwnership = options.ownership ?? (originalSourceType === 'image-bitmap' ? 'adopt' : 'borrow');
    const external = bitmap as unknown as object;
    const existingId = this.#externalIds.get(external);
    if (existingId) {
      const existing = this.#assets.get(existingId);
      if (existing && !existing.disposed) {
        const attached = !existing.baselineDocuments.has(documentId);
        if (attached) {
          existing.baselineDocuments.add(documentId);
          this.#nextGeneration(documentId);
        }
        existing.charges.add(this.#releaseGroup(documentId));
        this.#disposedDocuments.delete(documentId);
        this.#noteRegistration(documentId, existingId, attached);
        return existingId;
      }
      this.#externalIds.delete(external);
    }

    const id = uuidv4() as AssetId;
    // A durable descriptor never aliases a caller-owned HTML image/canvas.
    const storedBitmap = originalSourceType === 'image-bitmap' ? bitmap : immutableRasterCopy(bitmap);
    // A borrowed mutable input remains caller-owned, but its immutable copy
    // is always registry-owned and must be closed on final release.
    pageView().noteBacking(bitmap);
    pageView().noteBacking(storedBitmap);
    const ownership = originalSourceType === 'image-bitmap' ? requestedOwnership : 'adopt';
    const width = bitmapDimension(storedBitmap, 'width');
    const height = bitmapDimension(storedBitmap, 'height');
    const record: AssetRecord = Object.freeze({
      id,
      documentId,
      generation: this.#nextGeneration(documentId),
      width,
      height,
      byteSize: width * height * 4,
      sourceType: originalSourceType,
      ownership,
      disposed: false,
    });
    this.#assets.set(id, {
      record,
      bitmap: storedBitmap,
      baselineDocuments: new Set([documentId]),
      leases: 0,
      disposed: false,
      charges: new Set([this.#releaseGroup(documentId)]),
    });
    this.#externalIds.set(external, id);
    this.#disposedDocuments.delete(documentId);
    this.#noteRegistration(documentId, id, true);
    return id;
  }

  registerBorrowed(documentId: string, bitmap: BitmapSource): AssetId {
    return this.registerBaseline(documentId, bitmap, { ownership: 'borrow' });
  }

  async registerBaselineAsync(
    documentId: string,
    bitmap: BitmapSource,
    options: Readonly<{ ownership?: AssetOwnership }> = {}
  ): Promise<AssetId> {
    if (this.#shutdownComplete) {
      throw new DOMException('Baseline registration refused after asset registry shutdown', 'AbortError');
    }
    // ImageBitmap is already immutable with explicit close semantics.
    if (sourceType(bitmap) === 'image-bitmap') {
      return this.registerBaseline(documentId, bitmap, options);
    }
    const external = bitmap as unknown as object;
    const existingId = this.#externalIds.get(external);
    const existing = existingId ? this.#assets.get(existingId) : undefined;
    if (existing && !existing.disposed) return this.registerBaseline(documentId, bitmap, options);

    const invalidationEpoch = this.#documentInvalidationEpochs.get(documentId) ?? 0;
    const create = globalThis.createImageBitmap;
    if (!create) throw new Error('createImageBitmap is required to adopt a mutable raster source');
    const immutable = await create(bitmap as never);
    if (this.#shutdownComplete) {
      disposeOwnedBitmap(immutable);
      throw new DOMException('Baseline registration invalidated by asset registry shutdown', 'AbortError');
    }
    if (invalidationEpoch !== (this.#documentInvalidationEpochs.get(documentId) ?? 0)) {
      disposeOwnedBitmap(immutable);
      throw new DOMException('Baseline registration invalidated by document state change', 'AbortError');
    }

    const concurrentId = this.#externalIds.get(external);
    const concurrent = concurrentId ? this.#assets.get(concurrentId) : undefined;
    if (concurrent && !concurrent.disposed) {
      disposeOwnedBitmap(immutable);
      return this.registerBaseline(documentId, bitmap, options);
    }
    if (concurrentId) this.#externalIds.delete(external);

    // The registry owns the immutable copy; the mutable caller resource was
    // borrowed and remains the caller's responsibility.
    const assetId = this.registerBaseline(documentId, immutable, { ownership: 'adopt' });
    this.#externalIds.set(external, assetId);
    return assetId;
  }

  getRecord(assetId: AssetId): AssetRecord | undefined {
    const entry = this.#assets.get(assetId);
    return entry && !entry.disposed ? entry.record : undefined;
  }

  /** Whether this document owns a live asset registered from this exact source object. */
  matchesRegisteredSource(assetId: AssetId, source: BitmapSource, documentId: string): boolean {
    const entry = this.#assets.get(assetId);
    return (
      !!entry &&
      !entry.disposed &&
      entry.baselineDocuments.has(documentId) &&
      this.#externalIds.get(source as unknown as object) === assetId
    );
  }

  // Baseline removal and reader settlement are different obligations. Neither can
  // be spent by an arbitrary asset id. A reader owns only its exact lease closure.
  #retireIfUnowned(entry: AssetEntry): void {
    if (entry.disposed || entry.leases !== 0 || entry.baselineDocuments.size !== 0) return;
    if (this.#assets.get(entry.record.id) !== entry) return;
    entry.disposed = true;
    this.#assets.delete(entry.record.id);
    if (entry.record.ownership === 'adopt') this.#closeBaseline(entry);
  }

  /** A close that threw may have freed nothing. Unless the bitmap reports closed, its charges stay owed with it. */
  #closeBaseline(entry: AssetEntry): void {
    try {
      disposeOwnedBitmap(entry.bitmap);
    } catch (error) {
      if (!reportsClosed(entry.bitmap)) {
        const groups = [...entry.charges].filter((group) => !group.ran);
        for (const group of groups) group.owed += 1;
        this.#failedRetirements.add({ bitmap: entry.bitmap, groups, retrying: false });
      }
      this.#recordReleaseFailure(entry.record.documentId, error);
      throw error;
    }
  }

  /**
   * Closes again what an earlier close failed to free. A charge goes back only once the bitmap it pays for is confirmed
   * closed and its document has been disposed. Returns how many bitmaps are still owed. Never throws for a close.
   */
  retryFailedRetirements(): number {
    for (const failed of [...this.#failedRetirements]) {
      if (failed.retrying || !this.#failedRetirements.has(failed)) continue;
      // Registered again since the failure: it is that holder's to close now, and closing it here would blank it.
      if (!reportsClosed(failed.bitmap) && this.#isHeld(failed.bitmap)) continue;
      failed.retrying = true;
      try {
        if (!reportsClosed(failed.bitmap)) disposeOwnedBitmap(failed.bitmap);
      } catch {
        if (!reportsClosed(failed.bitmap)) {
          failed.retrying = false;
          continue;
        }
      }
      this.#failedRetirements.delete(failed);
      for (const group of failed.groups) {
        group.owed -= 1;
        if (group.owed === 0 && group.due) this.#runGroup(group);
      }
    }
    return this.#failedRetirements.size;
  }

  #isHeld(bitmap: BitmapSource): boolean {
    return [...this.#assets.values(), ...this.#cache.values()].some((entry) => entry.bitmap === bitmap);
  }

  /** Returns a retained lease. The caller must release it exactly once. */
  async resolve(assetId: AssetId, signal?: AbortSignal): Promise<AssetLease> {
    const entry = this.#assets.get(assetId);
    if (!entry || entry.disposed) throw new Error(`Unknown or disposed asset: ${assetId}`);
    if (signal?.aborted) throw new DOMException('Asset resolution aborted', 'AbortError');
    entry.leases += 1;
    let released = false;
    let abortHandler: (() => void) | undefined;
    const release = () => {
      if (released) return;
      released = true;
      if (signal && abortHandler) signal.removeEventListener('abort', abortHandler);
      entry.leases -= 1;
      this.#retireIfUnowned(entry);
    };
    if (signal) {
      abortHandler = () => release();
      signal.addEventListener('abort', abortHandler, { once: true });
    }
    return {
      assetId,
      generation: entry.record.generation,
      bitmap: entry.bitmap,
      record: entry.record,
      release,
    };
  }

  /**
   * Returns a retained lease over a cache-owned materialization. Concurrent
   * callers sharing a key share one producer result but receive independent
   * release obligations.
   */
  async materialize<Metadata = undefined>(
    input: Readonly<{
      key: string;
      documentId?: string;
      /** Generation captured when the async document work began. */
      expectedDocumentGeneration?: number;
      producer: () =>
        Promise<BitmapSource | MaterializationResult<Metadata>> | BitmapSource | MaterializationResult<Metadata>;
      byteSize?: number;
    }>
  ): Promise<MaterializationLease<Metadata>> {
    if (this.#shutdownComplete) {
      throw new DOMException('Materialization refused after asset registry shutdown', 'AbortError');
    }
    // Refuse an invalid explicit size before the producer runs or any document state is touched.
    if (input.byteSize !== undefined) requireByteCount('byteSize', input.byteSize);
    const documentId = input.documentId;
    if (documentId !== undefined && !this.#documentGenerations.has(documentId)) {
      this.#documentGenerations.set(documentId, 0);
    }
    const currentDocumentGeneration = documentId !== undefined ? this.getDocumentGeneration(documentId) : undefined;
    if (
      documentId !== undefined &&
      input.expectedDocumentGeneration !== undefined &&
      input.expectedDocumentGeneration !== currentDocumentGeneration
    ) {
      throw new DOMException('Materialization invalidated by document disposal', 'AbortError');
    }
    const documentGeneration =
      documentId !== undefined ? (input.expectedDocumentGeneration ?? currentDocumentGeneration) : undefined;
    const cacheKey =
      documentId !== undefined && documentGeneration !== undefined
        ? JSON.stringify(['document', input.key, documentId, documentGeneration])
        : JSON.stringify(['global', input.key]);
    const cached = this.#cache.get(cacheKey);
    if (cached?.invalidated) {
      throw new DOMException('Materialization invalidated by document disposal', 'AbortError');
    }
    if (documentId !== undefined) this.#disposedDocuments.delete(documentId);

    if (cached && !cached.invalidated) {
      cached.retainCount += 1;
      cached.lastUsed = ++this.#clock;
      return this.#cacheLease<Metadata>(cached);
    }

    let pending = this.#pendingMaterializations.get(cacheKey);
    const ownsRequest = !pending;
    if (!pending) {
      pending = (async () => {
        const produced = await input.producer();
        const result =
          typeof produced === 'object' && produced !== null && 'bitmap' in produced
            ? (produced as MaterializationResult<Metadata>)
            : { bitmap: produced as BitmapSource, metadata: undefined as Metadata };

        if (this.#shutdownComplete) {
          disposeOwnedBitmap(result.bitmap);
          throw new DOMException('Materialization invalidated by registry shutdown', 'AbortError');
        }
        if (documentId !== undefined && documentGeneration !== this.getDocumentGeneration(documentId)) {
          disposeOwnedBitmap(result.bitmap);
          throw new DOMException('Materialization invalidated by document disposal', 'AbortError');
        }

        // An override can raise the charge but never lower it below the pixels the cache would retain. `Math.max`
        // keeps the NaN of invalid geometry, so a valid override cannot admit it.
        const byteSize = Math.max(rasterByteCount(result.bitmap), input.byteSize ?? 0);
        // Bad geometry or an overflowing size is only known now, and adding it to the running total can overflow too. The produced
        // bitmap was never adopted, so it is disposed exactly once here and nothing is inserted.
        if (!isValidByteCount(byteSize) || !Number.isSafeInteger(this.#cacheBytes + byteSize)) {
          disposeOwnedBitmap(result.bitmap);
          throw new RangeError(`Materialization byte size is not a safe cache size: ${String(byteSize)}`);
        }

        const entry: CacheEntry = {
          cacheKey,
          key: input.key,
          documentId,
          bitmap: result.bitmap,
          byteSize,
          metadata: result.metadata,
          // Reserve the first lease before cache eviction. Concurrent waiters
          // retain below after the shared producer resolves.
          retainCount: 1,
          lastUsed: ++this.#clock,
          invalidated: false,
        };
        pageView().noteBacking(result.bitmap);
        this.#cache.set(cacheKey, entry);
        this.#cacheBytes += entry.byteSize;
        // The new entry is already retained, so a throw here would strand it with no lease holder. A failed close of
        // an older bitmap is recorded instead: that entry left the cache, but its memory may not have been freed.
        this.#evictCache((evicted) =>
          this.#runRelease(evicted.documentId, () => this.#removeCacheEntry(evicted.cacheKey, evicted))
        );
        return entry;
      })();
      this.#pendingMaterializations.set(cacheKey, pending);
      void pending.then(
        () => {
          if (this.#pendingMaterializations.get(cacheKey) === pending) this.#pendingMaterializations.delete(cacheKey);
        },
        () => {
          if (this.#pendingMaterializations.get(cacheKey) === pending) this.#pendingMaterializations.delete(cacheKey);
        }
      );
    }

    const entry = await pending;
    if (!ownsRequest) {
      entry.retainCount += 1;
      entry.lastUsed = ++this.#clock;
    }
    const lease = this.#cacheLease<Metadata>(entry);
    const documentWasInvalidated =
      documentId !== undefined && documentGeneration !== this.getDocumentGeneration(documentId);
    if (this.#shutdownComplete || entry.invalidated || documentWasInvalidated) {
      entry.invalidated = true;
      lease.release();
      throw new DOMException('Materialization invalidated before lease delivery', 'AbortError');
    }
    return lease;
  }

  /** Scalar-only observation of the cache ledger, with no mutable backing maps or raster handles. */
  cacheAccounting() {
    return Object.freeze({
      cacheBytes: this.#cacheBytes,
      entries: Object.freeze(
        [...this.#cache.values()].map(({ cacheKey, key, byteSize, retainCount }) =>
          Object.freeze({ cacheKey, key, byteSize, retainCount })
        )
      ),
      pending: this.#pendingMaterializations.size,
    });
  }

  /** Read-only view of every raster this registry holds, for a memory census. Takes no lease and copies no pixels. */
  censusHoldings() {
    return {
      assets: [...this.#assets.values()].map((entry) => ({
        bitmap: entry.bitmap,
        documentId: entry.record.documentId,
        baselineDocumentIds: [...entry.baselineDocuments],
        retainCount: entry.baselineDocuments.size + entry.leases,
      })),
      cache: [...this.#cache.values()].map((entry) => ({
        cacheKey: entry.cacheKey,
        key: entry.key,
        bitmap: entry.bitmap,
        documentId: entry.documentId,
        metadata: entry.metadata,
        retainCount: entry.retainCount,
      })),
      pendingMaterializations: this.#pendingMaterializations.size,
      releaseFailures: this.#failedReleases.length,
    };
  }

  /**
   * The most recent document release callbacks, and bitmap closes during eviction for a new materialization, that
   * threw (bounded, oldest dropped). Never cleared by dispose.
   */
  get releaseFailures(): readonly DocumentReleaseFailure[] {
    return [...this.#failedReleases];
  }

  /**
   * Runs `release` exactly once when the document is disposed or the registry shuts down, except while a bitmap the
   * document pays for has failed to close (see `retryFailedRetirements`). It runs immediately when the
   * registry already shut down, the id is disposed, or `expectedGeneration` is given and no longer equals
   * `getDocumentGeneration(documentId)` (the document was disposed and may have been reopened since the caller looked).
   * Never throws: a throwing release is recorded in `releaseFailures` and reported to `onReleaseError`.
   *
   * Returns the way to take `release` off a document that has not run it, for a caller that has settled it otherwise.
   */
  attachDocumentRelease(documentId: string, release: () => void, expectedGeneration?: number): () => void {
    const stale = expectedGeneration !== undefined && expectedGeneration !== this.getDocumentGeneration(documentId);
    if (this.#shutdownComplete || this.#disposedDocuments.has(documentId) || stale) {
      this.#runRelease(documentId, release);
      return () => {};
    }
    const group = this.#releaseGroup(documentId);
    group.releases.push(release);
    return () => {
      // A group that has run, or is running, is no longer to be edited.
      if (group.ran) return;
      const at = group.releases.indexOf(release);
      if (at >= 0) group.releases.splice(at, 1);
    };
  }

  #releaseGroup(documentId: string): ReleaseGroup {
    let group = this.#documentReleases.get(documentId);
    if (!group) {
      group = { documentId, releases: [], owed: 0, due: false, ran: false };
      this.#documentReleases.set(documentId, group);
    }
    return group;
  }

  #runRelease(documentId: string | undefined, release: () => void): void {
    try {
      pageView().runRelease(release);
    } catch (error) {
      this.#recordReleaseFailure(documentId, error);
    }
  }

  #recordReleaseFailure(documentId: string | undefined, error: unknown): void {
    const failure: DocumentReleaseFailure = { documentId, error };
    this.#failedReleases.push(failure);
    if (this.#failedReleases.length > MAX_RELEASE_FAILURES) this.#failedReleases.shift();
    try {
      this.#onReleaseError?.(failure);
    } catch {
      // The sink must never throw into dispose or shutdown.
    }
  }

  /** Runs and forgets the releases attached to a document. Every release runs; none can throw out. */
  #runDocumentReleases(documentId: string): void {
    const group = this.#documentReleases.get(documentId);
    if (!group) return;
    // Removed BEFORE any call, so a re-entrant dispose cannot run the same release twice.
    this.#documentReleases.delete(documentId);
    this.#runOrDefer(group);
  }

  #runOrDefer(group: ReleaseGroup): void {
    if (group.owed > 0) group.due = true;
    else this.#runGroup(group);
  }

  #runGroup(group: ReleaseGroup): void {
    group.ran = true;
    // Emptied as they run: an asset another document still holds keeps a reference to this group.
    for (const release of group.releases.splice(0)) this.#runRelease(group.documentId, release);
  }

  /**
   * Keeps a document's releases (its memory charges) attached through `disposeDocument`, for a caller with more to let
   * go of afterwards. Returning a charge first would admit new work against memory a failed close still holds.
   * `shutdown` runs them too, but no path returns a charge while a bitmap it pays for has failed to close.
   */
  holdDocumentReleases(documentId: string): void {
    this.#heldReleases.add(documentId);
  }

  /**
   * Runs the releases held for a document, once. Call when everything they pay for is gone. A call with no hold
   * outstanding does nothing. Holds are not told apart: a late call made while a reopened id is held takes that hold.
   */
  settleDocumentReleases(documentId: string): void {
    const waiting = this.#awaitingSettlement.get(documentId);
    if (!waiting) {
      if (this.#heldReleases.delete(documentId)) this.#runDocumentReleases(documentId);
      return;
    }
    // What was disposed is settled; a hold or a release of the reopened id stays where it is.
    this.#awaitingSettlement.delete(documentId);
    // A second hold taken before any reopen was for what is being settled now.
    if (this.#disposedDocuments.has(documentId)) this.#heldReleases.delete(documentId);
    for (const group of waiting) this.#runOrDefer(group);
  }

  disposeDocument(documentId: string): void {
    this.#documentInvalidationEpochs.set(documentId, (this.#documentInvalidationEpochs.get(documentId) ?? 0) + 1);
    if (this.#disposedDocuments.has(documentId)) return;
    this.#disposedDocuments.add(documentId);
    this.#nextGeneration(documentId);
    // A transaction that is still open for a document that is gone owns nothing of it any more (its baselines are detached below),
    // and attributes nothing from here on: its own closure may still settle, and must not release what the document later holds.
    for (const open of this.#openTransactions.get(documentId) ?? []) {
      open.added.clear();
      open.shared.clear();
    }
    this.#openTransactions.delete(documentId);
    // Detach every obligation before invoking user-provided close callbacks. The release group goes with them, so
    // nothing a callback registers under this id can join it, and it stays owed until every close here was tried.
    const group = this.#documentReleases.get(documentId);
    this.#documentReleases.delete(documentId);
    const held = this.#heldReleases.delete(documentId);
    if (group) {
      group.owed += 1;
      if (held) {
        const waiting = this.#awaitingSettlement.get(documentId);
        if (waiting) waiting.push(group);
        else this.#awaitingSettlement.set(documentId, [group]);
      }
    }
    const steps: Array<() => void> = [];
    for (const entry of this.#assets.values()) {
      if (!entry.baselineDocuments.delete(documentId)) continue;
      steps.push(() => this.#retireIfUnowned(entry));
    }
    for (const [key, entry] of this.#cache) {
      if (entry.documentId !== documentId) continue;
      entry.invalidated = true;
      if (entry.retainCount === 0) steps.push(() => this.#removeCacheEntry(key, entry));
    }
    if (group)
      steps.push(() => {
        group.owed -= 1;
        // A held group runs here only if it was settled from inside one of the closes above.
        if (!held || group.due) this.#runOrDefer(group);
      });
    finishDisposals(steps);
  }

  /**
   * Releases baselines omitted by a successfully published durable conversion.
   * The caller must include every source reachable from the baseline and the
   * complete replayable history, not just the active cursor projection.
   */
  reconcileDocumentAssets(documentId: string, reachableAssetIds: ReadonlySet<AssetId>): void {
    this.#documentInvalidationEpochs.set(documentId, (this.#documentInvalidationEpochs.get(documentId) ?? 0) + 1);
    const steps: Array<() => void> = [];
    for (const entry of this.#assets.values()) {
      if (!entry.baselineDocuments.has(documentId) || reachableAssetIds.has(entry.record.id)) continue;
      entry.baselineDocuments.delete(documentId);
      steps.push(() => this.#retireIfUnowned(entry));
    }
    // Publish the new generation before callbacks can throw or re-enter the registry.
    if (steps.length) this.#nextGeneration(documentId);
    finishDisposals(steps);
  }

  /** Releases every document baseline while respecting active leases. */
  #shutdown(): void {
    if (this.#shutdownComplete) return;
    this.#shutdownComplete = true;
    const steps: Array<() => void> = [];
    for (const documentId of [...this.#documentGenerations.keys()]) steps.push(() => this.disposeDocument(documentId));
    steps.push(() => {
      for (const entry of this.#cache.values()) {
        if (entry.retainCount > 0) entry.invalidated = true;
      }
    });
    steps.push(() => this.clearMaterializations());
    for (const documentId of [...this.#documentReleases.keys()])
      steps.push(() => this.#runDocumentReleases(documentId));
    steps.push(() => {
      for (const documentId of [...this.#awaitingSettlement.keys()]) this.settleDocumentReleases(documentId);
    });
    finishDisposals(steps);
  }

  clearMaterializations(): void {
    finishDisposals(
      [...this.#cache]
        .filter(([, entry]) => entry.retainCount === 0)
        .map(
          ([key, entry]) =>
            () =>
              this.#removeCacheEntry(key, entry)
        )
    );
  }

  #cacheLease<Metadata>(entry: CacheEntry): MaterializationLease<Metadata> {
    let released = false;
    return {
      key: entry.key,
      bitmap: entry.bitmap,
      byteSize: entry.byteSize,
      metadata: entry.metadata as Metadata,
      release: () => {
        if (released) return;
        released = true;
        entry.retainCount = Math.max(0, entry.retainCount - 1);
        entry.lastUsed = ++this.#clock;
        if (entry.invalidated && entry.retainCount === 0) {
          this.#removeCacheEntry(entry.cacheKey, entry);
          return;
        }
        this.#evictCache();
      },
    };
  }

  #removeCacheEntry(key: string, entry: CacheEntry) {
    if (this.#cache.get(key) !== entry) return;
    this.#cache.delete(key);
    this.#cacheBytes -= entry.byteSize;
    disposeOwnedBitmap(entry.bitmap);
  }

  #evictCache(remove: (entry: CacheEntry) => void = (entry) => this.#removeCacheEntry(entry.cacheKey, entry)) {
    while (this.#cache.size > this.#maxCacheEntries || this.#cacheBytes > this.#maxCacheBytes) {
      const candidate = [...this.#cache.values()]
        .filter((entry) => entry.retainCount === 0)
        .sort((left, right) => left.lastUsed - right.lastUsed)[0];
      if (!candidate) break;
      remove(candidate);
    }
  }
}

/**
 * Isolated registry owner. Only a creator of a separate registry receives its
 * teardown closure. The shared editor registry has no whole-registry teardown
 * command; Store lifetimes retire their own documents instead.
 */
export class AssetRegistry extends RuntimeAssetRegistry {
  readonly shutdown: () => void;

  constructor(options: AssetRegistryOptions = {}) {
    let shutdown!: () => void;
    super(options, (teardown) => {
      shutdown = teardown;
    });
    this.shutdown = shutdown;
  }
}

export type { RuntimeAssetRegistry };

let defaultRegistry: RuntimeAssetRegistry | undefined;

export function getAssetRegistry(): RuntimeAssetRegistry {
  defaultRegistry ??= new RuntimeAssetRegistry();
  return defaultRegistry;
}
