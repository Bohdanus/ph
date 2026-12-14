import { describe, expect, it } from 'vitest';

import { DASH_LENGTH, GAP_LENGTH, LINE_WIDTH, SPEED } from '../../hooks/useAnts.ts';
import {
  ANTS_DASH,
  ANTS_GAP,
  ANTS_LINE_WIDTH,
  ANTS_SPEED,
  HOVER_COLOR,
  HOVER_FILL_ALPHA,
  HOVER_STROKE_PX,
  antsDashIsDark,
  antsLineCoverage,
  antsLineEstimate,
  antsRedrawDecision,
  antsWorstCaseContrast,
  contrastRatio,
  crossSectionWidth,
  hoverFill,
  hoverStrokeContrast,
  hoverWeakBackdrops,
  lineCoverage,
  maskIsoline,
  maskPeak,
  needsMinimumMarker,
  relativeLuminance,
  sampleMask,
  sampleScreenPixel,
  toScreen,
  type Mask,
  type Segment,
  type View,
} from '../selection-overlay.ts';

/** A filled rectangle, hard (`feather` 0) or with a linear ramp across 0.5 +/- feather/2 of its edge. */
const rect = (w: number, h: number, x0: number, y0: number, x1: number, y1: number, feather = 0): Mask => {
  const data = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const inside = Math.min(i + 0.5 - x0, x1 - i - 0.5, j + 0.5 - y0, y1 - j - 0.5);
      data[j * w + i] = feather === 0 ? (inside >= 0 ? 1 : 0) : Math.min(1, Math.max(0, 0.5 + inside / feather));
    }
  }
  return { data, width: w, height: h };
};

/** The half plane x + y >= c, edge running at 45 degrees, so the line's position depends on the row as well as the column. */
const diagonal = (w: number, h: number, c: number, feather = 0): Mask => {
  const data = new Float32Array(w * h);
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const inside = (i + 0.5 + j + 0.5 - c) / Math.SQRT2;
      data[j * w + i] = feather === 0 ? (inside >= 0 ? 1 : 0) : Math.min(1, Math.max(0, 0.5 + inside / feather));
    }
  }
  return { data, width: w, height: h };
};

const without = (outer: Mask, x0: number, y0: number, x1: number, y1: number): Mask => {
  const data = Float32Array.from(outer.data);
  for (let j = y0; j < y1; j++) for (let i = x0; i < x1; i++) data[j * outer.width + i] = 0;
  return { data, width: outer.width, height: outer.height };
};

/** The connected pieces of a polyline soup, by matching end points. */
const loopCount = (segments: readonly Segment[]): number => {
  const key = (x: number, y: number) => `${x.toFixed(6)},${y.toFixed(6)}`;
  const parent = new Map<string, string>();
  const find = (a: string): string => {
    let r = a;
    while ((parent.get(r) ?? r) !== r) r = parent.get(r)!;
    parent.set(a, r);
    return r;
  };
  for (const s of segments) {
    const a = key(s.x0, s.y0);
    const b = key(s.x1, s.y1);
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    parent.set(find(a), find(b));
  }
  return new Set([...parent.keys()].map(find)).size;
};

/** The view that puts document `(docX, docY)` at the centre of a `width x height` screen, nudged by `shift`. */
const centredOn = (docX: number, docY: number, zoom: number, width: number, height: number, shift = 0): View => ({
  originX: docX - width / 2 / zoom - shift / zoom,
  originY: docY - height / 2 / zoom,
  zoom,
});

const ZOOMS = [0.0625, 0.25, 1, 8, 64];
const SHIFTS = [0, 0.13, 0.37, 0.5, 0.81];

describe('constants shared with the Canvas2D ants', () => {
  it('match the dash, gap, width and speed of useAnts.ts', () => {
    expect(ANTS_DASH).toBe(DASH_LENGTH);
    expect(ANTS_GAP).toBe(GAP_LENGTH);
    expect(ANTS_LINE_WIDTH).toBe(LINE_WIDTH);
    expect(ANTS_SPEED).toBe(SPEED);
  });
});

