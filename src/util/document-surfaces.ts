import type { RefObject } from 'react';
import { resizeCanvas } from './canvas.ts';
import { assertWithinDocumentPixelBudget } from '../contexts/raster-utils.ts';

type CanvasRef = RefObject<HTMLCanvasElement | null>;
type Owner = { replace: (canvas: HTMLCanvasElement) => void; current: () => HTMLCanvasElement | null };
const owners = new WeakMap<CanvasRef, Owner>();
type Prepared = {
  documentId: string;
  entries: { ref: CanvasRef; owner: Owner; old: HTMLCanvasElement; next: HTMLCanvasElement }[];
  /** Set once the canvases are on screen or released; `waiting` runs then. */
  settled: boolean;
  waiting: (() => void)[];
};
const pending = new WeakMap<CanvasRef, Prepared>();
const pendingKeys = new WeakMap<CanvasRef, CanvasRef>();

function release(canvas: HTMLCanvasElement) {
  // Detached staging has no outgoing pixels or context state to preserve.
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    /* GC remains the final owner if release fails. */
  }
}

function settle(prepared: Prepared) {
  prepared.settled = true;
  for (const run of prepared.waiting.splice(0)) run();
}

export function registerDocumentSurface(ref: CanvasRef, owner: Owner) {
  owners.set(ref, owner);
  return () => {
    if (owners.get(ref) === owner) {
      owners.delete(ref);
      const key = pendingKeys.get(ref);
      const prepared = key && pending.get(key);
      if (key && prepared) {
        pending.delete(key);
        for (const entry of prepared.entries) {
          pendingKeys.delete(entry.ref);
          release(entry.next);
        }
        settle(prepared);
      }
    }
  };
}

/** Prepare final backing stores without touching any outgoing surface. Never copy or read its pixels. */
export function prepareDocumentSurfaces(
  refs: readonly CanvasRef[],
  documentId: string,
  width: number,
  height: number,
  ratio: number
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
  const prepared: Prepared = { documentId, entries: [], settled: false, waiting: [] };
  try {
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
  } catch (error) {
    for (const entry of prepared.entries) release(entry.next);
    throw error;
  }
  const key = refs[0];
  if (!key) throw new Error('Document canvas group is missing');
  if (pending.has(key)) {
    for (const entry of prepared.entries) release(entry.next);
    throw new Error('Another document surface publication is pending');
  }
  /** Runs `run` once these canvases are published or released: at once if they already are. */
  const whenSettled = (run: () => void) => {
    if (prepared.settled) run();
    else prepared.waiting.push(run);
  };
  if (prepared.entries.length === 0) {
    settle(prepared);
    return { cancel() {}, whenSettled };
  }
  pending.set(key, prepared);
  for (const entry of prepared.entries) pendingKeys.set(entry.ref, key);
  return {
    cancel() {
      if (pending.get(key) !== prepared) return;
      pending.delete(key);
      for (const entry of prepared.entries) {
        pendingKeys.delete(entry.ref);
        release(entry.next);
      }
      settle(prepared);
    },
    whenSettled,
  };
}

/** The React owner calls this in its first layout effect, before resizing overlays or painting. */
export function publishDocumentSurfaces(key: CanvasRef, documentId: string) {
  const prepared = pending.get(key);
  if (!prepared) return;
  if (prepared.documentId !== documentId) {
    pending.delete(key);
    for (const entry of prepared.entries) {
      pendingKeys.delete(entry.ref);
      release(entry.next);
    }
    settle(prepared);
    return;
  }
  for (const entry of prepared.entries) {
    if (owners.get(entry.ref) !== entry.owner || entry.owner.current() !== entry.old) {
      pending.delete(key);
      for (const staged of prepared.entries) {
        pendingKeys.delete(staged.ref);
        release(staged.next);
      }
      settle(prepared);
      throw new Error('Document canvas owner changed before publication');
    }
  }
  // No React fiber owns the canvas children: each Surface owns its sole DOM child.
  // All owners are checked before the first replacement, with no asynchronous boundary.
  const replaced: typeof prepared.entries = [];
  try {
    for (const entry of prepared.entries) {
      // Include a throwing replacement: it may have changed the DOM before throwing.
      replaced.push(entry);
      entry.owner.replace(entry.next);
    }
  } catch (error) {
    for (const entry of replaced.reverse()) {
      try {
        entry.owner.replace(entry.old);
      } catch {
        /* Report the original post-publication failure. */
      }
    }
    for (const entry of prepared.entries) if (entry.owner.current() !== entry.next) release(entry.next);
    throw error;
  } finally {
    pending.delete(key);
    for (const entry of prepared.entries) pendingKeys.delete(entry.ref);
    settle(prepared);
  }
}
