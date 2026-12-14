import { describe, expect, it } from 'vitest';
import {
  FIELD_PAD,
  MAX_NEGATIVES,
  MIN_LASSO_PIXELS,
  MODEL_INPUT,
  POCKET_FRACTION,
  PRIOR_LOGIT,
  PRIOR_RAMP_PX,
  PRIOR_SIZE,
  PROMPT_SLOTS,
  WHOLE_IMAGE_FRACTION,
  applyExteriorGuard,
  cleanLasso,
  compileLasso,
  convexHull,
  fillPolygon,
  maskPrior,
  packPrompts,
  pocketsByBox,
  pocketsByHull,
  poleOfInaccessibility,
  toLetterboxSpace,
  toModelSpace,
  type Compiled,
  type Point,
  type PromptPoint,
} from '../lasso-prompt.ts';

const pts = (pairs: readonly (readonly [number, number])[]): Point[] => pairs.map(([x, y]) => ({ x, y }));
const rect = (x0: number, y0: number, x1: number, y1: number): Point[] =>
  pts([
    [x0, y0],
    [x1, y0],
    [x1, y1],
    [x0, y1],
  ]);
const count = (a: ArrayLike<number>): number => {
  let n = 0;
  for (let i = 0; i < a.length; i++) n += a[i] ? 1 : 0;
  return n;
};
const ok = (r: ReturnType<typeof compileLasso>): Compiled => {
  if (!r.ok) throw new Error(`refused: ${r.reason}`);
  return r;
};
/** Prior pixel of a model-space prompt. */
const pixelOf = (p: { x: number; y: number }): { x: number; y: number } => ({
  x: Math.floor(p.x / (MODEL_INPUT / PRIOR_SIZE)),
  y: Math.floor(p.y / (MODEL_INPUT / PRIOR_SIZE)),
});
const at = (_c: Compiled, p: { x: number; y: number }): number => {
  const px = pixelOf(p);
  return px.y * PRIOR_SIZE + px.x;
};
const centre = (p: { x: number; y: number }): { x: number; y: number } => ({
  x: p.x / (MODEL_INPUT / PRIOR_SIZE),
  y: p.y / (MODEL_INPUT / PRIOR_SIZE),
});
const near = (p: { x: number; y: number }, x: number, y: number, tol: number): boolean =>
  Math.abs(centre(p).x - x) <= tol && Math.abs(centre(p).y - y) <= tol;

// The golden U of the ticket, scaled so 10 units are 256 pixels.
const K = 25.6;
const U = pts([
  [0, 0],
  [10, 0],
  [10, 10],
  [7, 10],
  [7, 3],
  [3, 3],
  [3, 10],
  [0, 10],
]).map((p) => ({ x: p.x * K, y: p.y * K }));
const C = pts([
  [20, 40],
  [220, 40],
  [220, 90],
  [90, 90],
  [90, 166],
  [220, 166],
  [220, 216],
  [20, 216],
]);
const RING = pts([
  [30, 30],
  [226, 30],
  [226, 226],
  [30, 226],
  [30, 134],
  [70, 134],
  [70, 190],
  [190, 190],
  [190, 70],
  [70, 70],
  [70, 122],
  [30, 122],
]);
const DISK = Array.from({ length: 64 }, (_, i) => ({
  x: 128 + 100 * Math.cos((i / 64) * 2 * Math.PI),
  y: 128 + 100 * Math.sin((i / 64) * 2 * Math.PI),
}));
const SPIRAL = (() => {
  const outer: Point[] = [];
  const inner: Point[] = [];
  for (let i = 0; i <= 240; i++) {
    const t = (i / 240) * 4 * Math.PI;
    const r = 24 + (36 * t) / (2 * Math.PI);
    outer.push({ x: 128 + (r + 8) * Math.cos(t), y: 128 + (r + 8) * Math.sin(t) });
    inner.push({ x: 128 + (r - 8) * Math.cos(t), y: 128 + (r - 8) * Math.sin(t) });
  }
  return outer.concat(inner.reverse());
})();
const PENTAGRAM = [0, 2, 4, 1, 3].map((k) => ({
  x: 10 + 8 * Math.cos(-Math.PI / 2 + (k * 2 * Math.PI) / 5),
  y: 10 + 8 * Math.sin(-Math.PI / 2 + (k * 2 * Math.PI) / 5),
}));
/** Six vertical notches of different widths cut into a block: six pockets of the hull. */
const COMB = (() => {
  const gaps = [16, 20, 24, 28, 32, 36];
  const top: Point[] = [];
  const spans: [number, number][] = [];
  let x = 20;
  for (let i = 0; i <= gaps.length; i++) {
    top.push({ x, y: 40 }, { x: x + 8, y: 40 });
    x += 8;
    if (i < gaps.length) {
      const g = gaps[i]!;
      top.push({ x, y: 150 }, { x: x + g, y: 150 });
      spans.push([x, x + g]);
      x += g;
    }
  }
  return {
    polygon: top.concat([
      { x, y: 200 },
      { x: 20, y: 200 },
    ]),
    spans,
  };
})();

describe('constants', () => {
  it('are the numbers of the ticket and the SAM 2 export', () => {
    expect(MODEL_INPUT).toBe(1024);
    expect(PRIOR_SIZE).toBe(256);
    expect(PROMPT_SLOTS).toBe(16);
  });
});

describe('model space', () => {
  it('maps a document to the square the model sees, anisotropically, with no letterbox', () => {
    expect(toModelSpace({ x: 2000, y: 1500 }, 4000, 3000)).toEqual({ x: 512, y: 512 });
    expect(toModelSpace({ x: 4000, y: 3000 }, 4000, 3000)).toEqual({ x: 1024, y: 1024 });
    expect(toModelSpace({ x: 100, y: 50 }, 200, 100, 256)).toEqual({ x: 128, y: 128 });
  });
  it('differs from the isotropic letterbox the spec describes (the test vector of the ticket)', () => {
    expect(toLetterboxSpace({ x: 2000, y: 1500 }, 4000, 3000)).toEqual({ x: 512, y: 384 });
  });
});

