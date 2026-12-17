import { describe, expect, it } from 'vitest';

import type { Point } from '../../contexts/general-types.ts';
import { applyHomography, type Homography } from '../homography.ts';
import {
  addPlane,
  enterLayoutMode,
  enterWarpMode,
  estimateHomographyDLT,
  findSharedEdges,
  moveLayoutCorner,
  moveWarpCorner,
  createPerspectiveWarpModel,
  quadFromRect,
  quadHomography,
  removePlane,
  renderPerspectiveWarp,
  snapToCorner,
  validateQuad,
  type ModelEdit,
  type PerspectiveWarpModel,
  type Quad,
} from '../perspective-warp.ts';

// Deterministic generator so the noise test is reproducible.
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function gaussian(next: () => number): number {
  const u = Math.max(next(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
}

function image(
  width: number,
  height: number,
  fill: (x: number, y: number) => [number, number, number, number]
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(fill(x, y), (y * width + x) * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

function expectOk(edit: ModelEdit): PerspectiveWarpModel {
  if (!edit.ok) throw new Error(`edit rejected: ${edit.reason} ${edit.quadReason ?? ''}`);
  return edit.model;
}

function map(matrix: Homography, p: Point): Point {
  const q = applyHomography(matrix, p);
  if (!q) throw new Error('point at infinity');
  return q;
}

const unit: Quad = quadFromRect(0, 0, 1, 1);

describe('validateQuad', () => {
  it('accepts convex quads of either winding', () => {
    expect(validateQuad(unit)).toMatchObject({ ok: true, area: 1, orientation: 1 });
    const reversed = [unit[0], unit[3], unit[2], unit[1]] as unknown as Quad;
    expect(validateQuad(reversed)).toMatchObject({ ok: true, orientation: -1 });
    expect(
      validateQuad([
        { x: 0.1, y: 0.05 },
        { x: 1, y: 0 },
        { x: 0.8, y: 0.9 },
        { x: 0, y: 1 },
      ])
    ).toMatchObject({ ok: true });
  });

  it('rejects a self-intersecting (bow-tie) quad', () => {
    const bowtie: Quad = [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 10, y: 0 },
      { x: 0, y: 10 },
    ];
    expect(validateQuad(bowtie)).toEqual({ ok: false, reason: 'self-intersecting' });
  });

  it('rejects three collinear corners, with the middle one inside or outside the span', () => {
    const flat: Quad = [
      { x: 0, y: 0 },
      { x: 5, y: 0 },
      { x: 10, y: 0 },
      { x: 5, y: 8 },
    ];
    expect(validateQuad(flat)).toEqual({ ok: false, reason: 'collinear-corners' });
    const beyond: Quad = [
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 10, y: 0 },
      { x: 5, y: 8 },
    ];
    expect(validateQuad(beyond)).toEqual({ ok: false, reason: 'collinear-corners' });
  });

  it('rejects a concave quad, duplicate corners and non-finite input', () => {
    const dart: Quad = [
      { x: 0, y: 0 },
      { x: 10, y: 0 },
      { x: 2, y: 2 },
      { x: 0, y: 10 },
    ];
    expect(validateQuad(dart)).toEqual({ ok: false, reason: 'non-convex' });
    expect(validateQuad([unit[0], unit[0], unit[2], unit[3]])).toEqual({ ok: false, reason: 'duplicate-corners' });
    expect(validateQuad([{ x: NaN, y: 0 }, unit[1], unit[2], unit[3]])).toEqual({ ok: false, reason: 'non-finite' });
  });
});

describe('estimateHomographyDLT', () => {
  it('reproduces the ticket test vector from four exact correspondences', () => {
    const destination: Quad = [
      { x: 0.1, y: 0.05 },
      { x: 1, y: 0 },
      { x: 0.8, y: 0.9 },
      { x: 0, y: 1 },
    ];
    const result = estimateHomographyDLT(unit, destination);
    if (!result.ok) throw new Error(result.reason);
    const m = result.matrix;
    const expected = [0.971429, -0.1, 0.1, -0.05, 1.092857, 0.05, 0.071429, 0.142857, 1];
    [m.a, m.b, m.c, m.d, m.e, m.f, m.g, m.h, m.i].forEach((value, k) => expect(value).toBeCloseTo(expected[k], 5));
    expect(map(m, { x: 0.5, y: 0.5 })).toEqual({ x: expect.closeTo(0.483871, 5), y: expect.closeTo(0.516129, 5) });
    expect(map(m, { x: 0.25, y: 0.75 })).toEqual({ x: expect.closeTo(0.238095, 5), y: expect.closeTo(0.761905, 5) });
    expect(result.maxError).toBeLessThan(1e-12);
    expect(result.conditionNumber).toBeGreaterThan(1);
    expect(Number.isFinite(result.conditionNumber)).toBe(true);
  });

  it('recovers a known homography from four pairs at pixel scale', () => {
    const truth: Homography = { a: 1.2, b: 0.1, c: 300, d: -0.05, e: 0.9, f: 120, g: 2e-4, h: -1e-4, i: 1 };
    const source = quadFromRect(1000, 2000, 3000, 2000);
    const destination = source.map((p) => map(truth, p)) as unknown as Quad;
    const result = estimateHomographyDLT(source, destination);
    if (!result.ok) throw new Error(result.reason);
    for (const p of [
      { x: 1500, y: 2500 },
      { x: 3900, y: 3900 },
      { x: 1000, y: 4000 },
      { x: 2500, y: 3000 },
    ]) {
      const got = map(result.matrix, p);
      const want = map(truth, p);
      expect(got.x).toBeCloseTo(want.x, 6);
      expect(got.y).toBeCloseTo(want.y, 6);
    }
    for (const [key, value] of Object.entries(truth)) {
      expect(result.matrix[key as keyof Homography]).toBeCloseTo(value, 6);
    }
  });

  it('degrades gracefully with noisy over-determined pairs, and more pairs fit better than four', () => {
    const truth: Homography = { a: 0.9, b: 0.15, c: 20, d: -0.1, e: 1.1, f: -10, g: 3e-4, h: 1e-4, i: 1 };
    const next = rng(42);
    const sample = (count: number) => {
      const source: Point[] = [];
      for (let k = 0; k < count; k++) source.push({ x: next() * 800, y: next() * 600 });
      return source;
    };
    const sigma = 0.5;
    const noisy = (source: Point[]) =>
      source.map((p) => {
        const q = map(truth, p);
        return { x: q.x + sigma * gaussian(next), y: q.y + sigma * gaussian(next) };
      });
    const probes: Point[] = [];
    for (let k = 0; k < 200; k++) probes.push({ x: next() * 800, y: next() * 600 });
    const meanError = (matrix: Homography) =>
      probes.reduce((total, p) => {
        const got = map(matrix, p);
        const want = map(truth, p);
        return total + Math.hypot(got.x - want.x, got.y - want.y);
      }, 0) / probes.length;

    let many = 0;
    let few = 0;
    const trials = 20;
    for (let t = 0; t < trials; t++) {
      const big = sample(60);
      const manyResult = estimateHomographyDLT(big, noisy(big));
      const fewSource = [
        { x: 20, y: 20 },
        { x: 780, y: 30 },
        { x: 760, y: 580 },
        { x: 30, y: 570 },
      ];
      const fewResult = estimateHomographyDLT(fewSource, noisy(fewSource));
      if (!manyResult.ok || !fewResult.ok) throw new Error('estimate failed');
      many += meanError(manyResult.matrix);
      few += meanError(fewResult.matrix);
      expect(manyResult.rmsError).toBeGreaterThan(0.1);
      expect(manyResult.rmsError).toBeLessThan(1.5);
    }
    expect(many / trials).toBeLessThan(0.6);
    expect(many / trials).toBeLessThan(few / trials);
  });

  it('stays accurate when coordinates are large and offset (normalisation)', () => {
    const source = quadFromRect(1e5, 1e5, 4000, 3000);
    const destination: Quad = [
      { x: 100100, y: 100050 },
      { x: 104000, y: 100000 },
      { x: 103800, y: 102900 },
      { x: 100000, y: 103000 },
    ];
    const result = estimateHomographyDLT(source, destination);
    if (!result.ok) throw new Error(result.reason);
    expect(result.maxError).toBeLessThan(1e-6);
  });

  it('refuses degenerate input', () => {
    const line = [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 2, y: 2 },
      { x: 3, y: 3 },
    ];
    expect(estimateHomographyDLT(line, unit)).toMatchObject({ ok: false, reason: 'degenerate-configuration' });
    // three collinear sources among four
    const threeOnALine = [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
      { x: 1, y: 1 },
    ];
    expect(estimateHomographyDLT(threeOnALine, unit).ok).toBe(false);
    // collapsed destination
    expect(estimateHomographyDLT(unit, [unit[0], unit[0], unit[0], unit[0]])).toMatchObject({ ok: false });
    expect(
      estimateHomographyDLT(unit, [
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 2, y: 0 },
        { x: 3, y: 0 },
      ]).ok
    ).toBe(false);
    expect(estimateHomographyDLT(unit.slice(0, 3), unit.slice(0, 3))).toMatchObject({
      ok: false,
      reason: 'too-few-pairs',
    });
    expect(estimateHomographyDLT(unit, unit.slice(0, 3))).toMatchObject({ ok: false, reason: 'length-mismatch' });
    expect(estimateHomographyDLT(unit, [{ x: NaN, y: 0 }, unit[1], unit[2], unit[3]])).toMatchObject({
      ok: false,
      reason: 'non-finite',
    });
    const bowtie: Quad = [
      { x: 0, y: 0 },
      { x: 10, y: 10 },
      { x: 10, y: 0 },
      { x: 0, y: 10 },
    ];
    expect(quadHomography(unit, bowtie)).toMatchObject({
      ok: false,
      reason: 'invalid-destination-quad',
      quadReason: 'self-intersecting',
    });
    expect(quadHomography(bowtie, unit)).toMatchObject({ ok: false, reason: 'invalid-source-quad' });
  });
});

