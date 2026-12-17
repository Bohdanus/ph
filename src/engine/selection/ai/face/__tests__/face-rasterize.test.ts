import { describe, expect, it } from 'vitest';
import type { Point } from '../../../../../contexts/general-types.ts';
import { decodeRasterSelectionMask, isRasterSelectionPixelSelected } from '../../../../../util/selection-mask.ts';
import { polygonCoverageFloat, quantizeCoverage, rasterizeCoverage, thresholdCoverage } from '../rasterize.ts';
import type { CoverageMask } from '../types.ts';
import { oracleCoverage } from './coverage-oracle.ts';
import { ellipsePoints, prng } from './face-fixtures.ts';

/** Expand a positioned float coverage result to the full document for comparison. */
function fullFloat(polygon: readonly Point[], width: number, height: number): Float64Array {
  const out = new Float64Array(width * height);
  const result = polygonCoverageFloat(polygon, width, height);
  if (!result) return out;
  for (let y = 0; y < result.height; y += 1) {
    for (let x = 0; x < result.width; x += 1) {
      out[(result.y + y) * width + result.x + x] = result.coverage[y * result.width + x]!;
    }
  }
  return out;
}

function full8(mask: CoverageMask | null, width: number, height: number): number[] {
  const out = Array.from({ length: width * height }, () => 0);
  if (!mask) return out;
  for (let y = 0; y < mask.height; y += 1) {
    for (let x = 0; x < mask.width; x += 1) out[(mask.y + y) * width + mask.x + x] = mask.coverage[y * mask.width + x]!;
  }
  return out;
}

const rect = (x0: number, y0: number, x1: number, y1: number): Point[] => [
  { x: x0, y: y0 },
  { x: x1, y: y0 },
  { x: x1, y: y1 },
  { x: x0, y: y1 },
];

describe('oval rasterizer: hand-computed fixtures', () => {
  it('rectangle (1.25, 0.5)-(3.75, 2.5) on 5 x 3: exact fractional coverage', () => {
    // Columns 1..3 are covered 0.75, 1, 0.75; rows 0..2 are covered 0.5, 1, 0.5.
    const expected = [
      [0, 0.375, 0.5, 0.375, 0],
      [0, 0.75, 1, 0.75, 0],
      [0, 0.375, 0.5, 0.375, 0],
    ].flat();
    expect([...fullFloat(rect(1.25, 0.5, 3.75, 2.5), 5, 3)]).toEqual(expected);
    // round(0.375 * 255) = 96, round(0.5 * 255) = 128, round(0.75 * 255) = 191.
    const eight = [
      [0, 96, 128, 96, 0],
      [0, 191, 255, 191, 0],
      [0, 96, 128, 96, 0],
    ].flat();
    expect(full8(rasterizeCoverage(rect(1.25, 0.5, 3.75, 2.5), 5, 3, null), 5, 3)).toEqual(eight);
    const mask = rasterizeCoverage(rect(1.25, 0.5, 3.75, 2.5), 5, 3, null)!;
    expect([mask.x, mask.y, mask.width, mask.height]).toEqual([1, 0, 3, 3]);
  });

  it('right triangle (0,0)-(2,0)-(0,2): 1, 0.5, 0.5, 0', () => {
    expect([
      ...fullFloat(
        [
          { x: 0, y: 0 },
          { x: 2, y: 0 },
          { x: 0, y: 2 },
        ],
        2,
        2
      ),
    ]).toEqual([1, 0.5, 0.5, 0]);
  });

  it('thin triangle (0,0)-(4,0)-(0,1): 7/8, 5/8, 3/8, 1/8 and their 8-bit values', () => {
    const tri = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 0, y: 1 },
    ];
    const float = fullFloat(tri, 4, 1);
    [7 / 8, 5 / 8, 3 / 8, 1 / 8].forEach((value, i) => expect(float[i]).toBeCloseTo(value, 14));
    expect(full8(rasterizeCoverage(tri, 4, 1, null), 4, 1)).toEqual([223, 159, 96, 32]);
  });

  it('is independent of winding direction', () => {
    const oval = ellipsePoints({ cx: 10.3, cy: 9.7, rx: 6.2, ry: 8.1 });
    expect(full8(rasterizeCoverage([...oval].reverse(), 24, 24, null), 24, 24)).toEqual(
      full8(rasterizeCoverage(oval, 24, 24, null), 24, 24)
    );
  });
});

