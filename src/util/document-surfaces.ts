import type { RefObject } from 'react';
import { resizeCanvas } from './canvas.ts';
import { assertWithinDocumentPixelBudget } from '../contexts/raster-utils.ts';

type CanvasRef = RefObject<HTMLCanvasElement | null>;
type Owner = { replace: (canvas: HTMLCanvasElement) => void; current: () => HTMLCanvasElement | null };
const owners = new WeakMap<CanvasRef, Owner>();
type Prepared = {
  documentId: string;
  freeReplaced: boolean;
  entries: { ref: CanvasRef; owner: Owner; old: HTMLCanvasElement; next: HTMLCanvasElement }[];
  /**
   * `settled` once every canvas that is no longer shown, staged or outgoing, is known to be freed; `waiting` runs then.
   * `unfreed` when that is not known: `waiting` never runs, so its owner keeps what it holds for these canvases.
   */
  state: 'pending' | 'settled' | 'unfreed';
  waiting: (() => void)[];
};
const pending = new WeakMap<CanvasRef, Prepared>();
const pendingKeys = new WeakMap<CanvasRef, CanvasRef>();

/** Whether replacement canvases are staged for this ref and not yet published or released. */
export const isDocumentSurfacePending = (ref: CanvasRef): boolean => pendingKeys.has(ref);

const unfreedFailures = new WeakSet<object>();

/** Set once any canvas could not be confirmed freed. Nothing later can confirm it, so it stays set. */
let unfreedCanvases = false;

/** For a memory census: the canvases concerned are no longer referenced here, so they cannot be counted. */
export const hasUnfreedDocumentSurfaces = (): boolean => unfreedCanvases;

export function resetUnfreedDocumentSurfacesForTests() {
  unfreedCanvases = false;
}

/** Whether `prepareDocumentSurfaces` threw this error and also could not free a canvas it had staged. */
export function leftSurfacesUnfreed(error: unknown): boolean {
  return error instanceof Error && unfreedFailures.has(error);
}

/** Whether the backing store is known to be gone. */
function release(canvas: HTMLCanvasElement): boolean {
  try {
    canvas.width = 0;
    canvas.height = 0;
    return canvas.width === 0 && canvas.height === 0;
  } catch {
    return false;
  }
}

/** Tries every canvas, whatever happens to the others. */
const releaseAll = (canvases: readonly HTMLCanvasElement[]) => canvases.map(release).every(Boolean);

const releaseStaged = (prepared: Prepared) => releaseAll(prepared.entries.map((entry) => entry.next));

function settle(prepared: Prepared, freed: boolean) {
  prepared.state = freed ? 'settled' : 'unfreed';
  const waiting = prepared.waiting.splice(0);
  if (freed) for (const run of waiting) run();
  else {
    unfreedCanvases = true;
    console.error('A document canvas could not be freed; memory held for it stays charged');
  }
}

/** Ends a publication that will not happen: the outgoing canvases stay, the staged ones go. */
function discard(key: CanvasRef, prepared: Prepared) {
  pending.delete(key);
  for (const entry of prepared.entries) pendingKeys.delete(entry.ref);
  settle(prepared, releaseStaged(prepared));
}

export function registerDocumentSurface(ref: CanvasRef, owner: Owner) {
  owners.set(ref, owner);
  return () => {
    if (owners.get(ref) === owner) {
      owners.delete(ref);
      const key = pendingKeys.get(ref);
      const prepared = key && pending.get(key);
      if (key && prepared) discard(key, prepared);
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
  const prepared: Prepared = { documentId, entries: [], freeReplaced, state: 'pending', waiting: [] };
  const key = refs[0];
  try {
    if (!key) throw new Error('Document canvas group is missing');
    for (const ref of refs) {
      const old = ref.current;
      if (!old) continue;
      const owner = owners.get(ref);
      if (!owner || owner.current() !== old) throw new Error('Document canvas owner is unavailable');
      const next = old.ownerDocument.createElement('canvas');
      for (const attr of Array.from(old.attributes)) {
        if (attr.name !== 'width' && attr.name !== 'height') next.setAttribute(attr.name, attr.value);
      }
      prepared.entries.push({ ref, owner, old, next });
      resizeCanvas(next, width, height, ratio);
      if (!next.getContext('2d')) throw new Error('Unable to prepare document canvas');
    }
    if (pending.has(key)) throw new Error('Another document surface publication is pending');
  } catch (error) {
    if (releaseStaged(prepared)) throw error;
    unfreedCanvases = true;
    const failure = error instanceof Error ? error : new Error(String(error));
    unfreedFailures.add(failure);
    throw failure;
  }
  /**
   * Runs `run` once every staged or replaced canvas is freed: at once if they already are, and never if that cannot be
   * confirmed.
   */
  const whenSettled = (run: () => void) => {
    if (prepared.state === 'settled') run();
    else if (prepared.state === 'pending') prepared.waiting.push(run);
  };
  if (prepared.entries.length === 0) {
    settle(prepared, true);
    return { cancel() {}, whenSettled };
  }
  pending.set(key, prepared);
  for (const entry of prepared.entries) pendingKeys.set(entry.ref, key);
  return {
    cancel() {
      if (pending.get(key) === prepared) discard(key, prepared);
    },
    whenSettled,
  };
}

/** The React owner calls this in its first layout effect, before resizing overlays or painting. */
export function publishDocumentSurfaces(key: CanvasRef, documentId: string) {
  const prepared = pending.get(key);
  if (!prepared) return;
  if (prepared.documentId !== documentId) {
    discard(key, prepared);
    return;
  }
  for (const entry of prepared.entries) {
    if (owners.get(entry.ref) !== entry.owner || entry.owner.current() !== entry.old) {
      discard(key, prepared);
      throw new Error('Document canvas owner changed before publication');
    }
  }
  // No React fiber owns the canvas children: each Surface owns its sole DOM child.
  // All owners are checked before the first replacement, with no asynchronous boundary.
  const replaced: typeof prepared.entries = [];
  let freed = false;
  try {
    for (const entry of prepared.entries) {
      // Include a throwing replacement: it may have changed the DOM before throwing.
      replaced.push(entry);
      entry.owner.replace(entry.next);
    }
    // Only now can no rollback need them. Dropping them is not enough where their memory is accounted for: a held 2D
    // context keeps its canvas alive. Otherwise they are left as they are, since a reader that reached the outgoing
    // canvas just before the swap gets the old picture and not an empty one.
    freed = !prepared.freeReplaced || releaseAll(prepared.entries.map((entry) => entry.old));
  } catch (error) {
    for (const entry of replaced.reverse()) {
      try {
        entry.owner.replace(entry.old);
      } catch {
        /* Report the original post-publication failure. */
      }
    }
    // Where the rollback failed the staged canvas may be the one on screen: it stays, and so does the outgoing one.
    const back = prepared.entries.filter((entry) => entry.owner.current() !== entry.next);
    freed =
      releaseAll(back.map((entry) => entry.next)) &&
      prepared.entries.every((entry) => entry.owner.current() === entry.old);
    throw error;
  } finally {
    pending.delete(key);
    for (const entry of prepared.entries) pendingKeys.delete(entry.ref);
    settle(prepared, freed);
  }
}