describe('estimateHomographyDLT conditioning limit', () => {
  /** A 10 x `height` rectangle mapped to itself: the exact answer is the identity, the conditioning about 25 / height. */
  const thin = (height: number): Quad => quadFromRect(0, 0, 10, height);

  it('accepts a badly scaled but solvable configuration under the default limit of 1e8', () => {
    for (const height of [1e-1, 1e-3, 1e-6]) {
      const result = estimateHomographyDLT(thin(height), thin(height));
      if (!result.ok) throw new Error(`height ${height}: ${result.reason}`);
      expect(result.conditionNumber).toBeGreaterThan(100);
      expect(result.conditionNumber).toBeLessThan(1e8);
    }
  });

  it('refuses one past 1e8 as ill-conditioned, and the limit is an option', () => {
    const result = estimateHomographyDLT(thin(1.5e-7), thin(1.5e-7));
    expect(result).toMatchObject({ ok: false, reason: 'ill-conditioned' });
    if (result.ok || result.reason !== 'ill-conditioned') throw new Error('expected ill-conditioned');
    expect(result.conditionNumber).toBeGreaterThan(1e8);
    expect(result.conditionNumber).toBeLessThan(1e9);
    // Raising the limit lets it past that gate (the next one, `singular`, then refuses a matrix this close to rank 3).
    expect(estimateHomographyDLT(thin(1.5e-7), thin(1.5e-7), { maxConditionNumber: 1e10 })).not.toMatchObject({
      reason: 'ill-conditioned',
    });
    expect(estimateHomographyDLT(thin(1e-3), thin(1e-3), { maxConditionNumber: 1e5 }).ok).toBe(true);
    expect(estimateHomographyDLT(thin(1e-3), thin(1e-3), { maxConditionNumber: 1e3 })).toMatchObject({
      ok: false,
      reason: 'ill-conditioned',
    });
  });
});