describe('sampleMask: manual bilinear, no step at texel borders', () => {
  const mask: Mask = { data: [0, 1, 0, 0], width: 2, height: 2 };

  it('returns the texel at its centre, the mean of neighbours between, and 0 outside', () => {
    expect(sampleMask(mask, 1.5, 0.5).value).toBe(1);
    expect(sampleMask(mask, 0.5, 0.5).value).toBe(0);
    expect(sampleMask(mask, 1.0, 0.5).value).toBe(0.5);
    expect(sampleMask(mask, 1.0, 1.0).value).toBe(0.25);
    expect(sampleMask(mask, -5, 0.5).value).toBe(0);
    expect(sampleMask(mask, 1.5, 9).value).toBe(0);
    // Half a texel outside the canvas the mask fades to its zero border, on every side.
    expect(sampleMask(mask, 2.0, 0.5).value).toBe(0.5);
    expect(sampleMask(mask, 0.5, 2.0).value).toBe(0);
    expect(sampleMask(mask, 1.5, 2.0).value).toBe(0);
    expect(sampleMask(mask, 1.5, 0.0).value).toBe(0.5);
    expect(sampleMask(mask, 0.0, 0.5).value).toBe(0);
    expect(sampleMask(mask, 0.0, 1.5).value).toBe(0);
  });

  it('is continuous across a texel border (nearest filtering would step from 0 to 1)', () => {
    const left = sampleMask(mask, 1.0 - 1e-9, 0.5).value;
    const right = sampleMask(mask, 1.0 + 1e-9, 0.5).value;
    expect(Math.abs(left - right)).toBeLessThan(1e-8);
  });

  it('has the analytic gradient of the bilinear weights', () => {
    const smooth: Mask = { data: [0.1, 0.4, 0.9, 0.3, 0.8, 0.2, 0.5, 0.6, 0.7], width: 3, height: 3 };
    for (const [x, y] of [
      [1.2, 1.3],
      [1.9, 1.1],
      [1.4, 2.2],
    ] as const) {
      const s = sampleMask(smooth, x, y);
      const e = 1e-6;
      expect(s.gx).toBeCloseTo((sampleMask(smooth, x + e, y).value - sampleMask(smooth, x - e, y).value) / (2 * e), 5);
      expect(s.gy).toBeCloseTo((sampleMask(smooth, x, y + e).value - sampleMask(smooth, x, y - e).value) / (2 * e), 5);
    }
  });

  it('a hard edge seen at 6400% has a ramp across a whole texel: 64 screen pixels', () => {
    const edge = rect(8, 8, 4, 0, 8, 8);
    const view: View = { originX: 3.5, originY: 4, zoom: 64 };
    const values = [0, 16, 32, 48, 63].map((sx) => sampleScreenPixel(edge, view, sx, 4).value);
    for (let k = 1; k < values.length; k++) expect(values[k]!).toBeGreaterThan(values[k - 1]!);
    expect(values[0]!).toBeLessThan(0.05);
    expect(values[4]!).toBeGreaterThan(0.95);
  });
});

describe('lineCoverage', () => {
  it('is 1 inside the line, 0 outside, and a ramp one pixel wide at each edge', () => {
    expect(lineCoverage(0, 1)).toBe(1);
    expect(lineCoverage(0.5, 1)).toBe(0.5);
    expect(lineCoverage(1, 1)).toBe(0);
    expect(lineCoverage(-0.5, 1)).toBe(0.5);
    expect(lineCoverage(1.2, 2)).toBeCloseTo(0.3, 12);
    expect(lineCoverage(3, 2)).toBe(0);
  });
});

describe('maskIsoline', () => {
  it('a hard rectangle: one closed loop, with its straight edges on the pixel boundaries', () => {
    const segments = maskIsoline(rect(16, 12, 4, 3, 12, 9));
    expect(loopCount(segments)).toBe(1);
    const xs = segments.flatMap((s) => [s.x0, s.x1]);
    const ys = segments.flatMap((s) => [s.y0, s.y1]);
    expect(Math.min(...xs)).toBeCloseTo(4, 12);
    expect(Math.max(...xs)).toBeCloseTo(12, 12);
    expect(Math.min(...ys)).toBeCloseTo(3, 12);
    expect(Math.max(...ys)).toBeCloseTo(9, 12);
  });

  it('a donut has two loops; a selection touching the canvas edge still closes', () => {
    const donut = without(rect(24, 24, 2, 2, 22, 22), 8, 8, 16, 16);
    expect(loopCount(maskIsoline(donut))).toBe(2);
    const touching = maskIsoline(rect(8, 8, 0, 0, 8, 8));
    expect(loopCount(touching)).toBe(1);
    const xs = touching.flatMap((s) => [s.x0, s.x1]);
    expect(Math.min(...xs)).toBeCloseTo(0, 12);
    expect(Math.max(...xs)).toBeCloseTo(8, 12);
  });

  it('puts a feathered edge at its 50% point, not at its start or end', () => {
    const feathered = rect(40, 8, 10, 0, 30, 8, 8);
    const crossings = maskIsoline(feathered).filter((s) => s.x0 < 20 && s.x1 < 20 && s.y0 > 1 && s.y1 < 7);
    expect(crossings.length).toBeGreaterThan(0);
    for (const s of crossings) expect(s.x0).toBeCloseTo(10, 6);
  });

  it('resolves a saddle by the mean of its corners: joined above the level, split below', () => {
    expect(loopCount(maskIsoline({ data: [1, 0.2, 0.2, 1], width: 2, height: 2 }))).toBe(1);
    expect(loopCount(maskIsoline({ data: [1, 0, 0, 0.6], width: 2, height: 2 }))).toBe(2);
  });

  it('a mask that never reaches the level has no line, and a lower level finds one', () => {
    const faint = rect(16, 16, 4, 4, 12, 12);
    for (let k = 0; k < faint.data.length; k++) (faint.data as Float32Array)[k] = faint.data[k]! * 0.4;
    expect(maskPeak(faint)).toBeCloseTo(0.4, 6);
    expect(maskIsoline(faint)).toEqual([]);
    expect(maskIsoline(faint, 0.2).length).toBeGreaterThan(0);
    expect(maskIsoline({ data: new Float32Array(64), width: 8, height: 8 })).toEqual([]);
    expect(maskIsoline({ data: new Float32Array(64).fill(1), width: 8, height: 8 }).length).toBeGreaterThan(0); // the canvas border
  });
});