describe('cleanLasso', () => {
  it('refuses non-finite coordinates and fewer than three distinct vertices', () => {
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [1, 1],
          [Number.NaN, 2],
        ])
      )
    ).toEqual({ ok: false, reason: 'non-finite' });
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [1, 1],
          [Infinity, 2],
        ])
      )
    ).toEqual({ ok: false, reason: 'non-finite' });
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [1, 1],
          [2, -Infinity],
        ])
      )
    ).toEqual({ ok: false, reason: 'non-finite' });
    expect(cleanLasso([])).toEqual({ ok: false, reason: 'too-few-points' });
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [1, 1],
        ])
      )
    ).toEqual({ ok: false, reason: 'too-few-points' });
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [0, 0],
          [1, 1],
          [1, 1],
        ])
      )
    ).toEqual({ ok: false, reason: 'too-few-points' });
    expect(
      cleanLasso(
        pts([
          [3, 3],
          [3, 3],
          [3, 3],
        ])
      )
    ).toEqual({ ok: false, reason: 'too-few-points' });
  });
  it('drops consecutive duplicates and a closing vertex equal to the first, and nothing else', () => {
    const r = cleanLasso(
      pts([
        [0, 0],
        [0, 0],
        [4, 0],
        [4, 4],
        [4, 4],
        [0, 4],
        [0, 0],
      ])
    );
    expect(r).toEqual({
      ok: true,
      polygon: pts([
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ]),
    });
    // A repeated vertex that is not consecutive is a real vertex.
    const back = cleanLasso(
      pts([
        [0, 0],
        [4, 0],
        [0, 0],
        [0, 4],
      ])
    );
    expect(back).toEqual({
      ok: true,
      polygon: pts([
        [0, 0],
        [4, 0],
        [0, 0],
        [0, 4],
      ]),
    });
    // x equal but y different, y equal but x different are different points.
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [0, 1],
          [1, 1],
        ])
      )
    ).toEqual({
      ok: true,
      polygon: pts([
        [0, 0],
        [0, 1],
        [1, 1],
      ]),
    });
    expect(
      cleanLasso(
        pts([
          [0, 0],
          [1, 0],
          [1, 1],
          [1, 0],
        ])
      )
    ).toMatchObject({ ok: true });
  });
});

describe('fillPolygon', () => {
  it('fills the pixels whose centre is inside, half-open: a rectangle of whole pixels', () => {
    const m = fillPolygon(rect(2, 3, 7, 9), 20, 20);
    expect(count(m)).toBe(30);
    expect(m[3 * 20 + 2]).toBe(1);
    expect(m[8 * 20 + 6]).toBe(1);
    expect(m[3 * 20 + 7]).toBe(0);
    expect(m[9 * 20 + 2]).toBe(0);
    expect(m[2 * 20 + 2]).toBe(0);
    expect(m[3 * 20 + 1]).toBe(0);
  });
  it('treats an edge through pixel centres half-open, so rectangles that share an edge tile exactly', () => {
    const a = fillPolygon(rect(2.5, 3.5, 7.5, 9.5), 20, 20);
    const b = fillPolygon(rect(7.5, 3.5, 12.5, 9.5), 20, 20);
    const both = fillPolygon(rect(2.5, 3.5, 12.5, 9.5), 20, 20);
    expect(count(a)).toBe(30);
    expect(count(b)).toBe(30);
    for (let i = 0; i < a.length; i++) expect(a[i]! + b[i]!).toBe(both[i]);
    const c = fillPolygon(rect(2.5, 9.5, 7.5, 12.5), 20, 20);
    expect(count(fillPolygon(rect(2.5, 3.5, 7.5, 9.5), 20, 20)) + count(c)).toBe(
      count(fillPolygon(rect(2.5, 3.5, 7.5, 12.5), 20, 20))
    );
  });
  it('counts a vertex that lies on a scanline once (a rhombus of area 128 fills 128 pixels)', () => {
    const rhombus = pts([
      [2, 10.5],
      [10, 2.5],
      [18, 10.5],
      [10, 18.5],
    ]);
    expect(count(fillPolygon(rhombus, 20, 20))).toBe(128);
  });
  it('is independent of the direction the polygon is drawn in', () => {
    for (const rule of ['nonzero', 'evenodd'] as const) {
      for (const poly of [U, C, RING, SPIRAL, PENTAGRAM.map((p) => ({ x: p.x * 12, y: p.y * 12 }))]) {
        const a = fillPolygon(poly, 256, 256, rule);
        const b = fillPolygon([...poly].reverse(), 256, 256, rule);
        expect(Array.from(b)).toEqual(Array.from(a));
      }
    }
  });
  it('closes the polygon implicitly: an open stroke and its closed twin fill the same pixels', () => {
    const open = C;
    const closed = [...C, C[0]!];
    expect(Array.from(fillPolygon(closed, 256, 256))).toEqual(Array.from(fillPolygon(open, 256, 256)));
  });
  it('non-zero fills a loop that winds twice, even-odd leaves it out', () => {
    const star = PENTAGRAM;
    const nz = fillPolygon(star, 20, 20, 'nonzero');
    const eo = fillPolygon(star, 20, 20, 'evenodd');
    expect(nz[9 * 20 + 9]).toBe(1);
    expect(eo[9 * 20 + 9]).toBe(0);
    expect(count(nz)).toBeGreaterThan(count(eo));
    // The five tips are single-wound, so both rules fill them.
    expect(nz[5 * 20 + 10]).toBe(1);
    expect(eo[5 * 20 + 10]).toBe(1);
    // The doubly wound centre is the inner pentagon, circumradius 8 * 0.382: area 22.3, so about 22 pixels.
    expect(count(nz) - count(eo)).toBeGreaterThan(18);
    expect(count(nz) - count(eo)).toBeLessThan(26);
  });
  it('a figure of eight (two lobes of opposite winding) is filled in both lobes by both rules', () => {
    const bow = pts([
      [2, 2],
      [18, 18],
      [18, 2],
      [2, 18],
    ]);
    for (const rule of ['nonzero', 'evenodd'] as const) {
      const m = fillPolygon(bow, 20, 20, rule);
      expect(m[10 * 20 + 3]).toBe(1);
      expect(m[10 * 20 + 16]).toBe(1);
      expect(m[3 * 20 + 10]).toBe(0);
      expect(m[16 * 20 + 10]).toBe(0);
    }
  });
  it('clips to the grid, handles a polygon outside it and a huge one, and ignores fewer than three vertices', () => {
    expect(count(fillPolygon(rect(100, 100, 200, 200), 20, 20))).toBe(0);
    expect(count(fillPolygon(rect(-1e9, -1e9, 1e9, 1e9), 20, 20))).toBe(400);
    expect(count(fillPolygon(rect(-5, -5, 5, 5), 20, 20))).toBe(25);
    expect(count(fillPolygon(rect(15, 15, 40, 40), 20, 20))).toBe(25);
    expect(
      count(
        fillPolygon(
          pts([
            [1, 1],
            [9, 9],
          ]),
          20,
          20
        )
      )
    ).toBe(0);
    expect(count(fillPolygon([], 20, 20))).toBe(0);
    // Collinear points enclose nothing.
    expect(
      count(
        fillPolygon(
          pts([
            [1, 1],
            [5, 5],
            [9, 9],
          ]),
          20,
          20
        )
      )
    ).toBe(0);
    expect(
      count(
        fillPolygon(
          pts([
            [1, 5.5],
            [5, 5.5],
            [9, 5.5],
          ]),
          20,
          20
        )
      )
    ).toBe(0);
  });
});

