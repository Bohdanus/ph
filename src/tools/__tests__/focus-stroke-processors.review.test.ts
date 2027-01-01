// PROPOSED (rev-944). Goes to: src/tools/__tests__/focus-stroke-processors.review.test.ts
// Passes at HEAD ae0018a1e. Kills the surviving mutants:
//   T01  commitKindForArgs reclassifies a processor that is not a layer-operation one
//   S18  sharpen stroke: the read-back size guard (`data.length !== width * height * 4`)
//   K19  blur stroke: the read-back size guard
//   K20  blur stroke: no `typeof ctx.getImageData` guard
//   K21  blur stroke: no `typeof ctx.putImageData` guard
//   K25/K26  blur stroke: `Math.floor` of a fractional layer size replaced by `Math.ceil`
// The canvas stub truncates its size like a browser canvas does (`Math.floor`) and pads reads outside the
// canvas with transparent black, which the repository's recording stubs do not.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { blur, blurStrokeRadius } from '../blur.ts';
import { sharpen, sharpenStrokeParams } from '../sharpen.ts';
import { gaussianBlurRgba8, gaussianWeights } from '../../filters/gaussian.ts';
import { unsharpMask } from '../../filters/unsharp-mask.ts';
import {
  blendThroughCoverageInPlace,
  blendThroughCoveragePremultipliedInPlace,
  focusStrokeCoverage,
  paddedCoverageBounds,
} from '../../util/focus-stroke.ts';
import { commitKindForArgs, toolProcessors, type ToolProcessorDefinition } from '../toolProcessors.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';

type Bitmap = { width: number; height: number; pixels: Uint8ClampedArray };
type ReadBack = (x: number, y: number, width: number, height: number) => { data: Uint8ClampedArray | undefined };

class StubCanvas {
  static readBack: ReadBack | null = null;
  static omit: ReadonlySet<string> = new Set();

  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  ctx: Record<string, unknown>;

  constructor(canvasWidth: number, canvasHeight: number) {
    this.width = Math.max(1, Math.floor(canvasWidth));
    this.height = Math.max(1, Math.floor(canvasHeight));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    const ctx: Record<string, unknown> = {
      filter: 'none',
      drawImage: (source: Bitmap) => {
        this.pixels.set(source.pixels.subarray(0, this.pixels.length));
      },
      getImageData: (x: number, y: number, w: number, h: number) => {
        if (StubCanvas.readBack) return StubCanvas.readBack(x, y, w, h);
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          for (let column = 0; column < w; column++) {
            const fx = x + column;
            const fy = y + row;
            if (fx < 0 || fy < 0 || fx >= this.width || fy >= this.height) continue;
            data.set(
              this.pixels.subarray((fy * this.width + fx) * 4, (fy * this.width + fx) * 4 + 4),
              (row * w + column) * 4
            );
          }
        }
        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        for (let row = 0; row < image.height; row++) {
          for (let column = 0; column < image.width; column++) {
            const fx = x + column;
            const fy = y + row;
            if (fx < 0 || fy < 0 || fx >= this.width || fy >= this.height) continue;
            this.pixels.set(
              image.data.subarray((row * image.width + column) * 4, (row * image.width + column) * 4 + 4),
              (fy * this.width + fx) * 4
            );
          }
        }
      },
      createImageData: (w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      }),
    };
    for (const name of StubCanvas.omit) delete ctx[name];
    this.ctx = ctx;
  }

  getContext() {
    return this.ctx;
  }
}

