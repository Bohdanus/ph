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

import { blur } from '../blur.ts';
import { sharpen } from '../sharpen.ts';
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
