// Goes to: src/contexts/__tests__/canvas-size.reference.test.ts (a new file under src/, no registration needed).
//
// An independent reference for `Image > Canvas Size`: the old canvas is laid into the new one by margins, and
// the document frame is what puts it there. It is written from the rule (a near anchor keeps the margin 0, a
// far anchor takes the whole change, a centred anchor takes half of it rounded toward zero), not from the
// production formula, so a mistake in the production arithmetic cannot hide behind the same mistake here.
import { describe, expect, it } from 'vitest';

import { CANVAS_ANCHORS, type CanvasAnchor, canvasSizeFrame, canvasSizeRefusal } from '../canvas-size.ts';

type Where = 'near' | 'centre' | 'far';
const PLACE: Record<CanvasAnchor, [Where, Where]> = {
  'top-left': ['near', 'near'],
  top: ['centre', 'near'],
  'top-right': ['far', 'near'],
  left: ['near', 'centre'],
  center: ['centre', 'centre'],
  right: ['far', 'centre'],
  'bottom-left': ['near', 'far'],
  bottom: ['centre', 'far'],
  'bottom-right': ['far', 'far'],
};

/** Pixels the new canvas has before the old content (negative: pixels cut off before it). */
function marginBefore(change: number, where: Where): number {
  if (where === 'near') return 0;
  if (where === 'far') return change;
  const half = Math.floor(Math.abs(change) / 2);
  return (change < 0 ? -half : half) + 0;
}

const ORIGINS = [
  { x: 0, y: 0 },
  { x: -7, y: 9 },
];
// 7x5 to 10x8 and 4x2 are odd changes on both sides; the rest grow one axis while the other shrinks or stays.
const TARGETS: [number, number][] = [
  [10, 8],
  [4, 2],
  [10, 2],
  [4, 8],
  [10, 5],
  [7, 8],
  [4, 5],
  [7, 2],
  [8, 6],
  [6, 4],
  [13, 9],
  [1, 1],
];

describe('canvasSizeFrame against an independent reference', () => {
  it.each(CANVAS_ANCHORS.map((anchor) => [anchor]))(
    'puts a 7x5 canvas where the margins say, for every size and origin, at %s',
    (anchor) => {
      const [across, down] = PLACE[anchor];
      for (const origin of ORIGINS) {
        for (const [width, height] of TARGETS) {
          const frame = canvasSizeFrame({ ...origin, width: 7, height: 5 }, { width, height }, anchor);
          const label = `${anchor} from (${origin.x},${origin.y}) to ${width}x${height}`;
          expect({ width: frame.width, height: frame.height }, label).toEqual({ width, height });
          // Where the old canvas origin lies in the new canvas: what a layer at the old origin shows at.
          expect(origin.x - frame.x + 0, label).toBe(marginBefore(width - 7, across));
          expect(origin.y - frame.y + 0, label).toBe(marginBefore(height - 5, down));
        }
      }
    }
  );

  it('splits an odd centred change with the extra pixel on the right and bottom, growing and shrinking', () => {
    const frame = { x: 0, y: 0, width: 7, height: 5 };
    const grown = canvasSizeFrame(frame, { width: 10, height: 8 }, 'center');
    expect([grown.x, grown.y]).toEqual([-1, -1]);
    expect([grown.x + grown.width - 7, grown.y + grown.height - 5]).toEqual([2, 2]);
    const shrunk = canvasSizeFrame(frame, { width: 4, height: 2 }, 'center');
    expect([shrunk.x, shrunk.y]).toEqual([1, 1]);
    expect([7 - (shrunk.x + shrunk.width), 5 - (shrunk.y + shrunk.height)]).toEqual([2, 2]);
  });
});

describe('canvasSizeRefusal at the exact limits', () => {
  const current = { width: 100, height: 60 };
  const verdict = (width: number, height: number, from = current) => canvasSizeRefusal({ width, height }, from);

  it.each([
    [29_999, 1, null],
    [30_000, 1, null],
    [30_001, 1, 'refused'],
    [1, 29_999, null],
    [1, 30_000, null],
    [1, 30_001, 'refused'],
    [30_000, 2_236, null],
    [30_000, 2_237, 'refused'],
    [8_192, 8_192, null],
    [8_192, 8_193, 'refused'],
    [8_191, 8_193, null],
    [16_384, 4_096, null],
    [16_384, 4_097, 'refused'],
  ])('%i x %i from 100 x 60: %s', (width, height, expected) => {
    expect(verdict(width, height) === null ? null : 'refused').toBe(expected);
  });

  it('lets a document that was opened past a limit shrink on one side while the other stays', () => {
    const wide = { width: 40_000, height: 10 };
    expect(verdict(40_000, 5, wide)).toBeNull();
    expect(verdict(39_999, 10, wide)).toBeNull();
    expect(verdict(40_000, 11, wide)).toMatch(/30,000/);
    const tall = { width: 10, height: 40_000 };
    expect(verdict(5, 40_000, tall)).toBeNull();
    expect(verdict(11, 40_000, tall)).toMatch(/30,000/);
  });
});
