import { pageView } from './open-physical-scope.ts';
import { finishDisposals } from './disposal-errors.ts';
import { isEqual } from 'lodash-es';

import type { BitmapSource } from './general-types.ts';
import type { Layer, LayerId, LayerSource, LayersRecord } from './layer-types.ts';
import { isIdentityAffineTransform } from './affine-transform.ts';

/** How an adopted raster is let go of: `release` runs instead of the close, under the document that published it. */
export type BitmapLease = Readonly<{ documentId: string; release: () => void }>;

/**
 * A request to promote a disposable presentation canvas into the published
 * runtime layer. `canvas` is the identity token: the promotion is refused
 * unless the layer still holds that exact canvas when the bitmap arrives, which
 * is also what keeps a promotion inside the document that published the canvas.
 */
export type LayerPresentationRequest = Readonly<{
  layerId: LayerId;
  canvas: BitmapSource;
}>;

/** Typed promotion payload. Only the dispatcher may construct this. */
export type LayerPresentationPromotion = LayerPresentationRequest &
  Readonly<{
    bitmap: BitmapSource;
  }>;

/**
 * One publication for every promotion a single commit produced, so a commit that
 * dirties several layers costs one store transition instead of one per layer.
 */
export type LayerPresentationBatch = Readonly<{
  promotions: readonly LayerPresentationPromotion[];
}>;

function isOwnedPresentationBitmap(bitmap: BitmapSource): bitmap is ImageBitmap {
  return typeof (bitmap as { close?: unknown }).close === 'function';
}

/**
 * Closes a presentation bitmap. Only bitmaps this boundary created itself may be
 * closed here: they are immutable ImageBitmaps with no registry record, no
 * lease, and no other owner. A borrowed raster from an import or a replay is
 * never owned here and is never passed in.
 */
export function closePresentationBitmap(bitmap: BitmapSource, afterClose?: () => void): void {
  if (!isOwnedPresentationBitmap(bitmap)) {
    afterClose?.();
    return;
  }
  let failure: unknown;
  let closed = false;
  const settled = pageView().retire(bitmap, () => {
    try {
      if (!closed) {
        bitmap.close();
        closed = true;
      }
      afterClose?.();
      return true;
    } catch (error) {
      failure = error;
      return false;
    }
  });
  if (!settled) throw failure ?? new Error('Presentation bitmap retirement remains unsettled');
}

export function isSamePresentationCanvas(layer: Layer | undefined, canvas: BitmapSource | null | undefined): boolean {
  return !!layer && !!canvas && layer.tmpCanvas === canvas;
}

/**
 * The single presentation-cache materialization path. A failure is contained
 * here so the caller keeps the source canvas and the layer stays renderable.
 */
export function materializePresentationBitmap(canvas: BitmapSource): Promise<BitmapSource | undefined> {
  const create = globalThis.createImageBitmap;
  if (!create) {
    return Promise.reject(new Error('createImageBitmap is required to promote a layer presentation'));
  }

  // A native call that throws before it returns a promise is contained like one that rejects. Left to escape, it would abort a
  // batch part-way: the requests that had already started would have no owner for the bitmaps they later produce.
  let started: Promise<BitmapSource | undefined>;
  try {
    started = create(canvas as CanvasImageSource);
  } catch (error) {
    console.error('Unable to materialize layer presentation cache', error);
    return Promise.resolve(undefined);
  }
  return started.catch((error) => {
    console.error('Unable to materialize layer presentation cache', error);
    return undefined;
  });
}

/**
 * The only fields a promotion may change. Naming them keeps every other layer
 * field in scope automatically, so a newly added logical field is compared
 * instead of silently excluded from the guard.
 */
const PRESENTATION_FIELDS: (keyof Layer)[] = ['bitmap', 'tmpCanvas', 'presentationBounds'];

/**
 * Everything a layer owns except the presentation cache fields. Reading the keys
 * rather than naming them keeps every current and future durable field in scope.
 */
function logicalLayerState(layer: Layer): Record<string, unknown> {
  return Object.fromEntries(Object.entries(layer).filter(([key]) => !PRESENTATION_FIELDS.includes(key as never)));
}

function isSameSource(left: LayerSource | undefined, right: LayerSource | undefined): boolean {
  if (left === right) return true;
  // A raster source aliases an imported bitmap by reference. Two different
  // bitmap objects are a different source even when they look identical.
  if (left?.kind === 'image' || right?.kind === 'image') return false;
  return isEqual(left, right);
}

