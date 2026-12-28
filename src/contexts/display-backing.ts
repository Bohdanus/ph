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

type Surface = RefObject<HTMLCanvasElement | null>;
type Backing = Readonly<{ width: number; height: number }>;
type Charge = { canvas: HTMLCanvasElement; lease: HolderLease };
type Overlay = { surface: Surface; canvas: HTMLCanvasElement; kept: number; before: Backing };
type Growth = Overlay & { pending: PendingHolder };

const charges = new Map<Surface, Charge>();
const failedGrowth = new Map<Surface, Growth>();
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

/** Photo switches holding their own reservation, which counts the three overlays at the size they are about to take. */
let switchesHoldingRoom = 0;

/**
 * For a photo switch, until its reservation is returned: the overlays do not ask for its new size a second time. One that
 * holds a charge and grew meanwhile is charged for that size when the reservation is back.
 */
export function holdDisplayRoom(): () => void {
  switchesHoldingRoom += 1;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    switchesHoldingRoom -= 1;
    if (!switchesHoldingRoom) settleCharges(true);
  };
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

function settleRetiredCharge(held: Charge, resetBacking: boolean) {
  const { canvas, lease } = held;
  // A release that threw has an unknown outcome. Keep its exact lease without retrying its capability.
  if (lease.state !== 'active') return;
  if (resetBacking) {
    try {
      releaseCanvas(canvas);
      if (canvas.width !== 0 || canvas.height !== 0) throw new Error('The backing is still live');
      retiredCharges.set(held, false);
    } catch (error) {
      console.error('An overlay canvas could not be freed; its memory stays charged', error);
      return;
    }
  }

  try {
    lease.release();
    retiredCharges.delete(held);
  } catch (error) {
    console.error('An overlay charge release could not be confirmed', error);
  }
}

function retireCharge(held: Charge, resetBacking: boolean) {
  retiredCharges.set(held, resetBacking);
  settleRetiredCharge(held, resetBacking);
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
  const held = acquireHolder(ledger, {}, bytes);
  if (held.ok) charges.set(surface, { canvas, lease: held.lease });
  else console.error('An overlay backing could not be charged', held.message);
}

/** Keeps a failed growth reserved until this exact canvas is restored or retired. */
function settleFailedGrowth(growth: Growth, retire: boolean): boolean {
  const { surface, canvas, before, kept, pending } = growth;
  try {
    if (retire) {
      releaseCanvas(canvas);
      if (canvas.width !== 0 || canvas.height !== 0) throw new Error('The backing is still live');
    } else {
      resizeCanvas(canvas, before.width / kept, before.height / kept, kept);
      if (canvas.width !== before.width || canvas.height !== before.height || scaleOf(canvas) !== kept) {
        throw new Error('The old backing or scale was not restored');
      }
    }
    pending.fail();
    failedGrowth.delete(surface);
    return true;
  } catch (error) {
    failedGrowth.set(surface, growth);
    console.error('An overlay could not be restored or freed; its growth stays reserved', error);
    return false;
  }
}

/** Lowers each charge to a backing that has since shrunk, and with `raise` lifts it to one that has grown. */
function settleCharges(raise = false) {
  // A copy: recharging moves an entry to the end of the map.
  for (const [surface, { canvas, lease }] of [...charges]) {
    if (failedGrowth.has(surface)) continue;
    const bytes = bytesOf(canvas);
    if (bytes < lease.bytes || (raise && bytes > lease.bytes && surface.current === canvas))
      charge(surface, canvas, bytes);
  }
}

/**
 * Sizes the overlays for a `width` x `height` document at `ratio`. A backing that has to grow, for whatever reason, asks
 * for the room first (PEWORK-1785). Refused, it keeps its scale, and takes the new size only if that does not grow it.
 *
 * Only a growth of the scale leaves a charge behind, or a growth of an overlay that holds one already. A larger document
 * at the same scale is counted by the estimates that look at the canvases, and a charge would count it a second time.
 */
export function applyDisplayBacking(surfaces: readonly Surface[], width: number, height: number, ratio: number): void {
  for (const growth of failedGrowth.values()) {
    settleFailedGrowth(growth, growth.surface.current !== growth.canvas);
  }
  if (failedGrowth.size) return;
  for (const [held, resetBacking] of retiredCharges) settleRetiredCharge(held, resetBacking);
  for (const [surface, held] of charges) {
    if (surface.current !== held.canvas) discard(surface, held);
  }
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
  const grows = (canvas: HTMLCanvasElement, size: Backing) => resizePeakBytes(canvas, size) > bytesOf(canvas);
  // A switch has reserved the new size at the scale the overlays have, not a rise of it.
  const covered = switchesHoldingRoom > 0;
  const growing = ledger ? entries.filter(({ canvas, kept }) => grows(canvas, next) && (ratio > kept || !covered)) : [];
  if (!ledger || !growing.length) {
    for (const { canvas } of entries) resize(canvas, ratio);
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
    for (const { canvas, kept } of growing) {
      const atKept = { width: Math.round(width * kept), height: Math.round(height * kept) };
      if (covered || !grows(canvas, atKept)) resize(canvas, kept);
    }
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
    const { surface, canvas, pending, kept } = growth;
    if (ratio <= kept && !charges.has(surface)) {
      pending.fail();
      continue;
    }
    const held = pending.acquire({});
    if (!held.ok) {
      admitted = false;
      console.error('An overlay backing could not be charged', held.message);
      settleFailedGrowth(growth, false);
      continue;
    }
    const previous = charges.get(surface);
    charges.set(surface, { canvas, lease: held.lease });
    if (previous) retireCharge(previous, false);
  }
  settle(admitted ? null : smallestKept);
}

/** For the editor going away: frees what was charged and stops waiting. */
export function disposeDisplayBacking(): void {
  for (const [held, resetBacking] of retiredCharges) settleRetiredCharge(held, resetBacking);
  for (const growth of failedGrowth.values()) settleFailedGrowth(growth, true);
  for (const [surface, held] of charges) if (!failedGrowth.has(surface)) discard(surface, held);
  setKeptScale(null);
}