describe('oval rasterizer: independent per-pixel oracle', () => {
  it('matches the clip-and-shoelace oracle on synthetic ovals and random star polygons, including off-document', () => {
    const random = prng(26);
    for (let trial = 0; trial < 60; trial += 1) {
      const width = 8 + Math.floor(random() * 24);
      const height = 8 + Math.floor(random() * 24);
      let polygon: Point[];
      if (trial % 2 === 0) {
        polygon = ellipsePoints({
          cx: random() * width,
          cy: random() * height,
          rx: 1 + random() * width * 0.6,
          ry: 1 + random() * height * 0.6,
        });
      } else {
        const cx = random() * width;
        const cy = random() * height;
        const n = 3 + Math.floor(random() * 20);
        polygon = Array.from({ length: n }, (_, k) => {
          const theta = (2 * Math.PI * k) / n;
          const r = 0.5 + random() * Math.max(width, height) * 0.7;
          return { x: cx + r * Math.cos(theta), y: cy + r * Math.sin(theta) };
        });
      }
      const ours = fullFloat(polygon, width, height);
      const oracle = oracleCoverage(polygon, width, height);
      for (let i = 0; i < ours.length; i += 1) {
        expect(Math.abs(ours[i]! - oracle[i]!), `trial ${trial} pixel ${i}`).toBeLessThan(1e-9);
      }
      const eight = full8(rasterizeCoverage(polygon, width, height, null), width, height);
      for (let i = 0; i < eight.length; i += 1) {
        expect(Math.abs(eight[i]! - quantizeCoverage(oracle[i]!)), `trial ${trial} pixel ${i}`).toBeLessThanOrEqual(
          Math.abs(oracle[i]! * 255 - Math.round(oracle[i]! * 255)) > 0.4999 ? 1 : 0
        );
      }
    }
  });

  it('keeps the mask inside the document and bounds it to the clipped polygon', () => {
    const mask = rasterizeCoverage(rect(-5, -5, 3.5, 2.5), 10, 10, null)!;
    expect([mask.x, mask.y, mask.width, mask.height]).toEqual([0, 0, 4, 3]);
    expect(rasterizeCoverage(rect(11, 11, 20, 20), 10, 10, null)).toBeNull();
    expect(rasterizeCoverage(rect(0, 0, 10, 10), 5000, 5000, null)).toBeNull(); // over MAX_RASTER_SELECTION_PIXELS
    expect(
      rasterizeCoverage(
        [
          { x: Number.NaN, y: 0 },
          { x: 1, y: 0 },
          { x: 0, y: 1 },
        ],
        4,
        4,
        null
      )
    ).toBeNull();
  });
});

describe('transparent-area rule and the apply threshold', () => {
  it('zeroes coverage exactly where the document alpha is 0 and keeps it elsewhere', () => {
    const polygon = rect(0.5, 0.5, 3.5, 3.5);
    const alpha = new Uint8Array(16).fill(255);
    alpha[5] = 0; // (1, 1), fully inside the polygon
    alpha[0] = 0; // (0, 0), partly covered
    alpha[6] = 1; // nearly transparent: geometry is kept
    const plain = full8(rasterizeCoverage(polygon, 4, 4, null), 4, 4);
    const withAlpha = full8(rasterizeCoverage(polygon, 4, 4, { width: 4, height: 4, data: alpha }), 4, 4);
    for (let i = 0; i < 16; i += 1) expect(withAlpha[i], `pixel ${i}`).toBe(alpha[i] === 0 ? 0 : plain[i]);
    expect(plain[5]).toBe(255);
    expect(rasterizeCoverage(polygon, 4, 4, { width: 3, height: 4, data: new Uint8Array(12) })).toBeNull();
    expect(rasterizeCoverage(polygon, 4, 4, { width: 4, height: 4, data: new Uint8Array(16) })).toBeNull();
  });

  it('selects exactly the pixels with coverage >= 128 and positions the mask in document space', () => {
    const mask: CoverageMask = {
      x: 10,
      y: 20,
      width: 4,
      height: 2,
      coverage: Uint8Array.from([0, 127, 128, 0, 0, 255, 1, 0]),
    };
    const selection = thresholdCoverage(mask)!;
    expect(selection).toMatchObject({ x: 11, y: 20, width: 2, height: 2 });
    const { width, height, data } = selection;
    const raster = { width, height, data };
    const packed = decodeRasterSelectionMask(raster)!;
    const bits = [0, 1].flatMap((y) => [0, 1].map((x) => isRasterSelectionPixelSelected(raster, packed, x, y)));
    expect(bits).toEqual([false, true, true, false]);
    expect(thresholdCoverage({ ...mask, coverage: Uint8Array.from([0, 127, 1, 0, 0, 0, 0, 0]) })).toBeNull();
  });
});
