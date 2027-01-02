// Goes in: src/components/Main/__tests__/RedEyeToolArea.region-oracle.test.tsx (new file under src/, no registration needed).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { processorPresentationBounds, stageProcessorInputForTool } from '../../../contexts/presentation-evaluator.ts';
import { findToolProcessor } from '../../../tools/toolProcessors.ts';
import { RedEyeToolArea } from '../RedEyeToolArea.tsx';

/**
 * The mounted tool decides whether a click corrects anything from the search square alone. These press the real
 * component on layers staged by the real staging code, over a canvas that really copies pixels (nearest sample,
 * affine transforms) and honours the rectangle `getImageData` is asked for, and compare the outcome with a
 * whole-raster oracle that shares no code with the tool.
 */

const storeState = vi.hoisted(
  (): {
    layers: LayersRecord;
    activeLayerId: string | null;
    frame: { x: number; y: number; width: number; height: number } | null;
  } => ({ layers: {}, activeLayerId: null, frame: null })
);
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const clickState = vi.hoisted((): { point: { x: number; y: number } } => ({ point: { x: 0, y: 0 } }));
const updates = vi.hoisted((): unknown[] => []);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      getCurrentState() {
        return this;
      },
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 5000, height: 4000 },
      get documentFrame() {
        return storeState.frame;
      },
      get layers() {
        return storeState.layers;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({ updateLayerByTool: (update: unknown) => updates.push(update) }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({ useCurrentTool: () => ({ toolArgs: toolState.toolArgs }) }));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerUpValid: () => true,
    getLocalCoords: () => clickState.point,
  }),
}));

// ---- a canvas that copies pixels --------------------------------------------------------------------------------

type Matrix = [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1],
  m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4],
  m[1] * n[4] + m[3] * n[5] + m[5],
];

let canvases: Array<[number, number]> = [];
let reads: Array<[number, number, number, number]> = [];

class PixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  private context: PixelContext | null = null;

  constructor(width: number, height: number) {
    this.width = Math.max(0, Math.trunc(width));
    this.height = Math.max(0, Math.trunc(height));
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
    canvases.push([this.width, this.height]);
  }

  getContext() {
    return (this.context ??= new PixelContext(this));
  }
}

class PixelContext {
  filter = 'none';
  imageSmoothingEnabled = true;
  imageSmoothingQuality = 'low';
  private matrix: Matrix = [1, 0, 0, 1, 0, 0];
  private saved: Matrix[] = [];

  private readonly canvas: PixelCanvas;

  constructor(canvas: PixelCanvas) {
    this.canvas = canvas;
  }

  save() {
    this.saved.push([...this.matrix]);
  }

  restore() {
    const matrix = this.saved.pop();
    if (matrix) this.matrix = matrix;
  }

  translate(x: number, y: number) {
    this.matrix = multiply(this.matrix, [1, 0, 0, 1, x, y]);
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number) {
    this.matrix = multiply(this.matrix, [a, b, c, d, e, f]);
  }

  /** Nearest-neighbour copy of `source` drawn into the rectangle (dx, dy, dw, dh) under the current transform. */
  drawImage(
    source: { width: number; height: number; pixels?: Uint8ClampedArray },
    dx: number,
    dy: number,
    dw = source.width,
    dh = source.height
  ) {
    if (!source.pixels) return;
    const [a, b, c, d, e, f] = this.matrix;
    const det = a * d - b * c;
    if (!det) return;
    const { width, height, pixels } = this.canvas;
    for (let j = 0; j < height; j++) {
      for (let i = 0; i < width; i++) {
        const px = i + 0.5 - e;
        const py = j + 0.5 - f;
        const ux = (d * px - c * py) / det;
        const uy = (-b * px + a * py) / det;
        const sx = Math.floor(((ux - dx) / dw) * source.width);
        const sy = Math.floor(((uy - dy) / dh) * source.height);
        if (sx < 0 || sy < 0 || sx >= source.width || sy >= source.height) continue;
        const from = (sy * source.width + sx) * 4;
        if (!source.pixels[from + 3]) continue;
        pixels.set(source.pixels.subarray(from, from + 4), (j * width + i) * 4);
      }
    }
  }

