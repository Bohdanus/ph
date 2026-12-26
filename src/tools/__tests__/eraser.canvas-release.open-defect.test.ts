/**
 * Open defect, pinned so that fixing it flips this file: the Eraser makes its result canvas first and gives it back to
 * nobody when a later step throws. The call that asked for it (a stroke, or the coverage measured for a backing)
 * receives the exception and no canvas, so the surface stays with the garbage collector for as long as it lives.
 *
 * The restoration of a backing now gives back what it can reach (the opaque input and the coverage that the Eraser
 * returned), and says so: a processor that throws before it returns is "owned elsewhere". This is that elsewhere.
 *
 * `it.fails` passes while the defect is there. When the Eraser releases its canvas on a throw, the assertion holds,
 * `it.fails` turns red, and the marker should be removed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { eraser } from '../eraser.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installTrackedCanvas();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const stroke = (flow: boolean) =>
  ({
    toolName: 'eraser',
    mode: 'brush',
    lineWidth: 4,
    alpha: 0.8,
    hardness: 50,
    spacing: 25,
    ...(flow ? { flow: 100 } : {}),
    color: '#000000',
    points: [
      { x: 2, y: 2 },
      { x: 6, y: 4 },
    ],
  }) as unknown as ToolArgs;

const refuseTheRead = (mark: number) => {
  const original = TrackedCanvas.prototype.getContext;
  vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementation(function (this: TrackedCanvas) {
    const context = original.call(this)!;
    // The canvas the Eraser makes is the first one after `mark`: its pixel read is refused.
    if (this.index === mark) {
      (context as unknown as { getImageData: () => never }).getImageData = () => {
        throw new Error('read refused');
      };
    }
    return context;
  });
};

const throwsAfterMakingItsCanvas = (flow: boolean) => {
  const size = { width: 8, height: 6 };
  const bitmap = new OffscreenCanvas(size.width, size.height) as unknown as OffscreenCanvas;
  const mark = made.length;
  refuseTheRead(mark);

  expect(() => eraser({ bitmap, size })(stroke(flow))).toThrowError('read refused');

  const fresh = made.slice(mark);
  expect(fresh).toHaveLength(1);
  expect(zeroings(fresh[0]!)).toBe('1w/1h');
};

describe('the Eraser, when a step after it made its canvas throws', () => {
  it.fails('gives back the canvas it made when the tip path cannot read its pixels', () => {
    throwsAfterMakingItsCanvas(false);
  });

  it.fails('gives back the canvas it made when the flow path cannot read its pixels', () => {
    throwsAfterMakingItsCanvas(true);
  });
});
