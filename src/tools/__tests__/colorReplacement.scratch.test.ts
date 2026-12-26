// PEWORK-1546: the processor makes its output only after the readback's surface has been given back, and gives the
// output back too when it cannot be filled.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { colorReplacement } from '../colorReplacement.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';
import { defaultSettings } from '../settings.ts';

const SIZE = { width: 4, height: 3 };

/** Every surface made, oldest first, with what it held when each later one was made. */
let surfaces: Fake[] = [];
let events: string[] = [];
let fail: 'context' | 'read' | 'put' | 'draw' | null = null;

class Fake {
  private w: number;
  private h: number;
  readonly id: number;
  constructor(width: number, height: number) {
    this.w = width;
    this.h = height;
    this.id = surfaces.push(this);
    events.push(`make ${this.id}`);
  }
  get width() {
    return this.w;
  }
  set width(value: number) {
    this.w = value;
    if (value === 0) events.push(`release ${this.id}`);
  }
  get height() {
    return this.h;
  }
  set height(value: number) {
    this.h = value;
  }
  getContext() {
    // The readback is the first surface, the output the second.
    if (fail === 'context' && this.id === 2) return null;
    return {
      drawImage: () => {
        if (fail === 'draw' && this.id === 2) throw new Error('draw failed');
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        if (fail === 'read' || fail === 'draw') throw new Error('read failed');
        return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
      },
      putImageData: () => {
        if (fail === 'put') throw new Error('put failed');
      },
    };
  }
}

beforeEach(() => {
  surfaces = [];
  events = [];
  fail = null;
  vi.stubGlobal('OffscreenCanvas', Fake);
});
afterEach(() => vi.unstubAllGlobals());

const bitmap = { width: SIZE.width, height: SIZE.height } as unknown as ImageBitmap;
const run = () =>
  colorReplacement({ size: SIZE, bitmap } as unknown as ProcessorToolParams)({
    ...defaultSettings['color-replacement'],
    sampleColor: { r: 255, g: 255, b: 255, a: 255 },
    color: '#ff0000',
    points: [{ x: 1, y: 1 }],
    lineWidth: 4,
  } as never);

describe('Color Replacement processor surfaces', () => {
  it('gives the readback surface back before it makes the output, and keeps the output', () => {
    const [output] = run() as unknown as [Fake];

    expect(events).toEqual(['make 1', 'release 1', 'make 2']);
    expect([output.id, output.width, output.height]).toEqual([2, SIZE.width, SIZE.height]);
  });

  it('answers a refused readback with a live copy of the layer, made after the readback surface is gone', () => {
    fail = 'read';

    const [output] = run() as unknown as [Fake];

    expect(events).toEqual(['make 1', 'release 1', 'make 2']);
    expect(output.width).toBe(SIZE.width);
  });

  it.each(['context', 'put', 'draw'] as const)(
    'gives the output back when %s fails, and reports that failure',
    (at) => {
      fail = at;

      expect(run).toThrow(at === 'context' ? TypeError : `${at} failed`);

      expect(events).toEqual(['make 1', 'release 1', 'make 2', 'release 2']);
      expect(surfaces.map(({ width, height }) => [width, height])).toEqual([
        [0, 0],
        [0, 0],
      ]);
    }
  );
});
