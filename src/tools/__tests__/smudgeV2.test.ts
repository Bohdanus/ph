import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Pos } from '../../contexts/general-types.ts';
import type { SmudgePreviewSession } from '../smudge-preview-session.ts';
import { toolProcessors } from '../toolProcessors.ts';
import { smudge, type SmudgeToolArgs } from '../smudge.ts';
import {
  SMUDGE_ALGORITHM_PICKUP,
  planSmudgeV2,
  sampleRegionFromComposite,
  smudgeLegacyClipped,
  smudgeHalfLifeTravels,
  smudgeRetentionForStrength,
  smudgeTool,
  smudgeWriteWindow,
} from '../smudgeV2.ts';

/** An `OffscreenCanvas` stand-in that honours `drawImage` offsets and get/put rectangles. */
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

/** A layer raster from a per-pixel colour function. */
const layer = (width: number, height: number, colour: (x: number, y: number) => number[]): PixelCanvas => {
  const canvas = new PixelCanvas(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) canvas.pixels.set(colour(x, y), (y * width + x) * 4);
  }
  return canvas;
};

/** Seeded irregular texture: the kind of surface whose stamped copies are easy to see. */
const texture = (width: number, height: number) => {
  let seed = 12345;
  const next = () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
  return layer(width, height, () => {
    const v = Math.round(next() * 255);
    return [v, 255 - v, (v * 7) % 256, 255];
  });
};

