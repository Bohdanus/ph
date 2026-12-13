import { describe, expect, it } from 'vitest';
import {
  AtlasBuilder,
  BATCH_SIZE,
  GRID_SIDE,
  HIT_SIDE,
  IOU_THRESHOLD,
  LOGIT_GRID,
  MASKS_PER_POINT,
  MAX_CANDIDATES,
  PACK_SIDE,
  PARENT_CONTAINMENT,
  STABILITY_THRESHOLD,
  SUPPRESS_IOU,
  analyse,
  ancestry,
  assemble,
  atlasBytes,
  bitAt,
  buildAtlas,
  candidateOf,
  cellCount,
  gridPoints,
  hitAt,
  intersectionCount,
  overlapsTooMuch,
  overlapsTooMuchExact,
  packMask,
  popcount32,
  sameKey,
  stabilityScore,
  texelSize,
  type Analysed,
  type Atlas,
  type AtlasKey,
  type Proposal,
} from '../hover-atlas.ts';

const N = LOGIT_GRID;

/** A 256 by 256 logit field from a function of the texel centre. */
function field(fn: (x: number, y: number) => number): Float32Array {
  const a = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) a[y * N + x] = fn(x + 0.5, y + 0.5);
  return a;
}
/** A crisp rectangle on whole bitmask cells (4 texels each): +4 inside, -4 outside. Stability 1. */
const cells = (x0: number, y0: number, x1: number, y1: number): Float32Array =>
  field((x, y) => (x >= x0 * 4 && x < x1 * 4 && y >= y0 * 4 && y < y1 * 4 ? 4 : -4));
/** A soft disk: `slope` logits per texel across the edge. */
const disk = (cx: number, cy: number, r: number, slope: number): Float32Array =>
  field((x, y) => (r - Math.hypot(x - cx, y - cy)) * slope);
