/**
 * PEWORK-1477: the one authority that resizes the overlay backings (tool, rectangle and marching ants). A display ratio
 * change that makes them larger is admitted on the shared workspace ledger first. Refused, each keeps the scale it has:
 * its context draws in document coordinates and CSS fits the backing it has, so nothing else has to know.
 *
 * WHAT IS CHARGED. A backing grown here is charged while its canvas is on screen at that size. A backing made by an open,
 * a switch or a resize at an unchanged ratio is not charged here, and so is never deducted.
 */
import { useSyncExternalStore, type RefObject } from 'react';
import {
  checkedAdd,
  checkedMul,
  LedgerError,
  type WorkspaceMemoryLedger,
  workspaceMemoryHasAllocation,
} from '../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  acquireHolder,
  reserveForHolder,
  type HolderLease,
  type PendingHolder,
} from '../engine/memory/workspace-holder-lease.ts';
import { isDocumentGestureOpen, subscribeDocumentGesture } from '../hooks/document-gesture.ts';
import { resizeCanvas } from '../util/canvas.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';
import { pageView } from './open-physical-scope.ts';

type Surface = RefObject<HTMLCanvasElement | null>;
type Backing = Readonly<{ width: number; height: number }>;
type Charge = { canvas: HTMLCanvasElement; lease: HolderLease; identity: object; ledger: WorkspaceMemoryLedger };
type Overlay = { surface: Surface; canvas: HTMLCanvasElement; kept: number; before: Backing };
type Growth = Overlay & { pending: PendingHolder };
type FailedGrowth = Overlay & { pending?: PendingHolder; retire?: boolean };

const charges = new Map<Surface, Charge>();
const failedGrowth = new Map<Surface, FailedGrowth>();
// A retired lease from an in-place replacement must never reset the still-live canvas.
const retiredCharges = new Map<Charge, boolean>();
const listeners = new Set<() => void>();
let revision = 0;
/** The smallest scale a refused growth left an overlay at; null when nothing is refused. */
let keptScale: number | null = null;
let stopWaiting: (() => void) | null = null;

const bytesOf = ({ width, height }: Backing): number => checkedMul(checkedMul(width, height), 4);
const scaleOf = (canvas: HTMLCanvasElement) => Number(canvas.getAttribute?.('data-hidpi-ratio')) || 1;

/** The largest backing `resizeCanvas` passes through: it writes the width first, so at the new width and old height too. */
export function resizePeakBytes(current: Backing, next: Backing): number {
  const between = current.width === next.width ? 0 : bytesOf({ width: next.width, height: current.height });
  return Math.max(bytesOf(next), between);
}

/** What the overlays kept a refused growth at, for an estimate of the backings that are really there. */
export const keptDisplayScale = (): number | null => keptScale;

/** What this module holds on the ledger for the overlays. */
export const chargedDisplayBytes = (): number => [...charges.values()].reduce((sum, { lease }) => sum + lease.bytes, 0);

/**
 * Asks for a refused growth again. For whoever has just returned memory to the ledger; it does nothing when nothing is
 * refused. During a document gesture it waits for the gesture to close, so that no preview is wiped under it.
 */
