import type { DocumentFrame } from './document-frame.ts';
import {
  prepareLayersPaint,
  type FailedPaint,
  type PaintAdmission,
  type PaintRestore,
  type PreparedPaint,
} from './layer-renderer.ts';
import { getSortedLayersArray } from './layer-utils.ts';
import { markPresentationUnavailable, type PresentationStamp } from './painted-document.ts';
import type { LayersRecord } from './layer-types.ts';

/**
 * What a History command's paint leaves once the Store has answered (PEWORK-1672, P6.5a):
 *  - `nothing-painted`: the canvas was not written (a write that began is a receipt, settled below, never this answer).
 *  - `accepted`: the Store published, the painted pixels stand, and the one private copy of what the canvas showed before has been
 *    given back (`copyGivenBack` false: it would not empty, and is owed to the page through its receipt; accepted stays accepted).
 *  - `restored`: the Store did not publish, and the old pixels, geometry, ratio and paint mark were put back from that one copy.
 *  - `kept`: the Store did not publish and putting back could not be confirmed. The copy and the paint's identity are still held,
 *    nothing new was allocated, and `retry()` may try again; the canvas may show a paint the state does not hold.
 *  - `left`: the canvas no longer belonged to the command (the way back's own authority was gone: the Store, the activation or the
 *    accepted state moved on, the page was reset, the canvas is another one, or another paint replaced this one), so the pixels were
 *    not written over; the copy was given back. `restore` says which of the renderer's answers it was. A command that merely ENDED
 *    (its operation was released) while the page is still held for its way back is not this: its paint is put back.
 */
export type HistoryPaintEnd =
  | Readonly<{ state: 'nothing-painted' }>
  | Readonly<{ state: 'accepted'; copyGivenBack: boolean }>
  | Readonly<{ state: 'restored' }>
  | Readonly<{ state: 'kept' }>
  | Readonly<{ state: 'left'; restore: Exclude<PaintRestore, 'restored' | 'kept'> }>;

/** What the host needs of the page, each asked where it is needed and never cached. */
export type HistoryPaintPorts = Readonly<{
  /** The visible canvas, or null when there is none: a command never says it drew where there is nothing to draw on. */
  canvas: () => HTMLCanvasElement | null;
  /** The display's device pixel ratio, read where the paint is made. */
  devicePixelRatio: () => number;
  /**
   * Whether the command still holds the page and what it was asked against: asked before anything is started, before the first
   * write, and after the paint (and before putting back when no `holdsRollback` is given). The host itself adds that the canvas is
   * the one it captured at entry.
   */
  holdsTarget: () => boolean;
  /**
   * Whether the paint may still be PUT BACK: asked only by the way back, so a command whose own authority has ended (it was
   * released) can still put the old pixels back while everything forward stays refused. It permits no start. The host adds that the
   * canvas is the one it captured. Defaults to `holdsTarget`.
   */
  holdsRollback?: () => boolean;
  /**
   * The owner's stamp of the accepted presentation the canvas is meant to show (the Store lifetime, the activation and the accepted
   * revision): asked where the paint is made, before anything is written, and kept. It is what the canvas' explicit unavailability
   * says it was meant to show, if the old pixels cannot be put back.
   */
  stamp: () => PresentationStamp;
  /** Native backing the paint and its way back need, asked once before anything is allocated; a refusal touches nothing. */
  admit?: (needed: PaintAdmission) => boolean;
}>;

export type HistoryPaint = Readonly<{
  /**
   * The paint callback of the command's publication: synchronous, strict (every visible layer drawn, or nothing written), and it
   * keeps the one copy of what the canvas showed. One host is one attempt: it answers false, allocates nothing and writes nothing
   * to every call after the first, whatever became of it. It answers false, with no receipt, where there is no canvas; and it
   * answers false when the canvas is no longer the one it captured or the command no longer holds the target, including right
   * after the renderer returned (the receipt is then kept for `settle(false)`, which puts back only a canvas that is still the
   * command's).
   */
  paint: (layers: LayersRecord, frame: DocumentFrame) => boolean;
  /**
   * Called with the Store's answer, after the publication returned and BEFORE the command releases the page: accepts the paint when
   * it was published and puts the canvas back when it was not, from the copy the paint kept (one bounded immediate retry when the
   * first putting back could not be confirmed). It never draws again and never allocates.
   */
  settle: (published: boolean) => HistoryPaintEnd;
  /** Whether a copy is still held: from the paint until the Store's answer was settled, and after a putting back that was `kept`. */
  held: () => boolean;
  /**
   * An explicit later retry of a putting back that was `kept`: one attempt, no polling, no allocation. It does nothing (null) in
   * any other state, in particular before the Store has answered: a prepared paint is never put back by asking early.
   */
  retry: () => HistoryPaintEnd | null;
  /**
   * The owner is going and the old pixels cannot be put back: the copy is given up (it stays owed to the page when it will not
   * empty), nothing is written, and the answer is `left`. Null when no copy is held. Never throws.
   */
  giveUp: () => HistoryPaintEnd | null;
}>;