describe('convexHull', () => {
  it('returns the corners counter-clockwise, without collinear or duplicate points', () => {
    const h = convexHull(
      pts([
        [0, 0],
        [5, 0],
        [10, 0],
        [10, 5],
        [10, 10],
        [5, 10],
        [0, 10],
        [0, 5],
        [5, 5],
        [5, 5],
        [0, 0],
      ])
    );
    expect(h).toHaveLength(4);
    expect(new Set(h.map((p) => `${p.x},${p.y}`))).toEqual(new Set(['0,0', '10,0', '10,10', '0,10']));
    let area = 0;
    for (let i = 0; i < h.length; i++) {
      const a = h[i]!;
      const b = h[(i + 1) % h.length]!;
      area += a.x * b.y - b.x * a.y;
    }
    expect(area / 2).toBe(100);
  });
  it('keeps a dent out and a bulge in, and hands back what it cannot hull', () => {
    expect(convexHull(U)).toHaveLength(4);
    expect(convexHull(C)).toHaveLength(4);
    expect(
      convexHull(
        pts([
          [0, 0],
          [4, 0],
          [2, 1],
          [4, 4],
          [0, 4],
        ])
      )
    ).toHaveLength(4);
    expect(
      convexHull(
        pts([
          [0, 0],
          [4, 0],
          [2, 6],
        ])
      )
    ).toHaveLength(3);
    expect(
      convexHull(
        pts([
          [0, 0],
          [2, 2],
          [4, 4],
          [1, 1],
        ])
      )
    ).toEqual(
      pts([
        [0, 0],
        [4, 4],
      ])
    );
    expect(convexHull(pts([[1, 1]]))).toEqual(pts([[1, 1]]));
    // Points that share an x are ordered by y first, whatever order they come in.
    const hull = convexHull(
      pts([
        [0, 5],
        [0, 0],
        [0, 10],
        [10, 5],
      ])
    );
    expect(new Set(hull.map((p) => `${p.x},${p.y}`))).toEqual(new Set(['0,0', '0,10', '10,5']));
    expect(convexHull([])).toEqual([]);
    expect(
      convexHull(
        pts([
          [1, 1],
          [1, 1],
        ])
      )
    ).toEqual(pts([[1, 1]]));
  });
});

describe('refusals', () => {
  it('refuses what cannot be a lasso, with a reason, never a mask', () => {
    expect(
      compileLasso(
        pts([
          [0, 0],
          [10, 10],
          [Number.NaN, 5],
        ]),
        256,
        256
      )
    ).toEqual({ ok: false, reason: 'non-finite' });
    expect(
      compileLasso(
        pts([
          [0, 0],
          [10, 10],
        ]),
        256,
        256
      )
    ).toEqual({ ok: false, reason: 'too-few-points' });
    expect(compileLasso([], 256, 256)).toEqual({ ok: false, reason: 'too-few-points' });
    // Collinear: three vertices on a line cover no pixel centre.
    expect(
      compileLasso(
        pts([
          [10, 10],
          [50, 50],
          [90, 90],
        ]),
        256,
        256
      )
    ).toEqual({ ok: false, reason: 'degenerate' });
    // A back-and-forth scribble covers nothing either.
    expect(
      compileLasso(
        pts([
          [10, 10],
          [90, 10],
          [20, 10],
          [80, 10],
        ]),
        256,
        256
      )
    ).toEqual({ ok: false, reason: 'degenerate' });
  });
  it('refuses a lasso that is too small, with the exact cut at MIN_LASSO_PIXELS', () => {
    expect(MIN_LASSO_PIXELS).toBe(16);
    expect(compileLasso(rect(10, 10, 13, 13), 256, 256)).toEqual({ ok: false, reason: 'tiny' });
    expect(compileLasso(rect(10, 10, 14, 14), 256, 256)).toMatchObject({ ok: true, insidePixels: 16 });
    expect(compileLasso(rect(10, 10, 14, 13), 256, 256)).toEqual({ ok: false, reason: 'tiny' });
    expect(compileLasso(rect(10, 10, 15, 15), 256, 256, { minPixels: 26 })).toEqual({ ok: false, reason: 'tiny' });
    expect(compileLasso(rect(10, 10, 15, 15), 256, 256, { minPixels: 25 })).toMatchObject({ ok: true });
  });
  it('refuses a lasso outside the image and a lasso that covers it', () => {
    expect(compileLasso(rect(-100, 50, -1, 100), 256, 256)).toEqual({ ok: false, reason: 'outside-image' });
    expect(compileLasso(rect(-100, 50, 0, 100), 256, 256)).toEqual({ ok: false, reason: 'outside-image' });
    expect(compileLasso(rect(256, 50, 300, 100), 256, 256)).toEqual({ ok: false, reason: 'outside-image' });
    expect(compileLasso(rect(50, -100, 100, 0), 256, 256)).toEqual({ ok: false, reason: 'outside-image' });
    expect(compileLasso(rect(50, 256, 100, 300), 256, 256)).toEqual({ ok: false, reason: 'outside-image' });
    expect(compileLasso(rect(0, 0, 256, 256), 256, 256)).toEqual({ ok: false, reason: 'whole-image' });
    expect(compileLasso(rect(-50, -50, 400, 400), 256, 256)).toEqual({ ok: false, reason: 'whole-image' });
    expect(compileLasso(rect(-1e9, -1e9, 1e9, 1e9), 256, 256)).toEqual({ ok: false, reason: 'whole-image' });
  });
  it('cuts "the whole image" at 99.9 percent of the grid, to the pixel', () => {
    expect(WHOLE_IMAGE_FRACTION).toBe(0.999);
    const nearlyAll = (k: number): Point[] =>
      pts([
        [0, 0],
        [256, 0],
        [256, 255],
        [k, 255],
        [k, 256],
        [0, 256],
      ]);
    // 255 full rows are 65280 pixels; the last row adds k. 99.9 percent of 65536 is 65470.46.
    expect(compileLasso(nearlyAll(190), 256, 256)).toMatchObject({ ok: true, insidePixels: 65470 });
    expect(compileLasso(nearlyAll(191), 256, 256)).toEqual({ ok: false, reason: 'whole-image' });
  });
  it('scales the cut by the document, not by the pixels it was drawn in', () => {
    expect(compileLasso(rect(0, 0, 4000, 3000), 4000, 3000)).toEqual({ ok: false, reason: 'whole-image' });
    expect(compileLasso(rect(0, 0, 2000, 3000), 4000, 3000)).toMatchObject({ ok: true, insidePixels: 128 * 256 });
  });
});

