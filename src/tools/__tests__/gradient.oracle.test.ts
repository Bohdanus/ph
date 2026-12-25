/**
 * The five gradient types against an independent oracle, plus the exact-seam and corner pins the in-tree tests leave to
 * a one-level tolerance.
 *
 * The oracle never uses the processor's own cross/dot algebra. It expresses each pixel in the drag's own frame
 * (`along` and `across` as lengths, by projecting on the unit vector), takes the angle with `atan2` in that frame and
 * blends in float64, so only the stated definitions are shared:
 *   - every shape is sampled at the pixel's integer lattice point (x, y), as Linear and Radial always were;
 *   - Angle turns counterclockwise on screen from the drag direction; the drag ray itself and the start point are the
 *     first colour;
 *   - Reflected is the linear ramp mirrored about the start;
 *   - Diamond is |along| + |across| in the drag's own frame, so the end of the drag is a corner of a square turned with it;
 *   - Reverse swaps the stops; opacity and selection coverage scale the source alpha of a normal source-over blend.
 * The processor rounds once into a byte, so the allowed distance is half a level.
 *
 * Seeded and cheap: the default sweep is a few thousand pixels. Set GRADIENT_ORACLE_DRAGS to run a larger one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gradient, type GradientToolArgs, type GradientType } from '../gradient.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';
import { createSelectionAlphaMask } from '../../util/selection.ts';

type Rgba = readonly [number, number, number, number];
type Pt = { x: number; y: number };

/** A canvas that keeps real bytes, so the processor's own read-back and write-back are the ones under test. */
class BytesCanvas {
  static instances: BytesCanvas[] = [];
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
  private readonly context: Pick<CanvasRenderingContext2D, 'drawImage' | 'getImageData' | 'putImageData'>;

  constructor(width: number, height: number) {
    this.width = Math.max(1, Math.ceil(width));
    this.height = Math.max(1, Math.ceil(height));
    this.data = new Uint8ClampedArray(this.width * this.height * 4);
    this.context = {
      drawImage: ((source: { data?: Uint8ClampedArray }) => {
        if (source.data) this.data.set(source.data.subarray(0, this.data.length));
      }) as unknown as CanvasRenderingContext2D['drawImage'],
      getImageData: ((_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(this.data),
        width: w,
        height: h,
        colorSpace: 'srgb',
      })) as unknown as CanvasRenderingContext2D['getImageData'],
      putImageData: ((image: { data: Uint8ClampedArray }) => {
        this.data.set(image.data.subarray(0, this.data.length));
      }) as unknown as CanvasRenderingContext2D['putImageData'],
    };
    BytesCanvas.instances.push(this);
  }

  getContext() {
    return this.context;
  }
}