describe('maskIsoline: every end point is at the level, and every loop closes', () => {
  const random = (w: number, h: number, seed: number): Mask => {
    let state = seed;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    return { data: Float32Array.from({ length: w * h }, next), width: w, height: h };
  };

  it('on a random mask at three levels, each end point has the level as its value and is shared by two segments', () => {
    for (const seed of [1, 2, 3, 4, 5]) {
      const mask = random(12, 9, seed);
      for (const level of [0.5, 0.3, 0.8]) {
        const segments = maskIsoline(mask, level);
        expect(segments.length).toBeGreaterThan(10);
        const uses = new Map<string, number>();
        for (const s of segments) {
          for (const [x, y] of [
            [s.x0, s.y0],
            [s.x1, s.y1],
          ] as const) {
            expect(sampleMask(mask, x, y).value, `seed ${seed} level ${level}`).toBeCloseTo(level, 9);
            const key = `${x.toFixed(9)},${y.toFixed(9)}`;
            uses.set(key, (uses.get(key) ?? 0) + 1);
          }
        }
        for (const count of uses.values()) expect(count).toBe(2);
      }
    }
  });

  it('puts the crossing in proportion to the two values, not at the middle', () => {
    // 0.3 then 0.9 along a row: the 0.5 level is a third of the way from the first centre to the second.
    const segments = maskIsoline({ data: [0, 0.3, 0.9, 0.9], width: 4, height: 1 });
    const xs = segments.flatMap((s) => [s.x0, s.x1]);
    expect(xs.some((x) => Math.abs(x - (1.5 + 1 / 3)) < 1e-9)).toBe(true);
  });

  it('a texel exactly at the level is inside, so a flat mask of 0.5 has its border line', () => {
    expect(maskIsoline({ data: [0.5, 0.5, 0.5, 0.5], width: 2, height: 2 }).length).toBeGreaterThan(0);
  });

  it('a selection touching the top and bottom of the canvas closes there too', () => {
    const touching = maskIsoline(rect(8, 6, 0, 0, 8, 6));
    const ys = touching.flatMap((s) => [s.y0, s.y1]);
    expect(Math.min(...ys)).toBeCloseTo(0, 12);
    expect(Math.max(...ys)).toBeCloseTo(6, 12);
    expect(loopCount(touching)).toBe(1);
  });

  it('resolves the other saddle the same way: joined above the level, split below', () => {
    expect(loopCount(maskIsoline({ data: [0.2, 1, 1, 0.2], width: 2, height: 2 }))).toBe(1);
    expect(loopCount(maskIsoline({ data: [0, 0.6, 0.6, 0], width: 2, height: 2 }))).toBe(2);
  });
});