/**
 * Compares one runtime layer while ignoring only its disposable presentation
 * caches. Gesture ownership and stale-render checks use this so async cache
 * promotion cannot look like a logical edit or cancel an otherwise valid stroke.
 */
export function sameLayerExceptPresentation(previous: Layer | undefined, candidate: Layer | undefined): boolean {
  if (!previous || !candidate) return previous === candidate;
  if (previous === candidate) return true;
  return (
    isEqual(logicalLayerState(previous), logicalLayerState(candidate)) &&
    isSameSource(previous.source, candidate.source)
  );
}

/**
 * Compares the inputs that determine a tool preview's pixels or geometry while
 * allowing independent layer properties and disposable cache promotions to
 * advance. A source-less raster layer owns its pixels in `bitmap`; source-backed
 * layers own them through `source` plus retained operations.
 */
export function sameLayerMaterializationInputs(previous: Layer | undefined, candidate: Layer | undefined): boolean {
  if (!previous || !candidate) return previous === candidate;
  return (
    previous.id === candidate.id &&
    previous.isBedrock === candidate.isBedrock &&
    isEqual(previous.pos, candidate.pos) &&
    isEqual(previous.operations, candidate.operations) &&
    isSameSource(previous.source, candidate.source) &&
    (previous.source !== undefined || previous.bitmap === candidate.bitmap)
  );
}

/**
 * Proves that publishing `next` changes only disposable presentation state.
 *
 * `bitmap` and `tmpCanvas` are caches: a promotion may replace them without
 * recording history. Everything else is durable logical state, so a publication
 * that also changes it is not a presentation update. The comparison fails
 * closed: an unexpected value shape is a difference, never a match.
 */
export function layersDifferOnlyByPresentation(current: LayersRecord, next: LayersRecord): boolean {
  const currentIds = Object.keys(current);
  const nextIds = Object.keys(next);
  if (currentIds.length !== nextIds.length) return false;
  return nextIds.every((id) => {
    const previous = current[id];
    const candidate = next[id];
    if (!previous || !candidate) return false;
    // An untouched layer is the common case: one identity check replaces two
    // record allocations plus a walk.
    return sameLayerExceptPresentation(previous, candidate);
  });
}

/**
 * Proves that publishing `next` changes only disposable presentation state
 * and/or identity affine-transform operations.
 *
 * This is a stricter check than `layersDifferOnlyByPresentation`: it allows
 * `operations` to differ only by identity affine-transform entries (where
 * `kind === 'affine-transform' && isIdentityAffineTransform(op.transform)`).
 * Both sides are filtered to remove identity affine operations before comparison,
 * since `createAffineLayerOperation` mints fresh UUIDs per preview.
 *
 * The comparison fails closed: an unexpected value shape is a difference, never a match.
 */
export function layersDifferOnlyByPresentationAndIdentityAffine(current: LayersRecord, next: LayersRecord): boolean {
  const currentIds = Object.keys(current);
  const nextIds = Object.keys(next);
  if (currentIds.length !== nextIds.length) return false;
  return nextIds.every((id) => {
    const previous = current[id];
    const candidate = next[id];
    if (!previous || !candidate) return false;
    // An untouched layer is the common case: one identity check replaces two
    // record allocations plus a walk.
    if (previous === candidate) return true;
    // Filter identity affine operations from both sides before comparing.
    const previousOps = (previous.operations ?? []).filter(
      (op) => !(op.kind === 'affine-transform' && isIdentityAffineTransform(op.transform))
    );
    const candidateOps = (candidate.operations ?? []).filter(
      (op) => !(op.kind === 'affine-transform' && isIdentityAffineTransform(op.transform))
    );
    const previousState = { ...logicalLayerState(previous), operations: previousOps };
    const candidateState = { ...logicalLayerState(candidate), operations: candidateOps };
    return isEqual(previousState, candidateState) && isSameSource(previous.source, candidate.source);
  });
}