describe('the pole of inaccessibility', () => {
  it('lies inside the lasso where the centroid does not (U and C)', () => {
    for (const poly of [U, C]) {
      const c = ok(compileLasso(poly, 256, 256));
      // Centroid of the mask.
      let sx = 0;
      let sy = 0;
      for (let i = 0; i < c.mask.length; i++) {
        if (c.mask[i]) {
          sx += (i % PRIOR_SIZE) + 0.5;
          sy += Math.floor(i / PRIOR_SIZE) + 0.5;
        }
      }
      const cx = Math.floor(sx / c.insidePixels);
      const cy = Math.floor(sy / c.insidePixels);
      expect(c.mask[cy * PRIOR_SIZE + cx]).toBe(0);
      const pole = c.points[0]!;
      expect(pole.label).toBe(1);
      expect(c.mask[at(c, pole)]).toBe(1);
    }
  });
  it('is the deepest point: the golden U has its inscribed circle (radius 1.75 units = 44.8 px) in a corner of the base', () => {
    const c = ok(compileLasso(U, 256, 256));
    const pole = c.points[0]!;
    expect(near(pole, 44.8, 44.8, 1.2)).toBe(true);
    expect(-c.phi[at(c, pole)]!).toBeGreaterThan(44.3);
    expect(-c.phi[at(c, pole)]!).toBeLessThan(45.7);
    // Nothing is deeper.
    let deepest = 0;
    for (let i = 0; i < c.phi.length; i++) deepest = Math.max(deepest, -c.phi[i]!);
    expect(-c.phi[at(c, pole)]!).toBe(deepest);
  });
  it('is not where the border hides the contour: the U touches the image edge and the pole stays off it', () => {
    const c = ok(compileLasso(U, 256, 256));
    const px = pixelOf(c.points[0]!);
    expect(px.x).toBeGreaterThan(30);
    expect(px.y).toBeGreaterThan(30);
    // The image edge pixel is 0.5 px from the lasso's own edge.
    expect(c.phi[0]).toBeCloseTo(-0.5, 5);
  });
  it('breaks the tie between the two equal poles of the U by the start of the stroke, in either order', () => {
    const left = ok(compileLasso(U, 256, 256)).points[0]!;
    expect(centre(left).x).toBeLessThan(128);
    const startRight = [...U.slice(1), U[0]!];
    expect(startRight[0]).toEqual(U[1]);
    const right = ok(compileLasso(startRight, 256, 256)).points[0]!;
    expect(centre(right).x).toBeGreaterThan(128);
    expect(centre(right).x + centre(left).x).toBeCloseTo(256, 5);
    expect(centre(right).y).toBe(centre(left).y);
  });
  it('is the circle of three tangent walls on the C and on the ring, to within a pixel', () => {
    // C: spine 70 wide, bands 50, notch corner at (90,90): d from d^2 - 240d + 7400 = 0, d = 36.35, at (56.35, 76.35).
    const c = ok(compileLasso(C, 256, 256));
    expect(near(c.points[0]!, 56.35, 76.35, 1.2)).toBe(true);
    expect(-c.phi[at(c, c.points[0]!)]!).toBeGreaterThan(35.8);
    expect(-c.phi[at(c, c.points[0]!)]!).toBeLessThan(36.9);
    // Ring with a slit: top-left corner, d = 40 * sqrt(2) / (1 + sqrt(2)) = 23.43, at (53.43, 53.43).
    const r = ok(compileLasso(RING, 256, 256));
    expect(near(r.points[0]!, 53.43, 53.43, 1.2)).toBe(true);
    expect(-r.phi[at(r, r.points[0]!)]!).toBeGreaterThan(22.9);
    expect(-r.phi[at(r, r.points[0]!)]!).toBeLessThan(24);
  });
  it('is the centre of a disk and of a rectangle (the plateau end nearest the stroke start)', () => {
    const d = ok(compileLasso(DISK, 256, 256));
    expect(near(d.points[0]!, 128, 128, 1.6)).toBe(true);
    // 100 x 60 rectangle: half the short side is 30, the plateau runs x 80..120 at y 80; the start is (50,50).
    const r = ok(compileLasso(rect(50, 50, 150, 110), 256, 256));
    expect(near(r.points[0]!, 80, 80, 1.2)).toBe(true);
    const far = ok(
      compileLasso(
        pts([
          [150, 110],
          [50, 110],
          [50, 50],
          [150, 50],
        ]),
        256,
        256
      )
    );
    expect(near(far.points[0]!, 120, 80, 1.2)).toBe(true);
  });
  it('counts a lasso edge on the image border, and not one beyond it', () => {
    // A square with its left edge on the border: the pole is the centre of the square.
    const on = ok(compileLasso(rect(0, 78, 100, 178), 256, 256));
    expect(near(on.points[0]!, 50, 128, 1.2)).toBe(true);
    // The same square pushed 100 px past the border: the contour is gone, the plateau starts at the border.
    const past = ok(compileLasso(rect(-100, 78, 100, 178), 256, 256));
    expect(centre(past.points[0]!).x).toBeLessThan(2);
    // A half-plane far larger than the image: the deepest row is the one farthest from the only edge.
    const half = ok(compileLasso(rect(-1e9, -1e9, 1e9, 100), 256, 256));
    expect(pixelOf(half.points[0]!).y).toBe(0);
  });
  it('is inside the spiral, whose centroid is no help', () => {
    const c = ok(compileLasso(SPIRAL, 256, 256));
    expect(c.mask[at(c, c.points[0]!)]).toBe(1);
    expect(-c.phi[at(c, c.points[0]!)]!).toBeGreaterThan(7);
    // The stroke is 16 wide, so no point is deeper than 8 (plus a pixel of rasterisation).
    expect(-c.phi[at(c, c.points[0]!)]!).toBeLessThan(9);
  });
  it('picks by the documented order: depth, then nearest the anchor, then smaller x, then smaller y', () => {
    const w = 5;
    const mask = new Uint8Array(25).fill(1);
    const phi = new Float32Array(25).fill(-1);
    expect(poleOfInaccessibility(mask, phi, w, { x: 2.5, y: 2.5 })).toBe(12);
    expect(poleOfInaccessibility(mask, phi, w, { x: 0, y: 0 })).toBe(0);
    expect(poleOfInaccessibility(mask, phi, w, { x: 5, y: 5 })).toBe(24);
    // Deeper wins over nearer.
    phi[4] = -2;
    expect(poleOfInaccessibility(mask, phi, w, { x: 0, y: 0 })).toBe(4);
    // Two equal candidates at equal distance: smaller x.
    const m2 = new Uint8Array(25);
    const p2 = new Float32Array(25).fill(-3);
    m2[2 * w + 0] = 1;
    m2[2 * w + 4] = 1;
    expect(poleOfInaccessibility(m2, p2, w, { x: 2.5, y: 2.5 })).toBe(2 * w);
    // Equal distance and equal x: smaller y.
    const m3 = new Uint8Array(25);
    m3[0 * w + 2] = 1;
    m3[4 * w + 2] = 1;
    expect(poleOfInaccessibility(m3, p2, w, { x: 2.5, y: 2.5 })).toBe(2);
    // A depth of zero or less still has a winner: the candidate nearest the anchor.
    const flat = new Float32Array(25);
    expect(poleOfInaccessibility(mask, flat, w, { x: 2.5, y: 2.5 })).toBe(12);
    expect(poleOfInaccessibility(mask, new Float32Array(25).fill(3), w, { x: 0, y: 0 })).toBe(0);
    // Nothing inside: -1.
    expect(poleOfInaccessibility(new Uint8Array(25), p2, w, { x: 0, y: 0 })).toBe(-1);
    // Outside pixels do not compete however deep their phi.
    const m4 = new Uint8Array(25);
    m4[7] = 1;
    const p4 = new Float32Array(25).fill(-9);
    p4[7] = -1;
    expect(poleOfInaccessibility(m4, p4, w, { x: 0, y: 0 })).toBe(7);
  });
});

