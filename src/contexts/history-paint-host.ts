import type { DocumentFrame } from './document-frame.ts';
import {
  prepareLayersPaint,
  type FailedPaint,
  type PaintAdmission,
  type PaintRestore,
  type PreparedPaint,
} from './layer-renderer.ts';
import { getSortedLayersArray } from './layer-utils.ts';
import type { LayersRecord } from './layer-types.ts';

/**
 * What a History command's paint leaves once the Store has answered (PEWORK-1672, P6.5a):
 *  - `nothing-painted`: the canvas was not written, or the renderer itself put back what it wrote.
 *  - `accepted`: the Store published, the painted pixels stand, and the one private copy of what the canvas showed before has been
 *    given back (`copyGivenBack` false: it would not empty, and is owed to the page through its receipt; accepted stays accepted).
 *  - `restored`: the Store did not publish, and the old pixels, geometry, ratio and paint mark were put back from that one copy.
 *  - `kept`: the Store did not publish and putting back could not be confirmed. The copy and the paint's identity are still held,
 *    nothing new was allocated, and `retry()` may try again; the canvas may show a paint the state does not hold.
 *  - `left`: the canvas no longer belonged to the command (it ended, the canvas moved on, another paint replaced this one), so the
 *    pixels were not written over; the copy was given back. `restore` says which of the renderer's answers it was.
 */
export type HistoryPaintEnd =
  | Readonly<{ state: 'nothing-painted' }>
  | Readonly<{ state: 'accepted'; copyGivenBack: boolean }>
  | Readonly<{ state: 'restored' }>
  | Readonly<{ state: 'kept' }>
  | Readonly<{ state: 'left'; restore: Exclude<PaintRestore, 'restored' | 'kept'> }>;

/** What the host needs of the page, each asked where it is needed and never cached. */
export type HistoryPaintPorts = Readonly<{
  /** The visible canvas, or null when there is none (nothing to show the result on). */
  canvas: () => HTMLCanvasElement | null;
  /** The display's device pixel ratio, read where the paint is made. */
  devicePixelRatio: () => number;
  /** Whether the command still holds the page and the canvas still belongs to it: asked before the first write and before putting back. */
  holdsTarget: () => boolean;
  /** Native backing the paint and its way back need, asked once before anything is allocated; a refusal touches nothing. */
  admit?: (needed: PaintAdmission) => boolean;
}>;

export type HistoryPaint = Readonly<{
  /**
   * The paint callback of the command's publication: synchronous, strict (every visible layer drawn, or nothing written), and it
   * keeps the one copy of what the canvas showed. It refuses, and writes nothing, while an earlier paint of this host is still held.
   */
  paint: (layers: LayersRecord, frame: DocumentFrame) => boolean;
  /**
   * Called with the Store's answer, after the publication returned and BEFORE the command releases the page: accepts the paint when
   * it was published and puts the canvas back when it was not, from the copy the paint kept (one bounded immediate retry when the
   * first putting back could not be confirmed). It never draws again and never allocates.
   */
  settle: (published: boolean) => HistoryPaintEnd;
  /** Whether a copy is still held, that is, the last putting back was `kept`. */
  held: () => boolean;
  /** An explicit later retry of a putting back that was `kept`: one attempt, no polling. */
  retry: () => HistoryPaintEnd;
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
  // The Store's first answer is the answer: a paint that was refused is never accepted by a later `settle(true)`, whatever asks.
  let refused = false;

  const putBack = (receipt: PreparedPaint | FailedPaint, immediateRetry: boolean): HistoryPaintEnd => {
    let answer = receipt.restore();
    // One bounded immediate retry, only when the first could not be confirmed: anything else is final and the copy is gone.
    if (answer === 'kept' && immediateRetry) answer = receipt.restore();
    if (answer !== 'kept') held = null;
    return ended(answer);
  };

  return {
    paint(layers, frame) {
      // A second paint would lose the way back of the first.
      if (held) return false;
      // The renderer has nothing to paint on where there is no document, and the ordinary draw says it drew.
      if (typeof document === 'undefined') return true;
      const canvas = ports.canvas();
      if (!canvas) return true;
      const result = prepareLayersPaint(
        canvas,
        getSortedLayersArray(layers),
        frame,
        undefined,
        ports.devicePixelRatio(),
        true,
        { admit: ports.admit, stillCurrent: ports.holdsTarget, requireComplete: true }
      );
      if (!result) return false;
      held = result;
      return result.kind === 'prepared';
    },
    settle(published) {
      const receipt = held;
      if (!receipt) return { state: 'nothing-painted' };
      if (!published) refused = true;
      // A failed paint has no acceptance to give: whatever the Store said, the canvas is put back.
      if (!refused && receipt.kind === 'prepared') {
        held = null;
        return { state: 'accepted', copyGivenBack: receipt.accept() };
      }
      return putBack(receipt, true);
    },
    held: () => held !== null,
    retry() {
      const receipt = held;
      if (!receipt) return { state: 'nothing-painted' };
      return putBack(receipt, false);
    },
  };
}