beforeEach(() => {
  BytesCanvas.instances = [];
  vi.stubGlobal('OffscreenCanvas', BytesCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const ALL_TYPES: readonly GradientType[] = ['linear', 'radial', 'angle', 'reflected', 'diamond'];

/** Seeded generator (mulberry32), so a failure names a drag that can be replayed. */
const seeded = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
};

const hexOf = (rgb: readonly number[]) => `#${rgb.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;

const run = (width: number, height: number, source: Uint8ClampedArray, args: GradientToolArgs): Uint8ClampedArray => {
  const bitmap = { width, height, data: new Uint8ClampedArray(source) } as unknown as BitmapSource;
  const [canvas] = gradient({ bitmap, size: { width, height } })(args) as unknown as BytesCanvas[];
  return canvas!.data;
};

const flat = (width: number, height: number, fill: Rgba): Uint8ClampedArray => {
  const bytes = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) bytes.set(fill, index * 4);
  return bytes;
};

/** The ramp position of the pixel at lattice point (x, y), worked out in the drag's own frame. */
const oraclePosition = (type: GradientType, from: Pt, to: Pt, x: number, y: number): number | null => {
  const length = Math.hypot(to.x - from.x, to.y - from.y);
  const ux = (to.x - from.x) / length;
  const uy = (to.y - from.y) / length;
  const rx = x - from.x;
  const ry = y - from.y;
  const along = (rx * ux + ry * uy) / length;
  const across = (-rx * uy + ry * ux) / length;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));

  switch (type) {
    case 'linear':
      return clamp(along);
    case 'radial':
      return clamp(Math.hypot(rx, ry) / length);
    case 'reflected':
      return clamp(Math.abs(along));
    case 'diamond':
      return clamp(Math.abs(along) + Math.abs(across));
    case 'angle': {
      if (rx === 0 && ry === 0) return 0;
      // Screen y points down, so a counterclockwise turn is a DEcreasing atan2 angle.
      const turn = (Math.atan2(uy, ux) - Math.atan2(ry, rx)) / (2 * Math.PI);
      const wrapped = turn - Math.floor(turn);
      // Within a micro-turn of the start ray, which colour wins is a rounding question the exact-seam test settles.
      return wrapped < 1e-9 || wrapped > 1 - 1e-9 ? null : wrapped;
    }
  }
};

type Drag = { from: Pt; to: Pt };

const randomDrag = (random: () => number, width: number, height: number): Drag => {
  const point = (): Pt => ({ x: (random() * 4 - 1.5) * width, y: (random() * 4 - 1.5) * height });
  const from = point();
  const shape = Math.floor(random() * 5);
  if (shape === 0) return { from, to: { x: from.x + 1, y: from.y } };
  if (shape === 1) return { from, to: { x: from.x + (random() < 0.5 ? 1 : -1) * random() * 30, y: from.y } };
  if (shape === 2) return { from, to: { x: from.x, y: from.y + (random() < 0.5 ? 1 : -1) * random() * 30 } };
  if (shape === 3) {
    const reach = (random() < 0.5 ? 1 : -1) * (1 + random() * 25);
    return { from, to: { x: from.x + reach, y: from.y + (random() < 0.5 ? reach : -reach) } };
  }
  return { from, to: point() };
};

const randomStop = (random: () => number): readonly [number, number, number] => [
  Math.floor(random() * 256),
  Math.floor(random() * 256),
  Math.floor(random() * 256),
];

const DRAGS_PER_CASE = Number(process.env.GRADIENT_ORACLE_DRAGS ?? 12);

describe('the five gradient types against an independent oracle', () => {
  it.each(ALL_TYPES.flatMap((type) => [false, true].map((reverse) => [type, reverse] as const)))(
    '%s, reverse %s: every pixel is within half a level of float64 arithmetic',
    (type, reverse) => {
      const random = seeded(1299 + ALL_TYPES.indexOf(type) * 2 + Number(reverse));
      const width = 24;
      const height = 20;
      let worst = 0;
      let worstCase = '';
      let compared = 0;

      for (let index = 0; index < DRAGS_PER_CASE; index++) {
        const { from, to } = randomDrag(random, width, height);
        const stopA = randomStop(random);
        const stopB = randomStop(random);
        const alpha = [1, 0.5, 0.25, random()][index % 4]!;
        const translucentSource = index % 3 === 1;
        const source = new Uint8ClampedArray(width * height * 4);
        for (let offset = 0; offset < source.length; offset++) source[offset] = Math.floor(random() * 256);
        if (!translucentSource) for (let pixel = 0; pixel < width * height; pixel++) source[pixel * 4 + 3] = 255;

        // A hard-edged and a feathered selection exercise the per-pixel coverage; the mask itself is production's.
        const selection =
          index % 3 === 0
            ? undefined
            : {
                points: [
                  [
                    { x: 3, y: 2 },
                    { x: 20, y: 3 },
                    { x: 14, y: 17 },
                  ],
                ],
                featherRadius: index % 2 ? 2 : 0,
                antiAlias: true,
              };
        const coverage = selection ? createSelectionAlphaMask(selection, { width, height }, selection) : null;
        // A mask that is empty or full would leave the coverage arithmetic below untested.
        if (coverage) {
          expect(coverage.some((value) => value === 0)).toBe(true);
          expect(coverage.some((value) => value > 0)).toBe(true);
        }

        const actual = run(width, height, source, {
          toolName: 'gradient',
          type,
          from,
          to,
          colorA: hexOf(stopA),
          colorB: hexOf(stopB),
          alpha,
          ...(reverse ? { reverse: true as const } : {}),
          ...(selection ? { selection } : {}),
        });
        const first = reverse ? stopB : stopA;
        const second = reverse ? stopA : stopB;

        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const position = oraclePosition(type, from, to, x, y);
            if (position === null) continue;
            const offset = (y * width + x) * 4;
            const sourceAlpha = Math.min(1, alpha * (coverage ? coverage[y * width + x]! / 255 : 1));
            const backAlpha = source[offset + 3]! / 255;
            const outAlpha = sourceAlpha + backAlpha * (1 - sourceAlpha);
            const expected =
              sourceAlpha > 0
                ? [
                    ...[0, 1, 2].map((channel) => {
                      const ramp = first[channel]! + (second[channel]! - first[channel]!) * position;
                      return (
                        (ramp * sourceAlpha + source[offset + channel]! * backAlpha * (1 - sourceAlpha)) / outAlpha
                      );
                    }),
                    outAlpha * 255,
                  ]
                : [...source.subarray(offset, offset + 4)];
            for (let channel = 0; channel < 4; channel++) {
              const distance = Math.abs(actual[offset + channel]! - expected[channel]!);
              compared++;
              if (distance > worst) {
                worst = distance;
                worstCase = JSON.stringify({
                  from,
                  to,
                  x,
                  y,
                  channel,
                  got: actual[offset + channel],
                  want: expected[channel],
                });
              }
            }
          }
        }
      }

      expect(compared).toBeGreaterThan(DRAGS_PER_CASE * 24 * 20 * 4 * 0.9);
      expect(worst, worstCase).toBeLessThanOrEqual(0.5 + 1e-6);
    }
  );
});

describe('exact pins on the lattice', () => {
  const RED = '#ff0000';
  const BLUE = '#0000ff';
  const stops = { colorA: RED, colorB: BLUE, alpha: 1 } as const;

  const paint = (width: number, height: number, type: GradientType, from: Pt, to: Pt, reverse = false) =>
    run(width, height, flat(width, height, [10, 20, 30, 255]), {
      toolName: 'gradient',
      type,
      from,
      to,
      ...stops,
      ...(reverse ? { reverse: true as const } : {}),
    });

  it('Angle: every pixel on the start ray is exactly the first colour and the opposite ray is the exact midpoint, for every integer drag in a window', () => {
    const size = 6;
    const window = [-1, 0, 1, 2, 3, 4, 5];
    let rays = 0;

    for (const fromX of window) {
      for (const fromY of window) {
        for (const toX of window) {
          for (const toY of window) {
            if (fromX === toX && fromY === toY) continue;
            const bytes = paint(size, size, 'angle', { x: fromX, y: fromY }, { x: toX, y: toY });
            for (let y = 0; y < size; y++) {
              for (let x = 0; x < size; x++) {
                // Integers, so these two products are exact.
                const cross = (x - fromX) * (toY - fromY) - (y - fromY) * (toX - fromX);
                const dot = (x - fromX) * (toX - fromX) + (y - fromY) * (toY - fromY);
                const offset = (y * size + x) * 4;
                const pixel = [...bytes.subarray(offset, offset + 3)];
                if (cross === 0 && dot >= 0) {
                  rays++;
                  if (pixel.join() !== '255,0,0') {
                    throw new Error(`start ray pixel ${x},${y} of ${fromX},${fromY} -> ${toX},${toY} is ${pixel}`);
                  }
                } else if (cross === 0) {
                  // Half a turn: 127.5 per channel, which the byte store rounds to even.
                  if (pixel.join() !== '128,0,128') {
                    throw new Error(`opposite ray pixel ${x},${y} of ${fromX},${fromY} -> ${toX},${toY} is ${pixel}`);
                  }
                }
              }
            }
          }
        }
      }
    }

    expect(rays).toBeGreaterThan(5000);
  });

  it('Angle: a rightward drag reads 1/4 turn straight up, 1/2 to the left and 3/4 straight down', () => {
    const bytes = paint(9, 9, 'angle', { x: 4, y: 4 }, { x: 8, y: 4 });
    const at = (x: number, y: number) => [...bytes.subarray((y * 9 + x) * 4, (y * 9 + x) * 4 + 3)].join();

    expect(at(4, 0)).toBe('191,0,64');
    expect(at(0, 4)).toBe('128,0,128');
    expect(at(4, 8)).toBe('64,0,191');
    expect(at(8, 4)).toBe('255,0,0');
  });

  it('Diamond: the drag end and the corner turned a quarter either way are the second colour, whatever the drag direction', () => {
    // d = (6, 8), |d| = 10, a quarter turn of d is (-8, 6). Edges of the turned square are 10 from the start in the
    // |along| + |across| metric, so the four corners and the mid-edge points are the second colour.
    const from = { x: 12, y: 12 };
    const bytes = paint(30, 30, 'diamond', from, { x: 18, y: 20 });
    const at = (x: number, y: number) => [...bytes.subarray((y * 30 + x) * 4, (y * 30 + x) * 4 + 3)].join();

    expect(at(18, 20)).toBe('0,0,255');
    expect(at(6, 4)).toBe('0,0,255');
    expect(at(4, 18)).toBe('0,0,255');
    expect(at(20, 6)).toBe('0,0,255');
    // Half way along the drag: |along| = 0.5.
    expect(at(15, 16)).toBe('128,0,128');
    // Half a quarter turn plus half the drag: (d + d perpendicular) / 2 = (-1, 7) is on the edge between two corners.
    expect(at(11, 19)).toBe('0,0,255');
  });

  it('Reflected: the ramp is symmetric about the start along the drag and the start pixel is the first colour', () => {
    const bytes = paint(17, 1, 'reflected', { x: 8, y: 0 }, { x: 12, y: 0 });
    const reds = Array.from({ length: 17 }, (_, x) => bytes[x * 4]);

    expect(reds[8]).toBe(255);
    for (let step = 1; step <= 8; step++) expect(reds[8 - step], `step ${step}`).toBe(reds[8 + step]);
    expect(reds.slice(8, 13)).toEqual([255, 191, 128, 64, 0]);
  });

  it('every type: pixel (x, y) is sampled at the lattice point (x, y), not at the pixel centre', () => {
    // Reflected, start at x = 2, length 4: pixel 0 is 2 away (t = 1/2), pixel 1 is 1 away, pixel 2 is on the start.
    const reflected = paint(9, 1, 'reflected', { x: 2, y: 0 }, { x: 6, y: 0 });
    expect(Array.from({ length: 5 }, (_, x) => reflected[x * 4])).toEqual([128, 191, 255, 191, 128]);
    // Linear: pixel 4 of a 0 -> 8 drag is exactly half way.
    const linear = paint(9, 1, 'linear', { x: 0, y: 0 }, { x: 8, y: 0 });
    expect(linear[4 * 4]).toBe(128);
  });

  it.each(ALL_TYPES)(
    '%s: Reverse paints the bytes of the swapped stops, and undefined is no Reverse at all',
    (type) => {
      const from = { x: 3.25, y: 4.5 };
      const to = { x: 17.5, y: 9.25 };
      const plain = paint(20, 14, type, from, to);
      const reversed = paint(20, 14, type, from, to, true);
      const swapped = run(20, 14, flat(20, 14, [10, 20, 30, 255]), {
        toolName: 'gradient',
        type,
        from,
        to,
        colorA: BLUE,
        colorB: RED,
        alpha: 1,
      });
      const unset = run(20, 14, flat(20, 14, [10, 20, 30, 255]), {
        toolName: 'gradient',
        type,
        from,
        to,
        ...stops,
        reverse: undefined,
      });

      expect(Array.from(reversed)).toEqual(Array.from(swapped));
      expect(Array.from(unset)).toEqual(Array.from(plain));
      expect(Array.from(reversed)).not.toEqual(Array.from(plain));
    }
  );
});

describe('drags the processor refuses', () => {
  const source = flat(6, 5, [10, 20, 30, 255]);
  const REFUSED: readonly (readonly [string, Pt, Pt])[] = [
    ['zero length', { x: 2, y: 2 }, { x: 2, y: 2 }],
    ['negative zero length', { x: -0, y: 0 }, { x: 0, y: -0 }],
    ['a NaN start', { x: Number.NaN, y: 1 }, { x: 4, y: 4 }],
    ['a NaN end', { x: 1, y: 1 }, { x: 4, y: Number.NaN }],
    ['an infinite start', { x: Number.POSITIVE_INFINITY, y: 1 }, { x: 4, y: 4 }],
    ['an infinite end', { x: 1, y: 1 }, { x: Number.NEGATIVE_INFINITY, y: 4 }],
    ['a length that overflows in the difference', { x: -1e308, y: 0 }, { x: 1e308, y: 0 }],
    ['a length that overflows when squared', { x: 0, y: 0 }, { x: 1e160, y: 1e160 }],
  ];

  it.each(ALL_TYPES.flatMap((type) => REFUSED.map(([name, from, to]) => [type, name, from, to] as const)))(
    '%s: %s leaves every byte as it was',
    (type, _name, from, to) => {
      const bytes = run(6, 5, source, {
        toolName: 'gradient',
        type,
        from,
        to,
        colorA: '#ff0000',
        colorB: '#0000ff',
        alpha: 1,
      });

      expect(Array.from(bytes)).toEqual(Array.from(source));
    }
  );
});
