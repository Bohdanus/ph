import type { RefObject } from 'react';
import { resizeCanvas } from './canvas.ts';
import { pageView } from '../contexts/open-physical-scope.ts';
import { finishDisposals } from '../contexts/disposal-errors.ts';
import { assertWithinDocumentPixelBudget } from '../contexts/raster-utils.ts';

type CanvasRef = RefObject<HTMLCanvasElement | null>;
type Owner = { replace: (canvas: HTMLCanvasElement) => void; current: () => HTMLCanvasElement | null };
const owners = new WeakMap<CanvasRef, Owner>();
type Prepared = {
  documentId: string;
  refs: readonly CanvasRef[];
  freeReplaced: boolean;
  geometry: { width: number; height: number; ratio: number };
  entries: { ref: CanvasRef; owner: Owner; old: HTMLCanvasElement; next: HTMLCanvasElement }[];
  /**
   * `settled` once every canvas that is no longer shown, staged or outgoing, is known to be freed; `waiting` runs then.
   * `unfreed` while that is unknown: `waiting` stays held until the exact retirement succeeds, and
   * `doubtful` (those who asked to be told of exactly that) runs instead.
   * An owner removed before its own replacement ran is not a doubt: it never showed a staged canvas, which is released and
   * confirmed, and the canvas it showed is no longer a surface anything shows or tracks. An owner removed after its own
   * replacement is: its staged canvas may be the last one it showed, so that stage stays `unfreed`.
   */
  state: 'pending' | 'settled' | 'unfreed';
  waiting: (() => void)[];
  doubtful: (() => void)[];
};
const pending = new WeakMap<CanvasRef, Prepared>();
const heldRefs = new WeakMap<CanvasRef, Prepared>();

/** Whether replacement canvases are staged for this ref and not yet published or released. */
export const isDocumentSurfacePending = (ref: CanvasRef): boolean => heldRefs.has(ref);

const unfreedFailures = new WeakMap<object, Prepared>();
const unfreedStages = new Set<Prepared>();

export const hasUnfreedDocumentSurfaces = (): boolean => unfreedStages.size > 0;

export function resetUnfreedDocumentSurfacesForTests() {
  unfreedStages.clear();
}

export function leftSurfacesUnfreed(error: unknown): boolean {
  return error instanceof Error && unfreedFailures.get(error)?.state === 'unfreed';
}

/** Keep admission with the exact failed preparation until its private backing actually drains. */
export function whenFailedDocumentSurfacesSettled(error: unknown, run: () => void): boolean {
  const prepared = error instanceof Error ? unfreedFailures.get(error) : undefined;
  if (!prepared) return false;
  if (prepared.state === 'settled') runWaiters([run]);
  else prepared.waiting.push(run);
  return true;
}

/** Whether the backing store is known to be gone. */
function release(canvas: HTMLCanvasElement): boolean {
  try {
    finishDisposals([
      () => {
        canvas.width = 0;
      },
      () => {
        canvas.height = 0;
      },
    ]);
    return canvas.width === 0 && canvas.height === 0;
  } catch {
    return false;
  }
}

/** A log sink that fails must not stop the waiters that follow, nor replace the failure being reported (PEWORK-1673). */
function report(...message: unknown[]) {
  try {
    console.error(...message);
  } catch {
    // There is nowhere left to report it.
  }
}

type SurfaceRetirement = { canvas: HTMLCanvasElement; safe: () => boolean };

function retireSurfaces(prepared: Prepared, surfaces: readonly SurfaceRetirement[]): boolean {
  const remaining = new Set(surfaces);
  let initial = true;
  const retired = pageView().retire(prepared, () => {
    // The test reset only drops fixtures, never a live production stage.
    if (!initial && !unfreedStages.has(prepared)) return true;
    for (const surface of remaining) {
      try {
        if (surface.safe() && release(surface.canvas)) remaining.delete(surface);
      } catch {
        // An unreadable owner cannot establish that its canvas is safe to reset.
      }
    }
    if (remaining.size > 0) return false;
    if (!initial) settle(prepared, true);
    return true;
  });
  initial = false;
  return retired;
}

const releaseStaged = (prepared: Prepared) =>
  retireSurfaces(
    prepared,
    prepared.entries.map(({ next }) => ({ canvas: next, safe: () => true }))
  );