describe('layout and warp mode semantics', () => {
  const left = quadFromRect(0, 0, 32, 48);
  const right = quadFromRect(32, 0, 32, 48);

  function twoPlanes(): PerspectiveWarpModel {
    let model = createPerspectiveWarpModel(64, 48);
    model = expectOk(addPlane(model, 'A', left));
    model = expectOk(addPlane(model, 'B', right));
    return model;
  }

  it('edits sources only in layout mode and destinations only in warp mode', () => {
    const model = twoPlanes();
    expect(moveWarpCorner(model, 'A', 0, { x: 1, y: 1 })).toMatchObject({ ok: false, reason: 'wrong-mode' });
    const warp = expectOk(enterWarpMode(model));
    expect(moveLayoutCorner(warp, 'A', 0, { x: 1, y: 1 })).toMatchObject({ ok: false, reason: 'wrong-mode' });
    expect(addPlane(warp, 'C', quadFromRect(0, 0, 4, 4))).toMatchObject({ ok: false, reason: 'wrong-mode' });
    expect(removePlane(warp, 'A')).toMatchObject({ ok: false, reason: 'wrong-mode' });
    const moved = expectOk(moveWarpCorner(warp, 'A', 0, { x: 3, y: 2 }));
    expect(moved.planes[0].source).toEqual(left);
    expect(moved.planes[0].destination[0]).toEqual({ x: 3, y: 2 });
  });

  it('keeps destination equal to source while laying out, and resets it when returning to layout', () => {
    let model = twoPlanes();
    model = expectOk(moveLayoutCorner(model, 'A', 0, { x: 2, y: 3 }));
    expect(model.planes[0].destination).toEqual(model.planes[0].source);
    const warp = expectOk(moveWarpCorner(expectOk(enterWarpMode(model)), 'A', 3, { x: 4, y: 40 }));
    expect(warp.planes[0].destination).not.toEqual(warp.planes[0].source);
    const back = enterLayoutMode(warp);
    expect(back.mode).toBe('layout');
    expect(back.planes[0].destination).toEqual(back.planes[0].source);
  });

  it('refuses warp mode with no planes, and invalid or out-of-image layout edits', () => {
    expect(enterWarpMode(createPerspectiveWarpModel(10, 10))).toMatchObject({ ok: false, reason: 'no-planes' });
    const model = twoPlanes();
    expect(addPlane(model, 'A', quadFromRect(1, 1, 4, 4))).toMatchObject({ ok: false, reason: 'duplicate-plane-id' });
    expect(addPlane(model, 'Z', quadFromRect(60, 40, 20, 20))).toMatchObject({ ok: false, reason: 'out-of-bounds' });
    expect(
      addPlane(model, 'Z', [
        { x: 0, y: 0 },
        { x: 10, y: 10 },
        { x: 10, y: 0 },
        { x: 0, y: 10 },
      ])
    ).toMatchObject({
      ok: false,
      reason: 'invalid-quad',
      quadReason: 'self-intersecting',
    });
    // dragging corner 0 of A across to make a bow-tie is refused and leaves the model unchanged
    expect(moveLayoutCorner(model, 'A', 0, { x: 40, y: 60 })).toMatchObject({ ok: false });
    expect(moveLayoutCorner(model, 'A', 7, { x: 1, y: 1 })).toMatchObject({ ok: false, reason: 'bad-corner-index' });
  });

  it('refuses a layout corner dragged out of the image, on every side, leaving the model unchanged', () => {
    const model = twoPlanes();
    expect(moveLayoutCorner(model, 'A', 0, { x: -3, y: 4 })).toMatchObject({ ok: false, reason: 'out-of-bounds' });
    expect(moveLayoutCorner(model, 'A', 0, { x: 4, y: -0.5 })).toMatchObject({ ok: false, reason: 'out-of-bounds' });
    expect(moveLayoutCorner(model, 'B', 2, { x: 64.5, y: 40 })).toMatchObject({ ok: false, reason: 'out-of-bounds' });
    expect(moveLayoutCorner(model, 'B', 2, { x: 60, y: 49 })).toMatchObject({ ok: false, reason: 'out-of-bounds' });
    // The image border itself is inside.
    expect(moveLayoutCorner(model, 'B', 2, { x: 64, y: 48 }).ok).toBe(true);
    expect(model.planes[0].source).toEqual(left);
  });

  it('snaps layout corners to a neighbouring plane and welds them', () => {
    let model = createPerspectiveWarpModel(64, 48);
    model = expectOk(addPlane(model, 'A', left));
    model = expectOk(
      addPlane(model, 'B', [
        { x: 33.5, y: 0.8 },
        { x: 64, y: 0 },
        { x: 64, y: 48 },
        { x: 33.2, y: 47.5 },
      ])
    );
    expect(snapToCorner(model, { x: 33, y: 1 }, 2, 'B')).toEqual({ x: 32, y: 0 });
    expect(snapToCorner(model, { x: 40, y: 20 }, 2)).toBeNull();
    model = expectOk(moveLayoutCorner(model, 'B', 0, { x: 33, y: 1 }, 2));
    model = expectOk(moveLayoutCorner(model, 'B', 3, { x: 33.4, y: 47 }, 2));
    expect(model.planes[1].source[0]).toEqual({ x: 32, y: 0 });
    expect(model.planes[1].source[3]).toEqual({ x: 32, y: 48 });
    expect(findSharedEdges(model.planes)).toEqual([{ a: { planeId: 'A', edge: 1 }, b: { planeId: 'B', edge: 3 } }]);
  });

  it('moves welded corners together and refuses a move that breaks any plane atomically', () => {
    const warp = expectOk(enterWarpMode(twoPlanes()));
    const moved = expectOk(moveWarpCorner(warp, 'A', 1, { x: 36, y: 4 }));
    expect(moved.planes[0].destination[1]).toEqual({ x: 36, y: 4 });
    expect(moved.planes[1].destination[0]).toEqual({ x: 36, y: 4 });
    expect(moved.planes[1].destination[1]).toEqual(right[1]);
    // pulling the shared vertex far across B's far edge makes B concave/crossing: refused, nothing changes
    const refused = moveWarpCorner(warp, 'A', 1, { x: 90, y: 90 });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.planeId).toBeDefined();
    expect(warp.planes[1].destination).toEqual(right);
  });
});

