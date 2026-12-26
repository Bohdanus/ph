import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Point, Pos } from '../../contexts/general-types.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP, smudgeLegacyClipped, smudgeTool, smudgeWriteWindow } from '../smudgeV2.ts';

/** An `OffscreenCanvas` stand-in that honours integer `drawImage` offsets and get/put rectangles. */
class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;

  constructor(width: number, height: number) {
    this.width = Math.floor(width);
    this.height = Math.floor(height);
    this.pixels = new Uint8ClampedArray(this.width * this.height * 4);
  }

  getContext() {
    return {
      imageSmoothingEnabled: true,
      clearRect: (x: number, y: number, w: number, h: number) => {
        for (let row = Math.max(0, y); row < Math.min(this.height, y + h); row++) {
          for (let column = Math.max(0, x); column < Math.min(this.width, x + w); column++) {
            this.pixels.fill(0, (row * this.width + column) * 4, (row * this.width + column) * 4 + 4);
          }
        }
      },
      drawImage: (source: PixelCanvas, dx = 0, dy = 0) => {
        for (let y = 0; y < source.height; y++) {
          const ty = y + dy;
          if (ty < 0 || ty >= this.height) continue;
          for (let x = 0; x < source.width; x++) {
            const tx = x + dx;
            if (tx < 0 || tx >= this.width) continue;
            const from = (y * source.width + x) * 4;
            this.pixels.set(source.pixels.subarray(from, from + 4), (ty * this.width + tx) * 4);
          }
        }
      },
      getImageData: (x: number, y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4);
        for (let row = 0; row < h; row++) {
          for (let column = 0; column < w; column++) {
            const sx = x + column;
            const sy = y + row;
            if (sx < 0 || sy < 0 || sx >= this.width || sy >= this.height) continue;
            const from = (sy * this.width + sx) * 4;
            data.set(this.pixels.subarray(from, from + 4), (row * w + column) * 4);
          }
        }
        return { data, width: w, height: h };
      },
      putImageData: (image: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) => {
        for (let row = 0; row < image.height; row++) {
          for (let column = 0; column < image.width; column++) {
            const tx = x + column;
            const ty = y + row;
            if (tx < 0 || ty < 0 || tx >= this.width || ty >= this.height) continue;
            const from = (row * image.width + column) * 4;
            this.pixels.set(image.data.subarray(from, from + 4), (ty * this.width + tx) * 4);
          }
        }
      },
    };
  }

  rgba(x: number, y: number): number[] {
    const i = (y * this.width + x) * 4;
    return Array.from(this.pixels.subarray(i, i + 4));
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Seeded opaque texture, so any write shows up as a byte change. */
const texture = (width: number, height: number): PixelCanvas => {
  const canvas = new PixelCanvas(width, height);
  let seed = 4242;
  for (let i = 0; i < width * height; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const v = seed % 256;
    canvas.pixels.set([v, 255 - v, (v * 5) % 256, 255], i * 4);
  }
  return canvas;
};

/**
 * An 80x80 layer at document (-20, -20) on a 40x40 canvas: what a crop leaves behind. Layer
 * pixels with local x or y below 20 or from 60 up are hidden, outside the canvas.
 */
const CROPPED_LAYER = { x: -20, y: -20, width: 80, height: 80 };
const CANVAS = { x: 0, y: 0, width: 40, height: 40 };

const strokeAcrossTheEdge = (overrides: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => ({
  toolName: 'smudge',
  size: 12,
  hardness: 100,
  strength: 95,
  // Layer-local: from document (10, 20) out past the canvas edge to document (55, 20).
  points: [
    { x: 30, y: 40 },
    { x: 75, y: 40 },
  ],
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  layerBounds: { ...CROPPED_LAYER },
  documentBounds: { ...CANVAS },
  clipToDocument: true,
  ...overrides,
});

const run = (layer: PixelCanvas, args: SmudgeToolArgs) => {
  const [canvas, patch] = smudgeTool({ bitmap: layer as unknown as ImageBitmap, size: layer })(args);
  return { canvas: canvas as unknown as PixelCanvas, patch: patch as Pos | undefined };
};

/** Layer-local pixels whose bytes differ between two same-size canvases. */
const changed = (before: PixelCanvas, after: PixelCanvas) => {
  const pixels: Array<[number, number]> = [];
  for (let y = 0; y < before.height; y++) {
    for (let x = 0; x < before.width; x++) {
      if (before.rgba(x, y).some((value, channel) => value !== after.rgba(x, y)[channel])) pixels.push([x, y]);
    }
  }
  return pixels;
};

const insideCanvas = ([x, y]: [number, number]) => x >= 20 && x < 60 && y >= 20 && y < 60;

describe('Smudge clips to the canvas', () => {
  it('never changes the hidden layer pixels outside the canvas', () => {
    const source = texture(80, 80);
    const { canvas, patch } = run(source, strokeAcrossTheEdge());

    expect(patch).toBeUndefined();
    expect(canvas.width).toBe(80);
    const diff = changed(source, canvas);
    expect(diff.length).toBeGreaterThan(0);
    expect(diff.filter((pixel) => !insideCanvas(pixel))).toEqual([]);
  });

  it('keeps the original, unclipped window for a stroke recorded before the field', () => {
    // Negative control and byte-compatibility in one: the same stroke recorded without
    // `clipToDocument` still writes the hidden pixels past the canvas edge, as it always did.
    const source = texture(80, 80);
    const { canvas } = run(source, strokeAcrossTheEdge({ clipToDocument: undefined }));
    expect(changed(source, canvas).filter((pixel) => !insideCanvas(pixel)).length).toBeGreaterThan(0);
  });

  it('still grows a small layer into the canvas, and never past it', () => {
    const small = texture(20, 20);
    const { canvas, patch } = run(
      small,
      strokeAcrossTheEdge({
        layerBounds: { x: 10, y: 10, width: 20, height: 20 },
        points: [
          { x: 10, y: 10 },
          { x: 40, y: 10 },
        ],
      })
    );
    expect(patch).toBeDefined();
    expect(patch!.x).toBe(10);
    expect(patch!.width).toBeGreaterThan(20);
    expect(patch!.x + patch!.width).toBeLessThanOrEqual(40);
    expect(canvas.width).toBe(patch!.width);
  });

  it('leaves a layer wholly outside the canvas untouched', () => {
    const source = texture(30, 30);
    const { canvas, patch } = run(
      source,
      strokeAcrossTheEdge({
        layerBounds: { x: 50, y: 0, width: 30, height: 30 },
        points: [
          { x: 2, y: 15 },
          { x: 28, y: 15 },
        ],
      })
    );
    expect(patch).toBeUndefined();
    expect(changed(source, canvas)).toEqual([]);
  });
});

describe('Smudge on a layer that replay holds elsewhere than the record says', () => {
  const at = (
    layer: PixelCanvas,
    args: SmudgeToolArgs,
    layerOrigin: { x: number; y: number },
    sample?: PixelCanvas,
    layerExtent?: { width: number; height: number }
  ) => {
    const [canvas, patch] = smudgeTool({
      bitmap: layer as unknown as ImageBitmap,
      size: layer,
      layerOrigin,
      ...(layerExtent ? { layerExtent } : {}),
      ...(sample ? { documentSample: { bitmap: sample as unknown as ImageBitmap, x: 0, y: 0 } } : {}),
    })(args);
    return { canvas: canvas as unknown as PixelCanvas, patch: patch as Pos | undefined };
  };

  it.each([
    ['whole', { x: -40, y: -20 }],
    ['fractional', { x: -30.5, y: -20.25 }],
  ])('clips to the canvas at the current %s origin, and leaves the record alone', (_label, now) => {
    const source = texture(80, 80);
    const record = strokeAcrossTheEdge();
    const kept = structuredClone(record);

    const moved = at(source, record, now);
    // The oracle: the same stroke recorded where the layer now sits.
    const there = run(source, strokeAcrossTheEdge({ layerBounds: { ...CROPPED_LAYER, ...now } }));

    expect(moved.patch).toEqual(there.patch);
    expect(moved.canvas.pixels).toEqual(there.canvas.pixels);
    expect(moved.canvas.pixels).not.toEqual(run(source, record).canvas.pixels);
    expect(record).toEqual(kept);
  });

  // PEWORK-1575: the replay holds the layer at another extent than the record says, because an earlier entry that grew
  // or cut it is switched off. The extent is the staged one in document space, never the pixel grid.
  const ACROSS: Point[] = [
    { x: 30, y: 40 },
    { x: 75, y: 40 },
  ];
  const DOWN: Point[] = [
    { x: 40, y: 30 },
    { x: 40, y: 75 },
  ];
  const HERE = { x: -20, y: -20 };
  const STAGED = { width: 80, height: 80 };

  it.each([
    ['wider', { width: 100 }, ACROSS],
    ['taller', { height: 100 }, DOWN],
    ['wider and taller', { width: 100, height: 100 }, ACROSS],
    ['one pixel narrower', { width: 79 }, ACROSS],
    ['one pixel shorter', { height: 79 }, DOWN],
  ] as const)('clips on the staged extent when the record is %s than it', (_label, size, points) => {
    const source = texture(80, 80);
    const record = strokeAcrossTheEdge({ points: [...points], layerBounds: { ...CROPPED_LAYER, ...size } });
    const kept = structuredClone(record);

    const replayed = at(source, record, HERE, undefined, STAGED);
    // The oracle: the same stroke recorded at the extent the layer has now.
    const there = run(source, strokeAcrossTheEdge({ points: [...points] }));

    expect(replayed.patch).toEqual(there.patch);
    expect(replayed.canvas.pixels).toEqual(there.canvas.pixels);
    // Without the staged extent the record keeps its size, maps pixels through the ratio of the two, and differs.
    expect(at(source, record, HERE).canvas.pixels).toEqual(run(source, record).canvas.pixels);
    expect(run(source, record).canvas.pixels).not.toEqual(there.canvas.pixels);
    expect(record).toEqual(kept);
  });

  it('keeps a fractional staged extent fractional', () => {
    const source = texture(80, 80);
    const fractional = { width: 79.1, height: 79.1 };
    const record = strokeAcrossTheEdge({ layerBounds: { ...CROPPED_LAYER, width: 100, height: 100 } });

    const replayed = at(source, record, HERE, undefined, fractional);
    const there = run(source, strokeAcrossTheEdge({ layerBounds: { ...CROPPED_LAYER, ...fractional } }));

    expect(replayed.canvas.pixels).toEqual(there.canvas.pixels);
    expect(replayed.patch).toEqual(there.patch);
    expect(replayed.canvas.pixels).not.toEqual(run(source, strokeAcrossTheEdge()).canvas.pixels);
  });

  it('clips a Sample All Layers stroke on the staged extent too', () => {
    // The layer sits half off a 40 unit canvas; the composite under it is red everywhere.
    const composite = new PixelCanvas(80, 40);
    for (let y = 0; y < 40; y++) for (let x = 0; x < 80; x++) composite.pixels.set([255, 0, 0, 255], (y * 80 + x) * 4);
    const clear = new PixelCanvas(20, 20);
    const sampled = (layerBounds: Pos) =>
      strokeAcrossTheEdge({
        sampleAllLayers: true,
        size: 6,
        layerBounds,
        documentBounds: { x: 0, y: 0, width: 40, height: 40 },
        points: [
          { x: 2, y: 10 },
          { x: 14, y: 10 },
        ],
      });
    const staged = { x: 30, y: 10, width: 20, height: 20 };
    const stale = sampled({ ...staged, width: 30, height: 25 });

    const replayed = at(clear, stale, { x: 30, y: 10 }, composite, { width: 20, height: 20 });
    const there = at(clear, sampled(staged), { x: 30, y: 10 }, composite);

    expect(replayed.canvas.pixels).toEqual(there.canvas.pixels);
    expect(changed(clear, there.canvas).length).toBeGreaterThan(0);
    // Without the staged extent the record's own size clips at a different column.
    expect(at(clear, stale, { x: 30, y: 10 }, composite).canvas.pixels).not.toEqual(there.canvas.pixels);
  });

  it('leaves a record that carries no bounds alone', () => {
    const source = texture(80, 80);
    const unstamped = strokeAcrossTheEdge({ layerBounds: undefined });

    expect(at(source, unstamped, HERE, undefined, STAGED).canvas.pixels).toEqual(run(source, unstamped).canvas.pixels);
  });

  it('never takes the extent from a finer pixel grid', () => {
    // An oversampled source: 160 pixels across the 80 units the layer occupies.
    const source = texture(160, 160);
    const record = strokeAcrossTheEdge();

    const replayed = at(source, record, HERE, undefined, STAGED);

    expect(replayed.canvas.pixels).toEqual(run(source, record).canvas.pixels);
    expect(replayed.canvas.pixels).not.toEqual(
      at(source, record, HERE, undefined, { width: 160, height: 160 }).canvas.pixels
    );
  });

  it('picks up from the composite under the layer’s current place, not the recorded one', () => {
    // An opaque canvas: red everywhere but the blue square the layer now sits on.
    const composite = new PixelCanvas(80, 40);
    for (let y = 0; y < 40; y++)
      for (let x = 0; x < 80; x++)
        composite.pixels.set(x >= 40 ? [0, 0, 255, 255] : [255, 0, 0, 255], (y * 80 + x) * 4);
    const clear = new PixelCanvas(20, 20);
    const record = strokeAcrossTheEdge({
      sampleAllLayers: true,
      size: 6,
      layerBounds: { x: 5, y: 10, width: 20, height: 20 },
      documentBounds: { x: 0, y: 0, width: 80, height: 40 },
      points: [
        { x: 6, y: 10 },
        { x: 14, y: 10 },
      ],
    });

    const [recorded, moved] = [
      at(clear, record, { x: 5, y: 10 }, composite),
      at(clear, record, { x: 45, y: 10 }, composite),
    ];

    expect(recorded.canvas.rgba(10, 10).slice(0, 3)).toEqual([255, 0, 0]);
    expect(moved.canvas.rgba(10, 10).slice(0, 3)).toEqual([0, 0, 255]);
  });
});

describe('smudgeWriteWindow', () => {
  const geometry = (clipToDocument?: boolean) => ({ ...strokeAcrossTheEdge(), clipToDocument }) as SmudgeToolArgs;

  it('is the canvas alone with clipToDocument, and the layer plus the canvas without it', () => {
    expect(smudgeWriteWindow(geometry(true), 80, 80)).toEqual({ left: 20, top: 20, right: 59, bottom: 59 });
    expect(smudgeWriteWindow(geometry(undefined), 80, 80)).toEqual({ left: 0, top: 0, right: 79, bottom: 79 });
  });

  it('keeps a pixel the canvas edge cuts writable at a fractional origin', () => {
    const args = { ...geometry(true), layerBounds: { ...CROPPED_LAYER, x: -20.5 } } as SmudgeToolArgs;
    // Layer pixel 20 covers document [-0.5, 0.5): partly visible, so writable.
    expect(smudgeWriteWindow(args, 80, 80).left).toBe(20);
    // Pixel 60 covers [39.5, 40.5): partly visible too.
    expect(smudgeWriteWindow(args, 80, 80).right).toBe(60);
  });

  it('still clips to the canvas when fractional bounds do not match the raster size', () => {
    // Bounds 79.5 wide staged onto an 80-pixel raster: no growth, but the canvas edge holds.
    const args = {
      ...geometry(true),
      layerBounds: { x: -20, y: -20, width: 79.5, height: 79.5 },
    } as SmudgeToolArgs;
    const window = smudgeWriteWindow(args, 80, 80);
    expect(window.left).toBe(20);
    expect(window.right).toBeLessThanOrEqual(60);
    expect(window.right).toBeGreaterThanOrEqual(59);
    // An unclipped record keeps the old rule: the whole layer.
    expect(smudgeWriteWindow({ ...args, clipToDocument: undefined } as SmudgeToolArgs, 80, 80)).toEqual({
      left: 0,
      top: 0,
      right: 79,
      bottom: 79,
    });
  });

  it('falls back to the layer without usable geometry', () => {
    expect(smudgeWriteWindow({ ...geometry(true), documentBounds: undefined } as SmudgeToolArgs, 80, 80)).toEqual({
      left: 0,
      top: 0,
      right: 79,
      bottom: 79,
    });
  });
});

describe('over-budget fallback with clipToDocument', () => {
  it('runs the version-1 renderer on the in-canvas part only and keeps every outside byte', () => {
    const source = texture(80, 80);
    const args = strokeAcrossTheEdge();
    const [output] = smudgeLegacyClipped(
      { bitmap: source as unknown as ImageBitmap, size: source },
      args,
      smudgeWriteWindow(args, 80, 80)
    );
    const canvas = output as unknown as PixelCanvas;
    expect(canvas.width).toBe(80);
    const diff = changed(source, canvas);
    expect(diff.length).toBeGreaterThan(0);
    expect(diff.filter((pixel) => !insideCanvas(pixel))).toEqual([]);
  });

  it('returns an exact copy when the window misses the layer', () => {
    const source = texture(20, 20);
    const [output] = smudgeLegacyClipped(
      { bitmap: source as unknown as ImageBitmap, size: source },
      strokeAcrossTheEdge(),
      { left: 30, top: 30, right: 40, bottom: 40 }
    );
    expect(changed(source, output as unknown as PixelCanvas)).toEqual([]);
  });
});