  getImageData(x: number, y: number, width: number, height: number) {
    reads.push([x, y, width, height]);
    const data = new Uint8ClampedArray(width * height * 4);
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const sx = x + column;
        const sy = y + row;
        if (sx < 0 || sy < 0 || sx >= this.canvas.width || sy >= this.canvas.height) continue;
        const from = (sy * this.canvas.width + sx) * 4;
        data.set(this.canvas.pixels.subarray(from, from + 4), (row * width + column) * 4);
      }
    }
    return { width, height, data } as ImageData;
  }
}

// ---- seeded layers and an independent oracle --------------------------------------------------------------------

let state = 1;
const below = (limit: number) => (state = (state * 48271) % 2147483647) % limit;
const unit = () => below(1_000_000) / 1_000_000;

function fill(canvas: PixelCanvas, kind: number) {
  for (let i = 0; i < canvas.width * canvas.height; i++) {
    const x = i % canvas.width;
    const y = (i - x) / canvas.width;
    let pixel: number[];
    if (kind === 0) pixel = [200 + below(55), below(60), below(60), 255];
    else if (kind === 1) pixel = [38 + below(5), 14 + below(6), 14 + below(6), [0, 1, 255][below(3)]!];
    else if (kind === 2) pixel = [below(256), below(256), below(256), below(4) === 0 ? 0 : 255];
    else if (kind === 3) pixel = (x + y) % 2 ? [240, 20, 20, 255] : [20, 20, 20, 255];
    else
      pixel = below(3) ? [180 + below(70), below(90), below(90), below(11) === 0 ? 0 : 255] : [below(60), 40, 40, 255];
    canvas.pixels.set(pixel, i * 4);
  }
}

const canvasOf = (width: number, height: number, kind: number) => {
  const canvas = new PixelCanvas(width, height);
  fill(canvas, kind);
  return canvas;
};

const layerOf = (over: Partial<Layer>): Layer => ({
  id: 'L',
  name: 'L',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 1, height: 1 },
  presentationBounds: null,
  operations: [],
  ...over,
});

const scaleBy = (s: number) => ({
  id: 's',
  kind: 'affine-transform' as const,
  transform: { a: s, b: 0, c: 0, d: s, e: 0, f: 0 },
  enabled: true,
});
const rotateBy = (t: number) => ({
  id: 'r',
  kind: 'affine-transform' as const,
  transform: { a: Math.cos(t), b: Math.sin(t), c: -Math.sin(t), d: Math.cos(t), e: 0, f: 0 },
  enabled: true,
});

/** One layer of each way the staging code can hand the tool a raster, all with a nonzero origin. */
function layerVariant(variant: number): { name: string; layer: Layer } {
  const small = below(4) !== 0;
  const width = small ? 1 + below(30) : 90 + below(40);
  const height = small ? 1 + below(30) : 90 + below(40);
  const x = below(41) - 20 + 0.25 * below(2);
  const y = below(41) - 20;
  const kind = below(5);
  const bitmap = (w: number, h: number) => canvasOf(w, h, kind) as unknown as ImageBitmap;
  const pos = { x, y, width, height };
  switch (variant) {
    case 0:
      return { name: 'drawn at its own size', layer: layerOf({ bitmap: bitmap(width, height), pos }) };
    case 1:
      return {
        name: 'a fractional logical size',
        layer: layerOf({ bitmap: bitmap(width, height), pos: { ...pos, width: width - 0.4, height: height - 0.7 } }),
      };
    case 2:
      return { name: 'a denser source', layer: layerOf({ bitmap: bitmap(width * 2, height * 2), pos }) };
    case 3:
      return {
        name: 'scaled',
        layer: layerOf({ bitmap: bitmap(width, height), pos, operations: [scaleBy([2, 0.5, 1.5, 3][below(4)]!)] }),
      };
    case 4:
      return {
        name: 'rotated',
        layer: layerOf({
          bitmap: bitmap(width, height),
          pos,
          operations: [rotateBy([Math.PI / 2, Math.PI / 6, Math.PI][below(3)]!)],
        }),
      };
    default: {
      const factor = [2, 0.5, 3][below(3)]!;
      const cachedWidth = Math.ceil(width * factor);
      const cachedHeight = Math.ceil(height * factor);
      return {
        name: 'a cached presentation',
        layer: layerOf({
          bitmap: bitmap(width, height),
          tmpCanvas: canvasOf(cachedWidth, cachedHeight, kind) as unknown as OffscreenCanvas,
          pos,
          presentationBounds: { x: x + 3, y: y - 2, width: cachedWidth, height: cachedHeight },
          operations: [scaleBy(factor)],
        }),
      };
    }
  }
}

