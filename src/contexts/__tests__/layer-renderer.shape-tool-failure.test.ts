import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource } from '../layer-renderer.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';

/**
 * Fixed in the shape tool (PEWORK-1567): a retained shape that holds no cached raster and is not drawn sharp (here because
 * the cache is preferred) is drawn from a canvas that the shape tool makes for the call. When the tool's own set-up fails
 * after the canvas exists (the canvas has no 2D context, or the figure cannot be drawn), the call throws and the tool gives
 * the canvas back, each side set to zero once, so its backing store does not wait for collection. The renderer gives back
 * every canvas the tool hands out; the tool gives back the one that it made and could not hand out. These cases were
 * `it.fails` tripwires until the fix landed.
 */

const position = { x: 4, y: 6, width: 100, height: 50 };

const bareShapeLayer = (): Layer =>
  ({
    id: 'shape',
    name: 'Shape',
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    operations: [],
    source: {
      kind: 'tool',
      pos: position,
      args: {
        toolName: 'shape',
        figure: 'rectangle',
        alpha: 1,
        color: '#102030',
        backgroundColor: null,
        lineWidth: 2,
        start: { x: 0, y: 0 },
        end: { x: 100, y: 50 },
      },
    },
  }) as unknown as Layer;

beforeEach(() => {
  (PixelContext.prototype as unknown as { strokeRect?: unknown }).strokeRect = function (this: PixelContext) {
    this.recordedMarks.push('strokeRect');
  };
});
afterEach(() => {
  delete (PixelContext.prototype as unknown as { strokeRect?: unknown }).strokeRect;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const drawWith = (faults: CanvasFault[]) => {
  const made = installFaultCanvas();
  armCanvasFaults(faults);
  const destination = new PixelContext(120, 70) as unknown as CanvasRenderingContext2D;
  expect(() => drawLayerSource(destination, bareShapeLayer(), position, undefined, true)).toThrow();
  return made;
};

describe('the canvas the shape tool made and could not hand out', () => {
  it('is given back once per side when it has no 2D context', () => {
    const made = drawWith([{ kind: 'nullContext', ordinal: 0 }]);
    expect(made).toHaveLength(1);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it('is given back once per side when its context refuses to be asked', () => {
    const made = drawWith([{ kind: 'contextThrows', ordinal: 0 }]);
    expect(made).toHaveLength(1);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 1, height: 1 });
  });

  it('is not made at all when the platform refuses the canvas, so there is nothing to give back', () => {
    const made = drawWith([{ kind: 'construct', ordinal: 0 }]);
    expect(made).toHaveLength(0);
  });
});
