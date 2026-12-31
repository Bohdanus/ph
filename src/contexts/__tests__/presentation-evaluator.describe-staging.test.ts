// PEWORK-1528: `describeProcessorStaging` reports the frame `stageProcessorInput` would stage into, without making the
// raster, so a caller that only needs the frame (a selection expressed in it) allocates nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ProcessorStagingBudgetError,
  describeProcessorStaging,
  stageProcessorInput,
} from '../presentation-evaluator.ts';
import type { Layer } from '../layer-types.ts';

let surfaces = 0;
class CountingCanvas {
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    surfaces += 1;
  }
  getContext() {
    return new Proxy({}, { get: (_target, key) => (key === 'canvas' ? this : () => {}), set: () => true });
  }
}

beforeEach(() => {
  surfaces = 0;
  vi.stubGlobal('OffscreenCanvas', CountingCanvas);
});
afterEach(() => vi.unstubAllGlobals());

const bitmap = (width: number, height: number) => ({ width, height }) as unknown as ImageBitmap;
const layer = (over: Partial<Layer> = {}) =>
  ({
    id: 'a',
    pos: { x: 7, y: 3, width: 20, height: 10 },
    tmpCanvas: null,
    bitmap: null,
    presentationBounds: null,
    operations: [],
    ...over,
  }) as unknown as Layer;
const quarterTurn = {
  kind: 'affine-transform',
  enabled: true,
  transform: { a: 0, b: 1, c: -1, d: 0, e: 10, f: 0 },
} as const;

const CASES: ReadonlyArray<readonly [string, Layer, ImageBitmap, number]> = [
  ['the layer’s own bitmap', layer(), bitmap(20, 10), 0],
  ['a high-density bitmap', layer(), bitmap(40, 20), 1],
  ['a retained rotation', layer({ operations: [quarterTurn] as unknown as Layer['operations'] }), bitmap(20, 10), 1],
  [
    'a baked presentation',
    layer({ presentationBounds: { x: -2, y: 1, width: 12, height: 14 }, bitmap: bitmap(12, 14) }),
    bitmap(12, 14),
    0,
  ],
];

describe('describeProcessorStaging', () => {
  it.each(CASES)('for %s, gives the staged frame and size and allocates nothing', (_label, target, source, made) => {
    const described = describeProcessorStaging(target, source);
    expect(surfaces).toBe(0);

    const staged = stageProcessorInput(target, source);

    expect(surfaces).toBe(made);
    const makesSurface = staged.bitmap !== source;
    expect(described).toEqual({ bounds: staged.bounds, rasterSize: staged.rasterSize, makesSurface });
  });

  it.each(CASES)('for %s, refuses over the pixel cap as staging does, allocating nothing', (_label, target, source) => {
    const { width, height } = describeProcessorStaging(target, source).rasterSize;
    const options = { maxPixelCount: width * height - 1 };

    expect(() => describeProcessorStaging(target, source, options)).toThrow(ProcessorStagingBudgetError);
    expect(() => stageProcessorInput(target, source, options)).toThrow(ProcessorStagingBudgetError);
    expect(surfaces).toBe(0);
    expect(() => describeProcessorStaging(target, source, { maxPixelCount: width * height })).not.toThrow();
  });

  it('hands out bounds the caller may keep and change', () => {
    const target = layer();
    describeProcessorStaging(target, bitmap(20, 10)).bounds.x = 99;

    expect(target.pos.x).toBe(7);
  });
});
