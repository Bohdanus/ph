// PEWORK-1489: a surface staging made is given back when a later step fails, and only then.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { stageProcessorInput } from '../presentation-evaluator.ts';
import type { Layer } from '../layer-types.ts';

type Step = 'context' | 'save' | 'draw' | 'restore' | 'transform' | 'read';

/** Surfaces in the order staging made them: the logical one first, the physical backing second. */
let surfaces: Fake[] = [];
/** The step that fails, on which surface. */
let fault: { at: Step; surface: number } | null = null;
let releaseThrows = false;

const fails = (at: Step, surface: number) => fault?.at === at && fault.surface === surface;

class Fake {
  private w: number;
  private h: number;
  readonly id: number;
  constructor(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.id = surfaces.push(this);
  }
  get width() {
    return this.w;
  }
  set width(value: number) {
    if (releaseThrows && value === 0) throw new Error('width cannot be reset');
    this.w = value;
  }
  get height() {
    return this.h;
  }
  set height(value: number) {
    this.h = value;
  }
  getContext() {
    if (fails('context', this.id)) return null;
    const step = (at: Step) => () => {
      if (fails(at, this.id)) throw new Error(`${at} failed`);
    };
    const methods: Record<string, unknown> = {
      save: step('save'),
      restore: step('restore'),
      drawImage: step('draw'),
      setTransform: step('transform'),
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        step('read')();
        return { width, height, data: new Uint8ClampedArray(width * height * 4) };
      },
    };
    return new Proxy(methods, { get: (target, key: string) => target[key] ?? (() => {}), set: () => true });
  }
}

beforeEach(() => {
  surfaces = [];
  fault = null;
  releaseThrows = false;
  vi.stubGlobal('OffscreenCanvas', Fake);
});
afterEach(() => vi.unstubAllGlobals());

const borrowed = (width: number, height: number) => ({ width, height }) as unknown as ImageBitmap;
const layer = (over: Partial<Layer> = {}) =>
  ({
    id: 'a',
    pos: { x: 0, y: 0, width: 20, height: 10 },
    tmpCanvas: null,
    bitmap: null,
    presentationBounds: null,
    operations: [],
    ...over,
  }) as unknown as Layer;
const scaled = (factor: number) =>
  layer({
    pos: { x: 0, y: 0, width: 100, height: 100 },
    operations: [
      { kind: 'affine-transform', enabled: true, transform: { a: factor, b: 0, c: 0, d: factor, e: 0, f: 0 } },
    ] as unknown as Layer['operations'],
  });

/** A high-density bitmap staged with its backing: a logical surface, a physical one and a baseline read. */
const stage = (limit?: number) =>
  stageProcessorInput(layer(), borrowed(40, 20), {
    preserveBacking: true,
    ...(limit === undefined ? {} : { maxPixelCount: limit }),
  });
const sizes = () => surfaces.map(({ width, height }) => [width, height]);

describe('staging surfaces', () => {
  it('are the caller’s after a successful staging, and none is reset', () => {
    const staged = stage();

    expect(staged.bitmap).toBe(surfaces[0]);
    expect(staged.backing?.canvas).toBe(surfaces[1]);
    expect(sizes()).toEqual([
      [20, 10],
      [40, 20],
    ]);
  });

  it.each<[Step, number, number]>([
    ['context', 1, 1],
    ['save', 1, 1],
    ['draw', 1, 1],
    ['restore', 1, 1],
    ['context', 2, 2],
    ['draw', 2, 2],
    ['read', 1, 2],
  ])('are all given back when %s fails on surface %i', (at, surface, made) => {
    fault = { at, surface };

    expect(() => stage()).toThrow(at === 'context' ? /context/i : `${at} failed`);

    expect(sizes()).toEqual(Array.from({ length: made }, () => [0, 0]));
  });

  it('give back the logical surface when the backing is over the pixel budget', () => {
    expect(() => stage(200)).toThrow(RangeError);

    expect(sizes()).toEqual([[0, 0]]);
  });

  it('report the failure that caused it when a surface cannot be reset, and still try the other side', () => {
    fault = { at: 'draw', surface: 2 };
    releaseThrows = true;

    expect(() => stage()).toThrow('draw failed');

    expect(surfaces.map(({ height }) => height)).toEqual([0, 0]);
  });

  it('give back a physical raster that is no larger than the logical one, which nobody keeps', () => {
    const staged = stageProcessorInput(scaled(0.1), borrowed(101, 100), { preserveBacking: true });

    expect(staged.backing).toBeUndefined();
    expect(staged.bitmap).toBe(surfaces[0]);
    expect(sizes()).toEqual([
      [10, 10],
      [0, 0],
    ]);
  });

  it('never include the layer’s own bitmap', () => {
    const own = borrowed(20, 10);

    expect(stageProcessorInput(layer(), own, { preserveBacking: true }).bitmap).toBe(own);

    expect(surfaces).toEqual([]);
    expect([own.width, own.height]).toEqual([20, 10]);
  });
});