const prop = (point: number, mask: number, iou: number, logits: Float32Array): Proposal => ({
  point,
  mask,
  iou,
  logits,
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A scene of `n` mixed crisp rectangles and soft disks with varied predicted IoUs, on distinct (point, mask) pairs. */
function scene(seed: number, n: number): Proposal[] {
  const rnd = mulberry32(seed);
  const out: Proposal[] = [];
  for (let i = 0; i < n; i++) {
    const iou = 0.75 + rnd() * 0.25;
    const point = i;
    const mask = i % MASKS_PER_POINT;
    if (rnd() < 0.5) {
      const x0 = Math.floor(rnd() * 50);
      const y0 = Math.floor(rnd() * 50);
      out.push(prop(point, mask, iou, cells(x0, y0, x0 + 3 + Math.floor(rnd() * 14), y0 + 3 + Math.floor(rnd() * 14))));
    } else {
      out.push(prop(point, mask, iou, disk(30 + rnd() * 196, 30 + rnd() * 196, 6 + rnd() * 40, 0.5 + rnd() * 4)));
    }
  }
  return out;
}

const equalAtlas = (a: Atlas, b: Atlas): void => {
  expect(a.candidates.map((c) => [c.id, c.point, c.mask, c.iou, c.area, c.parent, Array.from(c.bits)])).toEqual(
    b.candidates.map((c) => [c.id, c.point, c.mask, c.iou, c.area, c.parent, Array.from(c.bits)])
  );
  expect(Buffer.from(a.hit.buffer).equals(Buffer.from(b.hit.buffer))).toBe(true);
  expect(a.rejected).toEqual(b.rejected);
};

describe('constants and the prompt grid', () => {
  it('has the spec values', () => {
    expect([GRID_SIDE, BATCH_SIZE, IOU_THRESHOLD, STABILITY_THRESHOLD, SUPPRESS_IOU, PARENT_CONTAINMENT]).toEqual([
      12, 32, 0.8, 0.88, 0.72, 0.85,
    ]);
    expect([PACK_SIDE, HIT_SIDE, MAX_CANDIDATES, MASKS_PER_POINT, LOGIT_GRID]).toEqual([64, 512, 64, 3, 256]);
  });
  it('puts the prompts at cell centres, row-major with x fastest', () => {
    expect(gridPoints(2)).toEqual([
      { x: 256, y: 256 },
      { x: 768, y: 256 },
      { x: 256, y: 768 },
      { x: 768, y: 768 },
    ]);
    const g = gridPoints(12);
    expect(g).toHaveLength(144);
    expect(g[0]!.x).toBeCloseTo(1024 / 24, 9);
    expect(g[1]!.y).toBe(g[0]!.y);
    expect(g[12]!.x).toBe(g[0]!.x);
    expect(g[143]!.x).toBeCloseTo(1024 - 1024 / 24, 9);
    expect(gridPoints(1)).toEqual([{ x: 512, y: 512 }]);
  });
  it('refuses a side that is not a positive integer', () => {
    for (const s of [0, -1, 1.5, Number.NaN]) expect(() => gridPoints(s)).toThrow(RangeError);
  });
});

describe('stability score', () => {
  it('counts texels above +offset over texels above -offset', () => {
    const a = new Float32Array(N * N).fill(-2);
    a.fill(2, 0, 100);
    a.fill(0.5, 100, 150);
    expect(stabilityScore(a)).toEqual({ inner: 100, outer: 150, score: 100 / 150 });
  });
  it('is strict at both cuts', () => {
    const a = new Float32Array(N * N).fill(-1);
    a.fill(1, 0, 10);
    a.fill(0.999, 10, 14);
    expect(stabilityScore(a)).toEqual({ inner: 0, outer: 14, score: 0 });
    a.fill(-0.999, 14, 16);
    expect(stabilityScore(a).outer).toBe(16);
  });
  it('is 0 for a mask with nothing above the lower cut, and ignores NaN', () => {
    expect(stabilityScore(new Float32Array(N * N).fill(-5)).score).toBe(0);
    const a = new Float32Array(N * N).fill(Number.NaN);
    a[0] = 3;
    expect(stabilityScore(a)).toEqual({ inner: 1, outer: 1, score: 1 });
  });
  it('moves with the threshold and the offset', () => {
    const a = new Float32Array(N * N).fill(-9);
    a.fill(4, 0, 10);
    a.fill(2.5, 10, 20);
    a.fill(1, 20, 30);
    expect(stabilityScore(a, 2, 1)).toMatchObject({ inner: 10, outer: 20 });
    expect(stabilityScore(a, 2, 0.4)).toMatchObject({ inner: 20, outer: 20 });
    expect(stabilityScore(a, 0, 1)).toMatchObject({ inner: 20, outer: 30 });
  });
});

describe('bit masks', () => {
  it('counts bits', () => {
    expect(popcount32(0)).toBe(0);
    expect(popcount32(0xffffffff)).toBe(32);
    expect(popcount32(0x80000000)).toBe(1);
    expect(popcount32(0x00010001)).toBe(2);
    expect(popcount32(0x55555555)).toBe(16);
    // Any 32-bit pattern, including one that arrives as a negative int32.
    expect(popcount32(-1)).toBe(32);
    expect(popcount32(0x80000000 | 0)).toBe(1);
    expect(popcount32(0xf0f0f0f0 | 0)).toBe(16);
    expect(cellCount(new Uint32Array([0xffffffff, 1, 0x80000000]))).toBe(34);
    expect(() => intersectionCount(new Uint32Array(2), new Uint32Array(3))).toThrow(RangeError);
    expect(() => intersectionCount(new Uint32Array(3), new Uint32Array(2))).toThrow(RangeError);
    expect(intersectionCount(new Uint32Array([0xf0f0f0f0, 3]), new Uint32Array([0xff00ff00, 1]))).toBe(8 + 1);
  });
  it('packs a full field to 128 words of ones and an empty one to zeros', () => {
    const full = packMask(new Float32Array(N * N).fill(1));
    expect(full).toHaveLength(128);
    expect(Array.from(full).every((w) => w === 0xffffffff)).toBe(true);
    expect(cellCount(packMask(new Float32Array(N * N).fill(-1)))).toBe(0);
  });
  it('sets a cell when more than half of its texels are above the threshold, and not at exactly half', () => {
    const at = (n: number): number => {
      const a = new Float32Array(N * N).fill(-1);
      for (let i = 0; i < n; i++) a[Math.floor(i / 4) * N + (i % 4)] = 1; // cell (0, 0), row by row
      return cellCount(packMask(a));
    };
    expect([at(0), at(1), at(8), at(9), at(16)]).toEqual([0, 0, 0, 1, 1]);
    const thr = new Float32Array(N * N).fill(0.5);
    expect(cellCount(packMask(thr, 64, 0.5))).toBe(0);
    expect(cellCount(packMask(thr, 64, 0.4))).toBe(4096);
  });
  it('puts cell (x, y) at bit y * side + x of the row-major stream', () => {
    const bits = packMask(cells(33, 2, 34, 3));
    expect(cellCount(bits)).toBe(1);
    const cell = 2 * 64 + 33;
    expect(bits[cell >> 5]).toBe((1 << (cell & 31)) >>> 0);
    expect(bitAt(bits, 64, 33, 2)).toBe(true);
    expect(bitAt(bits, 64, 32, 2)).toBe(false);
    expect(bitAt(bits, 64, 33, 3)).toBe(false);
  });
  it('supports the other pack sides and refuses others', () => {
    const a = new Float32Array(N * N).fill(-1);
    a[0] = 1;
    expect(cellCount(packMask(a, 256))).toBe(1);
    const half = new Float32Array(N * N).fill(-1);
    for (let i = 0; i < 33; i++) half[Math.floor(i / 8) * N + (i % 8)] = 1; // 33 of the 64 texels of cell (0, 0) at side 32
    expect(cellCount(packMask(half, 32))).toBe(1);
    for (let i = 0; i < 32; i++) half[Math.floor(i / 8) * N + (i % 8)] = 1;
    half[32] = -1;
    expect(cellCount(packMask(half, 32))).toBe(1);
    expect(() => packMask(a, 48)).toThrow(RangeError);
    expect(() => packMask(new Float32Array(10), 64)).toThrow(RangeError);
  });
});

describe('analyse', () => {
  it('reduces a crisp rectangle to its cells, box and area', () => {
    const r = analyse(prop(5, 1, 0.9, cells(10, 2, 30, 22)));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value).toMatchObject({
      point: 5,
      mask: 1,
      iou: 0.9,
      stability: 1,
      area: 400,
      box: { x0: 10, y0: 2, x1: 30, y1: 22 },
    });
    expect(bitAt(r.value.bits, 64, 10, 2)).toBe(true);
    expect(bitAt(r.value.bits, 64, 29, 21)).toBe(true);
    expect(bitAt(r.value.bits, 64, 30, 21)).toBe(false);
    expect(bitAt(r.value.bits, 64, 29, 22)).toBe(false);
  });
  it('finds the box across a word boundary and at both ends of a word', () => {
    const across = analyse(prop(0, 0, 0.9, cells(30, 5, 35, 7)));
    expect(across.ok && across.value.box).toEqual({ x0: 30, y0: 5, x1: 35, y1: 7 });
    const last = analyse(prop(0, 0, 0.9, cells(63, 63, 64, 64)));
    expect(last.ok && last.value.box).toEqual({ x0: 63, y0: 63, x1: 64, y1: 64 });
    const first = analyse(prop(0, 0, 0.9, cells(0, 0, 1, 1)));
    expect(first.ok && first.value.box).toEqual({ x0: 0, y0: 0, x1: 1, y1: 1 });
    const edge = analyse(prop(0, 0, 0.9, cells(31, 9, 33, 10)));
    expect(edge.ok && edge.value.box).toEqual({ x0: 31, y0: 9, x1: 33, y1: 10 });
  });
  it('keeps a predicted IoU only strictly above the threshold', () => {
    const m = cells(0, 0, 8, 8);
    expect(analyse(prop(0, 0, 0.8, m))).toEqual({ ok: false, reason: 'iou' });
    expect(analyse(prop(0, 0, 0.8000001, m)).ok).toBe(true);
    expect(analyse(prop(0, 0, 0.5, m), { iouThreshold: 0.4 }).ok).toBe(true);
  });
  it('keeps a stability score at the threshold, and not just under it', () => {
    const stepped = (innerRows: number): Float32Array =>
      field((x, y) => (x >= 100 || y >= 100 ? -2 : y < innerRows ? 2 : 0.5));
    expect(stabilityScore(stepped(88)).score).toBe(0.88);
    expect(analyse(prop(0, 0, 0.9, stepped(88))).ok).toBe(true);
    expect(analyse(prop(0, 0, 0.9, stepped(87)))).toEqual({ ok: false, reason: 'stability' });
    expect(analyse(prop(0, 0, 0.9, stepped(87)), { stabilityThreshold: 0.87 }).ok).toBe(true);
  });
  it('reports the stability score it measured, and the options it was given', () => {
    const soft = disk(100, 100, 30, 1.5);
    const r = analyse(prop(0, 0, 0.95, soft), { stabilityThreshold: 0.5 });
    expect(r.ok && r.value.stability).toBe(stabilityScore(soft).score);
    expect(r.ok && r.value.stability).toBeLessThan(1);
    const stepped = field((x, y) => (x >= 100 || y >= 100 ? -2 : y < 88 ? 2 : 0.5));
    const s88 = analyse(prop(0, 0, 0.9, stepped));
    expect(s88.ok && s88.value.stability).toBe(0.88);
    // A block at +0.5 is not stable at the default offset of 1 and is at an offset of 0.4.
    const faint = field((x, y) => (x < 80 && y < 80 ? 0.5 : -9));
    expect(analyse(prop(0, 0, 0.9, faint))).toEqual({ ok: false, reason: 'stability' });
    expect(analyse(prop(0, 0, 0.9, faint), { stabilityOffset: 0.4 }).ok).toBe(true);
    // The mask threshold cuts both the stability bands and the cells: a +2 block holding a +5 block, cut at 3.
    const nested = field((x, y) => (x < 40 && y < 40 ? 5 : x < 80 && y < 80 ? 2 : -9));
    const cut = analyse(prop(0, 0, 0.9, nested), { maskThreshold: 3 });
    expect(cut.ok && [cut.value.area, cut.value.stability]).toEqual([100, 1]);
    const uncut = analyse(prop(0, 0, 0.9, nested));
    expect(uncut.ok && uncut.value.area).toBe(400);
    expect(analyse(prop(0, 0, 0.9, nested), { packSide: 32, maskThreshold: 3 })).toMatchObject({
      ok: true,
      value: { area: 25 },
    });
  });
  it('rejects a blurry mask and keeps a crisp disk of the same size', () => {
    expect(analyse(prop(0, 0, 0.95, disk(100, 100, 30, 0.2)))).toEqual({ ok: false, reason: 'stability' });
    const crisp = analyse(prop(0, 0, 0.95, disk(100, 100, 30, 4)));
    expect(crisp.ok).toBe(true);
    if (crisp.ok) expect(crisp.value.stability).toBeGreaterThan(0.95);
  });
  it('drops a mask below the minimum area, and names IoU before stability before area', () => {
    const tiny = cells(0, 0, 2, 2);
    expect(analyse(prop(0, 0, 0.9, tiny), { minCells: 5 })).toEqual({ ok: false, reason: 'area' });
    expect(analyse(prop(0, 0, 0.9, tiny), { minCells: 4 }).ok).toBe(true);
    const blurryTiny = disk(10, 10, 1.5, 0.1);
    expect(analyse(prop(0, 0, 0.5, blurryTiny))).toEqual({ ok: false, reason: 'iou' });
    expect(analyse(prop(0, 0, 0.9, blurryTiny))).toEqual({ ok: false, reason: 'stability' });
    // A crisp mask too small for one cell passes stability and is dropped for its area.
    const speck = field((x, y) => (x < 2 && y < 2 ? 4 : -4));
    expect(analyse(prop(0, 0, 0.9, speck))).toEqual({ ok: false, reason: 'area' });
  });
  it('refuses a malformed proposal', () => {
    const m = cells(0, 0, 8, 8);
    expect(() => analyse(prop(144, 0, 0.9, m))).toThrow(RangeError);
    expect(() => analyse(prop(-1, 0, 0.9, m))).toThrow(RangeError);
    expect(() => analyse(prop(1.5, 0, 0.9, m))).toThrow(RangeError);
    expect(() => analyse(prop(0, 3, 0.9, m))).toThrow(RangeError);
    expect(() => analyse(prop(0, -1, 0.9, m))).toThrow(RangeError);
    expect(() => analyse(prop(0, 1.5, 0.9, m))).toThrow(RangeError);
    expect(() => analyse(prop(0, 0, Number.NaN, m))).toThrow(RangeError);
    expect(() => analyse(prop(0, 0, Number.POSITIVE_INFINITY, m))).toThrow(RangeError);
    expect(() => analyse(prop(0, 0, 0.9, new Float32Array(100)))).toThrow(RangeError);
  });
});

describe('options', () => {
  it('refuses values that cannot work', () => {
    const bad: Record<string, unknown>[] = [
      { gridSide: 0 },
      { gridSide: 65 },
      { gridSide: 1.5 },
      { batchSize: 0 },
      { maxCandidates: 0 },
      { maxCandidates: 65536 },
      { minCells: 0 },
      { packSide: 48 },
      { packSide: 64, hitSide: 500 },
      { packSide: 64, hitSide: 32 },
      { packSide: 48, hitSide: 480 },
      { packSide: 64, hitSide: 0 },
      { hitSide: 8192 },
      { iouThreshold: Number.NaN },
      { suppressIou: Number.POSITIVE_INFINITY },
      { stabilityOffset: Number.NaN },
      { maskThreshold: Number.NaN },
      { stabilityThreshold: Number.NaN },
      { parentContainment: Number.NaN },
    ];
    for (const o of bad) expect(() => buildAtlas([], o), JSON.stringify(o)).toThrow(RangeError);
  });
  it('accepts the other pack and hit sides', () => {
    for (const [packSide, hitSide] of [
      [32, 512],
      [128, 512],
      [256, 256],
      [64, 64],
      [64, 1024],
    ] as const) {
      const a = buildAtlas([prop(0, 0, 0.9, cells(4, 4, 20, 20))], { packSide, hitSide });
      expect(a.hit).toHaveLength(hitSide * hitSide * 2);
      expect(a.candidates).toHaveLength(1);
      // The same share of the hit map is covered whatever the sides: a quarter of 64 by 64 cells is 16 by 16.
      let covered = 0;
      for (let i = 0; i < a.hit.length; i += 2) if (a.hit[i] === 1) covered++;
      expect(covered / (hitSide * hitSide)).toBeCloseTo(256 / 4096, 6);
    }
  });
});

describe('suppression', () => {
  const big = cells(10, 10, 30, 30); // 400 cells
  const inside = (w: number, h: number): Float32Array => cells(10, 10, 10 + w, 10 + h);

  it('keeps an overlap of exactly the threshold and drops one just above it', () => {
    // 288 of 400 cells: IoU 0.72 exactly.
    const at = buildAtlas([prop(0, 0, 0.99, big), prop(1, 0, 0.95, inside(18, 16))]);
    expect(at.candidates).toHaveLength(2);
    expect(at.rejected.suppressed).toBe(0);
    // 289 of 400: 0.7225.
    const above = buildAtlas([prop(0, 0, 0.99, big), prop(1, 0, 0.95, inside(17, 17))]);
    expect(above.candidates).toHaveLength(1);
    expect(above.rejected.suppressed).toBe(1);
  });
  it('compares the counted overlap strictly, past the area-ratio shortcut', () => {
    // Two one-cell-high rows of 43 cells shifted by 7: 36 shared of 50 in the union, IoU 0.72 exactly; areas equal.
    const a = prop(0, 0, 0.99, cells(0, 0, 43, 1));
    expect(buildAtlas([a, prop(1, 0, 0.95, cells(7, 0, 50, 1))]).candidates).toHaveLength(2);
    expect(buildAtlas([a, prop(1, 0, 0.95, cells(6, 0, 49, 1))]).candidates).toHaveLength(1);
    const x = analyse(a);
    const y = analyse(prop(1, 0, 0.95, cells(7, 0, 50, 1)));
    if (!x.ok || !y.ok) throw new Error('fixture');
    expect(overlapsTooMuch(x.value, y.value, 0.72)).toBe(false);
    expect(overlapsTooMuch(x.value, y.value, 0.7199)).toBe(true);
    expect(overlapsTooMuchExact(x.value, y.value, 0.72)).toBe(false);
  });
  it('suppresses identical masks one cell wide or high', () => {
    // The shortcut skips boxes that do not overlap; a one-cell-wide box overlaps itself in exactly one column.
    const col = cells(5, 0, 6, 10);
    expect(buildAtlas([prop(0, 0, 0.99, col), prop(1, 0, 0.95, col)]).candidates).toHaveLength(1);
    const row = cells(0, 5, 10, 6);
    expect(buildAtlas([prop(0, 0, 0.99, row), prop(1, 0, 0.95, row)]).candidates).toHaveLength(1);
    const dot = cells(5, 5, 6, 6);
    expect(buildAtlas([prop(0, 0, 0.99, dot), prop(1, 0, 0.95, dot)]).candidates).toHaveLength(1);
    // And boxes that touch without overlapping are two objects.
    expect(
      buildAtlas([prop(0, 0, 0.99, cells(0, 0, 5, 5)), prop(1, 0, 0.95, cells(5, 0, 10, 5))]).candidates
    ).toHaveLength(2);
    expect(
      buildAtlas([prop(0, 0, 0.99, cells(0, 0, 5, 5)), prop(1, 0, 0.95, cells(0, 5, 5, 10))]).candidates
    ).toHaveLength(2);
  });
  it('keeps the better predicted IoU, whatever the input order, and then the lower point, then the lower mask', () => {
    const a = prop(7, 2, 0.9, big);
    const b = prop(3, 1, 0.95, big);
    expect(buildAtlas([a, b]).candidates.map((c) => c.point)).toEqual([3]);
    expect(buildAtlas([b, a]).candidates.map((c) => c.point)).toEqual([3]);
    const tieA = prop(7, 2, 0.9, big);
    const tieB = prop(3, 1, 0.9, big);
    expect(buildAtlas([tieA, tieB]).candidates.map((c) => c.point)).toEqual([3]);
    expect(buildAtlas([tieB, tieA]).candidates.map((c) => c.point)).toEqual([3]);
    const sameA = prop(4, 2, 0.9, big);
    const sameB = prop(4, 0, 0.9, big);
    expect(buildAtlas([sameA, sameB]).candidates.map((c) => c.mask)).toEqual([0]);
  });
  it('numbers the survivors by predicted IoU, best first', () => {
    const a = buildAtlas([
      prop(0, 0, 0.85, cells(0, 0, 5, 5)),
      prop(1, 0, 0.99, cells(20, 0, 25, 5)),
      prop(2, 0, 0.9, cells(40, 0, 45, 5)),
    ]);
    expect(a.candidates.map((c) => [c.id, c.point])).toEqual([
      [1, 1],
      [2, 2],
      [3, 0],
    ]);
  });
  it('caps the count and reports the ones it dropped', () => {
    const many = Array.from({ length: 5 }, (_, i) => prop(i, 0, 0.99 - i * 0.01, cells(i * 12, 0, i * 12 + 5, 5)));
    const a = buildAtlas(many, { maxCandidates: 3 });
    expect(a.candidates.map((c) => c.point)).toEqual([0, 1, 2]);
    expect(a.rejected.capped).toBe(2);
    // A suppressed one is not also counted as capped.
    const dup = buildAtlas([...many.slice(0, 3), prop(9, 0, 0.85, cells(0, 0, 5, 5))], { maxCandidates: 3 });
    expect(dup.rejected).toMatchObject({ suppressed: 1, capped: 0 });
  });
  it('lets the pair shortcuts change nothing', () => {
    let pairs = 0;
    let overlapping = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const analysed: Analysed[] = [];
      for (const p of scene(seed, 40)) {
        const r = analyse(p);
        if (r.ok) analysed.push(r.value);
      }
      for (const a of analysed) {
        for (const b of analysed) {
          for (const t of [0.05, 0.5, 0.72, 0.95]) {
            const exact = overlapsTooMuchExact(a, b, t);
            expect(overlapsTooMuch(a, b, t)).toBe(exact);
            pairs++;
            if (exact && a !== b) overlapping++;
          }
        }
      }
    }
    expect(pairs).toBeGreaterThan(1000);
    expect(overlapping).toBeGreaterThan(50);
  });
  it('adds its own count to what the analysis already dropped', () => {
    const a = analyse(prop(0, 0, 0.99, cells(10, 10, 30, 30)));
    const b = analyse(prop(1, 0, 0.95, cells(10, 10, 30, 30)));
    const c = analyse(prop(2, 0, 0.9, cells(40, 40, 50, 50)));
    if (!a.ok || !b.ok || !c.ok) throw new Error('fixture');
    const r = assemble(
      [a.value, b.value, c.value],
      { iou: 4, stability: 3, area: 2, suppressed: 5, capped: 7 },
      { maxCandidates: 1 }
    );
    expect(r.rejected).toEqual({ iou: 4, stability: 3, area: 2, suppressed: 6, capped: 8 });
    expect(r.candidates).toHaveLength(1);
  });
  it('refuses two proposals for the same point and mask', () => {
    const m = cells(0, 0, 8, 8);
    expect(() => buildAtlas([prop(2, 1, 0.9, m), prop(2, 1, 0.95, m)])).toThrow(RangeError);
  });
});