describe('pockets and negative points', () => {
  it('finds the notch of the U as one pocket of 28 percent of its box, and puts one negative point in it', () => {
    const c = ok(compileLasso(U, 256, 256));
    expect(c.pockets).toHaveLength(1);
    expect(c.pockets[0]!.fraction).toBeGreaterThan(0.27);
    expect(c.pockets[0]!.fraction).toBeLessThan(0.29);
    expect(c.points).toHaveLength(2);
    const neg = c.points[1]!;
    expect(neg.label).toBe(0);
    expect(c.mask[at(c, neg)]).toBe(0);
    // Middle of the notch (x = 128), on the plateau, at its end nearest the positive point.
    expect(near(neg, 127.5, 127.5, 1.5)).toBe(true);
    // Distance to the walls is the plateau value: half the notch (51.2).
    expect(c.phi[at(c, neg)]!).toBeGreaterThan(50);
    expect(c.phi[at(c, neg)]!).toBeLessThan(52);
  });
  it('puts the negative point of the C in its mouth, outside the lasso and inside the hull', () => {
    const c = ok(compileLasso(C, 256, 256));
    expect(c.points.map((p) => p.label)).toEqual([1, 0]);
    expect(c.mask[at(c, c.points[1]!)]).toBe(0);
    const hull = fillPolygon(convexHull(c.polygon), 256, 256);
    expect(hull[at(c, c.points[1]!)]).toBe(1);
    expect(near(c.points[1]!, 127.5, 127.5, 2)).toBe(true);
  });
  it('finds no pocket in a disk or a rectangle, where the bounding-box rule of the spec finds four', () => {
    for (const poly of [DISK, rect(50, 50, 150, 110)]) {
      const c = ok(compileLasso(poly, 256, 256));
      expect(c.pockets).toHaveLength(0);
      expect(c.points).toHaveLength(1);
    }
    const d = ok(compileLasso(DISK, 256, 256));
    const byBox = pocketsByBox(d.polygon, d.mask, d.phi, 256, 256);
    expect(byBox).toHaveLength(4);
    for (const p of byBox) expect(p.fraction).toBeGreaterThan(POCKET_FRACTION);
    expect(pocketsByHull(d.polygon, d.mask, d.phi, 256, 256)).toHaveLength(0);
  });
  it('agrees with the bounding-box rule where the shape is a U (the hull is the box)', () => {
    const c = ok(compileLasso(U, 256, 256));
    const byBox = pocketsByBox(c.polygon, c.mask, c.phi, 256, 256);
    expect(byBox.map((p) => p.area)).toEqual(c.pockets.map((p) => p.area));
    expect(byBox.map((p) => p.pole)).toEqual(c.pockets.map((p) => p.pole));
  });
  it('counts a pocket from POCKET_FRACTION of the box and not below it', () => {
    expect(POCKET_FRACTION).toBe(0.04);
    const u = ok(compileLasso(U, 256, 256));
    const f = u.pockets[0]!.fraction;
    expect(compileLasso(U, 256, 256, { pocketFraction: f })).toMatchObject({ ok: true, points: expect.any(Array) });
    expect(ok(compileLasso(U, 256, 256, { pocketFraction: f })).points).toHaveLength(2);
    expect(ok(compileLasso(U, 256, 256, { pocketFraction: f + 1e-9 })).points).toHaveLength(1);
    expect(ok(compileLasso(U, 256, 256, { pocketFraction: 0.27 })).points).toHaveLength(2);
    expect(ok(compileLasso(U, 256, 256, { pocketFraction: 0.29 })).points).toHaveLength(1);
  });
  it('treats the hole of the ring and its slit as ONE pocket, with its negative point in the hole', () => {
    const c = ok(compileLasso(RING, 256, 256));
    // The hole is 120 x 120 and the slit 40 x 12; the slit joins the hole to the outside of the lasso, inside the hull.
    expect(c.pockets).toHaveLength(1);
    expect(c.pockets[0]!.area).toBe(120 * 120 + 40 * 12);
    expect(c.points).toHaveLength(2);
    expect(near(c.points[1]!, 130, 130, 2)).toBe(true);
    expect(c.mask[at(c, c.points[1]!)]).toBe(0);
  });
  it('follows a pocket that winds: the gap of a spiral is one pocket with every pixel of hull minus lasso', () => {
    const c = ok(compileLasso(SPIRAL, 256, 256));
    const hull = fillPolygon(convexHull(c.polygon), 256, 256);
    expect(c.pockets).toHaveLength(1);
    expect(c.pockets[0]!.area).toBe(count(hull) - c.insidePixels);
  });
  it('orders pockets of equal size by the index of their deepest pixel', () => {
    // Two gaps of the same width: equal areas, the order falls to the pole index.
    const gaps = [30, 30];
    const top: Point[] = [];
    let x = 20;
    for (let i = 0; i <= gaps.length; i++) {
      top.push({ x, y: 40 }, { x: x + 10, y: 40 });
      x += 10;
      if (i < gaps.length) {
        top.push({ x, y: 150 }, { x: x + gaps[i]!, y: 150 });
        x += gaps[i]!;
      }
    }
    const c = ok(
      compileLasso(
        top.concat([
          { x, y: 200 },
          { x: 20, y: 200 },
        ]),
        256,
        256
      )
    );
    expect(c.pockets).toHaveLength(2);
    expect(c.pockets[0]!.area).toBe(c.pockets[1]!.area);
    expect(c.pockets[0]!.pole).toBeLessThan(c.pockets[1]!.pole);
  });
  it('picks each pocket point nearest the positive point, whichever pole the stroke start chose', () => {
    const left = ok(compileLasso(U, 256, 256));
    const right = ok(compileLasso([...U.slice(1), U[0]!], 256, 256));
    // The notch plateau is two pixels wide at its middle (x = 127.5 and 128.5), equally deep.
    expect(centre(left.points[1]!).x).toBeCloseTo(127.5, 5);
    expect(centre(right.points[1]!).x).toBeCloseTo(128.5, 5);
  });
  it('does not join a pocket at the right border to one at the left border of the next row', () => {
    // Notch A cut from the right (x 170 on, rows 90..119), notch B from the left (x to 86, rows 120..149): the last
    // pixel of A's last row and the first pixel of B's first row are neighbours in memory, not in the image.
    const poly = pts([
      [-50, 20],
      [306, 20],
      [306, 90],
      [170, 90],
      [170, 120],
      [306, 120],
      [306, 240],
      [-50, 240],
      [-50, 150],
      [86, 150],
      [86, 120],
      [-50, 120],
    ]);
    const c = ok(compileLasso(poly, 256, 256));
    expect(c.pockets.map((p) => p.area)).toEqual([86 * 30, 86 * 30]);
    expect(c.points.map((p) => p.label)).toEqual([1, 0, 0]);
  });
  it('does not join a pocket at the left border to one at the right border of the row above, either', () => {
    // Notch B is tall (rows 90..149, x to 86) and starts the scan; notch A (rows 120..149, x from 170) hangs from the
    // right. The first pixel of B's row 121 follows A's last pixel of row 120 in memory.
    const poly = pts([
      [-50, 20],
      [306, 20],
      [306, 120],
      [170, 120],
      [170, 150],
      [306, 150],
      [306, 240],
      [-50, 240],
      [-50, 150],
      [86, 150],
      [86, 90],
      [-50, 90],
    ]);
    const c = ok(compileLasso(poly, 256, 256));
    expect(c.pockets.map((p) => p.area)).toEqual([86 * 60, 86 * 30]);
  });
  it('keeps the four largest of six pockets, largest first, one negative in each', () => {
    expect(MAX_NEGATIVES).toBe(4);
    const c = ok(compileLasso(COMB.polygon, 256, 256));
    expect(c.pockets).toHaveLength(6);
    for (let i = 1; i < c.pockets.length; i++)
      expect(c.pockets[i - 1]!.area).toBeGreaterThanOrEqual(c.pockets[i]!.area);
    const negatives = c.points.slice(1);
    expect(negatives).toHaveLength(4);
    expect(c.points.map((p) => p.label)).toEqual([1, 0, 0, 0, 0]);
    // The four widest gaps are the last four of the comb, widest first.
    const gapOf = (p: { x: number; y: number }): number => {
      const x = centre(p).x;
      return COMB.spans.findIndex(([a, b]) => x >= a && x <= b);
    };
    expect(negatives.map(gapOf)).toEqual([5, 4, 3, 2]);
    for (const n of negatives) expect(c.mask[at(c, n)]).toBe(0);
    // The option moves the cap both ways.
    expect(ok(compileLasso(COMB.polygon, 256, 256, { maxNegatives: 2 })).points).toHaveLength(3);
    expect(ok(compileLasso(COMB.polygon, 256, 256, { maxNegatives: 0 })).points).toHaveLength(1);
    expect(ok(compileLasso(COMB.polygon, 256, 256, { maxNegatives: 9 })).points).toHaveLength(7);
  });
  it('keeps pockets of the part of the lasso that is on the image only, relative to the part of the box on the image', () => {
    // The U drawn twice as large, the right half off the image: only the left arm and half the notch are left.
    const big = U.map((p) => ({ x: p.x * 2 - 10, y: p.y * 2 - 10 }));
    const c = ok(compileLasso(big, 256, 256));
    expect(c.box.x1).toBe(MODEL_INPUT);
    expect(c.box.x0).toBe(0);
    expect(c.pockets).toHaveLength(1);
    expect(c.pockets[0]!.fraction).toBeGreaterThan(0.18);
    expect(c.pockets[0]!.fraction).toBeLessThan(0.2);
    for (const p of c.points) expect(c.mask[at(c, p)]).toBe(p.label === 1 ? 1 : 0);
  });
});