const percent = (value: number) => (Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0);
const isRed = (d: Uint8ClampedArray, o: number) =>
  d[o + 3]! > 0 && d[o]! >= 40 && d[o]! - Math.max(d[o + 1]!, d[o + 2]!) >= 24;
const radiusOf = (w: number, h: number, pupil: number) =>
  Math.max(2, Math.round(Math.min(w, h) * (0.005 + (percent(pupil) / 100) * 0.025)));

/** Whether any pixel of the whole raster would be corrected by a click (Darken Amount at most 100). */
function wholeRasterCorrects(
  w: number,
  h: number,
  data: Uint8ClampedArray,
  at: { x: number; y: number },
  pupil: number,
  darken: number
) {
  if (!Number.isFinite(at.x) || !Number.isFinite(at.y) || at.x < 0 || at.y < 0 || at.x >= w || at.y >= h) return false;
  const r = radiusOf(w, h, pupil);
  const cx = Math.round(at.x);
  const cy = Math.round(at.y);
  const sr = Math.min(3, r);
  let best = -1;
  let seed = -1;
  for (let y = cy - sr; y <= cy + sr; y++) {
    for (let x = cx - sr; x <= cx + sr; x++) {
      if (x < 0 || y < 0 || x >= w || y >= h || (x - cx) ** 2 + (y - cy) ** 2 > sr * sr) continue;
      const o = (y * w + x) * 4;
      if (!isRed(data, o)) continue;
      const lead = data[o]! - Math.max(data[o + 1]!, data[o + 2]!);
      if (lead > best) {
        best = lead;
        seed = y * w + x;
      }
    }
  }
  if (seed < 0) return false;
  const seen = new Uint8Array(w * h);
  const stack = [seed];
  seen[seed] = 1;
  const k = percent(darken) / 100;
  while (stack.length) {
    const p = stack.pop()!;
    const o = p * 4;
    const neutral = Math.max(data[o + 1]!, data[o + 2]!);
    if (
      data[o] !== Math.round(neutral * (1 - k)) ||
      data[o + 1] !== Math.round(data[o + 1]! * (1 - k)) ||
      data[o + 2] !== Math.round(data[o + 2]! * (1 - k))
    )
      return true;
    const px = p % w;
    const py = (p - px) / w;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = px + dx;
        const ny = py + dy;
        if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= w || ny >= h || (nx - cx) ** 2 + (ny - cy) ** 2 > r * r) continue;
        const q = ny * w + nx;
        if (seen[q] || !isRed(data, q * 4)) continue;
        seen[q] = 1;
        stack.push(q);
      }
    }
  }
  return false;
}

/** The only rectangle a click needs: the square holding the search circle, clipped to the raster. */
function squareOf(
  w: number,
  h: number,
  at: { x: number; y: number },
  pupil: number
): [number, number, number, number] | null {
  if (!(at.x >= 0 && at.y >= 0 && at.x < w && at.y < h)) return null;
  const r = radiusOf(w, h, pupil);
  const x0 = Math.max(0, Math.round(at.x) - r);
  const y0 = Math.max(0, Math.round(at.y) - r);
  return [0, 0, Math.min(w, Math.round(at.x) + r + 1) - x0, Math.min(h, Math.round(at.y) + r + 1) - y0];
}

function press(toolArgs: Record<string, unknown>, layer: Layer, client: { x: number; y: number }) {
  storeState.layers = { L: layer };
  storeState.activeLayerId = 'L';
  toolState.toolArgs = toolArgs;
  clickState.point = client;
  updates.length = 0;
  canvases = [];
  reads = [];
  const errors: unknown[][] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args));
  const { container } = render(<RedEyeToolArea className="area" />);
  fireEvent.pointerDown(container.firstElementChild as HTMLElement, { button: 0 });
  cleanup();
  spy.mockRestore();
  return { updates: [...updates], errors, canvases: [...canvases], reads: [...reads] };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  storeState.layers = {};
  storeState.activeLayerId = null;
  storeState.frame = null;
  toolState.toolArgs = {};
  updates.length = 0;
});