function runWaiters(waiting: readonly (() => void)[]) {
  try {
    finishDisposals(waiting);
  } catch (error) {
    report('A document canvas settlement callback failed', error);
  }
}

function settle(prepared: Prepared, freed: boolean) {
  for (const ref of prepared.refs) {
    if (heldRefs.get(ref) === prepared) heldRefs.delete(ref);
  }
  prepared.state = freed ? 'settled' : 'unfreed';
  const doubtful = prepared.doubtful.splice(0);
  if (freed) {
    unfreedStages.delete(prepared);
    runWaiters(prepared.waiting.splice(0));
  } else {
    unfreedStages.add(prepared);
    report('A document canvas could not be freed; memory held for it stays charged');
    runWaiters(doubtful);
  }
}

/** Ends a publication that will not happen: the outgoing canvases stay, the staged ones go. */
function discard(key: CanvasRef, prepared: Prepared) {
  if (pending.get(key) !== prepared) return;
  pending.delete(key);
  settle(prepared, releaseStaged(prepared));
}

export function registerDocumentSurface(ref: CanvasRef, owner: Owner) {
  if (ref.current) pageView().noteBacking(ref.current);
  owners.set(ref, owner);
  return () => {
    if (owners.get(ref) === owner) {
      owners.delete(ref);
      const prepared = heldRefs.get(ref);
      if (prepared) discard(prepared.refs[0]!, prepared);
    }
  };
}

/** Prepare final backing stores without touching any outgoing surface. Never copy or read its pixels. */
export function prepareDocumentSurfaces(
  refs: readonly CanvasRef[],
  documentId: string,
  width: number,
  height: number,
  ratio: number,
  /** `freeReplaced` also zeroes the canvases this publication replaces, before anything waiting on it runs. */
  { freeReplaced = false }: Readonly<{ freeReplaced?: boolean }> = {}
) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(ratio) ||
    ratio <= 0
  )
    throw new Error('Invalid document display dimensions');
  const backing = { width: Math.round(width * ratio), height: Math.round(height * ratio) };
  assertWithinDocumentPixelBudget(backing, 'Document display');
  if (!Number.isSafeInteger(backing.width) || !Number.isSafeInteger(backing.height))
    throw new Error('Invalid display dimensions');
  const group = [...refs];
  const key = group[0];
  if (!key) throw new Error('Document canvas group is missing');
  if (new Set(group).size !== group.length) throw new Error('Duplicate document canvas ref');
  if (group.some((ref) => heldRefs.has(ref))) throw new Error('Another document surface publication is pending');

  const prepared: Prepared = {
    documentId,
    refs: group,
    entries: [],
    freeReplaced,
    geometry: { ...backing, ratio },
    state: 'pending',
    waiting: [],
    doubtful: [],
  };
  try {
    for (const ref of group) heldRefs.set(ref, prepared);
    for (const ref of group) {
      const old = ref.current;
      if (!old) continue;
      const owner = owners.get(ref);
      if (!owner || owner.current() !== old) throw new Error('Document canvas owner is unavailable');
      pageView().noteBacking(old);
      const next = old.ownerDocument.createElement('canvas');
      if (!pageView().claimFreshBacking(next)) throw new Error('Document canvas factory returned a known backing');
      prepared.entries.push({ ref, owner, old, next });
      for (const attr of Array.from(old.attributes)) {
        if (attr.name !== 'width' && attr.name !== 'height') next.setAttribute(attr.name, attr.value);
      }
      resizeCanvas(next, width, height, ratio);
      if (!next.getContext('2d')) throw new Error('Unable to prepare document canvas');
      assertPreparedGeometry(prepared);
    }
  } catch (error) {
    const freed = releaseStaged(prepared);
    settle(prepared, freed);
    if (freed) throw error;
    const failure = error instanceof Error ? error : new Error(String(error));
    unfreedFailures.set(failure, prepared);
    throw failure;
  }
  /**
   * Runs `run` once every staged or replaced canvas is confirmed freed. On an unsuccessful first attempt,
   * `onUnfreed` reports the unsettled backing while the page retains its exact retirement.
   */
  const whenSettled = (run: () => void, onUnfreed?: () => void) => {
    if (prepared.state === 'settled') runWaiters([run]);
    else if (prepared.state === 'pending') {
      prepared.waiting.push(run);
      if (onUnfreed) prepared.doubtful.push(onUnfreed);
    } else {
      prepared.waiting.push(run);
      if (onUnfreed) runWaiters([onUnfreed]);
    }
  };
  if (prepared.entries.length === 0) {
    settle(prepared, true);
    return { cancel() {}, whenSettled };
  }
  pending.set(key, prepared);
  return {
    cancel() {
      discard(key, prepared);
    },
    whenSettled,
  };
}