beforeEach(() => {
  StubCanvas.readBack = null;
  StubCanvas.omit = new Set();
  vi.stubGlobal('OffscreenCanvas', StubCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A fixed, textured field: strong texture so a wrong neighbourhood changes bytes. */
const field = (width: number, height: number): Uint8ClampedArray => {
  const data = new Uint8ClampedArray(width * height * 4);
  let state = 4242;
  for (let pixel = 0; pixel < width * height; pixel++) {
    for (let channel = 0; channel < 3; channel++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      data[pixel * 4 + channel] = state >>> 24;
    }
    data[pixel * 4 + 3] = pixel % 7 === 0 ? 120 : 255;
  }
  return data;
};

const bitmapOf = (pixels: Uint8ClampedArray, width: number, height: number): Bitmap => ({ width, height, pixels });

const run = (
  tool: 'blur' | 'sharpen',
  pixels: Uint8ClampedArray,
  size: { width: number; height: number },
  extra: Record<string, unknown> = {}
): StubCanvas => {
  const args = {
    toolName: tool,
    radius: 3,
    amount: 100,
    points: [{ x: 14, y: 8 }],
    size: 12,
    hardness: 50,
    strength: 90,
    ...extra,
  } as unknown as Parameters<ReturnType<typeof blur>>[0] & Parameters<ReturnType<typeof sharpen>>[0];
  const bitmap = bitmapOf(pixels.slice(), Math.floor(size.width), Math.floor(size.height)) as unknown as ImageBitmap;
  const make = tool === 'blur' ? blur : sharpen;
  const [canvas] = make({ size, bitmap })(args);
  return canvas as unknown as StubCanvas;
};

describe('commitKindForArgs reclassifies only a layer-operation processor, and only for a blur stroke', () => {
  const stroke = { toolName: 'blur', radius: 2, points: [{ x: 1, y: 1 }], strength: 50 } as unknown as ToolArgs;
  const wholeLayer = { toolName: 'blur', radius: 2 } as unknown as ToolArgs;

  it('answers the registered commit for every processor given a whole-layer blur', () => {
    for (const [name, processor] of Object.entries(toolProcessors) as [string, ToolProcessorDefinition][]) {
      expect(commitKindForArgs(processor, wholeLayer), name).toBe(processor.commit);
    }
  });

  it('answers the registered commit for every processor that is not a layer-operation one, whatever the args', () => {
    for (const [name, processor] of Object.entries(toolProcessors) as [string, ToolProcessorDefinition][]) {
      const expected = processor.commit === 'layer-operation' ? 'raster' : processor.commit;
      expect(commitKindForArgs(processor, stroke), name).toBe(expected);
    }
    // The classes the mutant would corrupt must exist in the registry, or the loop above proves nothing.
    const commits = new Set((Object.values(toolProcessors) as ToolProcessorDefinition[]).map((p) => p.commit));
    for (const kind of ['geometry', 'document-operation', 'selection', 'affine-operation', 'source']) {
      expect(commits.has(kind as ToolProcessorDefinition['commit']), kind).toBe(true);
    }
  });
});

describe('a reduced or non-conforming canvas cannot make a stroke throw or change the layer', () => {
  const size = { width: 30, height: 20 };
  const source = field(size.width, size.height);

  it.each(['blur', 'sharpen'] as const)(
    '%s returns the drawn source when the read-back has the wrong length',
    (tool) => {
      StubCanvas.readBack = () => ({ data: new Uint8ClampedArray(4) });
      const canvas = run(tool, source, size);
      expect(Array.from(canvas.pixels)).toEqual(Array.from(source));
    }
  );

  it.each(['blur', 'sharpen'] as const)('%s returns the drawn source when the read-back has no data', (tool) => {
    StubCanvas.readBack = () => ({ data: undefined });
    const canvas = run(tool, source, size);
    expect(Array.from(canvas.pixels)).toEqual(Array.from(source));
  });

  it.each(['getImageData', 'putImageData'])('blur stroke without ctx.%s returns the drawn source', (missing) => {
    StubCanvas.omit = new Set([missing]);
    const canvas = run('blur', source, size);
    expect(Array.from(canvas.pixels)).toEqual(Array.from(source));
  });
});

describe('a blur stroke on a layer whose size is not whole', () => {
  it('treats the layer as the whole pixels its canvas truncates to, like a whole-size layer', () => {
    // The canvas is 30 x 20 whatever the declared 30.6 x 20.4. A stroke that reaches the right and bottom
    // edges must give the bytes the whole-size layer gives: a frame one pixel larger than the canvas would
    // blur against transparent black off the edge instead of the clamped edge.
    const pixels = field(30, 20);
    const extra = { points: [{ x: 26, y: 16 }], size: 14, hardness: 100, strength: 100 };
    const whole = run('blur', pixels, { width: 30, height: 20 }, extra);
    const fractional = run('blur', pixels, { width: 30.6, height: 20.4 }, extra);
    expect(Array.from(fractional.pixels)).toEqual(Array.from(whole.pixels));
    expect(Array.from(whole.pixels)).not.toEqual(Array.from(pixels));
  });
});

describe('Focus strokes blend the read box row by row (PEWORK-2130)', () => {
  const size = { width: 96, height: 80 };
  // Far enough from the top left that the read box does not start there, for either kernel's reach.
  const points = [
    { x: 30, y: 25 },
    { x: 55, y: 44 },
  ];
  const extra = { points, size: 10, hardness: 40, strength: 70 };

  /** The same stroke with the box gathered into its own buffers and blended in one call. */
  const wholeBox = (tool: 'blur' | 'sharpen', pixels: Uint8ClampedArray) => {
    const coverage = focusStrokeCoverage(size, points, { size: extra.size, hardness: extra.hardness }, undefined)!;
    const radius = tool === 'blur' ? blurStrokeRadius(extra.strength)! : sharpenStrokeParams(extra.strength)!.radius;
    const region = paddedCoverageBounds(coverage, size, (gaussianWeights(radius).length - 1) >> 1)!;
    const source = new Uint8ClampedArray(region.width * region.height * 4);
    const boxCoverage = new Float32Array(region.width * region.height);
    for (let row = 0; row < region.height; row++) {
      const index = (region.top + row) * size.width + region.left;
      source.set(pixels.subarray(index * 4, (index + region.width) * 4), row * region.width * 4);
      boxCoverage.set(coverage.subarray(index, index + region.width), row * region.width);
    }
    if (tool === 'blur') {
      const filtered = gaussianBlurRgba8(source, region.width, region.height, radius);
      blendThroughCoveragePremultipliedInPlace(source, filtered, boxCoverage, extra.strength);
    } else {
      const { amount } = sharpenStrokeParams(extra.strength)!;
      const filtered = unsharpMask({ width: region.width, height: region.height, data: source }, amount, radius, 0);
      blendThroughCoverageInPlace(source, filtered.data, boxCoverage, extra.strength);
    }
    const expected = pixels.slice();
    for (let row = 0; row < region.height; row++) {
      const index = (region.top + row) * size.width + region.left;
      expected.set(source.subarray(row * region.width * 4, (row + 1) * region.width * 4), index * 4);
    }
    return { expected, region, area: region.width * region.height };
  };

  it.each(['blur', 'sharpen'] as const)('%s gives the same bytes and makes no box-sized coverage', (tool) => {
    const pixels = field(size.width, size.height);
    const { expected, region, area } = wholeBox(tool, pixels);
    // Inside the frame on every offset the rows are addressed by.
    expect(Math.min(region.left, region.top)).toBeGreaterThan(0);
    expect(area).toBeLessThan(size.width * size.height);
    expect(Array.from(expected)).not.toEqual(Array.from(pixels));

    const native = globalThis.Float32Array;
    const lengths: number[] = [];
    vi.stubGlobal(
      'Float32Array',
      new Proxy(native, {
        construct(target, args, newTarget) {
          if (typeof args[0] === 'number') lengths.push(args[0]);
          return Reflect.construct(target, args, newTarget) as object;
        },
      })
    );
    const canvas = run(tool, pixels, size, extra);

    expect(Array.from(canvas.pixels)).toEqual(Array.from(expected));
    expect(lengths).toContain(size.width * size.height);
    expect(lengths).not.toContain(area);
  });
});
