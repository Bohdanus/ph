/**
 * The processor makes its document-size result canvas first and hands it over only by returning it. A stroke that throws
 * after that (no context, a failed draw, the selection mask, a read or write of pixels, the composite read) has to give
 * it back, because nobody else ever holds it (PEWORK-1601).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  type CanvasFault,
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

// The result canvas is the first one made (ordinal 0), the readback scratch canvas the second.
function failedStroke(faults: readonly CanvasFault[] = [{ kind: 'draw', ordinal: 1 }], extra: object = {}) {
  armCanvasFaults([]);
  const layer = new TrackedCanvas(8, 6);
  const composite = new TrackedCanvas(8, 6);
  const before = made.length;
  armCanvasFaults(faults);
  let thrown: unknown;
  let returned: unknown;
  try {
    returned = cloneStamp({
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
      ...extra,
    });
  } catch (error) {
    thrown = error;
  }
  armCanvasFaults([]);
  const [result, scratch] = made.slice(before);
  return { thrown, returned, result: result!, scratch: scratch!, layer, composite };
}

describe('Clone Stamp result canvas of a stroke that throws', () => {
  it('retires the readback scratch canvas and keeps the first error', () => {
    const { thrown, scratch } = failedStroke();
    expect((thrown as Error).message).toBe('draw refused');
    expect(releasedOncePerSide(scratch)).toBe(true);
  });

  it('retires the result canvas it made and never handed over', () => {
    const { result } = failedStroke();
    expect(releaseAttempts(result)).toEqual({ width: 1, height: 1 });
  });

  const refused = () => {
    throw new Error('selection refused');
  };

  it.each([
    ['its context', [{ kind: 'contextThrows', ordinal: 0 }], {}, /context/i],
    ['the source draw', [{ kind: 'draw', ordinal: 0 }], {}, /draw refused/],
    ['the selection mask', [], { selection: new Proxy({}, { get: refused }) }, /selection refused/],
    ['the read of its pixels', [{ kind: 'read', ordinal: 0 }], {}, /read refused/],
    ['the write-back', [{ kind: 'write', ordinal: 0 }], {}, /write refused/],
  ] as const)('retires it when %s fails, and the next stroke works', (_stage, faults, extra, message) => {
    const { thrown, result, layer, composite } = failedStroke(faults, extra);
    expect((thrown as Error).message).toMatch(message);
    expect(releaseAttempts(result)).toEqual({ width: 1, height: 1 });
    // What the stroke only borrowed is left as it was.
    expect([layer.width, composite.width]).toEqual([8, 8]);

    const next = failedStroke([]);
    expect(next.thrown).toBeUndefined();
    expect(next.returned).toEqual([next.result]);
    expect(releaseAttempts(next.result)).toEqual({ width: 0, height: 0 });
  });

  it('keeps the first error when giving the canvas back also fails', () => {
    const { thrown, result } = failedStroke([
      { kind: 'draw', ordinal: 0 },
      { kind: 'badBoth', ordinal: 0 },
    ]);
    expect((thrown as Error).message).toBe('draw refused');
    expect(releaseAttempts(result)).toEqual({ width: 1, height: 1 });
  });
});