describe('parents', () => {
  it('links each candidate to the smallest larger one that holds it, and stops at the outermost', () => {
    const a = buildAtlas([
      prop(0, 0, 0.99, cells(0, 0, 40, 40)),
      prop(1, 0, 0.98, cells(5, 5, 25, 25)),
      prop(2, 0, 0.97, cells(8, 8, 14, 14)),
      prop(3, 0, 0.96, cells(50, 50, 60, 60)),
    ]);
    const byPoint = (p: number) => a.candidates.find((c) => c.point === p)!;
    expect(byPoint(2).parent).toBe(byPoint(1).id);
    expect(byPoint(1).parent).toBe(byPoint(0).id);
    expect(byPoint(0).parent).toBe(0);
    expect(byPoint(3).parent).toBe(0);
    expect(ancestry(a, byPoint(2).id)).toEqual([byPoint(2).id, byPoint(1).id, byPoint(0).id]);
    expect(ancestry(a, byPoint(3).id)).toEqual([byPoint(3).id]);
    expect(ancestry(a, 0)).toEqual([]);
    expect(ancestry(a, 99)).toEqual([]);
  });
  it('takes a candidate that holds at least 85 percent, and not 80', () => {
    const wide = cells(0, 0, 20, 20); // 400
    // 20 by 5 = 100 cells; 17 columns inside the wide one: 85 of 100.
    const holds = buildAtlas([prop(0, 0, 0.99, wide), prop(1, 0, 0.98, cells(3, 0, 23, 5))]);
    expect(holds.candidates.find((c) => c.point === 1)!.parent).toBe(holds.candidates.find((c) => c.point === 0)!.id);
    const notEnough = buildAtlas([prop(0, 0, 0.99, wide), prop(1, 0, 0.98, cells(4, 0, 24, 5))]);
    expect(notEnough.candidates.find((c) => c.point === 1)!.parent).toBe(0);
    expect(
      buildAtlas([prop(0, 0, 0.99, wide), prop(1, 0, 0.98, cells(4, 0, 24, 5))], { parentContainment: 0.8 })
        .candidates[1]!.parent
    ).toBe(1);
  });
  it('never links to an equal or smaller area', () => {
    const a = buildAtlas([prop(0, 0, 0.99, cells(0, 0, 20, 20)), prop(1, 0, 0.98, cells(10, 0, 30, 20))]);
    expect(a.candidates.map((c) => c.parent)).toEqual([0, 0]);
  });
  it('takes the lower id of two holders of the same area', () => {
    // Two 20 by 20 candidates overlapping by 15 columns (IoU 0.6, both kept); the small one lies inside both.
    const a = buildAtlas([
      prop(0, 0, 0.9, cells(0, 0, 20, 20)),
      prop(1, 0, 0.95, cells(5, 0, 25, 20)),
      prop(2, 0, 0.85, cells(6, 2, 10, 6)),
    ]);
    expect(a.candidates.map((c) => [c.point, c.id, c.parent])).toEqual([
      [1, 1, 0],
      [0, 2, 0],
      [2, 3, 1],
    ]);
  });
  it('takes the smaller of two larger holders', () => {
    const a = buildAtlas([
      prop(0, 0, 0.99, cells(0, 0, 50, 50)),
      prop(1, 0, 0.98, cells(0, 0, 30, 30)),
      prop(2, 0, 0.97, cells(2, 2, 6, 6)),
    ]);
    expect(a.candidates.find((c) => c.point === 2)!.parent).toBe(a.candidates.find((c) => c.point === 1)!.id);
  });
});