describe('the prior and the guard', () => {
  it('is +L deep inside, -L deep outside and linear across the ramp, both ways', () => {
    expect(PRIOR_LOGIT).toBe(6);
    expect(PRIOR_RAMP_PX).toBe(2);
    const phi = Float32Array.from([-9, -2, -1, -0.5, 0, 0.5, 1, 2, 9]);
    expect(Array.from(maskPrior(phi))).toEqual([6, 6, 3, 1.5, -0, -1.5, -3, -6, -6]);
    expect(Array.from(maskPrior(phi, 10, 4))).toEqual([10, 5, 2.5, 1.25, -0, -1.25, -2.5, -5, -10]);
    // Level 0 switches the prior off.
    expect(Array.from(maskPrior(phi, 0))).toEqual(new Array(9).fill(0));
    // No ramp: a hard step, the contour pixel (phi 0) on the outside.
    expect(Array.from(maskPrior(phi, 6, 0))).toEqual([6, 6, 6, 6, -6, -6, -6, -6, -6]);
  });
  it('has the sign of the lasso at every pixel of a compiled lasso, and its default strength', () => {
    const c = ok(compileLasso(U, 256, 256));
    let nIn = 0;
    for (let i = 0; i < c.prior.length; i++) {
      if (c.mask[i]) {
        expect(c.prior[i]).toBeGreaterThan(0);
        nIn++;
      } else {
        expect(c.prior[i]).toBeLessThan(0);
      }
      expect(Math.abs(c.prior[i]!)).toBeLessThanOrEqual(6);
    }
    expect(nIn).toBe(c.insidePixels);
    expect(c.prior[at(c, c.points[0]!)]).toBe(6);
    const strong = ok(compileLasso(U, 256, 256, { priorLogit: 10 }));
    expect(strong.prior[at(strong, strong.points[0]!)]).toBe(10);
    const off = ok(compileLasso(U, 256, 256, { priorLogit: 0 }));
    expect(off.prior.every((v) => v === 0)).toBe(true);
    const hard = ok(compileLasso(U, 256, 256, { rampPx: 0 }));
    expect(new Set(hard.prior)).toEqual(new Set([6, -6]));
    const wide = ok(compileLasso(U, 256, 256, { rampPx: 20 }));
    expect(Math.abs(wide.prior[0]!)).toBeLessThan(0.5);
  });
  it('clips the exterior beyond the guard and leaves everything else, and changes nothing without a guard', () => {
    const values = Float32Array.from([1, 2, 3, 4, 5]);
    const phi = Float32Array.from([-3, 0, 1.5, 2, 9]);
    expect(Array.from(applyExteriorGuard(values, phi, 2))).toEqual([1, 2, 3, 4, 0]);
    expect(Array.from(applyExteriorGuard(values, phi, 1.5))).toEqual([1, 2, 3, 4, 0].map((v, i) => (i === 3 ? 0 : v)));
    expect(Array.from(applyExteriorGuard(values, phi, 2, -7))).toEqual([1, 2, 3, 4, -7]);
    expect(Array.from(applyExteriorGuard(values, phi, Infinity))).toEqual([1, 2, 3, 4, 5]);
    expect(Array.from(applyExteriorGuard(values, phi, -1))).toEqual([0, 0, 0, 0, 0].map((v, i) => (i === 0 ? 1 : v)));
    expect(values[4]).toBe(5);
  });
});