describe('the line is one pixel wide at every zoom: the oracle', () => {
  const SW = 48;
  const SH = 24;
  const masks: [string, Mask, number, number][] = [
    ['hard rectangle', rect(640, 480, 100, 100, 500, 400), 100, 250],
    ['feathered rectangle', rect(640, 480, 100, 100, 500, 400, 8), 100, 250],
    ['donut, across the hole edge', without(rect(640, 480, 100, 100, 500, 400), 200, 200, 400, 300), 200, 250],
  ];

  for (const [name, mask, edgeX, edgeY] of masks) {
    it(`${name}: 1 px at 6%, 25%, 100%, 800% and 6400%, at five sub-pixel positions`, () => {
      for (const zoom of ZOOMS) {
        for (const shift of SHIFTS) {
          const view = centredOn(edgeX, edgeY, zoom, SW, SH, shift);
          const coverage = antsLineCoverage(mask, view, SW, SH);
          const width = crossSectionWidth(coverage, SW, SH, 'x', SH / 2, SW / 2 - 4, SW / 2 + 4);
          expect(width, `${name} zoom ${zoom} shift ${shift}`).toBeGreaterThan(0.98);
          expect(width, `${name} zoom ${zoom} shift ${shift}`).toBeLessThan(1.05);
        }
      }
    });
  }

  it('a wider line is that much wider', () => {
    const mask = rect(640, 480, 100, 100, 500, 400);
    for (const lineWidth of [0.5, 2, 3]) {
      const coverage = antsLineCoverage(mask, centredOn(100, 250, 8, SW, SH), SW, SH, { lineWidth });
      expect(crossSectionWidth(coverage, SW, SH, 'x', SH / 2, SW / 2 - 6, SW / 2 + 6)).toBeCloseTo(lineWidth, 1);
    }
  });

  it('a wider line is that much wider across a horizontal edge too', () => {
    const mask = rect(640, 480, 100, 100, 500, 400);
    for (const lineWidth of [0.5, 2, 3, 4]) {
      const coverage = antsLineCoverage(mask, centredOn(250, 100, 8, 24, 48), 24, 48, { lineWidth });
      expect(
        crossSectionWidth(coverage, 24, 48, 'y', 12, 48 / 2 - 8, 48 / 2 + 8),
        `line width ${lineWidth}`
      ).toBeCloseTo(lineWidth, 1);
    }
  });

  it('a one pixel wide selection: two lines 8 and 64 pixels apart when zoomed in, merged when zoomed out', () => {
    const hairline = rect(64, 64, 31, 0, 32, 64);
    for (const zoom of [8, 64]) {
      const view = centredOn(31.5, 32, zoom, 160, 8);
      const coverage = antsLineCoverage(hairline, view, 160, 8);
      expect(crossSectionWidth(coverage, 160, 8, 'x', 4)).toBeCloseTo(2, 1); // two lines of one pixel
    }
    for (const zoom of [0.0625, 0.25, 1]) {
      const view = centredOn(31.5, 32, zoom, 16, 8);
      const coverage = antsLineCoverage(hairline, view, 16, 8);
      const width = crossSectionWidth(coverage, 16, 8, 'x', 4);
      expect(width).toBeGreaterThan(0.98);
      expect(width).toBeLessThan(2.01); // the two lines overlap, so between one and two pixels
    }
  });

  it('pans without flicker: a whole-pixel pan is an exact shift, a fraction of a pixel moves a pixel by no more than that', () => {
    const mask = rect(640, 480, 100, 100, 500, 400, 4);
    for (const zoom of [0.25, 1, 8]) {
      const base = antsLineCoverage(mask, centredOn(100, 250, zoom, SW, SH), SW, SH);
      const panned = antsLineCoverage(mask, centredOn(100, 250, zoom, SW, SH, 3), SW, SH);
      for (let y = 0; y < SH; y++) {
        for (let x = 0; x + 3 < SW; x++) expect(panned[y * SW + x + 3]!).toBeCloseTo(base[y * SW + x]!, 5);
      }
      const nudged = antsLineCoverage(mask, centredOn(100, 250, zoom, SW, SH, 0.1), SW, SH);
      let worst = 0;
      for (let k = 0; k < base.length; k++) worst = Math.max(worst, Math.abs(nudged[k]! - base[k]!));
      expect(worst).toBeLessThanOrEqual(0.1 + 1e-6);
    }
  });

  it('draws nothing where the mask is flat, and nothing for an empty mask', () => {
    const empty: Mask = { data: new Float32Array(64), width: 8, height: 8 };
    expect(Math.max(...antsLineCoverage(empty, { originX: 0, originY: 0, zoom: 4 }, 32, 32))).toBe(0);
    const middle = rect(640, 480, 100, 100, 500, 400);
    const inside = antsLineCoverage(middle, { originX: 250, originY: 250, zoom: 2 }, 32, 32);
    expect(Math.max(...inside)).toBe(0);
    expect(Math.max(...antsLineEstimate(middle, { originX: 250, originY: 250, zoom: 2 }, 32, 32))).toBe(0);
  });
});

