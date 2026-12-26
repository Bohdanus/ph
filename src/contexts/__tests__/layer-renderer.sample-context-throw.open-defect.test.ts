import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  disarmCanvasFaults,
  installFaultCanvas,
  releasedOncePerSide,
} from '../../__tests__/fixtures/canvasFaults.ts';
import type { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { composeDocumentSample } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';

/**
 * Open defect, not fixed: a composite whose 2D context throws, rather than answering null, is never given back. The
 * context is asked for outside the guarded part of the function, so the canvas made one line earlier is held by nobody
 * when the exception leaves. A missing context and a failing draw are both given back; only the throwing context is not.
 *
 * `it.fails` turns green when the defect is fixed and this file must then be flipped to `it`.
 */

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installFaultCanvas();
});
afterEach(() => {
  disarmCanvasFaults();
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

describe('composeDocumentSample whose context throws', () => {
  it.fails('gives its canvas back once per side before the error leaves', () => {
    armCanvasFaults([{ kind: 'contextThrows', ordinal: 0 }]);

    expect(() => composeDocumentSample([layer], { x: 0, y: 0, width: 4, height: 3 })).toThrow('context refused');

    expect(made).toHaveLength(1);
    expect(releasedOncePerSide(made[0]!)).toBe(true);
  });
});