/** Whether the owner the entry was staged for is still the one registered for its ref, and still shows `shown`. */
function holdsOwner(entry: Prepared['entries'][number], shown: HTMLCanvasElement): boolean {
  const registered = () => owners.get(entry.ref) === entry.owner;
  // Asked again after `current`: that is owner code, and it can remove or replace the owner it belongs to (PEWORK-1673).
  return registered() && entry.owner.current() === shown && registered();
}

function assertPreparedGeometry(prepared: Prepared): void {
  const { width, height, ratio } = prepared.geometry;
  for (const { next } of prepared.entries) {
    const reportedRatio = Number(next.getAttribute('data-hidpi-ratio') ?? '1');
    if (next.width !== width || next.height !== height || reportedRatio !== ratio) {
      throw new Error('Prepared document canvas geometry changed');
    }
  }
}

/** The React owner calls this in its first layout effect, before resizing overlays or painting. */
export function publishDocumentSurfaces(key: CanvasRef, documentId: string) {
  const prepared = pending.get(key);
  if (!prepared) return;
  if (prepared.documentId !== documentId) {
    discard(key, prepared);
    return;
  }
  // Publication consumes the pending handle, but overlapping staging is still refused until settlement.
  pending.delete(key);
  const replaced: typeof prepared.entries = [];
  let freed = false;
  try {
    // All owners are checked before the first replacement, with no asynchronous boundary.
    for (const entry of prepared.entries) {
      if (!holdsOwner(entry, entry.old)) throw new Error('Document canvas owner changed before publication');
    }
    assertPreparedGeometry(prepared);
    for (const entry of prepared.entries) {
      // An earlier replacement ran owner code that may have removed or replaced this owner (an unmount cleanup, a re-registration):
      // nothing is put into an owner that is gone or no longer shows what it did, so the publication stops here and rolls back.
      if (!holdsOwner(entry, entry.old)) throw new Error('Document canvas owner changed during publication');
      // Include a throwing replacement: it may have changed the DOM before throwing.
      replaced.push(entry);
      entry.owner.replace(entry.next);
      assertPreparedGeometry(prepared);
    }
    // Owner code has run since each canvas went in. One that did nothing with it, or that was removed or replaced since, may
    // still be showing the outgoing canvas, so nothing is given up unless every surface holds its new one.
    if (!prepared.entries.every((entry) => holdsOwner(entry, entry.next)))
      throw new Error('Document canvas owner did not keep the replacement');
    assertPreparedGeometry(prepared);
    // Only now can no rollback need them. Dropping them is not enough where their memory is accounted for: a held 2D
    // context keeps its canvas alive. Otherwise they are left as they are, since a reader that reached the outgoing
    // canvas just before the swap gets the old picture and not an empty one.
    freed =
      !prepared.freeReplaced ||
      retireSurfaces(
        prepared,
        prepared.entries.map((entry) => ({
          canvas: entry.old,
          safe: () => holdsOwner(entry, entry.next),
        }))
      );
  } catch (error) {
    for (const entry of replaced.reverse()) {
      try {
        // Only an owner that is still registered gets the outgoing one back: a removed owner is not repopulated, and a canvas
        // some other code put there is not overwritten. One that still reports the outgoing canvas may have changed the DOM
        // without saying so (its replacement threw, or only half ran), so it is asked to show it again too.
        if (holdsOwner(entry, entry.next) || holdsOwner(entry, entry.old)) entry.owner.replace(entry.old);
      } catch {
        /* Report the original post-publication failure. */
      }
    }
    // Where the rollback failed the staged canvas may be the one on screen: it stays, and so does the outgoing one.
    freed = retireSurfaces(
      prepared,
      prepared.entries.map((entry) => ({
        canvas: entry.next,
        safe: () =>
          !replaced.includes(entry) ||
          (entry.owner.current() !== entry.next &&
            owners.get(entry.ref)?.current() !== entry.next &&
            holdsOwner(entry, entry.old)),
      }))
    );
    throw error;
  } finally {
    settle(prepared, freed);
  }
}
