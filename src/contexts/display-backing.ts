/**
 * PEWORK-1477: the one authority that resizes the overlay backings (tool, rectangle and marching ants). A display ratio
 * change that makes them larger is admitted on the shared workspace ledger first. Refused, each keeps the scale it has:
 * its context draws in document coordinates and CSS fits the backing it has, so nothing else has to know.
 *
 * WHAT IS CHARGED. A backing grown here is charged while its canvas is on screen at that size. A backing made by an open,
 * a switch or a resize at an unchanged ratio is not charged here, and so is never deducted.
 */
import { useSyncExternalStore, type RefObject } from 'react';
import { checkedAdd, checkedMul, LedgerError } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import { acquireHolder, type HolderLease } from '../engine/memory/workspace-holder-lease.ts';
import { isDocumentGestureOpen, subscribeDocumentGesture } from '../hooks/document-gesture.ts';
import { resizeCanvas } from '../util/canvas.ts';
import { getWorkspaceLedger } from './open-admission-gate.ts';

type Surface = RefObject<HTMLCanvasElement | null>;
type Backing = Readonly<{ width: number; height: number }>;
type Charge = { canvas: HTMLCanvasElement; lease: HolderLease };

const charges = new Map<Surface, Charge>();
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

/** Frees the canvas, then returns its charge. A canvas that will not free keeps it. */
function discard(surface: Surface, { canvas, lease }: Charge) {
  charges.delete(surface);
  try {
    canvas.width = 0;
    canvas.height = 0;
    if (canvas.width === 0 && canvas.height === 0) lease.release();
    else console.error('An overlay canvas could not be freed; its memory stays charged');
  } catch (error) {
    console.error('An overlay canvas could not be freed; its memory stays charged', error);
  }
}

/** Charges `bytes` for a surface in place of what it was charged. */
function charge(surface: Surface, canvas: HTMLCanvasElement, bytes: number) {
  charges.get(surface)?.lease.release();
  charges.delete(surface);
  const ledger = getWorkspaceLedger();
  if (!ledger || !bytes) return;
  const held = acquireHolder(ledger, {}, bytes);
  if (held.ok) charges.set(surface, { canvas, lease: held.lease });
  else console.error('An overlay backing could not be charged', held.message);
}

/** Lowers each charge to a backing that has since shrunk. */
function settleCharges() {
  // A copy: recharging moves an entry to the end of the map.
  for (const [surface, { canvas, lease }] of [...charges]) {
    const bytes = bytesOf(canvas);
    if (bytes < lease.bytes) charge(surface, canvas, bytes);
  }
}

/** Sizes the overlays for a `width` x `height` document at `ratio`, or keeps their scale when growing does not fit. */
export function applyDisplayBacking(surfaces: readonly Surface[], width: number, height: number, ratio: number): void {
  for (const [surface, held] of charges) {
    if (surface.current !== held.canvas) discard(surface, held);
  }
  const next = { width: Math.round(width * ratio), height: Math.round(height * ratio) };
  const entries = surfaces.flatMap((surface) => {
    const canvas = surface.current;
    return canvas ? [{ surface, canvas, kept: scaleOf(canvas) }] : [];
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
    for (const { canvas } of entries) resize(canvas, ratio);
    settle(null);
    return;
  }

  // The old backing may live until the new one is there. What is charged for it already is not asked for again.
  let needed: number | null = null;
  try {
    needed = growing.reduce((sum, { surface, canvas }) => {
      const uncharged = Math.max(0, bytesOf(canvas) - (charges.get(surface)?.lease.bytes ?? 0));
      return checkedAdd(sum, checkedAdd(resizePeakBytes(canvas, next), uncharged));
    }, 0);
  } catch (error) {
    if (!(error instanceof LedgerError)) throw error;
  }
  const granted = needed === null ? null : ledger.tryReserve(0, needed);
  const smallestKept = Math.min(...growing.map(({ kept }) => kept));
  if (!granted?.ok) {
    for (const { canvas, kept } of growing) resize(canvas, kept);
    for (const entry of entries) if (!growing.includes(entry)) resize(entry.canvas, ratio);
    settle(smallestKept);
    return;
  }

  try {
    for (const { canvas } of entries) resize(canvas, ratio);
  } catch (error) {
    console.error('The overlays could not be resized; they keep their scale', error);
    // Each is attempted whatever the others do.
    const restored = growing.map(({ canvas, kept }) => {
      try {
        resize(canvas, kept);
        return true;
      } catch (restoreError) {
        console.error('An overlay could not be restored; the memory reserved for it stays charged', restoreError);
        return false;
      }
    });
    // A backing that may still have the new size keeps the reservation.
    if (restored.every(Boolean)) granted.reservation.fail();
    settle(smallestKept);
    return;
  }
  // Nothing below yields, so the room just returned is still there for what stays.
  granted.reservation.fail();
  for (const { surface, canvas } of growing) charge(surface, canvas, bytesOf(canvas));
  settle(null);
}

/** For the editor going away: frees what was charged and stops waiting. */
export function disposeDisplayBacking(): void {
  for (const [surface, held] of charges) discard(surface, held);
  setKeptScale(null);
}