describe('RedEyeToolArea against a whole-raster oracle', () => {
  it('corrects exactly when the whole staged raster would, and reads only the search square, on every kind of staged layer', () => {
    vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
    state = 20261225;
    const processor = findToolProcessor('red-eye')!;
    const failures: string[] = [];
    let presses = 0;
    let corrected = 0;
    let silent = 0;
    const kinds = new Set<string>();
    for (let n = 0; n < 72; n++) {
      const { name, layer } = layerVariant(n % 6);
      const frame = below(3) === 0 ? { x: below(15) - 7, y: below(15) - 7, width: 5000, height: 4000 } : null;
      storeState.frame = frame;
      const bounds = processorPresentationBounds(layer);
      const staged = stageProcessorInputForTool(layer, (layer.tmpCanvas ?? layer.bitmap)!, processor);
      const { width: w, height: h } = staged.rasterSize;
      const stagedCanvas = staged.bitmap as unknown as PixelCanvas;
      if (stagedCanvas.width !== w || stagedCanvas.height !== h)
        failures.push(`${name}: staged bitmap is not at rasterSize`);
      // The origin the tool subtracts from the click is the origin of the raster it then reads.
      if (staged.bounds.x !== bounds.x || staged.bounds.y !== bounds.y)
        failures.push(
          `${name}: staged raster at ${staged.bounds.x},${staged.bounds.y}, tool origin ${bounds.x},${bounds.y}`
        );
      const pupil = [0, 1, 25, 50, 99, 100, -5, 250, 33.3][below(9)]!;
      const darken = [0, 50, 100, 33][below(4)]!;
      const toolArgs = { toolName: 'red-eye', pupilSize: pupil, darkenAmount: darken, point: null };
      for (let c = 0; c < 8; c++) {
        // A layer-local click: fractional, on the last pixel row/column, just outside, or anywhere inside.
        const local = {
          x: [unit() * w, unit() * w, 0, w - 0.5, w - 1, w - 0.01, w, -0.2, w + 2, below(w) + 0.5][below(10)]!,
          y: [unit() * h, unit() * h, 0, h - 0.5, h - 1, h - 0.01, h, -0.2, h + 2, below(h) + 0.5][below(10)]!,
        };
        const client = { x: local.x + bounds.x - (frame?.x ?? 0), y: local.y + bounds.y - (frame?.y ?? 0) };
        // What the tool computes from that client point (a float round trip can move a .5 tie).
        const point = { x: client.x + (frame?.x ?? 0) - bounds.x, y: client.y + (frame?.y ?? 0) - bounds.y };
        const outcome = press(toolArgs, layer, client);
        presses++;
        kinds.add(name);

        const expectCorrection = wholeRasterCorrects(w, h, stagedCanvas.pixels, point, pupil, darken);
        const at = `${name} #${n}.${c} ${w}x${h} pupil ${pupil} darken ${darken} at ${point.x},${point.y}`;
        if (outcome.updates.length !== (expectCorrection ? 1 : 0))
          failures.push(`${at}: ${outcome.updates.length} writes, oracle says ${expectCorrection}`);
        if (outcome.errors.length) failures.push(`${at}: logged ${String(outcome.errors[0]![0])}`);
        if (expectCorrection) {
          corrected++;
          const expected = { toolArgs: { ...toolArgs, point, algorithm: 2 } };
          if (JSON.stringify(outcome.updates[0]) !== JSON.stringify(expected))
            failures.push(`${at}: wrote ${JSON.stringify(outcome.updates[0])}`);
        } else silent++;

        // The preflight reads one rectangle, and only the search square: at (0, 0) of a canvas that size.
        const square = squareOf(w, h, point, pupil);
        const expectedReads = square ? [square] : [];
        if (JSON.stringify(outcome.reads) !== JSON.stringify(expectedReads))
          failures.push(`${at}: read ${JSON.stringify(outcome.reads)}, expected ${JSON.stringify(expectedReads)}`);
        if (square) {
          const last = outcome.canvases.at(-1);
          if (!last || last[0] !== square[2] || last[1] !== square[3])
            failures.push(`${at}: read canvas ${JSON.stringify(last)}`);
        }
      }
    }
    expect(failures.slice(0, 5)).toEqual([]);
    // Not vacuous: all six ways of staging a layer, with both corrections and no-ops.
    expect(kinds.size).toBe(6);
    expect(presses).toBe(576);
    expect(corrected).toBeGreaterThan(40);
    expect(silent).toBeGreaterThan(40);
  });

  it('does nothing, and reads nothing, for a click outside the layer raster', () => {
    vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
    state = 3;
    const layer = layerOf({
      bitmap: canvasOf(9, 8, 0) as unknown as ImageBitmap,
      pos: { x: 5, y: 6, width: 9, height: 8 },
    });
    const toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null };
    for (const [x, y] of [
      [4.9, 10],
      [5, 5.9],
      [14, 10],
      [10, 14],
      [Number.NaN, 10],
      [10, Number.POSITIVE_INFINITY],
      [-100, -100],
    ] as const) {
      const outcome = press(toolArgs, layer, { x, y });
      expect(outcome, `click at ${x},${y}`).toEqual({ updates: [], errors: [], canvases: [], reads: [] });
    }
    // The first pixel of the raster is inside: it is read.
    expect(press(toolArgs, layer, { x: 5, y: 6 }).reads).toEqual([[0, 0, 3, 3]]);
  });

  it('sizes the square by Pupil Size, as the processor sizes its search circle', () => {
    const allocations: Array<[number, number]> = [];
    class Counting {
      readonly width: number;
      readonly height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        allocations.push([width, height]);
      }

      getContext() {
        return {
          drawImage: () => undefined,
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4),
          }),
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', Counting as unknown as typeof OffscreenCanvas);
    const layer = layerOf({
      bitmap: { width: 2000, height: 1000 } as ImageBitmap,
      pos: { x: 0, y: 0, width: 2000, height: 1000 },
    });
    const sides: Record<number, number> = {};
    for (const pupilSize of [0, 50, 100]) {
      allocations.length = 0;
      press({ toolName: 'red-eye', pupilSize, darkenAmount: 50, point: null }, layer, { x: 900, y: 500 });
      sides[pupilSize] = allocations.at(-1)![0];
    }
    // radius = round(1000 * (0.005 + pupil / 100 * 0.025)) = 5, 18, 30
    expect(sides).toEqual({ 0: 11, 50: 37, 100: 61 });
  });

  it('corrects a red pixel in the last column and row of a layer whose logical size is fractional', () => {
    vi.stubGlobal('OffscreenCanvas', PixelCanvas as unknown as typeof OffscreenCanvas);
    const bitmap = new PixelCanvas(9, 8);
    for (let i = 0; i < 72; i++) bitmap.pixels.set([30, 30, 30, 255], i * 4);
    bitmap.pixels.set([240, 24, 18, 255], (7 * 9 + 8) * 4);
    const layer = layerOf({ bitmap: bitmap as unknown as ImageBitmap, pos: { x: 0, y: 0, width: 8.5, height: 7.5 } });
    const outcome = press({ toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null }, layer, {
      x: 8.4,
      y: 7.4,
    });
    expect(outcome.updates).toEqual([
      { toolArgs: { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: { x: 8.4, y: 7.4 }, algorithm: 2 } },
    ]);
    expect(outcome.reads).toEqual([[0, 0, 3, 3]]);
  });

  it('reads a tiny fraction of a 16 MP layer, and reads nothing of a layer over the staging budget', () => {
    const requested: Array<[number, number]> = [];
    const allocations: Array<[number, number]> = [];
    class Spy {
      readonly width: number;
      readonly height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        allocations.push([width, height]);
      }

      getContext() {
        return {
          drawImage: () => undefined,
          getImageData: (_x: number, _y: number, w: number, h: number) => {
            requested.push([w, h]);
            // Never hand out a whole-layer array: a regression fails here instead of allocating 64 MiB.
            if (w * h > 1_000_000) throw new Error('whole-layer readback');
            return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) };
          },
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', Spy as unknown as typeof OffscreenCanvas);
    const toolArgs = { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null };
    const big = (side: number) =>
      layerOf({ bitmap: { width: side, height: side } as ImageBitmap, pos: { x: 0, y: 0, width: side, height: side } });

    const limit = press(toolArgs, big(4096), { x: 2048, y: 2048 });
    // radius = round(4096 * 0.0175) = 72: a 145 x 145 square, 0.13% of the 16,777,216 pixels.
    expect(requested).toEqual([[145, 145]]);
    expect(allocations).toEqual([[145, 145]]);
    expect(limit.errors).toEqual([]);

    requested.length = 0;
    allocations.length = 0;
    const over = press(toolArgs, big(5000), { x: 2500, y: 2500 });
    expect({ requested, allocations, writes: over.updates.length }).toEqual({
      requested: [],
      allocations: [],
      writes: 0,
    });
    expect(over.errors).toHaveLength(1);
  });
});
