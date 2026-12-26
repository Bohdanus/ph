import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BitmapSource } from '../general-types.ts';
import { captureRasterBacking, restoreRasterBacking } from '../raster-backing.ts';

type PixelSource = { width: number; height: number; data: Uint8ClampedArray };
type Fault = 'context' | 'draw' | 'read' | 'write' | 'width';

const primary = new Error('injected raster operation failure');
const resetFailure = new Error('injected reset failure');
let allocations: TrackingCanvas[];
let configure: (canvas: TrackingCanvas, index: number) => void;

class TrackingCanvas {
  private w: number;
  private h: number;
  data: Uint8ClampedArray;
  faults = new Set<Fault>();
  resets: string[] = [];

  constructor(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.data = new Uint8ClampedArray(width * height * 4);
    allocations.push(this);
    configure(this, allocations.length - 1);
  }

  get width() {
    return this.w;
  }
  set width(value: number) {
    this.resets.push('width');
    if (this.faults.has('width')) throw resetFailure;
    this.w = value;
    this.data = new Uint8ClampedArray(this.w * this.h * 4);
  }
  get height() {
    return this.h;
  }
  set height(value: number) {
    this.resets.push('height');
    this.h = value;
    this.data = new Uint8ClampedArray(this.w * this.h * 4);
  }

  getContext() {
    if (this.faults.has('context')) throw primary;
    return {
      drawImage: (source: PixelSource, x: number, y: number) => {
        if (this.faults.has('draw')) throw primary;
        for (let row = 0; row < source.height; row++) {
          const start = row * source.width * 4;
          this.data.set(source.data.subarray(start, start + source.width * 4), ((row + y) * this.width + x) * 4);
        }
      },
      getImageData: (x: number, y: number, width: number, height: number) => {
        if (this.faults.has('read')) throw primary;
        const data = new Uint8ClampedArray(width * height * 4);
        for (let row = 0; row < height; row++) {
          const start = ((row + y) * this.width + x) * 4;
          data.set(this.data.subarray(start, start + width * 4), row * width * 4);
        }
        return { width, height, data };
      },
      putImageData: (image: PixelSource, x: number, y: number) => {
        if (this.faults.has('write')) throw primary;
        for (let row = 0; row < image.height; row++) {
          const start = row * image.width * 4;
          this.data.set(image.data.subarray(start, start + image.width * 4), ((row + y) * this.width + x) * 4);
        }
      },
    };
  }
}

const bitmap = (source: PixelSource) => source as unknown as BitmapSource;
const borrowed = (width: number, height: number, value = 0) => {
  const data = new Uint8ClampedArray(width * height * 4);
  data.fill(value);
  return { width, height, data, close: vi.fn() };
};
const size = { width: 3, height: 2 };
const bounds = { x: 5, y: 7, ...size };
const growth = { x: 4, y: 6, width: 4, height: 3 };

function assertRetired(canvas: TrackingCanvas) {
  expect(canvas.resets).toEqual(['width', 'height']);
  expect([canvas.width, canvas.height]).toEqual([0, 0]);
}
function assertUnchanged(canvas: TrackingCanvas, width: number, height: number) {
  expect(canvas.resets).toEqual([]);
  expect([canvas.width, canvas.height]).toEqual([width, height]);
}