/**
 * Tracks every bitmap the store publishes into its presentation scope.
 *
 * The scope tracks every published identity; unaccepted materializations are
 * closed by the producer or dispatcher, and every published owner is released:
 *
 * - in flight: this scope, which closes the bitmap if the provider is torn down
 *   before it can be published;
 * - refused because the requesting canvas is no longer the layer's canvas: the
 *   dispatcher, which closes it;
 * - published: one or more documents may name the same bitmap; the scope tracks
 *   each owner and releases the bitmap only after its last document claim leaves.
 *
 * The scope is deliberately provider-scoped rather than document-scoped: a
 * document replacement commits in the same turn as a promotion requested just
 * before it, so a per-document scope would dispose a bitmap the new document
 * legitimately owns. Promotion admission still uses the canvas identity token;
 * resource release separately follows bitmap identity, so a replacement can
 * claim a shared raster before the departing document is cleaned up.
 */
export class DocumentPresentationScope {
  private readonly published = new Map<string, Set<BitmapSource>>();
  private readonly owners = new Map<BitmapSource, Set<string>>();
  private readonly leases = new Map<BitmapSource, Set<() => void>>();
  /** Per document, every bitmap it published that is not yet confirmed closed, whoever still claims it. */
  private readonly unclosed = new Map<string, Set<BitmapSource>>();
  private readonly awaitingClose = new Map<string, () => void>();
  private disposed = false;

  /**
   * Read-only view, for a memory census, of every bitmap published here and not yet confirmed closed, with the documents
   * that published it and the leases pinning it.
   */
  censusHoldings() {
    const holdings = new Map<BitmapSource, Set<string>>();
    for (const byDocument of [this.published, this.unclosed]) {
      for (const [documentId, bitmaps] of byDocument) {
        for (const bitmap of bitmaps) holdings.set(bitmap, (holdings.get(bitmap) ?? new Set()).add(documentId));
      }
    }
    return [...holdings].map(([bitmap, documentIds]) => ({
      bitmap,
      documentIds: [...documentIds],
      leases: this.leases.get(bitmap)?.size ?? 0,
    }));
  }

  canTrackPublished(bitmap: BitmapSource): boolean {
    return !this.disposed && !pageView().retirementStarted(bitmap);
  }

  /** Records a bitmap the store just published, keyed by owning document. */
  trackPublished(documentId: string, bitmap: BitmapSource): void {
    if (this.disposed) {
      closePresentationBitmap(bitmap);
      return;
    }
    if (pageView().retirementStarted(bitmap)) throw new Error('Cannot publish a retiring presentation bitmap');
    pageView().noteBacking(bitmap);
    const owned = this.published.get(documentId) ?? new Set<BitmapSource>();
    if (owned.has(bitmap)) return;
    owned.add(bitmap);
    this.published.set(documentId, owned);
    const owners = this.owners.get(bitmap) ?? new Set<string>();
    owners.add(documentId);
    this.owners.set(bitmap, owners);
    const unclosed = this.unclosed.get(documentId) ?? new Set<BitmapSource>();
    unclosed.add(bitmap);
    this.unclosed.set(documentId, unclosed);
  }

  /** Records a materialization lease alongside its presentation bitmap. */
  trackPublishedLease(documentId: string, bitmap: BitmapSource, release: () => void): void {
    if (this.disposed) {
      release();
      return;
    }
    this.trackPublished(documentId, bitmap);
    const bitmapLeases = this.leases.get(bitmap) ?? new Set<() => void>();
    bitmapLeases.add(release);
    this.leases.set(bitmap, bitmapLeases);
  }

  /**
   * Drops one document's claim on every bitmap, then disposes those nobody owns.
   * Every claim leaves before the first release callback runs, so a publication
   * made from inside a callback is a new claim that this pass cannot drain.
   */
  private releaseOwners(documentId: string, bitmaps: readonly BitmapSource[]): void {
    for (const bitmap of bitmaps) this.owners.get(bitmap)?.delete(documentId);
    finishDisposals(bitmaps.map((bitmap) => () => this.disposeUnowned(bitmap)));
  }

  /**
   * A reclaimed bitmap keeps its old leases beside the new ones. A missing owner
   * set means a reentrant release has already disposed it.
   */
  private disposeUnowned(bitmap: BitmapSource): void {
    if (this.owners.get(bitmap)?.size !== 0) return;
    this.owners.delete(bitmap);

    const releases = this.leases.get(bitmap);
    this.leases.delete(bitmap);
    if (releases?.size) {
      finishDisposals(releases);
    } else {
      // The exact close receipt also owns completion of the document's settlement.
      // A retry can confirm the pending close after this provider has been replaced.
      closePresentationBitmap(bitmap, () => this.confirmClosed(bitmap));
      return;
    }
    // A lease callback may have reclaimed the bitmap, which then is still open.
    if (!this.owners.has(bitmap)) this.confirmClosed(bitmap);
  }