describe('the hit map', () => {
  const nested = (): Atlas =>
    buildAtlas([
      prop(0, 0, 0.99, cells(0, 0, 40, 40)),
      prop(1, 0, 0.98, cells(8, 8, 24, 24)),
      prop(2, 0, 0.97, cells(12, 12, 16, 16)),
    ]);
  const idOf = (a: Atlas, point: number): number => a.candidates.find((c) => c.point === point)!.id;
  const doc = { width: 1000, height: 1000 };
  const texel = (cx: number, cy: number): [number, number] => [
    ((cx + 0.5) / 64) * doc.width,
    ((cy + 0.5) / 64) * doc.height,
  ];

  it('gives the smallest and the next larger object under a point', () => {
    const a = nested();
    expect(hitAt(a, ...texel(13, 13), doc)).toEqual({ smallest: idOf(a, 2), larger: idOf(a, 1) });
    expect(hitAt(a, ...texel(20, 20), doc)).toEqual({ smallest: idOf(a, 1), larger: idOf(a, 0) });
    expect(hitAt(a, ...texel(30, 30), doc)).toEqual({ smallest: idOf(a, 0), larger: 0 });
    expect(hitAt(a, ...texel(50, 50), doc)).toEqual({ smallest: 0, larger: 0 });
  });
  it('puts the lower id in the first channel when two kept candidates have the same area', () => {
    const a = buildAtlas([prop(0, 0, 0.99, cells(0, 0, 20, 20)), prop(1, 0, 0.98, cells(10, 0, 30, 20))]);
    expect(a.candidates).toHaveLength(2);
    expect(hitAt(a, ...texel(15, 5), doc)).toEqual({ smallest: 1, larger: 2 });
    expect(hitAt(a, ...texel(5, 5), doc)).toEqual({ smallest: 1, larger: 0 });
    expect(hitAt(a, ...texel(25, 5), doc)).toEqual({ smallest: 2, larger: 0 });
  });
  it('matches a brute-force covering list on random scenes', () => {
    for (let seed = 21; seed <= 28; seed++) {
      const a = buildAtlas(scene(seed, 30));
      const f = a.hitSide / a.packSide;
      for (let ty = 0; ty < a.hitSide; ty += 7) {
        for (let tx = 0; tx < a.hitSide; tx += 5) {
          const covering = a.candidates
            .filter((c) => bitAt(c.bits, a.packSide, Math.floor(tx / f), Math.floor(ty / f)))
            .sort((p, q) => p.area - q.area || p.id - q.id);
          const at = (ty * a.hitSide + tx) * 2;
          expect([a.hit[at], a.hit[at + 1]]).toEqual([covering[0]?.id ?? 0, covering[1]?.id ?? 0]);
        }
      }
    }
  });
  it('covers the hit map in blocks of hitSide / packSide texels', () => {
    const a = buildAtlas([prop(0, 0, 0.9, cells(1, 1, 2, 2))]);
    const at = (x: number, y: number): number => a.hit[(y * 512 + x) * 2]!;
    expect([at(7, 8), at(8, 7), at(8, 8), at(15, 15), at(16, 15), at(15, 16)]).toEqual([0, 0, 1, 1, 0, 0]);
  });
  it('maps a document point to a texel anisotropically and clamps the far edge', () => {
    const big = { width: 9504, height: 6336 };
    expect(texelSize(big)).toEqual({ width: 18.5625, height: 12.375 });
    expect(texelSize({ width: 100, height: 50 }, 10)).toEqual({ width: 10, height: 5 });
    // Left half and top third of the document.
    const a = buildAtlas([prop(0, 0, 0.9, cells(0, 0, 32, 21))]);
    expect(hitAt(a, 4751, 100, big).smallest).toBe(1);
    expect(hitAt(a, 4753, 100, big).smallest).toBe(0);
    expect(hitAt(a, 100, 2078, big).smallest).toBe(1);
    expect(hitAt(a, 100, 2080, big).smallest).toBe(0);
    expect(hitAt(a, 0, 0, big).smallest).toBe(1);
    const whole = buildAtlas([prop(0, 0, 0.9, cells(0, 0, 64, 64))]);
    expect(hitAt(whole, 9503.99, 6335.99, big).smallest).toBe(1);
    expect(hitAt(whole, 9504, 100, big).smallest).toBe(0);
    expect(hitAt(whole, -0.001, 100, big).smallest).toBe(0);
    expect(hitAt(whole, 100, 6336, big).smallest).toBe(0);
    expect(hitAt(whole, 100, -0.001, big).smallest).toBe(0);
    expect(hitAt(whole, 100, 0, big).smallest).toBe(1);
    // The largest number under the width still lands on the last texel: no index past the end.
    expect(hitAt(whole, 9504 - 2 ** -39, 100, big)).toEqual({ smallest: 1, larger: 0 });
    expect(hitAt(whole, 100, 6336 - 2 ** -40, big)).toEqual({ smallest: 1, larger: 0 });
    for (const w of [1, 3, 1000, 4097, 9504, 123456.789]) {
      const under = w - w * 2 ** -52;
      expect(under).toBeLessThan(w);
      expect(hitAt(whole, under, 0, { width: w, height: 10 }).smallest).toBe(1);
    }
  });
  it('finds nothing for a point or a document that is not valid', () => {
    const whole = buildAtlas([prop(0, 0, 0.9, cells(0, 0, 64, 64))]);
    const none = { smallest: 0, larger: 0 };
    expect(hitAt(whole, Number.NaN, 5, doc)).toEqual(none);
    expect(hitAt(whole, 5, Number.NaN, doc)).toEqual(none);
    expect(hitAt(whole, 5, 5, { width: 0, height: 10 })).toEqual(none);
    expect(hitAt(whole, 5, 5, { width: 10, height: Number.NaN })).toEqual(none);
    expect(hitAt(whole, 5, 5, { width: Number.POSITIVE_INFINITY, height: 10 })).toEqual(none);
    expect(hitAt(whole, 5, 5, { width: 10, height: Number.POSITIVE_INFINITY })).toEqual(none);
    expect(hitAt(whole, 5, 5, { width: -10, height: 10 })).toEqual(none);
    expect(hitAt(whole, 0, 0, { width: 0, height: 0 })).toEqual(none);
    expect(hitAt(whole, 5, 5, { width: 10, height: 10 })).toEqual({ smallest: 1, larger: 0 });
  });
  it('looks a candidate up by id', () => {
    const a = nested();
    expect(candidateOf(a, 1)!.id).toBe(1);
    expect(candidateOf(a, 3)!.id).toBe(3);
    expect(candidateOf(a, 0)).toBeNull();
    expect(candidateOf(a, 4)).toBeNull();
  });
});

