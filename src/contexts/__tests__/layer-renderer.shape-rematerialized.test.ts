import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { drawLayerSource } from '../layer-renderer.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { Layer } from '../layer-types.ts';
import { PixelContext } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, zeroings, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * A retained shape that holds no cached raster, and is not drawn sharp (here because the cache is preferred), is drawn
 * from a canvas that the shape tool makes for the call. The renderer owns that canvas and gives it back after the draw.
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

const drawBare = (): { made: readonly TrackedCanvas[]; drawn: unknown[] } => {
  const made = installTrackedCanvas();
  const destination = new PixelContext(120, 70);
  const drawn: unknown[] = [];
  const original = destination.drawImage.bind(destination) as (source: unknown, ...args: number[]) => void;
  destination.drawImage = ((source: unknown, ...args: number[]) => {
    drawn.push(source);
    original(source, ...args);
  }) as typeof destination.drawImage;
  expect(
    drawLayerSource(destination as unknown as CanvasRenderingContext2D, bareShapeLayer(), position, undefined, true)
  ).toBe(true);
  return { made, drawn };
};

describe('the canvas a shape with no cached raster is drawn from', () => {
  it('is the only canvas the call makes, and it is drawn onto the destination', () => {
    const { made, drawn } = drawBare();
    expect(made).toHaveLength(1);
    expect(drawn).toEqual([made[0]]);
  });

  it('is given back once per side after it is drawn', () => {
    const { made } = drawBare();
    expect(made.map((canvas) => zeroings(canvas))).toEqual(['1w/1h']);
  });
});

describe('the canvas a text layer with no cached raster is drawn from', () => {
  it('is left as it was: the text tool keeps it and hands it out again', () => {
    const made = installTrackedCanvas();
    const shared = new OffscreenCanvas(100, 50);
    vi.spyOn(toolProcessors.text, 'imageProcessor').mockImplementation(() => () => [shared]);
    const layer = {
      ...bareShapeLayer(),
      source: { kind: 'tool', pos: position, args: { toolName: 'text', text: 'a' } },
    } as unknown as Layer;

    const destination = new PixelContext(120, 70) as unknown as CanvasRenderingContext2D;
    expect(drawLayerSource(destination, layer, position, undefined, true)).toBe(true);

    expect(made.map((canvas) => zeroings(canvas))).toEqual(['0w/0h']);
  });
});