function ended(restore: PaintRestore): HistoryPaintEnd {
  if (restore === 'restored') return { state: 'restored' };
  if (restore === 'kept') return { state: 'kept' };
  return { state: 'left', restore };
}

/**
 * The canvas half of a History command (dormant): the Store draws through `paint`, and the command settles with the Store's answer
 * in its `finally`, before it releases the page. One host is one command: it holds at most one copy of the canvas and one receipt.
 *
 * What the command owes the Store after any refusal once `paint` has been called (the canvas may already show the target) is the
 * `settle(false)` here, as the same owner and while the page is still held; that is the only way the old pixels come back. What it
 * does not do: it does not make a second renderer or a retry loop, does not decide whether the Store accepted (the outcome does),
 * and does not release the page.
 */
export function createHistoryPaint(ports: HistoryPaintPorts): HistoryPaint {
  let held: PreparedPaint | FailedPaint | null = null;
  // One host is one attempt: set before the first call, so not even a paint that refused or found no target is followed by another.
  let attempted = false;
  // Whether the Store was told the paint was made: a paint it was told no about is put back whatever it is later said to have published.
  let promised = false;
  // What the first settlement came to: the Store's first answer is the answer, so a paint that was refused is never accepted by a
  // later `settle(true)`, whatever asks. Only a `kept` putting back is ever tried again, and only through `retry()`.
  let outcome: HistoryPaintEnd | null = null;
  // The canvas this paint captured and the stamp of what it was meant to show, for the one explicit mark a kept putting back owes.
  let target: { canvas: HTMLCanvasElement; stamp: PresentationStamp } | null = null;

  const putBack = (receipt: PreparedPaint | FailedPaint, immediateRetry: boolean): HistoryPaintEnd => {
    let restored = receipt.restore();
    // One bounded immediate retry, only when the first could not be confirmed: anything else is final and the copy is gone.
    if (restored === 'kept' && immediateRetry) restored = receipt.restore();
    if (restored !== 'kept') held = null;
    return ended(restored);
  };

  // A putting back that could not be confirmed leaves a paint on the canvas that the accepted state does not hold: the canvas says
  // so, explicitly, before the command ends (an unmarked canvas would be read as if nothing were wrong). Only the guarded rollback
  // that puts the exact preceding record back, or an accepted paint the owner judges to cover the stamp, ends it. Asked once, from
  // the first settlement (its answer is latched): a later retry of a kept putting back finds the mark already there.
  const keptUnavailable = (end: HistoryPaintEnd): HistoryPaintEnd => {
    if (end.state === 'kept' && target) markPresentationUnavailable(target.canvas, target.stamp);
    return end;
  };

  return {
    paint(layers, frame) {
      if (attempted) return false;
      attempted = true;
      // A visible command that reports success without a target would install a state nothing shows. Where there is no document
      // there is no canvas, so this is also the answer of a headless run: what a pure replay needs is another port, not this one.
      const canvas = ports.canvas();
      if (!canvas) return false;
      // What the canvas is meant to show is asked before anything is written; a port that cannot say refuses the paint untouched.
      let stamp: PresentationStamp;
      try {
        stamp = ports.stamp();
      } catch {
        return false;
      }
      target = { canvas, stamp };
      // The canvas captured here is the only one this paint ever writes or puts back.
      const onTarget = () => ports.holdsTarget() && ports.canvas() === canvas;
      const onRollback = () => (ports.holdsRollback ?? ports.holdsTarget)() && ports.canvas() === canvas;
      // The renderer asks it first of all, before it reserves, makes or draws anything.
      const result = prepareLayersPaint(
        canvas,
        getSortedLayersArray(layers),
        frame,
        undefined,
        ports.devicePixelRatio(),
        true,
        { admit: ports.admit, stillCurrent: onTarget, rollbackCurrent: onRollback, requireComplete: true }
      );
      if (!result) return false;
      held = result;
      // Nothing is checked between the renderer's last look and here: a target that moved on since is refused, and the receipt stays
      // for `settle(false)`, which writes over a canvas only while it is still the command's.
      promised = result.kind === 'prepared' && onTarget();
      return promised;
    },
    settle(published) {
      if (outcome) return outcome;
      // A host that was settled without ever painting is over: a paint that arrives later would have no one to put it back.
      attempted = true;
      const receipt = held;
      if (!receipt) return (outcome = { state: 'nothing-painted' });
      // A failed paint has no acceptance to give: whatever the Store said, the canvas is put back.
      if (published && promised && receipt.kind === 'prepared') {
        held = null;
        return (outcome = { state: 'accepted', copyGivenBack: receipt.accept() });
      }
      return (outcome = keptUnavailable(putBack(receipt, true)));
    },
    held: () => held !== null,
    giveUp() {
      const receipt = held;
      if (!receipt) return null;
      held = null;
      // A paint that was never accepted has no acceptance to give: the copy leaves, and only the page's debt says whether it emptied.
      if (receipt.kind === 'failed') receipt.abandon();
      else receipt.accept();
      return (outcome = { state: 'left', restore: 'not-current' });
    },
    retry() {
      const receipt = held;
      if (!receipt || outcome?.state !== 'kept') return null;
      return (outcome = putBack(receipt, false));
    },
  };
}
