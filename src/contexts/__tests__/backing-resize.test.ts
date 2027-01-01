import { describe, expect, it } from 'vitest';
import { resizeBackingPeakBytes, resizeHeightFirst } from '../backing-resize.ts';
import { writeBackingSize } from '../../util/canvas.ts';

describe('the axis of a backing resize that goes first (the rule resizeCanvas applies)', () => {
  it('goes height first exactly when the width grows and the height shrinks', () => {
    // Width first would pass through (next.width, current.height) = 300x400; height first through 100x150.
    expect(resizeHeightFirst({ width: 100, height: 400 }, { width: 300, height: 150 })).toBe(true);
    expect(resizeHeightFirst({ width: 300, height: 150 }, { width: 100, height: 400 })).toBe(false);
  });

  it('goes width first when both shrink, when both grow and when only one axis changes', () => {
    expect(resizeHeightFirst({ width: 4, height: 3 }, { width: 2, height: 2 })).toBe(false);
    expect(resizeHeightFirst({ width: 2, height: 2 }, { width: 4, height: 3 })).toBe(false);
    expect(resizeHeightFirst({ width: 100, height: 100 }, { width: 100, height: 400 })).toBe(false);
    expect(resizeHeightFirst({ width: 100, height: 100 }, { width: 400, height: 100 })).toBe(false);
    expect(resizeHeightFirst({ width: 100, height: 100 }, { width: 100, height: 100 })).toBe(false);
  });
});

describe('the largest backing a resize passes through', () => {
  it('is the new backing when one axis changes or the new one is the largest', () => {
    expect(resizeBackingPeakBytes({ width: 10, height: 10 }, { width: 10, height: 40 })).toBe(10 * 40 * 4);
    expect(resizeBackingPeakBytes({ width: 10, height: 10 }, { width: 40, height: 40 })).toBe(40 * 40 * 4);
  });

  it('counts the mixed backing of the order that is chosen, never the 40x one', () => {
    // 100x400 -> 300x150: height first through 100x150; the new backing 300x150 is the largest.
    expect(resizeBackingPeakBytes({ width: 100, height: 400 }, { width: 300, height: 150 })).toBe(300 * 150 * 4);
    // 300x150 -> 100x400: width first through 100x150; the new backing 100x400 is the largest.
    expect(resizeBackingPeakBytes({ width: 300, height: 150 }, { width: 100, height: 400 })).toBe(100 * 400 * 4);
    // 4000x100 -> 100x4000: width first through 100x100.
    expect(resizeBackingPeakBytes({ width: 4000, height: 100 }, { width: 100, height: 4000 })).toBe(100 * 4000 * 4);
    // 100x4000 -> 4000x100: height first through 100x100, not through 4000x4000.
    expect(resizeBackingPeakBytes({ width: 100, height: 4000 }, { width: 4000, height: 100 })).toBe(4000 * 100 * 4);
  });

  it('counts the mixed backing when both grow or both shrink, which never exceeds the larger end', () => {
    // 2x2 -> 4x3 width first through 4x2 (32); the new backing is 48.
    expect(resizeBackingPeakBytes({ width: 2, height: 2 }, { width: 4, height: 3 })).toBe(48);
    // 4x3 -> 2x2 width first through 2x3 (24); the new backing is 16.
    expect(resizeBackingPeakBytes({ width: 4, height: 3 }, { width: 2, height: 2 })).toBe(24);
  });
});

/** A canvas-shaped object that records every write of a dimension, and can ignore one axis as a native port may. */
function recordingCanvas(width: number, height: number, ignore: 'width' | 'height' | null = null) {
  const writes: string[] = [];
  const canvas = { width, height } as { width: number; height: number };
  for (const axis of ['width', 'height'] as const) {
    let value = canvas[axis];
    Object.defineProperty(canvas, axis, {
      get: () => value,
      set: (next: number) => {
        writes.push(`${axis}:${next}`);
        if (ignore !== axis) value = next;
      },
    });
  }
  return { canvas: canvas as unknown as HTMLCanvasElement, writes };
}

describe('the one primitive that writes a backing size', () => {
  const sizes = [
    [4, 3],
    [2, 2],
    [100, 400],
    [300, 150],
    [400, 100],
    [100, 100],
    [100, 4000],
    [4000, 100],
  ] as const;

  it('writes the axis that resizeHeightFirst predicts first, for every pair of sizes', () => {
    for (const [fromWidth, fromHeight] of sizes) {
      for (const [toWidth, toHeight] of sizes) {
        const { canvas, writes } = recordingCanvas(fromWidth, fromHeight);
        writeBackingSize(canvas, toWidth, toHeight);
        expect([canvas.width, canvas.height]).toEqual([toWidth, toHeight]);
        const first = writes[0]?.split(':')[0];
        const changes = fromWidth !== toWidth || fromHeight !== toHeight;
        if (!changes) expect(writes, 'an unchanged size writes nothing').toEqual([]);
        else if (resizeHeightFirst({ width: fromWidth, height: fromHeight }, { width: toWidth, height: toHeight }))
          expect(first, `${fromWidth}x${fromHeight} to ${toWidth}x${toHeight}`).toBe('height');
        else if (fromWidth !== toWidth)
          expect(first, `${fromWidth}x${fromHeight} to ${toWidth}x${toHeight}`).toBe('width');
        else expect(first).toBe('height');
      }
    }
  });

  it('writes both axes once, in the chosen order, when asked to always, even at the same size', () => {
    const same = recordingCanvas(4, 3);
    writeBackingSize(same.canvas, 4, 3, true);
    expect(same.writes).toEqual(['width:4', 'height:3']);
    const grown = recordingCanvas(2, 2);
    writeBackingSize(grown.canvas, 4, 3, true);
    expect(grown.writes).toEqual(['width:4', 'height:3']);
    const reversed = recordingCanvas(100, 4000);
    writeBackingSize(reversed.canvas, 4000, 100, true);
    expect(reversed.writes, 'height first, and not written again').toEqual(['height:100', 'width:4000']);
  });

  it('stops before the width grows when the height did not shrink', () => {
    const { canvas, writes } = recordingCanvas(100, 4000, 'height');
    expect(() => writeBackingSize(canvas, 4000, 100)).toThrow(/height was not resized/);
    expect(writes).toEqual(['height:100']);
    expect(canvas.width).toBe(100);
  });
});