const args = (overrides: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => ({
  toolName: 'smudge',
  size: 12,
  hardness: 50,
  strength: 85,
  points: [
    { x: 10, y: 20 },
    { x: 50, y: 20 },
  ],
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  ...overrides,
});

const run = (bitmap: PixelCanvas, a: SmudgeToolArgs) => {
  const [canvas, patch] = smudgeTool({ bitmap: bitmap as unknown as ImageBitmap, size: bitmap })(a);
  return { canvas: canvas as unknown as PixelCanvas, patch: patch as Pos | undefined };
};

describe('version switch', () => {
  it('renders a recorded stroke WITHOUT `algorithm` byte-for-byte as the version-1 renderer does', () => {
    const source = texture(64, 40);
    const legacyArgs: SmudgeToolArgs = {
      toolName: 'smudge',
      size: 12,
      hardness: 50,
      strength: 85,
      points: args().points,
    };
    const [expected] = smudge({ bitmap: source as unknown as ImageBitmap, size: source })(legacyArgs);
    const { canvas, patch } = run(source, legacyArgs);

    expect(Array.from(canvas.pixels)).toEqual(Array.from((expected as unknown as PixelCanvas).pixels));
    expect(patch).toBeUndefined();
    // Explicit version 1 is the same renderer.
    expect(Array.from(run(source, { ...legacyArgs, algorithm: 1 }).canvas.pixels)).toEqual(
      Array.from((expected as unknown as PixelCanvas).pixels)
    );
  });

  it('renders version 2 differently from version 1 on the same stroke', () => {
    const source = texture(64, 40);
    const v1 = run(source, args({ algorithm: undefined })).canvas.pixels;
    const v2 = run(source, args()).canvas.pixels;
    expect(Array.from(v2)).not.toEqual(Array.from(v1));
  });
});

describe('strength curve', () => {
  it('matches the brief half-lives and is monotonic over the whole slider', () => {
    expect(smudgeHalfLifeTravels(25)).toBeCloseTo(0.806, 2);
    expect(smudgeHalfLifeTravels(50)).toBeCloseTo(4.762, 2);
    expect(smudgeHalfLifeTravels(85)).toBeCloseTo(41.29, 1);
    let previous = -1;
    for (let percent = 1; percent < 100; percent++) {
      const { retention, infinite } = smudgeRetentionForStrength(percent);
      expect(infinite).toBe(false);
      // Below about 4% the half-life is under the 0.01-travel floor and the retention is
      // effectively 0 (the identity); from there up every step of the slider carries further.
      if (percent >= 5) expect(retention).toBeGreaterThan(previous);
      else expect(retention).toBeGreaterThanOrEqual(previous);
      expect(retention).toBeLessThan(1);
      previous = retention;
    }
  });

  it('is the identity at 0% and infinite carry at 100%, and treats junk as 0%', () => {
    expect(smudgeRetentionForStrength(0)).toEqual({ retention: 0, infinite: false });
    expect(smudgeRetentionForStrength(100)).toEqual({ retention: 1, infinite: true });
    expect(smudgeRetentionForStrength(Number.NaN)).toEqual({ retention: 0, infinite: false });
    expect(planSmudgeV2(args({ strength: 0 }), 64, 40)).toBeNull();
  });

  it('gives retention r with r^H = 1/2 for the half-life H', () => {
    for (const percent of [10, 50, 90]) {
      const { retention } = smudgeRetentionForStrength(percent);
      expect(Math.pow(retention, smudgeHalfLifeTravels(percent))).toBeCloseTo(0.5, 10);
    }
  });
});

describe('carried pickup (UAT 1: a streak, not stamped islands)', () => {
  /** Red excess along the stroke's row, for a red square dragged right across white. */
  const redTrail = (a: SmudgeToolArgs) => {
    const source = layer(80, 40, (x, y) =>
      x >= 6 && x < 14 && y >= 16 && y < 24 ? [255, 0, 0, 255] : [255, 255, 255, 255]
    );
    const { canvas } = run(source, a);
    const trail: number[] = [];
    for (let x = 0; x < 80; x++) {
      const [, g] = canvas.rgba(x, 20);
      trail.push(255 - g);
    }
    return trail;
  };

  it('carries the colour well past one dab step, with no gaps along the streak', () => {
    const trail = redTrail(
      args({
        points: [
          { x: 10, y: 20 },
          { x: 60, y: 20 },
        ],
      })
    );
    // 85% has a half-life of about two diameters (24 px here), so red is still clearly present
    // 20 px down the drag, and the streak between the source and there has no hole.
    expect(trail[30]).toBeGreaterThan(40);
    for (let x = 14; x <= 30; x++) expect(trail[x], `x=${x}`).toBeGreaterThan(20);
  });

  it('carries further at higher strength', () => {
    const low = redTrail(
      args({
        strength: 40,
        points: [
          { x: 10, y: 20 },
          { x: 60, y: 20 },
        ],
      })
    );
    const high = redTrail(
      args({
        strength: 95,
        points: [
          { x: 10, y: 20 },
          { x: 60, y: 20 },
        ],
      })
    );
    expect(high[40]).toBeGreaterThan(low[40]);
  });

  it('does not depend on how the pointer partitioned a straight drag', () => {
    const source = texture(80, 40);
    const sparse = run(
      source,
      args({
        points: [
          { x: 10, y: 20 },
          { x: 60, y: 20 },
        ],
      })
    ).canvas.pixels;
    const dense = run(source, args({ points: [10, 17.5, 25, 32.5, 40, 47.5, 55, 60].map((x) => ({ x, y: 20 })) }))
      .canvas.pixels;
    let worst = 0;
    for (let i = 0; i < sparse.length; i++) worst = Math.max(worst, Math.abs(sparse[i] - dense[i]));
    expect(worst).toBeLessThanOrEqual(2);
  });

  it('is deterministic, so a recorded stroke replays to identical bytes', () => {
    const source = texture(64, 40);
    const a = run(source, args());
    const b = run(source, args());
    expect(Array.from(a.canvas.pixels)).toEqual(Array.from(b.canvas.pixels));
  });

  it('leaves every pixel outside the stroke reach exactly as it was', () => {
    const source = texture(64, 40);
    const { canvas } = run(
      source,
      args({
        size: 8,
        points: [
          { x: 10, y: 10 },
          { x: 30, y: 10 },
        ],
      })
    );
    for (let y = 30; y < 40; y++) {
      for (let x = 0; x < 64; x++) expect(canvas.rgba(x, y)).toEqual(source.rgba(x, y));
    }
  });
});

describe('layer growth (UAT 2)', () => {
  const opaquePatch = () => layer(32, 32, (x, y) => [200, (x * 8) % 256, (y * 8) % 256, 255]);
  const placed = (x: number, y: number): Pick<SmudgeToolArgs, 'layerBounds' | 'documentBounds'> => ({
    layerBounds: { x, y, width: 32, height: 32 },
    documentBounds: { x: 0, y: 0, width: 128, height: 128 },
  });

  it('carries pixels past the right edge into the document and grows only to what was written', () => {
    const source = opaquePatch();
    const { canvas, patch } = run(
      source,
      args({
        ...placed(40, 40),
        size: 10,
        points: [
          { x: 20, y: 16 },
          { x: 50, y: 16 },
        ],
      })
    );

    expect(patch).toBeDefined();
    expect(patch!.x).toBe(40);
    expect(patch!.y).toBe(40);
    expect(patch!.height).toBe(32);
    expect(patch!.width).toBeGreaterThan(32);
    // Not the stroke envelope: the last dab sits at 50 + 5 radius, but colour only got as far as it carried.
    expect(patch!.width).toBeLessThanOrEqual(50 + 5 + 1);
    expect(canvas.width).toBe(patch!.width);
    // Carried, non-transparent pixels exist outside the old bounds...
    expect(canvas.rgba(34, 16)[3]).toBeGreaterThan(0);
    // ...and the column at the new right edge is non-transparent somewhere (tight bound).
    let edgeAlpha = 0;
    for (let y = 0; y < canvas.height; y++) edgeAlpha = Math.max(edgeAlpha, canvas.rgba(canvas.width - 1, y)[3]);
    expect(edgeAlpha).toBeGreaterThan(0);
    // The grown columns are transparent wherever the stroke did not reach (rows far from it).
    for (let x = 32; x < canvas.width; x++) {
      expect(canvas.rgba(x, 0)[3], `x=${x}`).toBe(0);
      expect(canvas.rgba(x, 31)[3], `x=${x}`).toBe(0);
    }
    // Untouched sentinels keep their bytes and their position.
    expect(canvas.rgba(0, 31)).toEqual(source.rgba(0, 31));
    expect(canvas.rgba(31, 0)).toEqual(source.rgba(31, 0));
  });

  it('grows left and up by moving the origin, keeping every untouched pixel in document place', () => {
    const source = opaquePatch();
    const { canvas, patch } = run(
      source,
      args({
        ...placed(40, 40),
        size: 10,
        points: [
          { x: 10, y: 10 },
          { x: -15, y: -15 },
        ],
      })
    );

    expect(patch).toBeDefined();
    expect(patch!.x).toBeLessThan(40);
    expect(patch!.y).toBeLessThan(40);
    const dx = 40 - patch!.x;
    const dy = 40 - patch!.y;
    expect(patch!.width).toBe(32 + dx);
    expect(patch!.height).toBe(32 + dy);
    // The far corner was never touched: same bytes at the same document position.
    expect(canvas.rgba(31 + dx, 31 + dy)).toEqual(source.rgba(31, 31));
    expect(canvas.rgba(31 + dx, 0 + dy)).toEqual(source.rgba(31, 0));
  });

  it('never grows past the document', () => {
    const source = opaquePatch();
    const { canvas, patch } = run(
      source,
      args({
        ...placed(90, 40),
        size: 10,
        strength: 100,
        points: [
          { x: 20, y: 16 },
          { x: 80, y: 16 },
        ],
      })
    );
    expect(patch).toBeDefined();
    expect(patch!.x + patch!.width).toBeLessThanOrEqual(128);
    expect(canvas.width).toBe(128 - 90);
  });

  it('does not grow for a stroke that stays inside, an empty layer, or 0% strength', () => {
    const inside = run(
      opaquePatch(),
      args({
        ...placed(40, 40),
        size: 6,
        points: [
          { x: 10, y: 10 },
          { x: 20, y: 12 },
        ],
      })
    );
    expect(inside.patch).toBeUndefined();
    expect(inside.canvas.width).toBe(32);

    const empty = layer(32, 32, () => [0, 0, 0, 0]);
    const emptyRun = run(
      empty,
      args({
        ...placed(40, 40),
        size: 10,
        points: [
          { x: 16, y: 16 },
          { x: 60, y: 16 },
        ],
      })
    );
    expect(emptyRun.patch).toBeUndefined();
    expect(emptyRun.canvas.width).toBe(32);

    const zero = run(
      opaquePatch(),
      args({
        ...placed(40, 40),
        strength: 0,
        points: [
          { x: 16, y: 16 },
          { x: 60, y: 16 },
        ],
      })
    );
    expect(zero.patch).toBeUndefined();
    expect(Array.from(zero.canvas.pixels)).toEqual(Array.from(opaquePatch().pixels));
  });

  it('clips to the layer, as before, when the args carry no geometry or geometry for another raster', () => {
    const noGeometry = run(
      opaquePatch(),
      args({
        size: 10,
        points: [
          { x: 20, y: 16 },
          { x: 50, y: 16 },
        ],
      })
    );
    expect(noGeometry.patch).toBeUndefined();
    expect(noGeometry.canvas.width).toBe(32);

    expect(
      smudgeWriteWindow(
        args({
          layerBounds: { x: 40, y: 40, width: 64, height: 64 },
          documentBounds: { x: 0, y: 0, width: 128, height: 128 },
        }),
        32,
        32
      )
    ).toEqual({
      left: 0,
      top: 0,
      right: 31,
      bottom: 31,
    });
  });

  it('measures the document from the frame origin, which is not (0, 0) after a crop', () => {
    // Frame [100, 228) x [50, 178); a layer at (190, 60) has 38 px of document to its right.
    const window = smudgeWriteWindow(
      args({
        layerBounds: { x: 190, y: 60, width: 32, height: 32 },
        documentBounds: { x: 100, y: 50, width: 128, height: 128 },
      }),
      32,
      32
    );
    expect(window).toEqual({ left: -90, top: -10, right: 37, bottom: 117 });

    // Fractional geometry: a pixel the frame edge cuts is still partly visible and writable.
    // Layer at (0.5, 0.25) in a frame [0, 40.5) x [0, 30): pixel -1 covers [-0.5, 0.5), pixel 39
    // covers [39.5, 40.5), row -1 covers [-0.75, 0.25) and row 29 covers [29.25, 30.25).
    expect(
      smudgeWriteWindow(
        args({
          layerBounds: { x: 0.5, y: 0.25, width: 32, height: 20 },
          documentBounds: { x: 0, y: 0, width: 40.5, height: 30 },
        }),
        32,
        20
      )
    ).toEqual({ left: -1, top: -1, right: 39, bottom: 29 });

    const { patch } = run(
      opaquePatch(),
      args({
        layerBounds: { x: 190, y: 60, width: 32, height: 32 },
        documentBounds: { x: 100, y: 50, width: 128, height: 128 },
        size: 10,
        strength: 100,
        points: [
          { x: 20, y: 16 },
          { x: 70, y: 16 },
        ],
      })
    );
    expect(patch).toBeDefined();
    expect(patch!.x + patch!.width).toBeLessThanOrEqual(228);
  });

  it('replays a growing stroke to the same bytes and the same bounds', () => {
    const a = args({
      ...placed(40, 40),
      size: 10,
      points: [
        { x: 20, y: 16 },
        { x: 50, y: 16 },
      ],
    });
    const first = run(opaquePatch(), a);
    const second = run(opaquePatch(), a);
    expect(second.patch).toEqual(first.patch);
    expect(Array.from(second.canvas.pixels)).toEqual(Array.from(first.canvas.pixels));
  });
});

describe('modes and Finger Painting', () => {
  const half = () => layer(40, 20, (x) => (x < 20 ? [220, 30, 30, 255] : [128, 128, 128, 255]));

  it('Hue keeps a grey canvas grey; Saturation drains a coloured canvas under a grey pickup', () => {
    const hue = run(
      half(),
      args({
        mode: 'hue',
        size: 10,
        strength: 95,
        points: [
          { x: 10, y: 10 },
          { x: 35, y: 10 },
        ],
      })
    );
    const [r, g, b] = hue.canvas.rgba(30, 10);
    expect(Math.max(r, g, b) - Math.min(r, g, b)).toBeLessThanOrEqual(2);

    const sat = run(
      half(),
      args({
        mode: 'saturation',
        size: 10,
        strength: 95,
        points: [
          { x: 35, y: 10 },
          { x: 10, y: 10 },
        ],
      })
    );
    const [sr, sg, sb] = sat.canvas.rgba(12, 10);
    expect(sr - Math.min(sg, sb)).toBeLessThan(220 - 30);
  });

  it('Finger Painting deposits the gesture foreground where plain smudge leaves white', () => {
    const white = layer(40, 20, () => [255, 255, 255, 255]);
    const plain = run(
      white,
      args({
        size: 10,
        points: [
          { x: 5, y: 10 },
          { x: 35, y: 10 },
        ],
      })
    );
    const finger = run(
      white,
      args({
        size: 10,
        fingerPainting: true,
        color: '#0000ff',
        points: [
          { x: 5, y: 10 },
          { x: 35, y: 10 },
        ],
      })
    );
    expect(plain.canvas.rgba(10, 10)).toEqual([255, 255, 255, 255]);
    const [r, , b] = finger.canvas.rgba(10, 10);
    expect(b).toBeGreaterThan(r + 50);
  });
});

describe('private Smudge canvas lifetime', () => {
  function tracked(configure?: (canvas: PixelCanvas, index: number) => void) {
    const created: Array<{ canvas: PixelCanvas; resets: string[] }> = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends PixelCanvas {
        constructor(width: number, height: number) {
          super(width, height);
          const resets: string[] = [];
          for (const axis of ['width', 'height'] as const) {
            let dimension = this[axis];
            Object.defineProperty(this, axis, {
              get: () => dimension,
              set: (value: number) => {
                resets.push(axis);
                dimension = value;
              },
              configurable: true,
            });
          }
          created.push({ canvas: this, resets });
          configure?.(this, created.length - 1);
        }
      }
    );
    return created;
  }

  const bitmap = (source: PixelCanvas) => source as unknown as ImageBitmap;
  const invoke = (source: PixelCanvas, a = args(), smudgePreview?: SmudgePreviewSession) =>
    toolProcessors.smudge.imageProcessor({ bitmap: bitmap(source), size: source, smudgePreview })(a);

  it('retires no-dirty scratch while keeping the returned identity copy intact', () => {
    const source = texture(64, 40);
    const created = tracked();
    const render = vi.fn(() => ({ dirty: null }));
    const [result] = invoke(source, args(), { render, release: vi.fn(), stats: vi.fn() });
    expect(render).toHaveBeenCalledOnce();
    expect(created).toHaveLength(2);
    expect(created[0]!.resets).toEqual(['width', 'height']);
    expect(created[1]).toEqual({ canvas: result, resets: [] });
    expect((result as unknown as PixelCanvas).pixels).toEqual(source.pixels);
    expect([source.width, source.height]).toEqual([64, 40]);
  });

  it('keeps the working canvas when it is also the returned raster', () => {
    const source = texture(64, 40);
    const created = tracked();
    const [result] = invoke(source);
    expect(created).toEqual([{ canvas: result, resets: [] }]);
    expect((result as unknown as PixelCanvas).pixels).not.toEqual(source.pixels);
  });

  it('retires the larger working canvas only after copying the negative-origin crop', () => {
    const source = texture(32, 32);
    const created = tracked();
    const [result, patch] = invoke(
      source,
      args({
        size: 10,
        layerBounds: { x: 40, y: 40, width: 32, height: 32 },
        documentBounds: { x: 0, y: 0, width: 128, height: 128 },
        points: [
          { x: 10, y: 10 },
          { x: -15, y: -15 },
        ],
      })
    );
    expect(created).toHaveLength(2);
    expect(created[0]!.resets).toEqual(['width', 'height']);
    expect(created[1]).toEqual({ canvas: result, resets: [] });
    const pos = patch as Pos;
    expect(pos.x).toBeLessThan(40);
    expect(pos.y).toBeLessThan(40);
    expect((result as unknown as PixelCanvas).rgba(31 + 40 - pos.x, 31 + 40 - pos.y)).toEqual(source.rgba(31, 31));
  });

  it.each(['context', 'drawImage', 'getImageData', 'putImageData'] as const)(
    'retires working scratch and preserves the primary %s error',
    (operation) => {
      const source = texture(64, 40);
      const primary = new Error(operation);
      const created = tracked((canvas) => {
        const getContext = canvas.getContext.bind(canvas);
        canvas.getContext = () => {
          if (operation === 'context') throw primary;
          const ctx = getContext();
          ctx[operation] = () => {
            throw primary;
          };
          return ctx;
        };
      });
      let received: unknown;
      try {
        invoke(source);
      } catch (error) {
        received = error;
      }
      expect(received).toBe(primary);
      expect(created.map(({ resets }) => resets)).toEqual([['width', 'height']]);
      expect([source.width, source.height]).toEqual([64, 40]);
    }
  );

  it('retires work without a usable context and keeps the separate fallback copy', () => {
    const source = texture(64, 40);
    const created = tracked((canvas, index) => {
      if (index === 0) canvas.getContext = () => null as never;
    });
    const [result] = invoke(source);
    expect(created.map(({ resets }) => resets)).toEqual([['width', 'height'], []]);
    expect(created[1]!.canvas).toBe(result);
    expect((result as unknown as PixelCanvas).pixels).toEqual(source.pixels);
  });

  it('retires composite sampling scratch while retaining the read pixels and borrowed composite', () => {
    const source = texture(8, 8);
    const created = tracked();
    const pixels = sampleRegionFromComposite(
      { bitmap: bitmap(source), x: 0, y: 0 },
      { x: 0, y: 0 },
      { x: 0, y: 0, width: 8, height: 8 }
    );
    expect(pixels).toEqual(source.pixels);
    expect(pixels).not.toBe(source.pixels);
    expect(created.map(({ resets }) => resets)).toEqual([['width', 'height']]);
    expect([source.width, source.height]).toEqual([8, 8]);
  });

  it.each(['missing context', 'wrong size'])('retires sampling scratch on %s', (failure) => {
    const source = texture(8, 8);
    const created = tracked((canvas) => {
      const getContext = canvas.getContext.bind(canvas);
      canvas.getContext = () => {
        if (failure === 'missing context') return null as never;
        const ctx = getContext();
        return { ...ctx, getImageData: () => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 }) };
      };
    });
    expect(
      sampleRegionFromComposite(
        { bitmap: bitmap(source), x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 0, width: 8, height: 8 }
      )
    ).toBeNull();
    expect(created.map(({ resets }) => resets)).toEqual([['width', 'height']]);
  });

  it('tries the height reset when the width reset fails and preserves the primary error', () => {
    const source = texture(64, 40);
    const primary = new Error('Smudge read failed');
    const created = tracked((canvas) => {
      const width = Object.getOwnPropertyDescriptor(canvas, 'width')!;
      Object.defineProperty(canvas, 'width', {
        ...width,
        set(value: number) {
          width.set!.call(this, value);
          throw new Error('Width reset failed');
        },
      });
      const getContext = canvas.getContext.bind(canvas);
      canvas.getContext = () => ({
        ...getContext(),
        getImageData: () => {
          throw primary;
        },
      });
    });
    let received: unknown;
    try {
      invoke(source);
    } catch (error) {
      received = error;
    }
    expect(received).toBe(primary);
    expect(created.map(({ resets }) => resets)).toEqual([['width', 'height']]);
  });

  it('retires clipped fallback output when the fallback processor throws', () => {
    const source = texture(64, 40);
    const created = tracked((canvas) => {
      const getContext = canvas.getContext.bind(canvas);
      canvas.getContext = () => ({
        ...getContext(),
        getImageData: () => {
          throw Error('fallback read');
        },
      });
    });
    expect(() =>
      smudgeLegacyClipped({ bitmap: bitmap(source), size: source }, args(), { left: 0, top: 0, right: 63, bottom: 39 })
    ).toThrow('fallback read');
    expect(created.map(({ resets }) => resets)).toEqual([['width', 'height']]);
  });
});