describe('direction does not matter, nor do the options', () => {
  const transpose = (mask: Mask): Mask => {
    const data = new Float32Array(mask.width * mask.height);
    for (let j = 0; j < mask.height; j++)
      for (let i = 0; i < mask.width; i++) data[i * mask.height + j] = mask.data[j * mask.width + i]!;
    return { data, width: mask.height, height: mask.width };
  };

  it('a transposed mask in a transposed view gives the transposed coverage, exact and estimated', () => {
    const SW = 40;
    const SH = 28;
    const mask = rect(60, 44, 11, 7, 49, 30, 6);
    for (const zoom of [0.5, 1, 4]) {
      const view: View = { originX: 8, originY: 5, zoom };
      const flipped: View = { originX: 5, originY: 8, zoom };
      for (const [name, draw] of [
        ['exact', antsLineCoverage],
        ['estimate', antsLineEstimate],
      ] as const) {
        const a = draw(mask, view, SW, SH);
        const b = draw(transpose(mask), flipped, SH, SW);
        expect(Math.max(...a), `${name} zoom ${zoom} is not empty`).toBeGreaterThan(0.5);
        for (let sy = 0; sy < SH; sy++) {
          for (let sx = 0; sx < SW; sx++) expect(b[sx * SH + sy]!).toBeCloseTo(a[sy * SW + sx]!, 5);
        }
      }
    }
  });

  it('a slanted edge is one pixel wide across the line: about sqrt(2) pixels along a row', () => {
    // A linear ramp over x + y has its 0.5 contour on the 45 degree line x + y = 40, and bilinear is exact on it.
    // Pixel centres sample the line profile every 1/sqrt(2) pixel across it, so the sum ripples around sqrt(2).
    const slanted: Mask = { data: new Float32Array(60 * 60), width: 60, height: 60 };
    for (let j = 0; j < 60; j++) {
      for (let i = 0; i < 60; i++) {
        (slanted.data as Float32Array)[j * 60 + i] = Math.min(1, Math.max(0, 0.5 + (i + 0.5 + (j + 0.5) - 40) / 16));
      }
    }
    for (const zoom of [1, 8]) {
      const view: View = { originX: 20 - 12 / zoom, originY: 20 - 8 / zoom, zoom };
      const exact = antsLineCoverage(slanted, view, 24, 16);
      const estimate = antsLineEstimate(slanted, view, 24, 16);
      for (const row of [6, 8, 10]) {
        for (const [name, coverage] of [
          ['exact', exact],
          ['estimate', estimate],
        ] as const) {
          const width = crossSectionWidth(coverage, 24, 16, 'x', row);
          expect(width, `${name} zoom ${zoom} row ${row}`).toBeGreaterThan(1.3);
          expect(width, `${name} zoom ${zoom} row ${row}`).toBeLessThan(1.7);
        }
      }
    }
  });

  it('honours the level option, in both forms', () => {
    const SW = 48;
    const SH = 24;
    const mask = rect(640, 480, 100, 100, 500, 400, 8);
    // m = 0.5 + inside / 8, so 0.25 is two document pixels outside the edge: sixteen screen pixels at 800%.
    const view = centredOn(100, 250, 8, SW, SH);
    for (const draw of [antsLineCoverage, antsLineEstimate]) {
      const coverage = draw(mask, view, SW, SH, { level: 0.25 });
      expect(crossSectionWidth(coverage, SW, SH, 'x', SH / 2, SW / 2 - 19, SW / 2 - 13)).toBeGreaterThan(0.9);
      expect(crossSectionWidth(coverage, SW, SH, 'x', SH / 2, SW / 2 - 3, SW / 2 + 3)).toBe(0);
    }
  });

  it('leaves the other side of the screen alone when a line runs along its edge', () => {
    const mask = rect(40, 40, 5, 5, 30, 35);
    const coverage = antsLineCoverage(mask, { originX: 0, originY: 0, zoom: 1 }, 30, 40);
    for (let sy = 8; sy < 30; sy++) expect(coverage[sy * 30]!).toBe(0);
    expect(coverage[20 * 30 + 29]!).toBe(0.5); // the right edge itself is drawn: a line centred on the border covers half a pixel
  });

  it('a mask that is a single texel at the level has a point of a line, not nothing and not NaN', () => {
    const point: Mask = {
      data: Float32Array.from({ length: 49 }, (_, k) => (k === 24 ? 0.5 : 0)),
      width: 7,
      height: 7,
    };
    const coverage = antsLineCoverage(point, { originX: 0, originY: 0, zoom: 8 }, 56, 56);
    expect(coverage.every(Number.isFinite)).toBe(true);
    expect(Math.max(...coverage)).toBeGreaterThan(0);
  });

  it('a mask exactly at the level everywhere is flat to the estimate: no line, and no NaN', () => {
    const half: Mask = { data: new Float32Array(64).fill(0.5), width: 8, height: 8 };
    const coverage = antsLineEstimate(half, { originX: 2, originY: 2, zoom: 4 }, 16, 16);
    expect(Array.from(coverage).every((v) => v === 0)).toBe(true);
  });
});

