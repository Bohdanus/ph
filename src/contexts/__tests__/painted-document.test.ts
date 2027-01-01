import { describe, expect, it, vi } from 'vitest';
import {
  acceptPaintedPresentation,
  forgetPaintedDocument,
  isPaintedForOtherDocument,
  markPaintedDocument,
  markPresentationUnavailable,
  paintedDocument,
  presentationOf,
  presentationUnavailable,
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

describe('a canvas that cannot be read as the accepted presentation (PEWORK-1672, P6.5 S3c)', () => {
  const stamp = () => Object.freeze({ lifetime: {}, revision: 3 });

  it('says so explicitly, apart from a canvas that is merely unmarked', () => {
    const marked = document.createElement('canvas');
    const unmarked = document.createElement('canvas');
    const expected = stamp();
    markPaintedDocument(marked, 'doc-a');

    const record = markPresentationUnavailable(marked, expected);

    expect(presentationUnavailable(marked)).toBe(record);
    expect(record.expected, "the owner's stamp is kept as it was given").toBe(expected);
    expect(paintedDocument(marked), "it is no document's paint now").toBeNull();
    expect(presentationOf(marked)).toBe(record);
    expect(presentationUnavailable(unmarked), 'an unmarked canvas keeps its legacy meaning').toBeNull();
    expect(presentationOf(unmarked)).toBeNull();
    expect(presentationUnavailable(null)).toBeNull();
  });

  it('is not ended by a generic mark, forget or repaint that nobody accepted', () => {
    const canvas = document.createElement('canvas');
    const record = markPresentationUnavailable(canvas, stamp());

    expect(markPaintedDocument(canvas, 'doc-a'), 'a mark is not an acceptance').toBe(false);
    forgetPaintedDocument(canvas);

    expect(presentationUnavailable(canvas)).toBe(record);
    expect(paintedDocument(canvas)).toBeNull();
  });

  it('is ended by an accepted paint only when the owner judges it covers the stamp, and the judge is given that stamp', () => {
    const canvas = document.createElement('canvas');
    const expected = stamp();
    markPresentationUnavailable(canvas, expected);
    const judged: unknown[] = [];

    expect(
      acceptPaintedPresentation(canvas, 'doc-a', (seen) => {
        judged.push(seen);
        return false;
      }),
      'the owner says no'
    ).toBe(false);
    expect(
      acceptPaintedPresentation(canvas, 'doc-a', () => {
        throw new Error('the judge threw');
      }),
      'a judge that throws says no'
    ).toBe(false);
    expect(
      acceptPaintedPresentation(canvas, 'doc-a', () => 1 as unknown as boolean),
      'only true says yes'
    ).toBe(false);
    expect(presentationUnavailable(canvas)).not.toBeNull();
    expect(judged).toEqual([expected]);
    expect(judged[0]).toBe(expected);

    expect(acceptPaintedPresentation(canvas, 'doc-a', () => true)).toBe(true);

    expect(presentationUnavailable(canvas)).toBeNull();
    expect(paintedDocument(canvas)?.documentId).toBe('doc-a');
  });

  describe('when the judgement itself acts on the canvas, what it left is not overwritten by an answer about the old record', () => {
    it('keeps a newer unavailability that the judge marked, and accepts nothing', () => {
      const canvas = document.createElement('canvas');
      markPresentationUnavailable(canvas, stamp());
      const newer = stamp();
      let successor: ReturnType<typeof markPresentationUnavailable> | undefined;

      const accepted = acceptPaintedPresentation(canvas, 'doc-a', () => {
        successor = markPresentationUnavailable(canvas, newer);
        return true;
      });

      expect(accepted).toBe(false);
      expect(presentationUnavailable(canvas), 'the exact newer record, with its own obligation').toBe(successor);
      expect(successor?.expected).toBe(newer);
      expect(paintedDocument(canvas)).toBeNull();
    });

    it('keeps a paint that the judge itself accepted, and does not relabel it', () => {
      const canvas = document.createElement('canvas');
      markPresentationUnavailable(canvas, stamp());

      const accepted = acceptPaintedPresentation(canvas, 'doc-a', () => {
        expect(acceptPaintedPresentation(canvas, 'doc-b', () => true)).toBe(true);
        return true;
      });

      expect(accepted).toBe(false);
      expect(paintedDocument(canvas)?.documentId, 'the nested acceptance stands').toBe('doc-b');
      expect(presentationUnavailable(canvas)).toBeNull();
    });

    it('keeps a record that the judge put back, and does not reinstate the obsolete one', () => {
      const canvas = document.createElement('canvas');
      markPresentationUnavailable(canvas, stamp());

      const accepted = acceptPaintedPresentation(canvas, 'doc-a', () => {
        restorePaintedDocument(canvas, null);
        return true;
      });

      expect(accepted).toBe(false);
      expect(presentationOf(canvas), 'cleared by the rollback, and left cleared').toBeNull();
      expect(presentationUnavailable(canvas)).toBeNull();
    });

    it('still accepts when the judge only looks, and leaves an answer of no or a throw with the record it judged', () => {
      const canvas = document.createElement('canvas');
      const record = markPresentationUnavailable(canvas, stamp());

      expect(
        acceptPaintedPresentation(canvas, 'doc-a', () => {
          markPresentationUnavailable(canvas, stamp());
          return false;
        })
      ).toBe(false);
      expect(presentationUnavailable(canvas), 'a no after a change still leaves what the judge made').not.toBe(record);
      expect(
        acceptPaintedPresentation(canvas, 'doc-a', () => {
          throw new Error('the judge threw');
        })
      ).toBe(false);
      expect(presentationUnavailable(canvas)).not.toBeNull();
      expect(acceptPaintedPresentation(canvas, 'doc-a', () => true)).toBe(true);
      expect(paintedDocument(canvas)?.documentId).toBe('doc-a');
    });
  });

  it('is an ordinary mark on a canvas that is not unavailable, and asks nobody', () => {
    const canvas = document.createElement('canvas');
    const judge = vi.fn(() => false);

    expect(acceptPaintedPresentation(canvas, 'doc-a', judge)).toBe(true);

    expect(judge).not.toHaveBeenCalled();
    expect(paintedDocument(canvas)?.documentId).toBe('doc-a');
  });

  it('is put back exactly as it was by the rollback, whatever the record was before', () => {
    const canvas = document.createElement('canvas');
    markPaintedDocument(canvas, 'doc-a');
    const marked = presentationOf(canvas);
    markPresentationUnavailable(canvas, stamp());

    restorePaintedDocument(canvas, marked);
    expect(paintedDocument(canvas), 'the very mark that preceded').toBe(marked);

    markPresentationUnavailable(canvas, stamp());
    restorePaintedDocument(canvas, null);
    expect(presentationOf(canvas), 'no record before: none after').toBeNull();

    const earlier = markPresentationUnavailable(canvas, stamp());
    restorePaintedDocument(canvas, null);
    markPaintedDocument(canvas, 'doc-b');
    expect(presentationUnavailable(canvas)).toBeNull();
    restorePaintedDocument(canvas, earlier);
    expect(presentationUnavailable(canvas), 'an earlier unavailability is reinstated exactly').toBe(earlier);
  });

  it("is no document's pixels for a reader that only avoids another photo's, and unmarked stays benign", () => {
    const canvas = document.createElement('canvas');
    expect(isPaintedForOtherDocument(canvas, 'doc-a'), 'unmarked').toBe(false);
    markPaintedDocument(canvas, 'doc-a');
    expect(isPaintedForOtherDocument(canvas, 'doc-a')).toBe(false);
    expect(isPaintedForOtherDocument(canvas, 'doc-b')).toBe(true);

    markPresentationUnavailable(canvas, stamp());

    expect(isPaintedForOtherDocument(canvas, 'doc-a'), 'not even the document it was meant to show').toBe(true);
    expect(isPaintedForOtherDocument(canvas, 'doc-b')).toBe(true);
  });

  it('belongs to one canvas: another canvas is never marked, cleared or restored by it', () => {
    const one = document.createElement('canvas');
    const other = document.createElement('canvas');
    markPaintedDocument(other, 'doc-b');
    const otherMark = presentationOf(other);
    const record = markPresentationUnavailable(one, stamp());

    restorePaintedDocument(other, otherMark);
    acceptPaintedPresentation(other, 'doc-b', () => true);
    forgetPaintedDocument(other);

    expect(presentationUnavailable(one)).toBe(record);
    expect(presentationUnavailable(other)).toBeNull();
  });

  it('draws its paint number from the same count as the marks, so a reader can tell it from any paint it has seen', () => {
    const canvas = document.createElement('canvas');
    markPaintedDocument(canvas, 'doc-a');
    const seen = paintedDocument(canvas)!.paint;

    const record = markPresentationUnavailable(canvas, stamp());
    expect(record.paint).toBe(seen + 1);
    restorePaintedDocument(canvas, null);
    markPaintedDocument(canvas, 'doc-a');
    expect(paintedDocument(canvas)!.paint).toBe(seen + 2);
  });
});