export function retryDisplayBacking(): void {
  if (keptScale === null || isDocumentGestureOpen()) return;
  revision += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Changes on each retry, which wipes and repaints overlays without any ratio changing. */
export const useDisplayBackingRevision = (): number =>
  useSyncExternalStore(
    subscribe,
    () => revision,
    () => 0
  );

function setKeptScale(scale: number | null) {
  keptScale = scale;
  if (scale === null) {
    stopWaiting?.();
    stopWaiting = null;
  } else if (!stopWaiting) {
    // A resize is also how a later ratio notification arrives when the ratio itself has not moved.
    window.addEventListener('resize', retryDisplayBacking);
    const unsubscribe = subscribeDocumentGesture(retryDisplayBacking);
    stopWaiting = () => {
      window.removeEventListener('resize', retryDisplayBacking);
      unsubscribe();
    };
  }
}

function retireCharge(held: Charge, resetBacking: boolean): void {
  if (!retiredCharges.has(held)) retiredCharges.set(held, resetBacking);
  pageView().retire(held, () => {
    const { canvas, lease, identity, ledger } = held;
    if (retiredCharges.get(held)) {
      try {
        releaseCanvas(canvas);
        if (canvas.width !== 0 || canvas.height !== 0) throw new Error('The backing is still live');
        retiredCharges.set(held, false);
      } catch (error) {
        console.error('An overlay canvas could not be freed; its memory stays charged', error);
        return false;
      }
    }
    // Read back this exclusively owned numeric identity if its release had an unknown effect.
    // Retry never sends the same capability a second time.
    if (lease.state === 'uncertain') {
      if (workspaceMemoryHasAllocation(ledger, identity)) return false;
    } else {
      try {
        lease.release();
      } catch (error) {
        console.error('An overlay charge release could not be confirmed', error);
        return false;
      }
    }
    retiredCharges.delete(held);
    return true;
  });
}

function discard(surface: Surface, held: Charge) {
  charges.delete(surface);
  retireCharge(held, true);
}

/** Charges `bytes` for a surface in place of what it was charged. */
function charge(surface: Surface, canvas: HTMLCanvasElement, bytes: number) {
  charges.get(surface)?.lease.release();
  charges.delete(surface);
  const ledger = getWorkspaceLedger();
  if (!ledger || !bytes) return;
  const identity = {};
  const held = acquireHolder(ledger, identity, bytes);
  if (held.ok) charges.set(surface, { canvas, lease: held.lease, identity, ledger });
  else console.error('An overlay backing could not be charged', held.message);
}

/** Keeps a failed growth reserved until this exact canvas is restored or retired. */
function settleFailedGrowth(growth: FailedGrowth, retire: boolean): boolean {
  const { surface, canvas, before, kept, pending } = growth;
  growth.retire ||= retire;
  failedGrowth.set(surface, growth);
  let physicalSettled = false;
  return pageView().retire(growth, () => {
    if (!physicalSettled) {
      if (growth.retire || surface.current !== canvas) {
        releaseCanvas(canvas);
        if (canvas.width !== 0 || canvas.height !== 0) return false;
      } else {
        resizeCanvas(canvas, before.width / kept, before.height / kept, kept);
        if (canvas.width !== before.width || canvas.height !== before.height || scaleOf(canvas) !== kept) return false;
      }
      physicalSettled = true;
    }
    try {
      if (pending && pending.state !== 'failed') pending.fail();
    } catch (error) {
      // The exact reservation can distinguish a post-effect diagnostic from unresolved settlement.
      if (pending?.state !== 'failed') throw error;
      console.error('Overlay reservation drained with a diagnostic', error);
    }
    if (failedGrowth.get(surface) === growth) failedGrowth.delete(surface);
    return true;
  });
}

/** Lowers each charge to a backing that has since shrunk. */
function settleCharges() {
  // A copy: recharging moves an entry to the end of the map.
  for (const [surface, { canvas, lease }] of [...charges]) {
    if (failedGrowth.has(surface)) continue;
    const bytes = bytesOf(canvas);
    if (bytes < lease.bytes) charge(surface, canvas, bytes);
  }
}

/** Sizes the overlays for a `width` x `height` document at `ratio`, or keeps their scale when growing does not fit. */
export function applyDisplayBacking(surfaces: readonly Surface[], width: number, height: number, ratio: number): void {
  if (pageView().retryUnsettledMemory()) return;
  const target = { width: Math.round(width * ratio), height: Math.round(height * ratio) };
  const growing = surfaces.flatMap(({ current }) =>
    current && resizePeakBytes(current, target) > bytesOf(current) ? [current] : []
  );
  const release = growing.length ? pageView().holdHeavy('display backing growth') : null;
  if (growing.length && !release) {
    setKeptScale(Math.min(...growing.map(scaleOf)));
    return;
  }
  try {
    applyDisplayBackingInside(surfaces, width, height, ratio);
  } finally {
    release?.();
  }
}

function applyDisplayBackingInside(surfaces: readonly Surface[], width: number, height: number, ratio: number): void {
  for (const [surface, held] of charges) {
    if (surface.current !== held.canvas) discard(surface, held);
  }
  if (pageView().hasUnsettledMemory()) return;
  const next = { width: Math.round(width * ratio), height: Math.round(height * ratio) };
  const entries: Overlay[] = surfaces.flatMap((surface) => {
    const canvas = surface.current;
    return canvas
      ? [{ surface, canvas, kept: scaleOf(canvas), before: { width: canvas.width, height: canvas.height } }]
      : [];
  });
  const resize = (canvas: HTMLCanvasElement, scale: number) => resizeCanvas(canvas, width, height, scale);
  const settle = (scale: number | null) => {
    settleCharges();
    setKeptScale(scale);
  };
  const ledger = getWorkspaceLedger();
  const growing = ledger
    ? entries.filter(({ canvas, kept }) => ratio > kept && resizePeakBytes(canvas, next) > bytesOf(canvas))
    : [];
  if (!ledger || !growing.length) {
    const started: Overlay[] = [];
    try {
      for (const entry of entries) {
        started.push(entry);
        resize(entry.canvas, ratio);
        if (
          entry.surface.current !== entry.canvas ||
          entry.canvas.width !== next.width ||
          entry.canvas.height !== next.height ||
          scaleOf(entry.canvas) !== ratio
        ) {
          throw new Error('The requested overlay backing or scale was not applied');
        }
      }
    } catch (error) {
      console.error('The overlays could not be resized', error);
      for (const entry of started) settleFailedGrowth(entry, false);
      settle(started.length ? Math.min(...started.map(({ kept }) => kept)) : null);
      return;
    }
    settle(null);
    return;
  }

  const grants: Growth[] = [];
  const smallestKept = Math.min(...growing.map(({ kept }) => kept));
  // Each reservation includes the metadata its retained holder will need. Get every grant before touching a canvas.
  const finalBytes = bytesOf(next);
  try {
    for (const entry of growing) {
      const { before, surface } = entry;
      const uncharged = Math.max(0, bytesOf(before) - (charges.get(surface)?.lease.bytes ?? 0));
      // Restoration also writes width first. Charge for its mixed-axis backing if it can be larger.
      const peak = Math.max(resizePeakBytes(before, next), bytesOf({ width: before.width, height: next.height }));
      const granted = reserveForHolder(ledger, finalBytes, checkedAdd(peak - finalBytes, uncharged));
      if (!granted.ok) break;
      grants.push({ ...entry, pending: granted.pending });
    }
  } catch (error) {
    if (!(error instanceof LedgerError)) {
      for (const { pending } of grants) pending.fail();
      throw error;
    }
  }
  if (grants.length !== growing.length) {
    for (const { pending } of grants) pending.fail();
    for (const { canvas, kept } of growing) resize(canvas, kept);
    for (const entry of entries) if (!growing.includes(entry)) resize(entry.canvas, ratio);
    settle(smallestKept);
    return;
  }

  const started = new Set<HTMLCanvasElement>();
  try {
    for (const { canvas } of entries) {
      started.add(canvas);
      resize(canvas, ratio);
    }
    for (const { canvas } of grants) {
      if (canvas.width !== next.width || canvas.height !== next.height || scaleOf(canvas) !== ratio) {
        throw new Error('The requested overlay backing or scale was not applied');
      }
    }
  } catch (error) {
    console.error('The overlays could not be resized', error);
    for (const growth of grants) {
      if (started.has(growth.canvas)) settleFailedGrowth(growth, false);
      else growth.pending.fail();
    }
    settle(smallestKept);
    return;
  }

  let admitted = true;
  for (const growth of grants) {
    const { surface, canvas, pending } = growth;
    const identity = {};
    const held = pending.acquire(identity);
    if (!held.ok) {
      admitted = false;
      console.error('An overlay backing could not be charged', held.message);
      settleFailedGrowth(growth, false);
      continue;
    }
    const previous = charges.get(surface);
    charges.set(surface, { canvas, lease: held.lease, identity, ledger });
    if (previous) retireCharge(previous, false);
  }
  settle(admitted ? null : smallestKept);
}

/** For the editor going away: frees what was charged and stops waiting. */
export function disposeDisplayBacking(): void {
  for (const [held, reset] of retiredCharges) retireCharge(held, reset);
  for (const growth of failedGrowth.values()) settleFailedGrowth(growth, true);
  for (const [surface, held] of charges) if (!failedGrowth.has(surface)) discard(surface, held);
  setKeptScale(null);
}
