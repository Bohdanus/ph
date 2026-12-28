import { describe, expect, it } from 'vitest';
import {
  forgetPaintedDocument,
  markPaintedDocument,
  paintedDocument,
  restorePaintedDocument,
} from '../painted-document.ts';

describe('restorePaintedDocument', () => {
  it('puts back the very mark that was held, without minting a new paint', () => {
    const canvas = document.createElement('canvas');
    markPaintedDocument(canvas, 'doc-a');
    const held = paintedDocument(canvas);
    forgetPaintedDocument(canvas);
    expect(paintedDocument(canvas)).toBeNull();

    restorePaintedDocument(canvas, held);

    expect(paintedDocument(canvas)).toBe(held);
    // A repaint is told apart from the paint already seen by its number, so a restore must not take the next one.
    markPaintedDocument(canvas, 'doc-b');
    expect(paintedDocument(canvas)?.paint).toBe(held!.paint + 1);
  });

  it('leaves a canvas that had no mark with none, also if one was made since', () => {
    const canvas = document.createElement('canvas');
    markPaintedDocument(canvas, 'doc-b');

    restorePaintedDocument(canvas, null);

    expect(paintedDocument(canvas)).toBeNull();
  });

  it('replaces a mark made since with the one that was held', () => {
    const canvas = document.createElement('canvas');
    markPaintedDocument(canvas, 'doc-a');
    const held = paintedDocument(canvas);
    markPaintedDocument(canvas, 'doc-b');

    restorePaintedDocument(canvas, held);

    expect(paintedDocument(canvas)).toBe(held);
  });
});