  private confirmClosed(bitmap: BitmapSource): void {
    for (const [documentId, bitmaps] of this.unclosed) {
      if (!bitmaps.delete(bitmap) || bitmaps.size) continue;
      this.unclosed.delete(documentId);
      const done = this.awaitingClose.get(documentId);
      this.awaitingClose.delete(documentId);
      done?.();
    }
  }

  /**
   * Calls `done` once nothing this scope published for `documentId` is still open: now if that is already so, else when
   * the last close succeeds, which for a shared bitmap waits for its last owner. A failed private close
   * keeps its callback on the page receipt until the retry confirms retirement.
   */
  whenClosed(documentId: string, done: () => void): void {
    if (this.unclosed.has(documentId)) this.awaitingClose.set(documentId, done);
    else done();
  }

  /**
   * Closes every cache this scope published for `documentId` that nothing names.
   *
   * Candidacy is the scope's own published set, NOT the previous layer record.
   * A raster can leave the store's reach without ever having been
   * `previous[].bitmap` in the transition that drops it — an import whose layer
   * is replaced, or a merge whose history entry the next append truncates — and
   * deriving candidates from a record misses exactly those, leaking a
   * full-document `ImageBitmap` until the document changes.
   *
   * `live` is the caller's, because only the store knows every alias a raster
   * has: the layer's own `bitmap`, the `source` object stored verbatim on the
   * layer, and the `layerSource`/`args` reference a history entry retains, which
   * `history-replay` reads back on undo. Closing one of those is a
   * use-after-close on the production replay authority, not a leak.
   *
   * It is a THUNK, and it has to stay one. Answering that question walks the whole
   * unbounded history and every alias in it, so as a value it would be computed on
   * every commit, undo, redo and layer mutation — while a document the scope has
   * published nothing for cannot retire anything, whatever the answer says. The
   * early-out below is the only thing that makes the walk affordable, so the walk
   * stays behind it: a caller that passes an eagerly built set reintroduces the
   * cost on the path this early-out exists to skip, and no signature can catch it.
   */
  retireUnreferenced(documentId: string, live: () => ReadonlySet<BitmapSource>): void {
    const owned = this.published.get(documentId);
    if (!owned) return;
    const reachable = live();
    const departed = [...owned].filter((bitmap) => !reachable.has(bitmap));
    if (!departed.length) return;
    for (const bitmap of departed) owned.delete(bitmap);
    if (!owned.size) this.published.delete(documentId);
    this.releaseOwners(documentId, departed);
  }

  /** Closes every published cache of a document that is being replaced. */
  releaseDocument(documentId: string): void {
    const owned = this.published.get(documentId);
    if (!owned) return;
    this.published.delete(documentId);
    this.releaseOwners(documentId, [...owned]);
  }

  /**
   * Hands a materialized bitmap to the store only while the provider is live. A
   * result that arrives after teardown is closed here instead.
   */
  deliver(task: Promise<BitmapSource | undefined>, publish: (bitmap: BitmapSource) => void): void {
    void task
      .then((bitmap) => {
        if (!bitmap) return;
        if (this.disposed) {
          closePresentationBitmap(bitmap);
          return;
        }
        publish(bitmap);
      })
      .catch((error) => {
        console.error('Unable to request a layer presentation promotion', error);
      });
  }

  /**
   * Batch form of `deliver`, so a commit that dirties several layers publishes
   * one store transition. Every bitmap that survives teardown is closed here.
   */
  deliverBatch(
    task: Promise<readonly (BitmapSource | undefined)[]>,
    publish: (bitmaps: readonly (BitmapSource | undefined)[]) => void
  ): void {
    void task
      .then((bitmaps) => {
        if (this.disposed) {
          finishDisposals(bitmaps.map((bitmap) => () => bitmap && closePresentationBitmap(bitmap)));
          return;
        }
        publish(bitmaps);
      })
      .catch((error) => {
        console.error('Unable to request a layer presentation promotion', error);
      });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    finishDisposals([...this.published.keys()].map((documentId) => () => this.releaseDocument(documentId)));
  }
}
