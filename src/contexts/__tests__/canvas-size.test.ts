import { describe, expect, it } from 'vitest';

import { CANVAS_ANCHORS, type CanvasAnchor, canvasSizeFrame, canvasSizeRefusal } from '../canvas-size.ts';

const FRAME = { x: 0, y: 0, width: 100, height: 60 };

describe('canvasSizeFrame', () => {
  it.each<[CanvasAnchor, number, number]>([
    ['top-left', 0, 0],
    ['top', -10, 0],
    ['top-right', -20, 0],
    ['left', 0, -5],
    ['center', -10, -5],
    ['right', -20, -5],
    ['bottom-left', 0, -10],
    ['bottom', -10, -10],
    ['bottom-right', -20, -10],
  ])('grows away from the %s anchor and shrinks towards it', (anchor, x, y) => {
    expect(canvasSizeFrame(FRAME, { width: 120, height: 70 }, anchor)).toEqual({ x, y, width: 120, height: 70 });
    expect(canvasSizeFrame(FRAME, { width: 80, height: 50 }, anchor)).toEqual({
      x: 0 - x,
      y: 0 - y,
      width: 80,
      height: 50,
    });
  });

  it('offers nine anchors, in reading order', () => {
    expect(CANVAS_ANCHORS).toHaveLength(9);
    expect(CANVAS_ANCHORS[0]).toBe('top-left');
    expect(CANVAS_ANCHORS[4]).toBe('center');
    expect(CANVAS_ANCHORS[8]).toBe('bottom-right');
  });

  it('keeps an existing signed origin as the base', () => {
    expect(canvasSizeFrame({ x: -7, y: 9, width: 100, height: 60 }, { width: 104, height: 56 }, 'center')).toEqual({
      x: -9,
      y: 11,
      width: 104,
      height: 56,
    });
  });

  it.each([
    [1, 0, 1],
    [3, 1, 2],
    [-1, 0, -1],
    [-3, -1, -2],
  ])('splits an odd centred delta of %i as %i on the left and %i on the right', (delta, before, after) => {
    const next = canvasSizeFrame(FRAME, { width: 100 + delta, height: 60 + delta }, 'center');
    expect(FRAME.x - next.x + 0).toBe(before);
    expect(next.x + next.width - 100).toBe(after);
    expect(FRAME.y - next.y + 0).toBe(before);
    expect(next.y + next.height - 60).toBe(after);
  });

  it('returns to the original frame when a size change is reversed at the same anchor', () => {
    for (const anchor of CANVAS_ANCHORS) {
      for (const delta of [-7, -2, -1, 1, 2, 7]) {
        const there = canvasSizeFrame(FRAME, { width: 100 + delta, height: 60 + delta }, anchor);
        expect(canvasSizeFrame(there, { width: 100, height: 60 }, anchor), `${anchor} ${delta}`).toEqual(FRAME);
      }
    }
  });
});

describe('canvasSizeRefusal', () => {
  const current = { width: 100, height: 60 };

  it.each([
    [0, 10],
    [10, -1],
    [10.5, 10],
    [Number.NaN, 10],
    [10, Number.POSITIVE_INFINITY],
  ])('refuses %f x %f', (width, height) => {
    expect(canvasSizeRefusal({ width, height }, current)).toMatch(/whole number/);
  });

  it('refuses growth past what a PSD save and autosave accept, at the exact limits', () => {
    expect(canvasSizeRefusal({ width: 30000, height: 1 }, current)).toBeNull();
    expect(canvasSizeRefusal({ width: 30001, height: 1 }, current)).toMatch(/30,000/);
    expect(canvasSizeRefusal({ width: 1, height: 30001 }, current)).toMatch(/30,000/);
    expect(canvasSizeRefusal({ width: 8192, height: 8192 }, current)).toBeNull();
    expect(canvasSizeRefusal({ width: 8193, height: 8192 }, current)).toMatch(/67,108,864/);
  });

  it('lets a document that was opened above the limit shrink, but not grow on either side', () => {
    const large = { width: 10000, height: 10000 };
    expect(canvasSizeRefusal({ width: 9500, height: 10000 }, large)).toBeNull();
    expect(canvasSizeRefusal({ width: 9500, height: 10001 }, large)).not.toBeNull();
  });
});