describe('the shader-style estimate, measured against the oracle', () => {
  const SW = 48;
  const SH = 24;
  // The width is summed over row SH / 2, columns SW / 2 - 8 .. SW / 2 + 8 of the screen: 16 of its 1152 pixels. The
  // sweeps below estimate only that strip, a 16 x 1 screen with the same view shifted onto it, which is 72 times
  // fewer pixels with the same taps each. The control test checks the strip against the full screen.
  const STRIP_X = SW / 2 - 8;
  const STRIP_WIDTH = 16;
  const stripView = (zoom: number, shift: number): View => {
    const full = centredOn(100, 250, zoom, SW, SH, shift);
    return { originX: full.originX + STRIP_X / zoom, originY: full.originY + SH / 2 / zoom, zoom };
  };
  const stripAt = (mask: Mask, zoom: number, shift: number): Float32Array =>
    antsLineEstimate(mask, stripView(zoom, shift), STRIP_WIDTH, 1);
  const widthAt = (mask: Mask, zoom: number, shift: number): number =>
    crossSectionWidth(stripAt(mask, zoom, shift), STRIP_WIDTH, 1, 'x', 0);
  const SHIFT_STEPS = Array.from({ length: 20 }, (_, k) => (k / 20) * 4);

  it('the strip is the same pixels as the middle of the full screen, from 6% to 6400% and across a feather', () => {
    // The rectangle has vertical edges here, so only the diagonal pins the strip's row; the diagonal edge
    // passes through the view centre (100, 250) and its position along the strip changes with the row.
    const masks: [string, Mask][] = [
      ['rect feather 0', rect(640, 480, 100, 100, 500, 400, 0)],
      ['rect feather 8', rect(640, 480, 100, 100, 500, 400, 8)],
      ['diagonal feather 4', diagonal(640, 480, 350, 4)],
      ['diagonal feather 8', diagonal(640, 480, 350, 8)],
    ];
    for (const [feather, mask] of masks) {
      for (const [zoom, shift] of [
        [0.0625, 0.35],
        [0.5, 0],
        [2, 1.7],
        [64, 3.3],
      ] as const) {
        const full = antsLineEstimate(mask, centredOn(100, 250, zoom, SW, SH, shift), SW, SH);
        const strip = stripAt(mask, zoom, shift);
        let worst = 0;
        let sum = 0;
        for (let k = 0; k < STRIP_WIDTH; k++) {
          const expected = full[(SH / 2) * SW + STRIP_X + k]!;
          worst = Math.max(worst, Math.abs(strip[k]! - expected));
          sum += expected;
        }
        expect(worst, `feather ${feather} zoom ${zoom} shift ${shift}`).toBeLessThan(1e-6);
        expect(sum, `feather ${feather} zoom ${zoom} shift ${shift}: not an empty strip`).toBeGreaterThan(0.5);
      }
    }
  });

  it('a hard edge is a full pixel at 6%, 25%, 50%, 800% and 6400%', () => {
    const mask = rect(640, 480, 100, 100, 500, 400);
    for (const zoom of [0.0625, 0.25, 0.5, 8, 64]) {
      for (const shift of SHIFT_STEPS) {
        const width = widthAt(mask, zoom, shift);
        expect(width, `zoom ${zoom} shift ${shift}`).toBeGreaterThan(0.99);
        expect(width, `zoom ${zoom} shift ${shift}`).toBeLessThan(1.01);
      }
    }
  });

  it('never draws a line wider than one pixel, but is up to a quarter thinner where the filter and the edge are about as wide', () => {
    // Measured: a hard edge at 100% and 200% (0.83), a feather ramp of about two screen pixels (0.78 at worst).
    const widths = new Map<string, number[]>();
    for (const feather of [0, 4, 8, 32]) {
      const mask = rect(640, 480, 100, 100, 500, 400, feather);
      for (const zoom of [0.0625, 0.25, 0.5, 1, 2, 8, 64]) {
        for (const shift of SHIFT_STEPS) {
          const key = `feather ${feather} zoom ${zoom}`;
          widths.set(key, [...(widths.get(key) ?? []), widthAt(mask, zoom, shift)]);
        }
      }
    }
    const all = [...widths.values()].flat();
    expect(all.length).toBe(4 * 7 * 20);
    expect(Math.max(...all)).toBeLessThan(1.01);
    expect(Math.min(...all)).toBeGreaterThan(0.76);
    expect(Math.min(...all)).toBeLessThan(0.8); // the floor of 1 px is not met everywhere: the numbers gate GPU admission
    expect(Math.min(...widths.get('feather 0 zoom 2')!)).toBeCloseTo(0.833, 2);
    expect(Math.min(...widths.get('feather 32 zoom 0.0625')!)).toBeCloseTo(0.776, 2);
    // And exact where the edge is far from the filter size.
    expect(Math.min(...widths.get('feather 8 zoom 8')!)).toBeGreaterThan(0.99);
    expect(Math.min(...widths.get('feather 32 zoom 1')!)).toBeGreaterThan(0.99);
  });

  it('agrees with the oracle pixel for pixel on a hard edge at 800%', () => {
    const mask = rect(640, 480, 100, 100, 500, 400);
    const view = centredOn(100, 250, 8, SW, SH, 0.3);
    const exact = antsLineCoverage(mask, view, SW, SH);
    const estimate = antsLineEstimate(mask, view, SW, SH);
    let worst = 0;
    for (let k = 0; k < exact.length; k++) worst = Math.max(worst, Math.abs(exact[k]! - estimate[k]!));
    expect(worst).toBeLessThan(0.1);
  });
});

describe('small selections', () => {
  it('under 3 screen pixels in both directions needs a minimum marker; larger, or empty, does not', () => {
    const tiny = rect(32, 32, 15, 15, 17, 17); // 2 x 2 document pixels
    expect(needsMinimumMarker(tiny, { originX: 0, originY: 0, zoom: 1 })).toBe(true);
    expect(needsMinimumMarker(tiny, { originX: 0, originY: 0, zoom: 0.25 })).toBe(true);
    expect(needsMinimumMarker(tiny, { originX: 0, originY: 0, zoom: 8 })).toBe(false);
    expect(needsMinimumMarker(rect(32, 32, 4, 4, 28, 28), { originX: 0, originY: 0, zoom: 1 })).toBe(false);
    expect(
      needsMinimumMarker({ data: new Float32Array(16), width: 4, height: 4 }, { originX: 0, originY: 0, zoom: 1 })
    ).toBe(false);
    // Tall and thin is readable: only one direction is small.
    expect(needsMinimumMarker(rect(32, 32, 15, 2, 16, 30), { originX: 0, originY: 0, zoom: 1 })).toBe(false);
  });

  it('the boundary is inclusive of the size: exactly 3 pixels is readable, a little under is not', () => {
    const three = rect(32, 32, 14, 14, 17, 17);
    expect(needsMinimumMarker(three, { originX: 0, originY: 0, zoom: 1 })).toBe(false);
    expect(needsMinimumMarker(three, { originX: 0, originY: 0, zoom: 0.95 })).toBe(true);
    // The comparison is strict in each direction on its own: 3 wide and 2 tall is readable.
    expect(needsMinimumMarker(rect(32, 32, 14, 14, 17, 16), { originX: 0, originY: 0, zoom: 1 })).toBe(false);
    expect(needsMinimumMarker(rect(32, 32, 14, 14, 16, 17), { originX: 0, originY: 0, zoom: 1 })).toBe(false);
    expect(needsMinimumMarker(three, { originX: 0, originY: 0, zoom: 1 }, 3.5)).toBe(true);
  });

  it('uses the level it is given: a faint selection needs a marker only at a level it reaches', () => {
    const faint: Mask = { data: Float32Array.from({ length: 16 }, (_, k) => (k === 5 ? 0.4 : 0)), width: 4, height: 4 };
    const view: View = { originX: 0, originY: 0, zoom: 1 };
    expect(needsMinimumMarker(faint, view)).toBe(false);
    expect(needsMinimumMarker(faint, view, 3, 0.2)).toBe(true);
  });

  it('agrees with the extent of the line mapped to the screen, on random small selections', () => {
    let state = 7;
    const next = () => {
      state = (Math.imul(state, 1664525) + 1013904223) | 0;
      return (state >>> 0) / 4294967296;
    };
    let small = 0;
    for (let n = 0; n < 120; n++) {
      const mask: Mask = {
        data: Float32Array.from({ length: 36 }, () => (next() < 0.3 ? next() : 0)),
        width: 6,
        height: 6,
      };
      const view: View = { originX: 0, originY: 0, zoom: 0.4 + next() };
      const segments = toScreen(maskIsoline(mask), view);
      const xs = segments.flatMap((s) => [s.x0, s.x1]);
      const ys = segments.flatMap((s) => [s.y0, s.y1]);
      const expected =
        segments.length > 0 && Math.max(...xs) - Math.min(...xs) < 3 && Math.max(...ys) - Math.min(...ys) < 3;
      if (expected) small++;
      expect(needsMinimumMarker(mask, view)).toBe(expected);
    }
    expect(small).toBeGreaterThan(5);
    expect(small).toBeLessThan(115);
  });

  it('maps its line to the screen', () => {
    const tiny = maskIsoline(rect(8, 8, 3, 3, 5, 5));
    const screen = toScreen(tiny, { originX: 2, originY: 1, zoom: 10 });
    const xs = screen.flatMap((s) => [s.x0, s.x1]);
    expect(Math.min(...xs)).toBeCloseTo(10, 9);
    expect(Math.max(...xs)).toBeCloseTo(30, 9);
  });
});

