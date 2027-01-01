/**
 * PEWORK-1453: whose pixels a display canvas holds. The canvas element is reused from photo to photo, so the live
 * document id alone does not say what is drawn on it: a repaint can be deferred or fail, and the previous photo's pixels
 * stay. `drawLayersToCanvas` forgets the canvas before it writes to it; only a caller that knows the document it drew,
 * with no preview merged in, marks it again. An unmarked canvas must not be keyed to any photo. Readers that only
 * need to avoid another photo's pixels may still read it, through `isPaintedForOtherDocument`.
 *
 * PEWORK-1672 (P6.5 S3c): the same record also says, explicitly, that a canvas cannot be read as the accepted presentation.
 * Unmarked means "nothing is known" and stays benign for the readers that accept it; UNAVAILABLE means a paint the state does not
 * hold may be on the canvas (a History command whose old pixels could not be put back) and it is an obligation: nothing but the
 * guarded rollback that reinstates the exact preceding record, or an accepted paint that the owner judges to cover the state the
 * canvas was meant to show, ends it. A generic mark or forget does not, and neither does a repaint that nobody accepted.
 */
export type PaintedDocument = Readonly<{
  documentId: string;
  /** Unique for every marked paint, so a reader can tell a repaint from the one it has already seen. */
  paint: number;
}>;

/**
 * The owner's own stamp of the accepted presentation the canvas was meant to show (the Store lifetime, the activation and the
 * accepted revision it captured). Opaque here: the Store and the Workspace keep the ownership of revisions, and this module
 * keeps no counter of them; it keeps the object and hands it back to the owner's judgement.
 */
export type PresentationStamp = object;

/** A canvas that cannot be read as the accepted presentation, and the stamp of the presentation it was meant to show. */
export type UnavailablePresentation = Readonly<{
  unavailable: true;
  expected: PresentationStamp;
  /** Unique for every marking, drawn from the same count as the paints. */
  paint: number;
}>;

/** What is known of a canvas: a marked paint, or an explicit unavailability. No record is the legacy "unmarked". */
export type Presentation = PaintedDocument | UnavailablePresentation;

const painted = new WeakMap<HTMLCanvasElement, Presentation>();
let paints = 0;

const unavailableOf = (record: Presentation | undefined): UnavailablePresentation | null =>
  record !== undefined && 'unavailable' in record ? record : null;

/** Marks the canvas as showing `documentId`. Refused (false) while the canvas is explicitly unavailable: a mark is not an acceptance. */
export function markPaintedDocument(canvas: HTMLCanvasElement, documentId: string): boolean {
  if (unavailableOf(painted.get(canvas))) return false;
  painted.set(canvas, { documentId, paint: ++paints });
  return true;
}

/** Forgets the mark of a canvas about to be written. An explicit unavailability is not forgotten. */
export function forgetPaintedDocument(canvas: HTMLCanvasElement): void {
  if (!unavailableOf(painted.get(canvas))) painted.delete(canvas);
}

/** The mark of a canvas, or null: unmarked, and also unavailable (ask `presentationUnavailable` before believing a null). */
export function paintedDocument(canvas: HTMLCanvasElement): PaintedDocument | null {
  const record = painted.get(canvas);
  return record === undefined || 'unavailable' in record ? null : record;
}

/** The whole record of a canvas, for whoever must put it back exactly as it was. Null is the legacy "unmarked". */
export function presentationOf(canvas: HTMLCanvasElement): Presentation | null {
  return painted.get(canvas) ?? null;
}

/**
 * The ONE question every reader of the canvas' pixels asks before believing them: the explicit unavailability of the canvas, or null
 * when there is none (which is not the same as "marked": an unmarked canvas keeps the behaviour it always had).
 */
export function presentationUnavailable(canvas: HTMLCanvasElement | null): UnavailablePresentation | null {
  return canvas ? unavailableOf(painted.get(canvas)) : null;
}

/**
 * Says that a paint the accepted state does not hold may be on this canvas, and which presentation it was meant to show. Asked by
 * the command that could not put the old pixels back, before it ends. It replaces whatever the record was, and touches no other
 * canvas.
 */
export function markPresentationUnavailable(
  canvas: HTMLCanvasElement,
  expected: PresentationStamp
): UnavailablePresentation {
  const record: UnavailablePresentation = Object.freeze({ unavailable: true as const, expected, paint: ++paints });
  painted.set(canvas, record);
  return record;
}

/**
 * An accepted paint of `documentId`: the one way, besides the rollback, that ends an unavailability. `covers` is the owner's judgement
 * of the stamp the canvas was meant to show (the same lifetime and activation, and an accepted state this paint covers); one that
 * says no, or throws, leaves the canvas unavailable. A judgement that itself changed the canvas's record (a newer unavailability, an
 * accepted paint, a rollback) does not accept this paint either: the record it left stays. Without an unavailability it is an ordinary
 * mark. True when the canvas is marked by this paint.
 */
export function acceptPaintedPresentation(
  canvas: HTMLCanvasElement,
  documentId: string,
  covers: (expected: PresentationStamp) => boolean
): boolean {
  const unavailable = unavailableOf(painted.get(canvas));
  if (unavailable) {
    let judged: boolean;
    try {
      judged = covers(unavailable.expected) === true;
    } catch {
      judged = false;
    }
    if (!judged) return false;
    // The judgement is the owner's code and may have acted on this very canvas (marked a newer unavailability, accepted another
    // paint, or put one back): what it left is newer than the record that was judged, and is never overwritten by an answer about
    // the old one. The successor stays exactly as it is, and this paint is not accepted.
    if (painted.get(canvas) !== unavailable) return false;
  }
  painted.set(canvas, { documentId, paint: ++paints });
  return true;
}

/**
 * True when the canvas is marked with a document other than `documentId`, or is explicitly unavailable (no document's pixels can be
 * believed on it). An unmarked canvas is not.
 */
export function isPaintedForOtherDocument(canvas: HTMLCanvasElement | null, documentId: string): boolean {
  const record = canvas ? painted.get(canvas) : undefined;
  return (
    record !== undefined && (unavailableOf(record) !== null || (record as PaintedDocument).documentId !== documentId)
  );
}

/**
 * A successful pixel rollback reinstates the exact record that preceded the paint (a mark, an unavailability, or none) without
 * creating a new thumbnail version. It is the guarded way back's, and nobody else's.
 */
export function restorePaintedDocument(canvas: HTMLCanvasElement, paint: Presentation | null): void {
  if (paint) painted.set(canvas, paint);
  else painted.delete(canvas);
}
