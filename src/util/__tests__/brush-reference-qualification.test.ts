import { describe, expect, it } from 'vitest';
import { brushDabCenters, stampBrushStroke, type BrushTipSettings } from '../brush-engine.ts';
import type { Point, Size } from '../../contexts/general-types.ts';
import type { Rgba } from '../pixels.ts';

// These are analytic reference cases for the current shared dab engine, not Photoshop or
// the mounted Brush/Pencil renderer. No production change is authorized by this fixture.
const foreground: Rgba = { r: 200, g: 80, b: 30, a: 255 };
const transparent = [0, 0, 0, 0];
const partial = [20, 40, 120, 128];
const createBuffer = ({ width, height }: Size, rgba: number[]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < data.length; offset += 4) data.set(rgba, offset);
  return data;
};
const pixel = (data: Uint8ClampedArray, size: Size, x: number, y: number) => {
  const offset = (y * size.width + x) * 4;
  return Array.from(data.subarray(offset, offset + 4));
};
const settings = (overrides: Partial<BrushTipSettings> = {}): BrushTipSettings => ({
  size: 20,
  hardness: 100,
  opacity: 0.25,
  spacing: 25,
  ...overrides,
});

// For opaque source and 1/4 dab opacity, exact rational straight-alpha source-over
// after one dab on destination D=(d,a) gives A=(255+3a)/4 and C=(255s+3ad)/(255+3a).
// Round each channel to the nearest byte (ties to even) before the next dab. These
// literals are independently calculated from that recurrence, not from blendPixel.
const transparentByHits = [transparent, [200, 80, 30, 64], [200, 80, 30, 112], [200, 80, 30, 148], [200, 80, 30, 175]];
const partialByHits = [partial, [92, 56, 84, 160], [129, 64, 65, 184], [151, 69, 54, 202], [166, 72, 47, 215]];

const paths = [
  {
    name: 'horizontal',
    coarse: [
      { x: 10, y: 12 },
      { x: 22, y: 12 },
    ],
    subdivided: [
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 14, y: 12 },
      { x: 18, y: 12 },
      { x: 22, y: 12 },
    ],
    centers: [
      { x: 10, y: 12 },
      { x: 15, y: 12 },
      { x: 20, y: 12 },
      { x: 22, y: 12 },
    ],
  },
  {
    name: 'fractional 3-4-5 diagonal',
    coarse: [
      { x: 8.5, y: 8.5 },
      { x: 16, y: 18.5 },
    ],
    subdivided: [
      { x: 8.5, y: 8.5 },
      { x: 10, y: 10.5 },
      { x: 14.5, y: 16.5 },
      { x: 16, y: 18.5 },
    ],
    centers: [
      { x: 8.5, y: 8.5 },
      { x: 11.5, y: 12.5 },
      { x: 14.5, y: 16.5 },
      { x: 16, y: 18.5 },
    ],
  },
];

