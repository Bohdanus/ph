import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { spotHealing, type SpotHealingToolArgs } from '../spotHealing.ts';
import { solvePoissonCorrection } from '../../util/poisson-blend.ts';
import { fullCopySpotHeal } from './spot-heal-full-copy-oracle.ts';
import type { Point, Size } from '../../contexts/general-types.ts';

// Passes every call through; the negative control replaces one to reach the donor just before it is read.
vi.mock('../../util/poisson-blend.ts', { spy: true });

const NativeBytes = Uint8ClampedArray;

/** Real pixel copies on read and write, like a canvas. */
class PixelCanvas {
  readonly pixels: Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
  readonly getImageData = vi.fn((_x: number, _y: number, width: number, height: number) => ({
    data: new Uint8ClampedArray(this.pixels),
    width,
    height,
  }));
  readonly putImageData = vi.fn((image: { data: Uint8ClampedArray }, _x: number, _y: number) =>
    this.pixels.set(image.data)
  );
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
  }
  getContext() {
    return {
      drawImage: (source: { pixels: Uint8ClampedArray }) => this.pixels.set(source.pixels),
      getImageData: this.getImageData,
      putImageData: this.putImageData,
    };
  }
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Noise with transparent, partly transparent and opaque pixels, so a wrong donor byte shows. */
const noise = (raster: Size, seed: number): Uint8ClampedArray => {
  const random = seeded(seed);
  const data = new Uint8ClampedArray(raster.width * raster.height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = random() * 256;
    data[i + 1] = random() * 256;
    data[i + 2] = random() * 256;
    const kind = random();
    data[i + 3] = kind < 0.1 ? 0 : kind < 0.6 ? 1 + random() * 253 : 255;
  }
  return data;
};

const stroke = (points: Point[], size: number, hardness = 50, opacity = 1): SpotHealingToolArgs => ({
  toolName: 'spot-healing',
  points,
  size,
  hardness,
  opacity,
});

function heal(input: Uint8ClampedArray, raster: Size, args: SpotHealingToolArgs): PixelCanvas {
  const bitmap = { ...raster, pixels: input, close: () => {} } as unknown as ImageBitmap;
  const [canvas] = spotHealing({ size: raster, bitmap })(args);
  return canvas as unknown as PixelCanvas;
}

/** Runs `work`, keeping every byte buffer it allocates through `Uint8ClampedArray`, in order. */
function recordingAllocations<T>(work: (allocations: Uint8ClampedArray[]) => T): T {
  const allocations: Uint8ClampedArray[] = [];
  class Recorded extends NativeBytes {
    constructor(...args: unknown[]) {
      super(...(args as [number]));
      // A view over an existing buffer (`subarray`) allocates nothing; a length or a copied source does.
      if (typeof args[0] === 'number' || ArrayBuffer.isView(args[0])) allocations.push(this);
    }
  }
  vi.stubGlobal('Uint8ClampedArray', Recorded);
  try {
    return work(allocations);
  } finally {
    vi.stubGlobal('Uint8ClampedArray', NativeBytes);
  }
}

const bytesOf = (a: Uint8ClampedArray) => Buffer.from(a.buffer, a.byteOffset, a.length);
const sameBytes = (a: Uint8ClampedArray, b: Uint8ClampedArray): boolean => bytesOf(a).equals(bytesOf(b));

/** Heals through the processor and the full-copy reference, returning the donor buffer the processor built. */
function compare(input: Uint8ClampedArray, raster: Size, args: SpotHealingToolArgs) {
  const original = new Uint8ClampedArray(input);
  const { canvas, allocations } = recordingAllocations((recorded) => ({
    canvas: heal(input, raster, args),
    allocations: recorded,
  }));
  // The canvas backing, the readback and, when a dab reaches the raster, the donor: nothing else, and the donor last.
  expect([2, 3]).toContain(allocations.length);
  expect(sameBytes(input, original)).toBe(true);
  expect(canvas.getImageData.mock.calls).toEqual([[0, 0, raster.width, raster.height]]);
  expect(canvas.putImageData.mock.calls.map(([, x, y]) => [x, y])).toEqual([[0, 0]]);
  return {
    donorBytes: allocations[2]?.length ?? 0,
    matches: sameBytes(canvas.pixels, fullCopySpotHeal(input, raster, args)),
    changed: !sameBytes(canvas.pixels, input),
  };
}

beforeEach(() => vi.stubGlobal('OffscreenCanvas', PixelCanvas));
afterEach(() => vi.unstubAllGlobals());

const raster: Size = { width: 96, height: 80 };