describe('renderPerspectiveWarp', () => {
  const W = 64;
  const H = 48;
  const textured = image(W, H, (x, y) => [
    (x * 37 + y * 11) % 256,
    (x * 5 + y * 91) % 256,
    (x * y) % 256,
    255 - ((x + y) % 7) * 20,
  ]);

  function gridModel(): PerspectiveWarpModel {
    let model = createPerspectiveWarpModel(W, H);
    model = expectOk(addPlane(model, 'A', quadFromRect(0, 0, 32, H)));
    model = expectOk(addPlane(model, 'B', quadFromRect(32, 0, 32, H)));
    return expectOk(enterWarpMode(model));
  }

  it('is a byte-exact identity for full-image identity quads', () => {
    let model = createPerspectiveWarpModel(W, H);
    model = expectOk(addPlane(model, 'full', quadFromRect(0, 0, W, H)));
    model = expectOk(enterWarpMode(model));
    const out = renderPerspectiveWarp(textured, model);
    expect(Array.from(out.data)).toEqual(Array.from(textured.data));
  });

  it('is a byte-exact identity for a sub-region plane and for adjoining identity planes', () => {
    let model = createPerspectiveWarpModel(W, H);
    model = expectOk(addPlane(model, 'sub', quadFromRect(10, 8, 30, 20)));
    model = expectOk(enterWarpMode(model));
    expect(Array.from(renderPerspectiveWarp(textured, model, { outside: 'source' }).data)).toEqual(
      Array.from(textured.data)
    );
    const out = renderPerspectiveWarp(textured, gridModel(), { outside: 'source' });
    expect(Array.from(out.data)).toEqual(Array.from(textured.data));
    expect(Array.from(renderPerspectiveWarp(textured, gridModel()).data)).toEqual(Array.from(textured.data));
  });

  it('returns an untouched copy in layout mode and rejects a mismatched image size', () => {
    const layout = enterLayoutMode(gridModel());
    const out = renderPerspectiveWarp(textured, layout);
    expect(out).not.toBe(textured);
    expect(Array.from(out.data)).toEqual(Array.from(textured.data));
    expect(() =>
      renderPerspectiveWarp(
        image(8, 8, () => [0, 0, 0, 255]),
        layout
      )
    ).toThrow(RangeError);
  });

  it('is deterministic', () => {
    const warped = expectOk(moveWarpCorner(gridModel(), 'A', 1, { x: 36, y: 5 }));
    const a = renderPerspectiveWarp(textured, warped);
    const b = renderPerspectiveWarp(textured, warped);
    expect(Array.from(a.data)).toEqual(Array.from(b.data));
  });

  describe('shared edge between adjoining planes', () => {
    function warpedGrid(): PerspectiveWarpModel {
      let model = gridModel();
      model = expectOk(moveWarpCorner(model, 'A', 1, { x: 37, y: 6 })); // top of the shared edge
      model = expectOk(moveWarpCorner(model, 'A', 2, { x: 29, y: 43 })); // bottom of the shared edge
      model = expectOk(moveWarpCorner(model, 'A', 0, { x: 2, y: 3 }));
      model = expectOk(moveWarpCorner(model, 'B', 2, { x: 61, y: 46 }));
      return model;
    }

    it('maps every point of the shared source edge onto the same destination segment through both planes', () => {
      const model = warpedGrid();
      const [a, b] = model.planes;
      expect(a.destination[1]).toEqual(b.destination[0]);
      expect(a.destination[2]).toEqual(b.destination[3]);
      const ha = quadHomography(a.source, a.destination);
      const hb = quadHomography(b.source, b.destination);
      if (!ha.ok || !hb.ok) throw new Error('homography failed');
      const p0 = a.destination[1];
      const p1 = a.destination[2];
      const length = Math.hypot(p1.x - p0.x, p1.y - p0.y);
      let maxDistance = 0;
      for (let k = 0; k <= 40; k++) {
        const source = { x: 32, y: (k / 40) * H };
        for (const m of [ha.matrix, hb.matrix]) {
          const q = map(m, source);
          const distance = Math.abs((p1.x - p0.x) * (q.y - p0.y) - (p1.y - p0.y) * (q.x - p0.x)) / length;
          maxDistance = Math.max(maxDistance, distance);
          const t = ((q.x - p0.x) * (p1.x - p0.x) + (q.y - p0.y) * (p1.y - p0.y)) / (length * length);
          expect(t).toBeGreaterThanOrEqual(-1e-9);
          expect(t).toBeLessThanOrEqual(1 + 1e-9);
        }
      }
      expect(maxDistance).toBeLessThan(1e-9);
      // the end points are exact for both planes
      expect(map(ha.matrix, { x: 32, y: 0 }).x).toBeCloseTo(p0.x, 9);
      expect(map(hb.matrix, { x: 32, y: 48 }).y).toBeCloseTo(p1.y, 9);
    });

    it('has no seam, gap or double coverage on an opaque solid image', () => {
      const solid = image(W, H, () => [200, 120, 40, 255]);
      const model = warpedGrid();
      const out = renderPerspectiveWarp(solid, model, { blendWidth: 4 });
      const [a, b] = model.planes;
      const p0 = a.destination[1];
      const p1 = a.destination[2];
      let checked = 0;
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          // pixels within the seam band, clear of the top and bottom ends of the edge
          const px = x + 0.5;
          const py = y + 0.5;
          const t =
            ((px - p0.x) * (p1.x - p0.x) + (py - p0.y) * (p1.y - p0.y)) / ((p1.x - p0.x) ** 2 + (p1.y - p0.y) ** 2);
          const distance =
            Math.abs((p1.x - p0.x) * (py - p0.y) - (p1.y - p0.y) * (px - p0.x)) / Math.hypot(p1.x - p0.x, p1.y - p0.y);
          if (t < 0.15 || t > 0.85 || distance > 3) continue;
          const o = (y * W + x) * 4;
          expect(Array.from(out.data.slice(o, o + 4))).toEqual([200, 120, 40, 255]);
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(100);
      expect(b.id).toBe('B');
    });

    it('does not jump across the seam on a smooth ramp image', () => {
      // colour depends only on the source x: a seam in the content would show as a step at the shared edge
      const ramp = image(W, H, (x) => [Math.round((x / (W - 1)) * 255), 0, 0, 255]);
      const out = renderPerspectiveWarp(ramp, warpedGrid(), { blendWidth: 4 });
      let seamStep = 0;
      let interiorStep = 0;
      for (let y = 12; y < 36; y++) {
        for (let x = 12; x < 52; x++) {
          const step = Math.abs(out.data[(y * W + x + 1) * 4] - out.data[(y * W + x) * 4]);
          // the shared edge runs from about x=37 (top) to x=29 (bottom): its x at this row
          const edgeX = 37 + ((29 - 37) * (y + 0.5 - 6)) / (43 - 6);
          if (Math.abs(x + 1 - edgeX) <= 1.5) seamStep = Math.max(seamStep, step);
          else interiorStep = Math.max(interiorStep, step);
        }
      }
      expect(seamStep).toBeLessThanOrEqual(interiorStep + 3);
    });

    it('treats a pulled-apart edge as two free edges (no feather, no welded seam)', () => {
      const model = warpedGrid();
      const torn: PerspectiveWarpModel = {
        ...model,
        planes: [
          model.planes[0],
          {
            ...model.planes[1],
            destination: [
              { x: 41, y: 6 },
              model.planes[1].destination[1],
              model.planes[1].destination[2],
              { x: 41, y: 43 },
            ],
          },
        ],
      };
      expect(findSharedEdges(torn.planes)).toEqual([]);
      expect(findSharedEdges(torn.planes, undefined, false)).toHaveLength(1);
    });
  });

  describe('blend width and edge treatment', () => {
    function warpedGrid(): PerspectiveWarpModel {
      let model = gridModel();
      model = expectOk(moveWarpCorner(model, 'A', 1, { x: 37, y: 6 }));
      model = expectOk(moveWarpCorner(model, 'A', 2, { x: 29, y: 43 }));
      model = expectOk(moveWarpCorner(model, 'A', 0, { x: 2, y: 3 }));
      return expectOk(moveWarpCorner(model, 'B', 2, { x: 61, y: 46 }));
    }
    const alphaAt = (out: ImageData, x: number, y: number) => out.data[(y * W + x) * 4 + 3];
    const maxDifference = (a: ImageData, b: ImageData) => {
      let worst = 0;
      for (let i = 0; i < a.data.length; i++) worst = Math.max(worst, Math.abs(a.data[i] - b.data[i]));
      return worst;
    };

    it('renders a pulled-apart edge as two free edges: a one pixel anti-aliased border, not a feathered seam', () => {
      const model = warpedGrid();
      const torn: PerspectiveWarpModel = {
        ...model,
        planes: [
          model.planes[0],
          {
            ...model.planes[1],
            destination: [
              { x: 41, y: 6 },
              model.planes[1].destination[1],
              model.planes[1].destination[2],
              { x: 41, y: 43 },
            ],
          },
        ],
      };
      expect(findSharedEdges(torn.planes)).toEqual([]);
      const solid = image(W, H, () => [200, 120, 40, 255]);
      const out = renderPerspectiveWarp(solid, torn, { blendWidth: 4 });
      // Row 24: plane A's right edge is at x = 33 (about 1.47 px of perpendicular distance from pixel 31), plane
      // B's left edge at x = 41 (1.5 px from pixel 42). A free edge is fully covered 0.5 px inside; a feathered
      // seam of width 4 would still be at 0.87 coverage there.
      expect(alphaAt(out, 31, 24)).toBe(255);
      expect(alphaAt(out, 42, 24)).toBe(255);
      // Halfway through the one pixel ramp the coverage is a half.
      expect(alphaAt(out, 33, 24)).toBeLessThan(200);
      // The torn gap shows nothing.
      expect(alphaAt(out, 37, 24)).toBe(0);
    });

    it('normalises overlapping plane masks to a total of one instead of adding their opacity', () => {
      let model = createPerspectiveWarpModel(W, H);
      model = expectOk(addPlane(model, 'A', quadFromRect(0, 0, 40, H)));
      model = expectOk(addPlane(model, 'B', quadFromRect(24, 0, 40, H)));
      model = expectOk(enterWarpMode(model));
      const half = image(W, H, () => [90, 160, 30, 128]);
      const out = renderPerspectiveWarp(half, model);
      // A only, both planes, B only: every one is the source's own half opacity.
      for (const x of [10, 30, 50]) {
        expect(alphaAt(out, x, 24)).toBe(128);
        expect(Array.from(out.data.slice((24 * W + x) * 4, (24 * W + x) * 4 + 3))).toEqual([90, 160, 30]);
      }
    });

    it('masks a counter-clockwise plane exactly like a clockwise one', () => {
      const reversed = (q: Quad): Quad => [q[0], q[3], q[2], q[1]];
      expect(validateQuad(reversed(quadFromRect(0, 0, W, H)))).toMatchObject({ ok: true, orientation: -1 });
      let model = createPerspectiveWarpModel(W, H);
      model = expectOk(addPlane(model, 'full', reversed(quadFromRect(0, 0, W, H))));
      model = expectOk(enterWarpMode(model));
      // Without `outside: 'source'` a plane whose mask came out empty would leave the image transparent.
      expect(Array.from(renderPerspectiveWarp(textured, model).data)).toEqual(Array.from(textured.data));

      const make = (flip: (q: Quad) => Quad) => {
        let m = createPerspectiveWarpModel(W, H);
        m = expectOk(addPlane(m, 'P', flip(quadFromRect(8, 6, 44, 34))));
        m = expectOk(enterWarpMode(m));
        // Corner 2 is the bottom right in both windings (the flip keeps corners 0 and 2 in place).
        return expectOk(moveWarpCorner(m, 'P', 2, { x: 56, y: 44 }));
      };
      const clockwise = renderPerspectiveWarp(
        textured,
        make((q) => q)
      );
      const counter = renderPerspectiveWarp(textured, make(reversed));
      expect(clockwise.data.some((v, i) => i % 4 === 3 && v > 200)).toBe(true);
      expect(maxDifference(clockwise, counter)).toBeLessThanOrEqual(1);
    });

    it('uses a cross-fade width of 2 by default and never less than 1', () => {
      const model = warpedGrid();
      const byDefault = renderPerspectiveWarp(textured, model);
      const two = renderPerspectiveWarp(textured, model, { blendWidth: 2 });
      expect(maxDifference(byDefault, two)).toBe(0);
      // The width is observable on this model, so the pins above cannot hold by accident.
      expect(maxDifference(two, renderPerspectiveWarp(textured, model, { blendWidth: 3 }))).toBeGreaterThan(0);
      expect(maxDifference(two, renderPerspectiveWarp(textured, model, { blendWidth: 1 }))).toBeGreaterThan(0);
      // Below 1 is raised to 1 (a narrower ramp than one pixel would alias).
      const one = renderPerspectiveWarp(textured, model, { blendWidth: 1 });
      for (const tooNarrow of [0.2, 0, -5]) {
        expect(maxDifference(one, renderPerspectiveWarp(textured, model, { blendWidth: tooNarrow }))).toBe(0);
      }
    });
  });

  it('fills outside the planes with nothing or with the source', () => {
    let model = createPerspectiveWarpModel(W, H);
    model = expectOk(addPlane(model, 'sub', quadFromRect(16, 12, 32, 24)));
    model = expectOk(enterWarpMode(model));
    model = expectOk(moveWarpCorner(model, 'sub', 0, { x: 20, y: 16 }));
    const clear = renderPerspectiveWarp(textured, model);
    const filled = renderPerspectiveWarp(textured, model, { outside: 'source' });
    expect(clear.data[3]).toBe(0);
    expect(Array.from(filled.data.slice(0, 4))).toEqual(Array.from(textured.data.slice(0, 4)));
  });
});
