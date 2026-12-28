/**
 * PEWORK-1453: whose pixels a display canvas holds. The canvas element is reused from photo to photo, so the live
 * document id alone does not say what is drawn on it: a repaint can be deferred or fail, and the previous photo's pixels
 * stay. `drawLayersToCanvas` forgets the canvas before it writes to it; only a caller that knows the document it drew,
 * with no preview merged in, marks it again. An unmarked canvas must not be read as any photo's.
 */
export type PaintedDocument = Readonly<{
  documentId: string;
  /** Unique for every marked paint, so a reader can tell a repaint from the one it has already seen. */
  paint: number;
}>;

const painted = new WeakMap<HTMLCanvasElement, PaintedDocument>();
let paints = 0;

export function markPaintedDocument(canvas: HTMLCanvasElement, documentId: string): void {
  painted.set(canvas, { documentId, paint: ++paints });
}

export function forgetPaintedDocument(canvas: HTMLCanvasElement): void {
  painted.delete(canvas);
}

export function paintedDocument(canvas: HTMLCanvasElement): PaintedDocument | null {
  return painted.get(canvas) ?? null;
}

/** A successful pixel rollback reinstates the same paint without creating a new thumbnail version. */
export function restorePaintedDocument(canvas: HTMLCanvasElement, paint: PaintedDocument | null): void {
  if (paint) painted.set(canvas, paint);
  else painted.delete(canvas);
}