describe('spotHealing regional donor copy', () => {
  it.each<[string, SpotHealingToolArgs, Size | 'whole']>([
    ['a single dab', stroke([{ x: 48, y: 40 }], 20), { width: 39, height: 39 }],
    ['a fractional center and radius', stroke([{ x: 47.63, y: 39.21 }], 13.7, 35, 0.6), { width: 28, height: 28 }],
    [
      'overlapping repeated dabs',
      stroke(
        [
          { x: 30, y: 30 },
          { x: 50, y: 30 },
          { x: 30, y: 30 },
          { x: 50, y: 31 },
        ],
        16,
        100,
        0.3
      ),
      { width: 51, height: 32 },
    ],
    ['the top-left corner', stroke([{ x: 0, y: 0 }], 20), { width: 20, height: 20 }],
    ['the top-right corner', stroke([{ x: 95, y: 0 }], 20, 0), { width: 20, height: 20 }],
    ['the bottom-left corner', stroke([{ x: 0, y: 79 }], 20, 100), { width: 20, height: 20 }],
    ['the bottom-right corner', stroke([{ x: 95, y: 79 }], 20), { width: 20, height: 20 }],
    ['a center left of the raster, donors clamped', stroke([{ x: -4.5, y: 40 }], 20), { width: 15, height: 39 }],
    ['a center past the far corner, donors clamped', stroke([{ x: 99.25, y: 83 }], 20), { width: 16, height: 16 }],
    ['a dab that covers no pixel', stroke([{ x: 10.5, y: 10.5 }], 1), { width: 6, height: 6 }],
    ['a stroke wholly off the raster', stroke([{ x: -100, y: -100 }], 20), { width: 0, height: 0 }],
    ['a stroke off the right and bottom edges', stroke([{ x: 200, y: 200 }], 20), { width: 0, height: 0 }],
    [
      'a mixed stroke with one dab off the raster',
      stroke(
        [
          { x: -40, y: 40 },
          { x: 4, y: 40 },
        ],
        20
      ),
      { width: 24, height: 39 },
    ],
    [
      'widely separated centers',
      stroke(
        [
          { x: 2, y: 2 },
          { x: 93, y: 77 },
        ],
        8
      ),
      'whole',
    ],
    ['a tip larger than the raster', stroke([{ x: 48, y: 40 }], 500), 'whole'],
  ])('gives every byte of the full copy for %s', (_name, args, donor) => {
    const size = donor === 'whole' ? raster : donor;
    const result = compare(noise(raster, 11), raster, args);
    expect(result.matches).toBe(true);
    expect(result.donorBytes).toBe(size.width * size.height * 4);
  });

  it('gives every byte of the full copy over a fully transparent raster', () => {
    const result = compare(new Uint8ClampedArray(96 * 80 * 4), raster, stroke([{ x: 48, y: 40 }], 20));
    expect(result).toEqual({ donorBytes: 39 * 39 * 4, matches: true, changed: false });
  });

  it('gives every byte of the full copy across seeded rasters and strokes', () => {
    const random = seeded(2083);
    let regional = 0;
    let whole = 0;
    let none = 0;
    let changed = 0;
    for (let run = 0; run < 600; run++) {
      const size = { width: 1 + Math.floor(random() * 96), height: 1 + Math.floor(random() * 80) };
      const diameter = 1 + random() ** 2 * 100;
      const at = () => ({
        x: random() * (size.width + diameter) - diameter / 2,
        y: random() * (size.height + diameter) - diameter / 2,
      });
      const first = at();
      const points = [first];
      for (let more = Math.floor(random() * 3); more > 0; more--)
        points.push({ x: first.x + random() * 12 - 6, y: first.y + random() * 12 - 6 });
      const result = compare(noise(size, run), size, stroke(points, diameter, random() * 100, 1 - random()));
      expect(result.matches, `run ${run}`).toBe(true);
      if (result.donorBytes === 0) none++;
      else if (result.donorBytes < size.width * size.height * 4) regional++;
      else whole++;
      if (result.changed) changed++;
    }
    // The sweep is only evidence if it takes both paths and heals something.
    expect(regional).toBeGreaterThan(100);
    expect(whole).toBeGreaterThan(100);
    expect(none).toBeGreaterThan(0);
    expect(changed).toBeGreaterThan(300);
  });

  it('copies only the neighbourhood of a short stroke on a 12 MP raster', () => {
    const large = { width: 4000, height: 3000 };
    const input = noise(large, 12);
    const args = stroke(
      [
        { x: 2000, y: 1500 },
        { x: 2040, y: 1500 },
      ],
      20
    );
    const { bytes, canvas } = recordingAllocations((allocations) => {
      const healed = heal(input, large, args);
      return { bytes: allocations.map((buffer) => buffer.length), canvas: healed };
    });

    // The canvas backing, the readback, and a 79 x 39 donor where a second 48,000,000 bytes used to be.
    expect(bytes).toEqual([48_000_000, 48_000_000, 79 * 39 * 4]);
    expect(canvas.getImageData.mock.calls).toEqual([[0, 0, 4000, 3000]]);
    expect(canvas.putImageData.mock.calls.map(([, x, y]) => [x, y])).toEqual([[0, 0]]);
    expect(sameBytes(canvas.pixels, fullCopySpotHeal(input, large, args))).toBe(true);
  });

  // Negative control. Blanking one edge of the donor is what a region one pixel short on that side would
  // read there, and only the Poisson border samples reach that far.
  it.each<[string, number, (x: number, y: number, side: number) => boolean]>([
    ['left', 40.9, (x) => x === 0],
    ['top', 40.9, (_x, y) => y === 0],
    ['right', 40.1, (x, _y, side) => x === side - 1],
    ['bottom', 40.1, (_x, y, side) => y === side - 1],
  ])('stops matching when the donor is one pixel short on the %s', async (_name, center, onEdge) => {
    const { solvePoissonCorrection: solve } =
      await vi.importActual<typeof import('../../util/poisson-blend.ts')>('../../util/poisson-blend.ts');
    const input = noise(raster, 11);
    const args = stroke([{ x: center, y: center }], 10, 100);
    const side = 21;
    const expected = fullCopySpotHeal(input, raster, args);

    const healed = recordingAllocations((allocations) => {
      vi.mocked(solvePoissonCorrection).mockImplementationOnce((problem) => {
        const donor = allocations[2];
        expect(donor).toHaveLength(side * side * 4);
        for (let y = 0; y < side; y++)
          for (let x = 0; x < side; x++)
            if (onEdge(x, y, side)) donor.fill(0, (y * side + x) * 4, (y * side + x + 1) * 4);
        return solve(problem);
      });
      return heal(input, raster, args).pixels;
    });

    expect(sameBytes(heal(input, raster, args).pixels, expected)).toBe(true);
    expect(sameBytes(healed, expected)).toBe(false);
  });
});
