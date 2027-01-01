// PROPOSED (reviewer batch R, passes at HEAD 5c32082cd). Place as src/contexts/__tests__/raster-backing.reference.test.ts.
// Seeded differential check of captureRasterBacking/restoreRasterBacking against an independent reference
// model (the logical cell of a physical pixel is found by interval containment of the pixel centre, not by the
// production floor() formula), plus the validation branches the card tests leave unpinned.
// Kills mutants (verified: /private/tmp/claude-501/rev-R/mut/prop-results.json): G1-02 G1-07 G1-08 G1-10 G1-13 G1-14
// G1-17 G1-18 G1-24 G1-25 G1-26 G1-27 G1-28 G1-29 (none of these is killed by the card's own test files).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BitmapSource } from '../general-types.ts';
import { captureRasterBacking, restoreRasterBacking } from '../raster-backing.ts';

// Where a read starts inside its buffer: 0 is what a browser returns, 1 cannot be viewed as words, 4 can, off the base.
let readShift = 0;

class SoftCanvas {
  readonly data: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.data = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    const canvas = this;
    return {
      drawImage(source: SoftCanvas, x: number, y: number) {
        for (let row = 0; row < source.height; row++) {
          const start = row * source.width * 4;
          canvas.data.set(source.data.subarray(start, start + source.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
      getImageData(x: number, y: number, width: number, height: number) {
        const buffer = new ArrayBuffer(readShift + width * height * 4 + 4);
        new Uint8Array(buffer).fill(0xa5);
        const data = new Uint8ClampedArray(buffer, readShift, width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * canvas.width + x) * 4;
          data.set(canvas.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData(image: { width: number; height: number; data: Uint8ClampedArray }, x: number, y: number) {
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          canvas.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * canvas.width + x) * 4);
        }
      },
    };
  }
}
const asBitmap = (canvas: SoftCanvas) => canvas as unknown as BitmapSource;
beforeEach(() => vi.stubGlobal('OffscreenCanvas', SoftCanvas));
afterEach(() => vi.unstubAllGlobals());

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const between = (r: () => number, low: number, high: number) => low + Math.floor(r() * (high - low + 1));

function noisy(r: () => number, width: number, height: number) {
  const canvas = new SoftCanvas(width, height);
  for (let i = 0; i < width * height; i++) {
    const alpha = r() < 0.2 ? 0 : between(r, 1, 255);
    canvas.data.set(alpha ? [between(r, 0, 255), between(r, 0, 255), between(r, 0, 255), alpha] : [0, 0, 0, 0], i * 4);
  }
  return canvas;
}
function downsample(source: SoftCanvas, width: number, height: number) {
  const out = new SoftCanvas(width, height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const sx = Math.min(source.width - 1, Math.floor(((x + 0.5) * source.width) / width));
      const sy = Math.min(source.height - 1, Math.floor(((y + 0.5) * source.height) / height));
      out.data.set(
        source.data.subarray((sy * source.width + sx) * 4, (sy * source.width + sx) * 4 + 4),
        (y * width + x) * 4
      );
    }
  return out;
}
// The logical cell whose physical interval contains the pixel centre; the first and last cell are open-ended.
function cellOf(centre: number, copy: number, scale: number, offset: number, count: number) {
  for (let cell = 0; cell < count; cell++) {
    const low = cell === 0 ? -Infinity : copy + (cell - offset) * scale;
    const high = cell === count - 1 ? Infinity : copy + (cell - offset + 1) * scale;
    if (centre >= low && centre < high) return cell;
  }
  throw new Error('no cell');
}

type Mode = 'identity' | 'edit' | 'grow' | 'eraser';
function check(seed: number, mode: Mode) {
  const r = random(seed);
  const w = between(r, 1, 6);
  const h = between(r, 1, 6);
  const ow = r() < 0.15 ? w : between(r, w + 1, w * 4);
  const oh = ow === w ? between(r, h + 1, h * 4) : r() < 0.15 ? h : between(r, h + 1, h * 4);
  const original = noisy(r, ow, oh);
  const originalBytes = original.data.slice();
  const logical = downsample(original, w, h);
  const backing = captureRasterBacking(asBitmap(original), asBitmap(logical), {
    width: w,
    height: h,
  });
  if (!backing) throw new Error('backing expected');
  const sx = ow / w;
  const sy = oh / h;
  const [gl, gt, gr, gb] = mode === 'grow' ? [0, 0, 0, 0].map(() => between(r, 0, 2)) : [0, 0, 0, 0];
  const pw = w + gl! + gr!;
  const ph = h + gt! + gb!;
  const bounds = { x: 10, y: 20, width: w, height: h };
  const patch = mode === 'grow' ? { x: 10 - gl!, y: 20 - gt!, width: pw, height: ph } : undefined;
  const processed = new SoftCanvas(pw, ph);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      processed.data.set(logical.data.subarray((y * w + x) * 4, (y * w + x) * 4 + 4), ((y + gt!) * pw + x + gl!) * 4);
    }
  const edits = mode === 'identity' ? 0 : between(r, 0, Math.max(1, Math.floor(pw * ph * 0.4)));
  for (let i = 0; i < edits; i++) {
    const x = between(r, 0, pw - 1);
    const y = between(r, 0, ph - 1);
    processed.data.set(
      [between(r, 0, 255), between(r, 0, 255), between(r, 0, 255), r() < 0.2 ? 0 : between(r, 1, 255)],
      (y * pw + x) * 4
    );
  }
  let coverage: SoftCanvas | undefined;
  if (mode === 'eraser') {
    coverage = new SoftCanvas(pw, ph);
    for (let i = 0; i < pw * ph; i++) {
      const roll = r();
      coverage.data.set([255, 255, 255, roll < 0.4 ? 255 : roll < 0.55 ? 0 : between(r, 1, 254)], i * 4);
    }
  }
  const result = restoreRasterBacking(
    backing,
    asBitmap(processed),
    bounds,
    patch,
    coverage ? asBitmap(coverage) : undefined
  ) as unknown as SoftCanvas;
  const copyX = Math.round(gl! * sx);
  const copyY = Math.round(gt! * sy);
  const width = copyX + ow + Math.round((pw - gl! - w) * sx);
  const height = copyY + oh + Math.round((ph - gt! - h) * sy);
  expect([result.width, result.height], `seed ${seed} ${mode} dims`).toEqual([width, height]);
  const changed = (cx: number, cy: number) => {
    if (coverage) return coverage.data[(cy * pw + cx) * 4 + 3] !== 255;
    const ix = cx - gl!;
    const iy = cy - gt!;
    const inside = ix >= 0 && ix < w && iy >= 0 && iy < h;
    for (let k = 0; k < 4; k++) {
      if (processed.data[(cy * pw + cx) * 4 + k] !== (inside ? logical.data[(iy * w + ix) * 4 + k]! : 0)) return true;
    }
    return false;
  };
  const mismatches: string[] = [];
  for (let py = 0; py < height; py++)
    for (let px = 0; px < width; px++) {
      const cx = cellOf(px + 0.5, copyX, sx, gl!, pw);
      const cy = cellOf(py + 0.5, copyY, sy, gt!, ph);
      const old = px >= copyX && px < copyX + ow && py >= copyY && py < copyY + oh;
      const base = old
        ? Array.from(
            originalBytes.subarray(((py - copyY) * ow + (px - copyX)) * 4, ((py - copyY) * ow + (px - copyX)) * 4 + 4)
          )
        : [0, 0, 0, 0];
      let expected = base;
      if (changed(cx, cy)) {
        if (coverage) {
          const alpha = Math.round((base[3]! * coverage.data[(cy * pw + cx) * 4 + 3]!) / 255);
          expected = alpha === 0 ? [0, 0, 0, 0] : [base[0]!, base[1]!, base[2]!, alpha];
        } else {
          expected = Array.from(processed.data.subarray((cy * pw + cx) * 4, (cy * pw + cx) * 4 + 4));
        }
      }
      const got = Array.from(result.data.subarray((py * width + px) * 4, (py * width + px) * 4 + 4));
      if (got.join() !== expected.join()) mismatches.push(`(${px},${py}) expected ${expected} got ${got}`);
    }
  expect(mismatches.slice(0, 3), `seed ${seed} ${mode}`).toEqual([]);
  // The borrowed original is never written.
  expect(original.data, `seed ${seed} ${mode} source`).toEqual(originalBytes);
  if (mode === 'identity') expect(result.data).toEqual(originalBytes);
}

describe('raster backing against an independent reference model', () => {
  it.each(['identity', 'edit', 'grow', 'eraser'] as const)('matches the reference for 150 seeded %s cases', (mode) => {
    for (let i = 0; i < 150; i++) check(i * 7919 + 13, mode);
  });

  it.each([1, 4])('matches the reference when a read starts %s bytes into its buffer', (shift) => {
    readShift = shift;
    try {
      for (let i = 0; i < 150; i++) {
        check(i * 7919 + 13, 'edit');
        check(i * 7919 + 13, 'grow');
        check(i * 7919 + 13, 'identity');
      }
    } finally {
      readShift = 0;
    }
  });

  it('rounds partial eraser coverage to the nearest alpha', () => {
    const original = new SoftCanvas(2, 1);
    original.data.set([9, 8, 7, 201, 9, 8, 7, 201]);
    const logical = new SoftCanvas(1, 1);
    logical.data.set([9, 8, 7, 201]);
    const backing = captureRasterBacking(asBitmap(original), asBitmap(logical), { width: 1, height: 1 });
    const coverage = new SoftCanvas(1, 1);
    coverage.data.set([255, 255, 255, 100]);
    const result = restoreRasterBacking(
      backing,
      asBitmap(logical),
      { x: 0, y: 0, width: 1, height: 1 },
      undefined,
      asBitmap(coverage)
    ) as unknown as SoftCanvas;
    // 201 * 100 / 255 = 78.82
    expect(result.data[3]).toBe(79);
    expect(result.data[7]).toBe(79);
  });
});

describe('raster backing validation', () => {
  const pair = (limit?: number) => {
    const original = new SoftCanvas(6, 4);
    const logical = new SoftCanvas(3, 2);
    return {
      original,
      logical,
      backing: captureRasterBacking(asBitmap(original), asBitmap(logical), { width: 3, height: 2 }, limit),
    };
  };

  it('rejects a logical raster whose height differs from the declared size', () => {
    expect(() =>
      captureRasterBacking(asBitmap(new SoftCanvas(6, 4)), asBitmap(new SoftCanvas(3, 3)), { width: 3, height: 2 })
    ).toThrow('Invalid logical raster');
    expect(() =>
      captureRasterBacking(asBitmap(new SoftCanvas(6, 4)), asBitmap(new SoftCanvas(2, 2)), { width: 3, height: 2 })
    ).toThrow('Invalid logical raster');
  });

  it('keeps the capture limit for the expanded canvas', () => {
    // 6x4 = 24 pixels fits the limit; one extra logical column makes 8x4 = 32.
    const { backing, logical } = pair(24);
    const grown = new SoftCanvas(4, 2);
    expect(() =>
      restoreRasterBacking(backing, asBitmap(grown), { x: 5, y: 5, width: 3, height: 2 }, { x: 5, width: 4 })
    ).toThrow('budget');
    // The same growth is accepted when the limit allows 32 pixels.
    const wide = pair(32);
    const result = restoreRasterBacking(
      wide.backing,
      asBitmap(grown),
      { x: 5, y: 5, width: 3, height: 2 },
      { x: 5, width: 4 }
    ) as unknown as SoftCanvas;
    expect([result.width, result.height]).toEqual([8, 4]);
    expect(logical.width).toBe(3);
  });

  it('rejects a patch that starts below the staged top edge', () => {
    const { backing } = pair();
    expect(() =>
      restoreRasterBacking(backing, asBitmap(new SoftCanvas(3, 2)), { x: 5, y: 5, width: 3, height: 2 }, { y: 6 })
    ).toThrow('Invalid raster backing placement');
  });

  it('rejects eraser coverage of another size or placed through a patch', () => {
    const { backing } = pair();
    const processed = new SoftCanvas(3, 2);
    expect(() =>
      restoreRasterBacking(
        backing,
        asBitmap(processed),
        { x: 5, y: 5, width: 3, height: 2 },
        undefined,
        asBitmap(new SoftCanvas(2, 2))
      )
    ).toThrow('Invalid eraser coverage placement');
    expect(() =>
      restoreRasterBacking(
        backing,
        asBitmap(processed),
        { x: 5, y: 5, width: 3, height: 2 },
        undefined,
        asBitmap(new SoftCanvas(3, 3))
      )
    ).toThrow('Invalid eraser coverage placement');
    const grown = new SoftCanvas(3, 3);
    expect(() =>
      restoreRasterBacking(
        backing,
        asBitmap(grown),
        { x: 5, y: 5, width: 3, height: 2 },
        { y: 4, height: 3 },
        asBitmap(new SoftCanvas(3, 3))
      )
    ).toThrow('Invalid eraser coverage placement');
  });
});