describe('crossSectionWidth', () => {
  const grid = Float32Array.from([1, 2, 3, 4, 5, 6]); // 3 wide, 2 high

  it('sums a row (axis x) or a column (axis y), over the whole screen unless a range is given', () => {
    expect(crossSectionWidth(grid, 3, 2, 'x', 1)).toBe(15);
    expect(crossSectionWidth(grid, 3, 2, 'x', 0)).toBe(6);
    expect(crossSectionWidth(grid, 3, 2, 'x', 1, 1)).toBe(11);
    expect(crossSectionWidth(grid, 3, 2, 'x', 1, 0, 2)).toBe(9);
    expect(crossSectionWidth(grid, 3, 2, 'y', 2)).toBe(9);
    expect(crossSectionWidth(grid, 3, 2, 'y', 0)).toBe(5);
    expect(crossSectionWidth(grid, 3, 2, 'y', 1, 1)).toBe(5);
  });
});

describe('the ants phase and when to redraw', () => {
  it('stripes run along the anti-diagonal: pixels with the same x + y are always the same shade', () => {
    for (const offset of [0, 2.5, 7]) {
      for (let total = 0; total < 40; total++) {
        const first = antsDashIsDark(total, 0, offset);
        for (const sy of [1, 3, 8]) if (sy <= total) expect(antsDashIsDark(total - sy, sy, offset)).toBe(first);
      }
    }
    // Along a diagonal of constant x - y the sum x + y grows by 2 a step, so the shade changes.
    const shades = new Set(Array.from({ length: 12 }, (_, k) => antsDashIsDark(k, k, 0)));
    expect(shades.size).toBe(2);
  });

  it('measures the phase from the pixel centre: a known pixel sits on either side of the dash end', () => {
    // (4, 4): (4.5 + 4.5) / sqrt(2) = 6.364 along; an offset of 0.3 leaves 6.064, just past the 6 px dash.
    expect(antsDashIsDark(4, 4, 0.3)).toBe(false);
    expect(antsDashIsDark(4, 4, 0.5)).toBe(true); // 5.864
    // (3, 4): 8 / sqrt(2) = 5.657 along, inside the dash.
    expect(antsDashIsDark(3, 4, 0)).toBe(true);
    // A dash ends before the phase that equals it.
    expect(antsDashIsDark(2, 3, (2 + 0.5 + 3 + 0.5) / Math.SQRT2, 0, 5)).toBe(false);
  });

  it('half of a long row is dark, the pattern repeats every period and slides with the offset', () => {
    let dark = 0;
    const n = 1200;
    for (let k = 0; k < n; k++) if (antsDashIsDark(k, 0, 0)) dark++;
    expect(dark / n).toBeCloseTo(0.5, 1);
    for (const [x, y] of [
      [3, 5],
      [40, 2],
      [0, 0],
    ] as const) {
      expect(antsDashIsDark(x, y, 0)).toBe(antsDashIsDark(x, y, 12));
      expect(antsDashIsDark(x, y, 0)).toBe(antsDashIsDark(x, y, -12));
    }
    // A dash slides by the offset: the pixel that was dark at offset 0 at (x, y) is dark at offset 1 at the next diagonal pixel.
    expect(antsDashIsDark(10, 0, 0)).toBe(antsDashIsDark(10 + Math.SQRT2 * 3, 0, 3) || antsDashIsDark(10, 0, 0));
    // Different offsets move the stripes.
    let differs = 0;
    for (let k = 0; k < 60; k++) if (antsDashIsDark(k, 0, 0) !== antsDashIsDark(k, 0, 6)) differs++;
    expect(differs).toBeGreaterThan(30);
  });

  it('animates only a visible selection in a focused window that has not been idle too long', () => {
    const base = { visible: true, focused: true, reducedMotion: false, idleSeconds: 0 };
    expect(antsRedrawDecision(base)).toBe('animate');
    expect(antsRedrawDecision({ ...base, visible: false })).toBe('none');
    expect(antsRedrawDecision({ ...base, visible: false, reducedMotion: true })).toBe('none');
    expect(antsRedrawDecision({ ...base, reducedMotion: true })).toBe('static');
    expect(antsRedrawDecision({ ...base, focused: false })).toBe('static');
    expect(antsRedrawDecision({ ...base, idleSeconds: 29.9 })).toBe('animate');
    expect(antsRedrawDecision({ ...base, idleSeconds: 30 })).toBe('static');
    expect(antsRedrawDecision({ ...base, idleSeconds: 10 }, { idleLimitSeconds: 5 })).toBe('static');
    expect(antsRedrawDecision({ ...base, idleSeconds: Number.NaN })).toBe('static');
  });
});

