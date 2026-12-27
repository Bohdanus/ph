/**
 * OPEN DEFECT (not fixed): a Clone Stamp stroke that throws leaves its own result canvas unreleased.
 *
 * The processor makes the document-size result canvas first and returns it only on success. When something after that
 * throws (the composite readback, a selection mask, the write-back), the readback scratch canvas is given back, but the
 * result canvas is neither returned nor retired, and the caller never held it, so nobody can release it.
 *
 * The first test pins what already holds, so the tripwire below cannot pass for another reason. The tripwire is
 * `it.fails`: when the result canvas is retired on a failed stroke it starts failing, and should become a plain test.
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  releasedOncePerSide,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { cloneStamp } from '../cloneStamp.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installFaultCanvas();
});
afterEach(() => {
  armCanvasFaults([]);
  vi.unstubAllGlobals();
});

function failedStroke() {
  armCanvasFaults([]);
  const layer = new TrackedCanvas(8, 6);
  const composite = new TrackedCanvas(8, 6);
  const before = made.length;
  // The result canvas is the first one made, the readback scratch canvas the second: its draw fails.
  armCanvasFaults([{ kind: 'draw', ordinal: 1 }]);
  let thrown: unknown;
  try {
    cloneStamp({
      bitmap: layer as unknown as ImageBitmap,
      size: { width: 8, height: 6 },
      documentSample: { bitmap: composite as unknown as ImageBitmap, x: 0, y: 0 },
      documentReadback: {},
    } as ProcessorToolParams)({
      size: 4,
      hardness: 100,
      alpha: 1,
      source: { x: 1, y: 1 },
      aligned: false,
      samplingOffset: { x: 1, y: 0 },
      points: [{ x: 3, y: 3 }],
      toolName: 'clone-stamp',
      sample: 'all-layers',
      layerBounds: { x: 0, y: 0, width: 8, height: 6 },
    });
  } catch (error) {
    thrown = error;
  }
  armCanvasFaults([]);
  const [result, scratch] = made.slice(before);
  return { thrown, result: result!, scratch: scratch! };
}

describe('Clone Stamp result canvas of a stroke that throws', () => {
  it('retires the readback scratch canvas and keeps the first error', () => {
    const { thrown, scratch, result } = failedStroke();
    expect((thrown as Error).message).toBe('draw refused');
    expect(releasedOncePerSide(scratch)).toBe(true);
    expect(result.width).toBeGreaterThan(0);
  });

  it.fails('retires the result canvas it made and never handed over', () => {
    const { result } = failedStroke();
    expect(releaseAttempts(result)).toEqual({ width: 1, height: 1 });
  });
});