describe('PEWORK-1297 shared dab engine reference', () => {
  it.each(paths)(
    'matches every RGBA byte on transparent and partial-alpha targets: $name',
    ({ coarse, subdivided, centers }) => {
      const size = { width: 40, height: 33 };
      const tip = settings();
      // Diameter 20, step 5: three regular centers then the off-grid forced endpoint.
      expect(brushDabCenters(coarse, tip.size, tip.spacing, false)).toEqual(centers.slice(0, -1));
      for (const path of [coarse, subdivided]) {
        expect(brushDabCenters(path, tip.size, tip.spacing)).toEqual(centers);
        for (const table of [transparentByHits, partialByHits]) {
          const rendered = createBuffer(size, table[0]);
          stampBrushStroke(rendered, size, path, tip, foreground);
          const expected = new Uint8ClampedArray(rendered.length);
          const observedHitCounts = new Set<number>();
          for (let y = 0; y < size.height; y++) {
            for (let x = 0; x < size.width; x++) {
              // Known centers, squared distance and half-open radius: no sampler or blend helper is
              // invoked by this oracle. Zero-hit destination pixels must remain byte-identical.
              const hits = centers.filter((center) => (x - center.x) ** 2 + (y - center.y) ** 2 < 100).length;
              observedHitCounts.add(hits);
              expected.set(table[hits], (y * size.width + x) * 4);
            }
          }
          expect([...observedHitCounts].sort()).toEqual([0, 1, 2, 3, 4]);
          expect(rendered).toEqual(expected);
        }
      }
    }
  );

  it.each([
    { diameter: 1, center: { x: 8, y: 8 }, hardness: 100, count: 1, alpha: 255 },
    { diameter: 1, center: { x: 8.5, y: 8.5 }, hardness: 100, count: 0, alpha: 0 },
    { diameter: 3, center: { x: 8.5, y: 8.5 }, hardness: 0, count: 4, alpha: 139 },
    { diameter: 3, center: { x: 8.5, y: 8.5 }, hardness: 50, count: 4, alpha: 255 },
    { diameter: 3, center: { x: 8.5, y: 8.5 }, hardness: 100, count: 4, alpha: 255 },
  ])('qualifies integer-grid taps: $diameter px, $center, hardness $hardness', (fixture) => {
    const size = { width: 17, height: 17 };
    const data = createBuffer(size, transparent);
    stampBrushStroke(
      data,
      size,
      [fixture.center],
      settings({ size: fixture.diameter, hardness: fixture.hardness, opacity: 1 }),
      foreground
    );
    // The four nearest lattice points for a half-pixel center are sqrt(1/2) away.
    // With diameter 1 none lies inside r=0.5. With r=1.5 the next nearest is sqrt(2.5)
    // and is excluded; hardness 0 gives 255*cos²(pi*sqrt(1/2)/3) = 139 after rounding.
    const expectedCoordinates =
      fixture.count === 4
        ? [
            { x: 8, y: 8 },
            { x: 9, y: 8 },
            { x: 8, y: 9 },
            { x: 9, y: 9 },
          ]
        : fixture.count === 1
          ? [{ x: 8, y: 8 }]
          : [];
    const expected = createBuffer(size, transparent);
    for (const { x, y } of expectedCoordinates) {
      expected.set([foreground.r, foreground.g, foreground.b, fixture.alpha], (y * size.width + x) * 4);
    }
    expect(data).toEqual(expected);
  });

  it.each([
    { hardness: 0, alpha: [255, 128, 24, 0] },
    { hardness: 50, alpha: [255, 255, 88, 0] },
    { hardness: 100, alpha: [255, 255, 255, 0] },
  ])('qualifies a 20px radial cross-section at hardness $hardness', ({ hardness, alpha }) => {
    const size = { width: 25, height: 25 };
    const center = { x: 12, y: 12 };
    const data = createBuffer(size, transparent);
    stampBrushStroke(data, size, [center], settings({ hardness, opacity: 1 }), foreground);
    // At distances 0, 5, 8, 10 from the center, the analytic cosine-squared coefficients
    // (or hard-core plateau) give the expected alpha. Both signed axes must agree.
    const offsets = [0, 5, 8, 10];
    for (const axis of ['x', 'y'] as const) {
      for (const direction of [-1, 1]) {
        for (const [index, distance] of offsets.entries()) {
          const point: Point = { ...center, [axis]: center[axis] + direction * distance };
          expect(pixel(data, size, point.x, point.y)).toEqual(
            alpha[index] === 0 ? transparent : [foreground.r, foreground.g, foreground.b, alpha[index]]
          );
        }
      }
    }
  });

  it('distinguishes a continuous retrace from two separately finished strokes at their shared endpoint', () => {
    const size = { width: 17, height: 11 };
    const start = { x: 4, y: 5 };
    const turn = { x: 12, y: 5 };
    const tip = settings({ size: 4, spacing: 100, opacity: 0.5 });
    const continuous = createBuffer(size, transparent);
    const separate = createBuffer(size, transparent);
    stampBrushStroke(continuous, size, [start, turn, start], tip, foreground);
    stampBrushStroke(separate, size, [start, turn], tip, foreground);
    stampBrushStroke(separate, size, [turn, start], tip, foreground);
    // Continuous centers 4,8,12,8,4 hit the turnaround once; separate strokes both
    // hit it. Source-over on alpha 128 with 50% coverage yields alpha 192.
    for (const x of [4, 8]) {
      expect(pixel(continuous, size, x, 5)).toEqual([200, 80, 30, 192]);
      expect(pixel(separate, size, x, 5)).toEqual([200, 80, 30, 192]);
    }
    expect(pixel(continuous, size, 12, 5)).toEqual([200, 80, 30, 128]);
    expect(pixel(separate, size, 12, 5)).toEqual([200, 80, 30, 192]);
    // Adjacent diameter-spaced discs meet at the excluded rim, leaving a gap.
    expect(pixel(continuous, size, 6, 5)).toEqual(transparent);
    expect(pixel(separate, size, 6, 5)).toEqual(transparent);
  });
});