beforeEach(() => {
  allocations = [];
  configure = () => {};
  vi.stubGlobal('OffscreenCanvas', TrackingCanvas);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('raster backing scratch ownership', () => {
  it('retires only the readback staging surface after independent ImageData is returned', () => {
    const original = new TrackingCanvas(5, 5);
    original.data.fill(42);
    const logical = borrowed(3, 2, 9);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size)!;
    const [source, copy, readback] = allocations;
    expect(backing.canvas).toBe(copy);
    assertUnchanged(source, 5, 5);
    assertUnchanged(copy, 5, 5);
    assertRetired(readback);
    expect(Array.from(backing.baseline.data)).toEqual(Array(24).fill(9));
    expect(Array.from(copy.data)).toEqual(Array(100).fill(42));
    expect(logical.close).not.toHaveBeenCalled();
  });

  it('reads a borrowed canvas directly and returns a live owned alias on success', () => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)!;
    expect(backing.canvas).toBe(original);
    expect(allocations).toHaveLength(2);
    assertUnchanged(original, 5, 5);
    assertUnchanged(logical, 3, 2);
  });

  it.each(['context', 'draw', 'read'] as const)('drains readback and physical copy after %s fault', (fault) => {
    const original = new TrackingCanvas(5, 5);
    const logical = borrowed(3, 2);
    configure = (canvas, index) => {
      if (index === 2) canvas.faults.add(fault);
    };
    expect(() => captureRasterBacking(bitmap(original), bitmap(logical), size)).toThrow(primary);
    assertUnchanged(original, 5, 5);
    assertRetired(allocations[1]);
    assertRetired(allocations[2]);
    expect(logical.close).not.toHaveBeenCalled();
  });

  it('retains the caller-owned alias when capture fails', () => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    logical.faults.add('read');
    expect(() => captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)).toThrow(primary);
    assertUnchanged(original, 5, 5);
    assertUnchanged(logical, 3, 2);
    expect(allocations).toHaveLength(2);
  });

  it('retires the physical copy when its initial draw fails', () => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    configure = (canvas) => canvas.faults.add('draw');
    expect(() => captureRasterBacking(bitmap(original), bitmap(logical), size)).toThrow(primary);
    assertRetired(allocations[2]);
    assertUnchanged(original, 5, 5);
    assertUnchanged(logical, 3, 2);
  });

  it.each(['context', 'draw', 'read', 'write'] as const)('retires expansion after %s fault only', (fault) => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)!;
    const output = borrowed(4, 3, 255);
    configure = (canvas, index) => {
      if (index === 2) canvas.faults.add(fault);
    };
    expect(() => restoreRasterBacking(backing, bitmap(output), bounds, growth)).toThrow(primary);
    assertRetired(allocations[2]);
    if (fault === 'read' || fault === 'write') assertRetired(allocations[3]);
    assertUnchanged(original, 5, 5);
    expect(Array.from(original.data)).toEqual(Array(100).fill(0));
    expect(output.close).not.toHaveBeenCalled();
  });

  it('drains processed readback and expansion when fallback read fails', () => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)!;
    const output = borrowed(4, 3, 255);
    configure = (canvas, index) => {
      if (index === 3) canvas.faults.add('read');
    };
    expect(() => restoreRasterBacking(backing, bitmap(output), bounds, growth)).toThrow(primary);
    assertRetired(allocations[2]);
    assertRetired(allocations[3]);
    assertUnchanged(original, 5, 5);
    expect(output.close).not.toHaveBeenCalled();
  });

  it('never retires the caller backing on no-growth write failure', () => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)!;
    const output = borrowed(3, 2, 255);
    original.faults.add('write');
    expect(() => restoreRasterBacking(backing, bitmap(output), bounds)).toThrow(primary);
    expect(allocations).toHaveLength(3);
    assertRetired(allocations[2]);
    assertUnchanged(original, 5, 5);
    expect(output.close).not.toHaveBeenCalled();
  });

  it('retires expansion and both fallback copies on invalid coverage', () => {
    const original = new TrackingCanvas(5, 5);
    const logical = new TrackingCanvas(3, 2);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)!;
    const output = borrowed(4, 3, 255);
    const coverage = borrowed(4, 3, 255);
    expect(() => restoreRasterBacking(backing, bitmap(output), bounds, growth, bitmap(coverage))).toThrow(
      'Invalid eraser coverage placement'
    );
    expect(allocations).toHaveLength(5);
    allocations.slice(2).forEach(assertRetired);
    assertUnchanged(original, 5, 5);
    expect(output.close).not.toHaveBeenCalled();
    expect(coverage.close).not.toHaveBeenCalled();
  });

  it('attempts both resets and the outer copy even if readback reset throws', () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = new TrackingCanvas(5, 5);
    const logical = borrowed(3, 2);
    configure = (canvas, index) => {
      if (index === 2) {
        canvas.faults.add('read');
        canvas.faults.add('width');
      }
    };
    let observed: unknown;
    try {
      captureRasterBacking(bitmap(original), bitmap(logical), size);
    } catch (error) {
      observed = error;
    }
    expect(observed).toBe(primary);
    assertRetired(allocations[1]);
    expect(allocations[2].resets).toEqual(['width', 'height']);
    expect(report).toHaveBeenCalledOnce();
    assertUnchanged(original, 5, 5);
  });

  it('preserves the primary failure and drains the outer copy even when reporting throws', () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('injected diagnostic failure');
    });
    const original = new TrackingCanvas(5, 5);
    const logical = borrowed(3, 2);
    configure = (canvas, index) => {
      if (index === 2) {
        canvas.faults.add('read');
        canvas.faults.add('width');
      }
    };
    let observed: unknown;
    try {
      captureRasterBacking(bitmap(original), bitmap(logical), size);
    } catch (error) {
      observed = error;
    }
    expect(observed).toBe(primary);
    assertRetired(allocations[1]);
    expect(allocations[2].resets).toEqual(['width', 'height']);
    expect(report).toHaveBeenCalledOnce();
    assertUnchanged(original, 5, 5);
  });

  it('returns a live backing after a successful read even when cleanup and reporting throw', () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('injected diagnostic failure');
    });
    const original = new TrackingCanvas(5, 5);
    const logical = borrowed(3, 2, 9);
    configure = (canvas, index) => {
      if (index === 2) canvas.faults.add('width');
    };
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size)!;
    expect(backing.canvas).toBe(allocations[1]);
    expect(Array.from(backing.baseline.data)).toEqual(Array(24).fill(9));
    assertUnchanged(allocations[1], 5, 5);
    expect(allocations[2].resets).toEqual(['width', 'height']);
    expect(report).toHaveBeenCalledOnce();
    assertUnchanged(original, 5, 5);
  });

  it('preserves fractional growth pixels and the live returned expansion', () => {
    const original = new TrackingCanvas(5, 5);
    for (let i = 0; i < 25; i++) original.data.set([10 + i, 20, 30, 200], i * 4);
    const logical = new TrackingCanvas(3, 2);
    const backing = captureRasterBacking(bitmap(original), bitmap(logical), size, undefined, true)!;
    const output = borrowed(4, 3);
    output.data.set([80, 90, 100, 255]);
    const result = restoreRasterBacking(backing, bitmap(output), bounds, growth) as unknown as TrackingCanvas;
    expect([result.width, result.height]).toEqual([7, 8]);
    expect(result).toBe(allocations[2]);
    expect(Array.from(result.data.slice(0, 4))).toEqual([80, 90, 100, 255]);
    for (let row = 0; row < original.height; row++) {
      const cursor = ((row + 3) * result.width + 2) * 4;
      expect(Array.from(result.data.slice(cursor, cursor + 20))).toEqual(
        Array.from(original.data.slice(row * 20, (row + 1) * 20))
      );
    }
    assertUnchanged(original, 5, 5);
    assertUnchanged(result, 7, 8);
    assertRetired(allocations[3]);
    expect(output.close).not.toHaveBeenCalled();
  });
});