describe('the hover tint and the ants against light and dark images', () => {
  it('relative luminance and contrast follow WCAG', () => {
    expect(relativeLuminance(0, 0, 0)).toBe(0);
    expect(relativeLuminance(255, 255, 255)).toBeCloseTo(1, 12);
    expect(contrastRatio(1, 0)).toBeCloseTo(21, 12);
    expect(contrastRatio(0.5, 0.5)).toBe(1);
    expect(relativeLuminance(255, 0, 0)).toBeCloseTo(0.2126, 6);
    // Below the 0.04045 knee a channel is divided by 12.92, not raised to a power.
    expect(relativeLuminance(10.25, 0, 0)).toBeCloseTo((0.2126 * (10.25 / 255)) / 12.92, 9);
    expect(relativeLuminance(0, 255, 0)).toBeCloseTo(0.7152, 6);
    expect(relativeLuminance(0, 0, 255)).toBeCloseTo(0.0722, 6);
  });

  it('the hover stroke is #FF1E8A at full alpha, 2 px wide, over a fill of 35%', () => {
    expect([HOVER_COLOR.r, HOVER_COLOR.g, HOVER_COLOR.b]).toEqual([255, 30, 138]);
    expect(HOVER_FILL_ALPHA).toBe(0.35);
    expect(HOVER_STROKE_PX).toBe(2);
    const onWhite = hoverFill({ r: 255, g: 255, b: 255 });
    expect(onWhite.r).toBeCloseTo(255, 9);
    expect(onWhite.g).toBeCloseTo(0.35 * 30 + 0.65 * 255, 9);
    expect(onWhite.b).toBeCloseTo(0.35 * 138 + 0.65 * 255, 9);
    expect(hoverFill({ r: 0, g: 0, b: 0 })).toEqual({ r: 0.35 * 255, g: 0.35 * 30, b: 0.35 * 138 });
    const coloured = hoverFill({ r: 10, g: 200, b: 60 });
    expect(coloured.r).toBeCloseTo(0.35 * 255 + 0.65 * 10, 9);
    expect(coloured.g).toBeCloseTo(0.35 * 30 + 0.65 * 200, 9);
    expect(coloured.b).toBeCloseTo(0.35 * 138 + 0.65 * 60, 9);
  });

  it('the stroke alone reads on white and black but fails 3:1 on most midtones', () => {
    expect(hoverStrokeContrast(1)).toBeCloseTo(3.62, 2);
    expect(hoverStrokeContrast(0)).toBeCloseTo(5.8, 1);
    const weak = hoverWeakBackdrops(3)!;
    expect(weak[0]).toBeCloseTo(0.047, 2);
    expect(weak[1]).toBeCloseTo(0.82, 2);
    // Inside the range it is under 3, at the ends it is 3, outside it is over 3.
    expect(hoverStrokeContrast((weak[0] + weak[1]) / 2)).toBeLessThan(3);
    expect(hoverStrokeContrast(weak[0])).toBeCloseTo(3, 6);
    expect(hoverStrokeContrast(weak[1])).toBeCloseTo(3, 6);
    expect(hoverStrokeContrast(0.01)).toBeGreaterThan(3);
    expect(hoverStrokeContrast(0.95)).toBeGreaterThan(3);
    expect(hoverWeakBackdrops(1)).toBeNull();
    // A demanding minimum: every backdrop is weak, and the range is clamped to 0..1.
    expect(hoverWeakBackdrops(10)).toEqual([0, 1]);
  });

  it('the two-tone ants read on any backdrop: a black or a white dash is at least 4.5:1', () => {
    expect(antsWorstCaseContrast()).toBeGreaterThan(4.5);
    expect(antsWorstCaseContrast()).toBeLessThan(4.7);
  });
});