describe('the whole atlas', () => {
  it('gives the same bytes on every run and for every input order', () => {
    const proposals = scene(99, 60);
    const base = buildAtlas(proposals);
    equalAtlas(base, buildAtlas(proposals));
    const rnd = mulberry32(5);
    for (let k = 0; k < 20; k++) {
      const shuffled = [...proposals];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      equalAtlas(base, buildAtlas(shuffled));
    }
  });
  it('accounts for every proposal exactly once', () => {
    for (let seed = 40; seed < 46; seed++) {
      const proposals = scene(seed, 50);
      const a = buildAtlas(proposals, { maxCandidates: 6 });
      const r = a.rejected;
      expect(r.iou + r.stability + r.area + r.suppressed + r.capped + a.candidates.length).toBe(proposals.length);
      expect(a.candidates.length).toBeLessThanOrEqual(6);
    }
  });
  it('gives an empty atlas for no proposals', () => {
    const a = buildAtlas([]);
    expect(a.candidates).toEqual([]);
    expect(a.hit.every((v) => v === 0)).toBe(true);
    expect(a.hit).toHaveLength(512 * 512 * 2);
  });
  it('keeps only what survives, with a candidate for every id in the hit map', () => {
    const a = buildAtlas(scene(7, 40));
    const ids = new Set<number>([0]);
    for (const c of a.candidates) ids.add(c.id);
    for (const v of a.hit) expect(ids.has(v)).toBe(true);
    for (const c of a.candidates) {
      expect(c.area).toBe(cellCount(c.bits));
      expect(c.parent).toBeLessThanOrEqual(a.candidates.length);
      if (c.parent !== 0) expect(candidateOf(a, c.parent)!.area).toBeGreaterThan(c.area);
    }
  });
});

