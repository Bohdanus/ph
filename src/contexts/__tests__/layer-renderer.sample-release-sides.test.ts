import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  disarmCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import type { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { composeDocumentSample } from '../layer-renderer.ts';
import { pageView } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';

/**
 * A composite that cannot be built is given back, each side once, before the caller hears of it, and a surface that
 * cannot be resized neither replaces the error that stopped the composite nor turns a missing context into a throw.
 */

const FRAME = { x: 0, y: 0, width: 4, height: 3 };
let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installFaultCanvas();
});
afterEach(() => {
  disarmCanvasFaults();
  // A reset this test refused is owed to the page, which refuses the next sample: heal the canvas and settle it here.
  expect(pageView().retryUnsettledMemory()).toBe(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const layer: Layer = {
  id: 'a',
  name: 'a',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { width: 4, height: 3, pixels: new Uint8ClampedArray(48) } as unknown as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 4, height: 3 },
  presentationBounds: null,
  operations: [],
};

const compose = (faults: readonly CanvasFault[]) => {
  armCanvasFaults(faults);
  try {
    return { sample: composeDocumentSample([layer], FRAME) } as const;
  } catch (error) {
    return { error } as const;
  } finally {
    disarmCanvasFaults();
  }
};

const RESIZE = [
  ['the width', 'badWidthAll'],
  ['the height', 'badHeightAll'],
  ['both sides', 'badAll'],
] as const;

describe('composeDocumentSample', () => {
  it('hands its canvas to the caller, whole, when it finishes', () => {
    const outcome = compose([]);

    expect('sample' in outcome).toBe(true);
    expect(made).toHaveLength(1);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 0, height: 0 });
    expect((outcome as { sample: { bitmap: unknown } }).sample?.bitmap).toBe(made[0]);
  });

  it('gives its canvas back once per side when there is no 2D context', () => {
    const outcome = compose([{ kind: 'nullContext', ordinal: 0 }]);

    expect(outcome).toEqual({ sample: null });
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it.each(RESIZE)('answers null for a missing context even when it cannot resize %s', (_label, resize) => {
    const outcome = compose([{ kind: 'nullContext', ordinal: 0 }, { kind: resize }]);

    expect(outcome).toEqual({ sample: null });
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it('gives its canvas back once per side when a layer cannot be drawn', () => {
    const outcome = compose([{ kind: 'draw', ordinal: 0 }]);

    expect(outcome).toEqual({ error: expect.objectContaining({ message: 'draw refused' }) });
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it.each(RESIZE)('still throws the draw error when it cannot resize %s', (_label, resize) => {
    const outcome = compose([{ kind: 'draw', ordinal: 0 }, { kind: resize }]);

    expect(outcome).toEqual({ error: expect.objectContaining({ message: 'draw refused' }) });
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });
});