describe('compileLasso refuses an invalid prior option at entry (PEWORK-368)', () => {
  // The card's lasso: a 60 x 60 square in a 100 x 100 document. It compiled with a non-finite prior when priorLogit was NaN.
  const SQUARE = rect(20, 20, 80, 80);
  const compile = (priorLogit: unknown) =>
    compileLasso(SQUARE, 100, 100, { priorLogit } as unknown as Parameters<typeof compileLasso>[3]);
  const allFinite = (a: Float32Array) => a.every((v) => Number.isFinite(v));

  it('control: the default prior is finite and signed, +6 inside and -6 outside', () => {
    const c = ok(compileLasso(SQUARE, 100, 100));
    expect(allFinite(c.prior)).toBe(true);
    expect(c.prior[at(c, c.points[0]!)]).toBe(6);
    expect(c.prior[0]).toBe(-6);
  });

  // Each of these used to compile with ok: true and a prior of NaN, +-Infinity or silent zeros.
  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Infinity],
    ['-Infinity', -Infinity],
    ['null', null],
    ['a numeric string', '6'],
    ['a bigint', 6n],
    ['an object', {}],
    ['an array', [6]],
    ['a double that is finite but not a finite float32 (1e39)', 1e39],
    ['-1e39', -1e39],
  ])('defect: priorLogit %s is refused with invalid-option, not compiled', (_name, value) => {
    expect(compile(value)).toEqual({ ok: false, reason: 'invalid-option' });
  });

  it('the refusal carries only a reason: no mask, prior or prompts leak out of a refused compile', () => {
    const r = compile(Number.NaN);
    expect(Object.keys(r).sort()).toEqual(['ok', 'reason']);
  });

  it('is checked at entry: before the points are read, and ahead of every other refusal', () => {
    // A bad option beats a bad lasso, and the points are never touched (a null array would throw if it were read).
    expect(compileLasso(null as unknown as Point[], 100, 100, { priorLogit: Number.NaN })).toEqual({
      ok: false,
      reason: 'invalid-option',
    });
    expect(compileLasso([], 100, 100, { priorLogit: Number.NaN })).toEqual({ ok: false, reason: 'invalid-option' });
    // ...and with a valid option the existing refusals are unchanged.
    expect(compileLasso([], 100, 100, { priorLogit: 6 })).toEqual({ ok: false, reason: 'too-few-points' });
    expect(
      compileLasso(
        pts([
          [0, 0],
          [10, 10],
          [Number.NaN, 5],
        ]),
        100,
        100,
        { priorLogit: 6 }
      )
    ).toEqual({
      ok: false,
      reason: 'non-finite',
    });
  });

  it('control: every valid value still compiles, with a finite prior bounded by |priorLogit|', () => {
    for (const level of [6, 10, 0.5, 1e-9, 100, 3e38]) {
      const c = ok(compile(level));
      expect(allFinite(c.prior), String(level)).toBe(true);
      expect(Math.max(...c.prior.map(Math.abs)), String(level)).toBeLessThanOrEqual(Math.fround(level));
      expect(c.prior[at(c, c.points[0]!)], String(level)).toBe(Math.fround(level));
    }
  });

  it('control: zero still switches the prior off (all zeros), as the module header says', () => {
    const c = ok(compile(0));
    expect(c.prior.every((v) => v === 0)).toBe(true);
    expect(allFinite(c.prior)).toBe(true);
    expect(ok(compile(-0)).prior.every((v) => v === 0)).toBe(true);
  });

  it('control: a finite negative value keeps its existing meaning, an inverted prior (unchanged behaviour)', () => {
    const c = ok(compile(-3));
    expect(allFinite(c.prior)).toBe(true);
    expect(c.prior[at(c, c.points[0]!)]).toBe(-3);
    expect(c.prior[0]).toBe(3);
  });

  it('control: an omitted or undefined priorLogit uses the default, and nothing else about the compile changed', () => {
    const base = ok(compileLasso(SQUARE, 100, 100));
    const undef = ok(compile(undefined));
    expect(Array.from(undef.prior)).toEqual(Array.from(base.prior));
    expect(Array.from(base.prior)).toEqual(Array.from(maskPrior(base.phi, PRIOR_LOGIT, PRIOR_RAMP_PX)));
    const explicit = ok(compile(4));
    expect(Array.from(explicit.prior)).toEqual(Array.from(maskPrior(base.phi, 4, PRIOR_RAMP_PX)));
    // The prompts, mask, phi and box do not depend on the prior option at all.
    expect(explicit.points).toEqual(base.points);
    expect(Array.from(explicit.mask)).toEqual(Array.from(base.mask));
    expect(Array.from(explicit.phi)).toEqual(Array.from(base.phi));
    expect(explicit.box).toEqual(base.box);
    expect(explicit.insidePixels).toBe(base.insidePixels);
  });

  it('the other options are untouched by the check: a bad rampPx or minPixels is not turned into invalid-option', () => {
    expect(compileLasso(SQUARE, 100, 100, { rampPx: 0 }).ok).toBe(true);
    expect(compileLasso(SQUARE, 100, 100, { minPixels: 1e9 })).toEqual({ ok: false, reason: 'tiny' });
  });
});

describe('compileLasso, the whole', () => {
  it('maps the lasso to model space: pixel centres, the box clipped to the image, anisotropic documents', () => {
    const c = ok(compileLasso(rect(1000, 750, 3000, 2250), 4000, 3000));
    expect(c.box).toEqual({ x0: 256, y0: 256, x1: 768, y1: 768 });
    for (const p of c.points) {
      expect((p.x / 4) % 1).toBe(0.5);
      expect((p.y / 4) % 1).toBe(0.5);
      expect(p.x).toBeGreaterThan(256);
      expect(p.x).toBeLessThan(768);
    }
    const clipped = ok(compileLasso(rect(-100, -50, 128, 128), 256, 256));
    expect(clipped.box).toEqual({ x0: 0, y0: 0, x1: 512, y1: 512 });
    const far = ok(compileLasso(rect(200, 100, 5000, 180), 256, 256));
    expect(far.box).toEqual({ x0: 800, y0: 400, x1: 1024, y1: 720 });
    const tall = ok(compileLasso(rect(100, 100, 180, 5000), 256, 256));
    expect(tall.box).toEqual({ x0: 400, y0: 400, x1: 720, y1: 1024 });
  });
  it('is a function of the points alone: twice the same result, and the input is not touched', () => {
    const input = C.map((p) => ({ ...p }));
    const a = ok(compileLasso(input, 256, 256));
    const b = ok(compileLasso(input, 256, 256));
    expect(input).toEqual(C);
    expect(a.points).toEqual(b.points);
    expect(Array.from(a.prior)).toEqual(Array.from(b.prior));
    expect(Array.from(a.mask)).toEqual(Array.from(b.mask));
    expect(a.pockets).toEqual(b.pockets);
  });
  it('closes an open stroke: the C drawn open and drawn closed compile to the same prompts', () => {
    const open = ok(compileLasso(C, 256, 256));
    const closed = ok(compileLasso([...C, C[0]!], 256, 256));
    expect(closed.points).toEqual(open.points);
    expect(closed.insidePixels).toBe(open.insidePixels);
  });
  it('applies the fill rule: the pentagram is filled by non-zero winding and hollow by even-odd', () => {
    const big = PENTAGRAM.map((p) => ({ x: p.x * 12, y: p.y * 12 }));
    const nz = ok(compileLasso(big, 256, 256));
    const eo = ok(compileLasso(big, 256, 256, { rule: 'evenodd' }));
    expect(nz.insidePixels).toBeGreaterThan(eo.insidePixels);
    const centreIndex = 120 * 256 + 120;
    expect(nz.mask[centreIndex]).toBe(1);
    expect(eo.mask[centreIndex]).toBe(0);
    // The hollow centre is a pocket-free hole: the pole sits in a tip, inside.
    expect(eo.mask[at(eo, eo.points[0]!)]).toBe(1);
  });
  it('holds the invariants on every fixture: positive inside, negatives outside the lasso and inside its hull', () => {
    for (const [name, poly] of [
      ['U', U],
      ['C', C],
      ['ring', RING],
      ['spiral', SPIRAL],
      ['disk', DISK],
      ['comb', COMB.polygon],
    ] as const) {
      const c = ok(compileLasso(poly, 256, 256));
      const hull = fillPolygon(convexHull(c.polygon), 256, 256);
      expect(c.points[0]!.label, name).toBe(1);
      expect(c.mask[at(c, c.points[0]!)], name).toBe(1);
      for (const p of c.points.slice(1)) {
        expect(p.label, name).toBe(0);
        expect(c.mask[at(c, p)], name).toBe(0);
        expect(hull[at(c, p)], name).toBe(1);
      }
      expect(c.points.length, name).toBeLessThanOrEqual(1 + MAX_NEGATIVES);
      expect(c.phi.length).toBe(PRIOR_SIZE * PRIOR_SIZE);
      expect(c.prior.length).toBe(PRIOR_SIZE * PRIOR_SIZE);
      // phi has the sign of the mask.
      for (let i = 0; i < c.phi.length; i += 97) expect(c.phi[i]! < 0, name).toBe(c.mask[i] === 1);
    }
  });
  it('reads the contour beyond the grid: a lasso edge off the image is a contour, and the image border is not', () => {
    expect(FIELD_PAD).toBe(363);
    // The only edge is the line y = 200; the grid border above it is not a contour, so row 0 is 200 px from it.
    const half = ok(compileLasso(rect(-5000, -5000, 5000, 200), 256, 256));
    expect(half.insidePixels).toBe(200 * 256);
    expect(half.phi[0]).toBeCloseTo(-199.5, 4);
    expect(half.phi[199 * 256]).toBeCloseTo(-0.5, 4);
    expect(half.phi[200 * 256]).toBeCloseTo(0.5, 4);
    expect(half.phi[255 * 256 + 255]).toBeCloseTo(55.5, 4);
  });
  it('is exact when the nearest contour is 340 px beyond the grid and everything in the grid is farther', () => {
    // Lasso edge at x = 595, 340 px right of the pixel (255, 0); a notch at the far corner is 350 px away.
    const lasso = pts([
      [-5000, -5000],
      [595, -5000],
      [595, 5000],
      [-5000, 5000],
      [-5000, 256],
      [8, 256],
      [8, 247],
      [-5000, 247],
    ]);
    const c = ok(compileLasso(lasso, 256, 256));
    expect(c.insidePixels).toBe(256 * 256 - 72);
    expect(c.phi[255]).toBeCloseTo(-339.5, 3);
    // Straight down from the corner pixel to the notch, 247 rows.
    expect(c.phi[0]).toBeCloseTo(-246.5, 3);
  });
});