describe('memory', () => {
  it('reports the sizes of the design', () => {
    expect(atlasBytes()).toEqual({
      hit: 1048576,
      bitmasks: 144 * 3 * 512,
      peakBatchLogits: 32 * 3 * 262144,
      total: 1048576 + 144 * 3 * 512 + 32 * 3 * 262144,
    });
    expect(atlasBytes({ gridSide: 16 }).bitmasks).toBe(256 * 3 * 512);
    expect(atlasBytes({ packSide: 128 }).bitmasks).toBe(144 * 3 * 2048);
    expect(atlasBytes({ hitSide: 256 }).hit).toBe(256 * 256 * 4);
    expect(atlasBytes({ batchSize: 16 }).peakBatchLogits).toBe(16 * 3 * 262144);
    expect(buildAtlas([]).hit.byteLength).toBe(atlasBytes().hit);
  });
});

describe('discovery state', () => {
  const key: AtlasKey = { composite: 7, selection: 3, model: 'sam2-tiny' };
  const batchOf = (builder: AtlasBuilder, batch: number): Proposal[] => {
    const out: Proposal[] = [];
    for (const point of builder.batchPoints(batch)) {
      // One mask per prompt: a crisp square at a place that depends on the point, so most are disjoint.
      const cx = (point % 12) * 5;
      const cy = Math.floor(point / 12) * 5;
      out.push(prop(point, 0, 0.9 + (point % 7) * 0.01, cells(cx, cy, cx + 4, cy + 4)));
    }
    return out;
  };

  it('splits the grid into batches in grid order', () => {
    const b = new AtlasBuilder(key);
    expect(b.batches).toBe(5);
    expect(b.batchPoints(0)).toEqual(Array.from({ length: 32 }, (_, i) => i));
    expect(b.batchPoints(4)).toEqual(Array.from({ length: 16 }, (_, i) => 128 + i));
    expect(() => b.batchPoints(5)).toThrow(RangeError);
    expect(() => b.batchPoints(-1)).toThrow(RangeError);
    expect(() => b.batchPoints(0.5)).toThrow(RangeError);
    expect(() => b.batchPoints(Number.NaN)).toThrow(RangeError);
    expect(new AtlasBuilder(key, { gridSide: 8, batchSize: 32 }).batches).toBe(2);
    expect(new AtlasBuilder(key, { gridSide: 4, batchSize: 16 }).batches).toBe(1);
  });
  it('builds the same atlas as one call, from batches that arrive in any order', () => {
    const forward = new AtlasBuilder(key);
    const backward = new AtlasBuilder(key);
    const all: Proposal[] = [];
    for (let i = 0; i < forward.batches; i++) all.push(...batchOf(forward, i));
    for (let i = 0; i < forward.batches; i++)
      expect(forward.submit(key, i, batchOf(forward, i))).toEqual({ accepted: true });
    for (let i = backward.batches - 1; i >= 0; i--)
      expect(backward.submit(key, i, batchOf(backward, i))).toEqual({ accepted: true });
    const a = forward.build(key)!;
    const b = backward.build(key)!;
    const direct = buildAtlas(all);
    equalAtlas(a, direct);
    equalAtlas(b, direct);
    expect(a.key).toEqual(key);
    expect(forward.complete).toBe(true);
    expect(forward.received).toBe(5);
  });
  it('builds nothing until every batch is in', () => {
    const b = new AtlasBuilder(key);
    for (let i = 0; i < 4; i++) b.submit(key, i, batchOf(b, i));
    expect(b.complete).toBe(false);
    expect(b.build(key)).toBeNull();
    b.submit(key, 4, batchOf(b, 4));
    expect(b.build(key)).not.toBeNull();
  });
  it('rejects a batch for another key by equality, whichever part differs', () => {
    const b = new AtlasBuilder(key);
    const m = batchOf(b, 0);
    for (const other of [
      { ...key, composite: 8 },
      { ...key, selection: 4 },
      { ...key, model: 'sam2-small' },
    ]) {
      expect(b.submit(other, 0, m)).toEqual({ accepted: false, reason: 'stale-key' });
    }
    expect(b.received).toBe(0);
    expect(b.submit({ ...key }, 0, m)).toEqual({ accepted: true });
  });
  it('will not publish for a live key that has moved on', () => {
    const b = new AtlasBuilder(key);
    for (let i = 0; i < b.batches; i++) b.submit(key, i, batchOf(b, i));
    expect(b.build({ ...key, composite: 8 })).toBeNull();
    expect(b.build({ ...key, selection: 4 })).toBeNull();
    expect(b.build({ ...key, model: 'other' })).toBeNull();
    expect(b.build({ ...key })).not.toBeNull();
    expect(sameKey(key, { ...key })).toBe(true);
    expect(sameKey(key, { ...key, model: 'x' })).toBe(false);
  });
  it('stops at cancel: nothing more is accepted and nothing is built', () => {
    const b = new AtlasBuilder(key);
    for (let i = 0; i < 4; i++) b.submit(key, i, batchOf(b, i));
    b.cancel();
    expect(b.cancelled).toBe(true);
    expect(b.received).toBe(0);
    expect(b.submit(key, 4, batchOf(b, 4))).toEqual({ accepted: false, reason: 'cancelled' });
    expect(b.submit({ ...key, composite: 9 }, 4, batchOf(b, 4))).toEqual({ accepted: false, reason: 'cancelled' });
    expect(b.complete).toBe(false);
    expect(b.build(key)).toBeNull();
  });
  it('rejects a batch twice, an unknown batch, and a whole batch with one bad proposal', () => {
    const b = new AtlasBuilder(key);
    const m = batchOf(b, 1);
    expect(b.submit(key, 1, m)).toEqual({ accepted: true });
    expect(b.submit(key, 1, m)).toEqual({ accepted: false, reason: 'duplicate-batch' });
    expect(b.submit(key, 5, m)).toEqual({ accepted: false, reason: 'unknown-batch' });
    expect(b.submit(key, -1, m)).toEqual({ accepted: false, reason: 'unknown-batch' });
    expect(b.submit(key, 0.5, m)).toEqual({ accepted: false, reason: 'unknown-batch' });
    expect(b.submit(key, Number.NaN, [])).toEqual({ accepted: false, reason: 'unknown-batch' });
    expect(b.submit(key, 4.5, [])).toEqual({ accepted: false, reason: 'unknown-batch' });
    const other = batchOf(b, 2);
    // A proposal from another batch's prompts.
    expect(b.submit(key, 2, [...other, m[0]!])).toEqual({ accepted: false, reason: 'invalid-batch' });
    // Two proposals for one point and mask.
    expect(b.submit(key, 2, [...other, other[0]!])).toEqual({ accepted: false, reason: 'invalid-batch' });
    // A malformed one.
    expect(b.submit(key, 2, [...other, prop(70, 0, Number.NaN, cells(0, 0, 4, 4))])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    expect(b.submit(key, 2, [...other, prop(70, 5, 0.9, cells(0, 0, 4, 4))])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    expect(b.submit(key, 2, [...other, prop(70, 0, 0.9, new Float32Array(3))])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    expect(b.submit(key, 2, [...other, prop(500, 0, 0.9, cells(0, 0, 4, 4))])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    // The first prompt of the NEXT batch, and the last of the one before, are not this batch's.
    expect(b.submit(key, 2, [...other, prop(96, 0, 0.9, cells(0, 0, 4, 4))])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    expect(b.submit(key, 2, [...other, prop(63, 0, 0.9, cells(0, 0, 4, 4))])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    expect(b.received).toBe(1);
    // None of the rejected ones left a trace: the batch can still be sent right.
    expect(b.submit(key, 2, other)).toEqual({ accepted: true });
    expect(b.received).toBe(2);
  });
  it('refuses what is not a list, and a prompt past the end of the grid in the short last batch', () => {
    const b = new AtlasBuilder(key);
    expect(b.submit(key, 0, null as unknown as Proposal[])).toEqual({ accepted: false, reason: 'invalid-batch' });
    expect(b.submit(key, 0, undefined as unknown as Proposal[])).toEqual({ accepted: false, reason: 'invalid-batch' });
    expect(b.submit(key, 0, { length: 0 } as unknown as Proposal[])).toEqual({
      accepted: false,
      reason: 'invalid-batch',
    });
    // Batch 4 is prompts 128 to 143; 144 to 159 are inside its nominal range and not on the grid.
    for (const point of [144, 150, 159]) {
      expect(b.submit(key, 4, [prop(point, 0, 0.9, cells(0, 0, 4, 4))])).toEqual({
        accepted: false,
        reason: 'invalid-batch',
      });
    }
    expect(b.submit(key, 4, [prop(143, 0, 0.9, cells(0, 0, 4, 4))])).toEqual({ accepted: true });
    expect(b.received).toBe(1);
  });
  it('takes every mask of a prompt, and nothing but the three', () => {
    const b = new AtlasBuilder(key, { gridSide: 2, batchSize: 4 });
    const three = [0, 1, 2].map((m) => prop(1, m, 0.9, cells(m * 12, 0, m * 12 + 5, 5)));
    expect(b.submit(key, 0, three)).toEqual({ accepted: true });
    expect(b.build(key)!.candidates).toHaveLength(3);
  });
  it('lets an empty batch count as arrived', () => {
    const b = new AtlasBuilder(key, { gridSide: 2, batchSize: 2 });
    expect(b.submit(key, 0, [])).toEqual({ accepted: true });
    expect(b.submit(key, 1, [])).toEqual({ accepted: true });
    expect(b.build(key)!.candidates).toEqual([]);
  });
  it('sums the rejection counts of the batches', () => {
    const b = new AtlasBuilder(key, { gridSide: 4, batchSize: 8 });
    const good = cells(0, 0, 8, 8);
    const blur = disk(100, 100, 30, 0.2);
    b.submit(key, 0, [prop(0, 0, 0.5, good), prop(1, 0, 0.9, blur), prop(2, 0, 0.9, cells(20, 0, 28, 8))]);
    b.submit(key, 1, [prop(8, 0, 0.5, good), prop(9, 0, 0.9, blur), prop(10, 0, 0.7, good)]);
    const a = b.build(key)!;
    expect(a.rejected).toEqual({ iou: 3, stability: 2, area: 0, suppressed: 0, capped: 0 });
    expect(a.candidates.map((c) => c.point)).toEqual([2]);
  });
  it('shares no state between builders', () => {
    const one = new AtlasBuilder(key, { gridSide: 2, batchSize: 4 });
    const two = new AtlasBuilder(key, { gridSide: 2, batchSize: 4 });
    one.submit(key, 0, [prop(0, 0, 0.5, cells(0, 0, 8, 8))]);
    two.submit(key, 0, []);
    expect(one.build(key)!.rejected.iou).toBe(1);
    expect(two.build(key)!.rejected.iou).toBe(0);
  });
});
