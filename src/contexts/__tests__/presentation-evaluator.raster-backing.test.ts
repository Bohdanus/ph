// PROPOSED (reviewer batch R, must pass at HEAD 5c32082cd). Place as
// src/contexts/__tests__/presentation-evaluator.raster-backing.test.ts.
// Kills mutants G1-39 (scaleX not floored at 1), G1-40 (transformed width ignores the denser Y axis),
// G1-42 (render budget assertion removed), G1-43 (setTransform axes swapped), G1-44 (preserveBacking flag ignored),
// G1-45 (default preserveBacking true).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  evaluatePresentation,
  renderRasterBacking,
  stageProcessorInput,
  stageProcessorInputForTool,
} from '../presentation-evaluator.ts';
import type { Layer } from '../layer-types.ts';

type Call = { name: string; args: unknown[] };
let calls: Call[];

class Surface {
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    const record =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push({ name, args });
      };
    return {
      save: record('save'),
      restore: record('restore'),
      translate: record('translate'),
      transform: record('transform'),
      setTransform: record('setTransform'),
      drawImage: record('drawImage'),
      putImageData: record('putImageData'),
      imageSmoothingEnabled: false,
      fillStyle: '',
      filter: '',
      getImageData: (_x: number, _y: number, width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
    };
  }
}
const bitmap = (width: number, height: number) => ({ width, height }) as unknown as ImageBitmap;
const size = { width: 3, height: 2 };
const position = { x: 0, y: 0, ...size };
function layer(bitmapSource: ImageBitmap): Layer {
  return {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: bitmapSource,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: position,
    presentationBounds: null,
    operations: [],
  };
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal('OffscreenCanvas', Surface);
});
afterEach(() => vi.unstubAllGlobals());

describe('raster backing staging flag', () => {
  it('builds no backing unless the caller asks to preserve it', () => {
    const source = bitmap(6, 4);
    expect(stageProcessorInputForTool(layer(source), source, {}).backing).toBeUndefined();
    expect(stageProcessorInputForTool(layer(source), source, {}, false).backing).toBeUndefined();
    expect(stageProcessorInput(layer(source), source).backing).toBeUndefined();
    expect(stageProcessorInput(layer(source), source, { preserveBacking: false }).backing).toBeUndefined();
    expect(stageProcessorInputForTool(layer(source), source, {}, true).backing).toBeDefined();
    expect(stageProcessorInput(layer(source), source, { preserveBacking: true }).backing).toBeDefined();
  });
});

describe('raster backing density', () => {
  it('keeps density 1 on an undersampled X axis while following a denser Y axis', () => {
    const evaluation = evaluatePresentation({
      position,
      sourceSize: size,
      operations: [],
    });
    const result = renderRasterBacking(bitmap(2, 6), size, evaluation);
    expect([result?.width, result?.height]).toEqual([3, 6]);
  });

  it('uses the denser axis for both sides of a rotated backing even when Y is the dense one', () => {
    const evaluation = evaluatePresentation({
      position,
      sourceSize: size,
      operations: [
        {
          kind: 'affine-transform',
          transform: { a: 0, b: 1, c: -1, d: 0, e: 2, f: 0 },
        },
      ],
    });
    // 3x2 logical rotated a quarter turn presents 2x3; the source is 1x dense in X and 3x in Y.
    const result = renderRasterBacking(bitmap(3, 6), size, evaluation);
    expect([result?.width, result?.height]).toEqual([6, 9]);
  });

  it('scales the filtered presentation by the per-axis backing density', () => {
    const evaluation = evaluatePresentation({
      position,
      sourceSize: size,
      operations: [{ kind: 'filter', toolName: 'blur', args: { radius: 1 } }],
    });
    const target = {
      width: Math.ceil(evaluation.localBounds.width),
      height: Math.ceil(evaluation.localBounds.height),
    };
    const result = renderRasterBacking(bitmap(6, 3), size, evaluation);
    const transform = calls.find((call) => call.name === 'setTransform');
    expect(transform).toBeDefined();
    const [a, b, c, d, e, f] = transform!.args as number[];
    expect([b, c, e, f]).toEqual([0, 0, 0, 0]);
    expect(a).toBeCloseTo(result!.width / target.width, 10);
    expect(d).toBeCloseTo(result!.height / target.height, 10);
    // X is denser (2x) than Y (1.5x), so the two ratios differ.
    expect(a).toBeGreaterThan(d!);
  });
});

describe('raster backing budget at render time', () => {
  it('refuses a physical backing above the caller limit and admits one exactly at it', () => {
    const evaluation = evaluatePresentation({
      position,
      sourceSize: size,
      operations: [],
    });
    expect(() => renderRasterBacking(bitmap(6, 4), size, evaluation, 23)).toThrow(
      'Raster backing exceeds the pixel budget'
    );
    const exact = renderRasterBacking(bitmap(6, 4), size, evaluation, 24);
    expect([exact?.width, exact?.height]).toEqual([6, 4]);
  });
});