describe('packPrompts', () => {
  const pos: PromptPoint = { x: 100, y: 110, label: 1 };
  const neg1: PromptPoint = { x: 200, y: 210, label: 0 };
  const neg2: PromptPoint = { x: 300, y: 310, label: 0 };
  const box = { x0: 10, y0: 20, x1: 900, y1: 800 };
  it('lays out points then one pad point when there is no box (the reference path)', () => {
    const p = packPrompts([pos, neg1], null);
    expect(Array.from(p.labels)).toEqual([1, 0, -1]);
    expect(Array.from(p.coords)).toEqual([100, 110, 200, 210, 0, 0]);
    expect(p.used).toBe(2);
    expect(p.message).toBeNull();
  });
  it('lays out points then the box corners, labels 2 and 3, and no pad, when there is a box', () => {
    const p = packPrompts([pos, neg1], box);
    expect(Array.from(p.labels)).toEqual([1, 0, 2, 3]);
    expect(Array.from(p.coords)).toEqual([100, 110, 200, 210, 10, 20, 900, 800]);
    expect(p.used).toBe(4);
    expect(p.message).toBeNull();
  });
  it('fills every slot with a pad in the static mode, with or without a box', () => {
    const a = packPrompts([pos, neg1], null, { mode: 'static' });
    expect(a.labels).toHaveLength(PROMPT_SLOTS);
    expect(Array.from(a.labels).slice(0, 4)).toEqual([1, 0, -1, -1]);
    expect(a.used).toBe(2);
    expect(a.coords).toHaveLength(2 * PROMPT_SLOTS);
    const b = packPrompts([pos, neg1], box, { mode: 'static', slots: 8 });
    expect(Array.from(b.labels)).toEqual([1, 0, 2, 3, -1, -1, -1, -1]);
    expect(Array.from(b.coords).slice(8)).toEqual(new Array(8).fill(0));
    expect(b.used).toBe(4);
  });
  it('drops the last negatives and says so when the slots run out, keeping the positive and the box', () => {
    const many = [pos, neg1, neg2, { ...neg2, x: 400 }, { ...neg2, x: 500 }];
    const p = packPrompts(many, box, { slots: 4 });
    expect(Array.from(p.labels)).toEqual([1, 0, 2, 3]);
    expect(Array.from(p.coords)).toEqual([100, 110, 200, 210, 10, 20, 900, 800]);
    expect(p.message).toBe('3 of 7 prompts did not fit in 4 slots and were dropped');
    const q = packPrompts(many, null, { slots: 4 });
    expect(Array.from(q.labels)).toEqual([1, 0, 0, 0, -1]);
    expect(q.message).toBe('1 of 5 prompts did not fit in 4 slots and were dropped');
    expect(q.used).toBe(4);
    // Exactly full: no message and, without a box, the reference path's pad point still follows.
    const full = packPrompts([pos, neg1, neg2], null, { slots: 3 });
    expect(full.message).toBeNull();
    expect(Array.from(full.labels)).toEqual([1, 0, 0, -1]);
  });
  it('keeps the positive points whatever order they come in, and the order inside each label', () => {
    const negA: PromptPoint = { x: 1, y: 1, label: 0 };
    const negB: PromptPoint = { x: 2, y: 2, label: 0 };
    const p1: PromptPoint = { x: 3, y: 3, label: 1 };
    const p2: PromptPoint = { x: 4, y: 4, label: 1 };
    const p = packPrompts([negA, negB, p1, p2], null, { slots: 3 });
    expect(Array.from(p.labels)).toEqual([1, 1, 0, -1]);
    expect(Array.from(p.coords)).toEqual([3, 3, 4, 4, 1, 1, 0, 0]);
    expect(p.message).toBe('1 of 4 prompts did not fit in 3 slots and were dropped');
  });
  it('refuses slot counts that cannot hold a point and a box', () => {
    for (const slots of [0, 1, 2, -3, 3.5, Number.NaN]) {
      expect(() => packPrompts([pos], box, { slots })).toThrow(RangeError);
    }
    expect(() => packPrompts([pos], box, { slots: 3 })).not.toThrow();
  });
  it('packs a compiled lasso: the box of the lasso and its points, in model space', () => {
    const c = ok(compileLasso(U, 256, 256));
    const p = packPrompts(c.points, c.box);
    expect(Array.from(p.labels)).toEqual([1, 0, 2, 3]);
    expect(p.coords[4]).toBe(0);
    expect(p.coords[6]).toBe(MODEL_INPUT);
  });
});
