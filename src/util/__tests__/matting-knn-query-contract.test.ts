import { describe, expect, it } from 'vitest';

import { buildKdTree, createKdSearch } from '../matting-knn.ts';

/**
 * PEWORK-363: the boundary contract of the KD builder and search. Non-finite points, a query of the wrong length
 * or with a non-finite coordinate, and a bound that is not a number >= 0 are refused with a RangeError, before
 * anything is built, searched or overwritten. A NaN used to break the strict (coordinate, id) order of the build,
 * and a short query or a NaN bound made every squared distance NaN, so the search found no neighbours and said
 * nothing. Valid input is unchanged and is checked against a brute-force oracle.
 */

const seeded = (seed: number) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
};

/** Every anchor with squared distance below the bound, sorted by (distance, id), cut to k. */
const oracle = (points: Float64Array, dims: number, query: ArrayLike<number>, k: number, maxDistSq: number) => {
  const rows: Array<[number, number]> = [];
  for (let id = 0; id < points.length / dims; id++) {
    let d2 = 0;
    for (let d = 0; d < dims; d++) d2 += (query[d]! - points[id * dims + d]!) ** 2;
    if (d2 < maxDistSq) rows.push([d2, id]);
  }
  rows.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return rows.slice(0, k);
};

const expectMatchesOracle = (
  points: Float64Array,
  dims: number,
  k: number,
  maxDistSq: number,
  queries: readonly Float64Array[],
  label = ''
) => {
  const search = createKdSearch(buildKdTree(points, dims), k, maxDistSq);
  for (const [i, query] of queries.entries()) {
    const expected = oracle(points, dims, query, k, maxDistSq);
    const found = search.nearest(query);
    expect(found, `${label} query ${i} count`).toBe(expected.length);
    for (let n = 0; n < found; n++) {
      expect(search.ids[n], `${label} query ${i} id ${n}`).toBe(expected[n]![1]);
      expect(search.distSq[n], `${label} query ${i} distance ${n}`).toBe(expected[n]![0]);
    }
  }
};

const BAD_NUMBERS = [Number.NaN, Infinity, -Infinity];

describe('buildKdTree refuses points that are not finite', () => {
  it.each(BAD_NUMBERS)(
    'defect: a coordinate of %s is refused, at the first, a middle and the last position, for 1, 2 and 5 dimensions',
    (bad) => {
      for (const dims of [1, 2, 5]) {
        const count = 12;
        for (const at of [0, Math.floor((count * dims) / 2), count * dims - 1]) {
          const points = Float64Array.from({ length: count * dims }, (_, i) => (i * 7) % 11);
          points[at] = bad;
          expect(() => buildKdTree(points, dims), `dims ${dims} index ${at}`).toThrow(RangeError);
          expect(() => buildKdTree(points, dims), `dims ${dims} index ${at}`).toThrow(/finite/);
        }
      }
    }
  );

  it('defect: a single non-finite point in a large tree is found wherever it is', () => {
    const points = Float64Array.from({ length: 5000 * 5 }, (_, i) => ((i * 2654435761) >>> 0) / 4294967296);
    for (const at of [0, 1, 12345, 24998, 24999]) {
      const copy = points.slice();
      copy[at] = Number.NaN;
      expect(() => buildKdTree(copy, 5), `index ${at}`).toThrow(RangeError);
    }
  });

  it('control: the refusal reads the input only, and a valid array is not modified or changed in its tree', () => {
    const points = Float64Array.from([3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8]);
    const before = Array.from(points);
    const tree = buildKdTree(points, 3);
    expect(Array.from(points)).toEqual(before);
    expect(tree.size).toBe(4);
    expect(tree.points).toBe(points);
  });

  it('control: extreme but finite coordinates, negative zero and an empty array are accepted', () => {
    expect(buildKdTree(Float64Array.from([0, -0, 1e300, -1e300, Number.MIN_VALUE, Number.MAX_VALUE]), 2).size).toBe(3);
    expect(buildKdTree(new Float64Array(0), 4).size).toBe(0);
  });

  it('control: the existing argument checks still come first and keep their errors', () => {
    expect(() => buildKdTree(new Float64Array(5), 2)).toThrow(/multiple of dims/);
    expect(() => buildKdTree(Float64Array.from([Number.NaN, 0, 0]), 0)).toThrow(/dims must be 1..255/);
  });
});

describe('createKdSearch refuses a bound that is not a number >= 0', () => {
  const tree = buildKdTree(Float64Array.from([0, 0, 3, 4]), 2);

  it.each([Number.NaN, -1, -Number.MIN_VALUE, -Infinity])(
    'defect: maxDistSq %s is refused (NaN used to silently reject every point)',
    (bound) => {
      expect(() => createKdSearch(tree, 4, bound)).toThrow(RangeError);
      expect(() => createKdSearch(tree, 4, bound)).toThrow(/maxDistSq/);
    }
  );

  it('defect: a bound that is not a number is refused, null included (null >= 0 is true, so a comparison alone lets it through)', () => {
    for (const bound of [null, undefined, '25', true, [], {}, 25n]) {
      expect(() => createKdSearch(tree, 4, bound as never), String(typeof bound)).toThrow(RangeError);
    }
  });

  it('control: zero is an exclusive bound that finds nothing, a tiny bound finds only an exact match, and Infinity is unbounded', () => {
    const query = Float64Array.from([0, 0]);
    expect(createKdSearch(tree, 4, 0).nearest(query)).toBe(0);
    expect(createKdSearch(tree, 4, -0).nearest(query)).toBe(0);
    expect(createKdSearch(tree, 4, Number.MIN_VALUE).nearest(query)).toBe(1); // 0 < MIN_VALUE: the exact match
    expect(createKdSearch(tree, 4, 25).nearest(query)).toBe(1);
    expect(createKdSearch(tree, 4, 25.0000001).nearest(query)).toBe(2);
    expect(createKdSearch(tree, 4, Infinity).nearest(query)).toBe(2);
    expect(createKdSearch(tree, 4, Number.MAX_VALUE).nearest(query)).toBe(2);
  });

  it('control: the bound is judged before k is looked at only in the existing order (k first), and k keeps its own checks', () => {
    expect(() => createKdSearch(tree, 0, Number.NaN)).toThrow(/k must be a positive integer/);
    expect(() => createKdSearch(tree, 1.5, 1)).toThrow(/k must be a positive integer/);
    expect(createKdSearch(tree, 1_000_000, Infinity).nearest(Float64Array.from([0, 0]))).toBe(2); // k > size is fine
  });
});

describe('nearest refuses a query of the wrong shape or with a coordinate that is not finite', () => {
  const points = Float64Array.from(
    { length: 300 * 5 },
    (_, i) => Math.round((((i * 2654435761) >>> 0) / 4294967296) * 12) / 12
  );
  const tree = buildKdTree(points, 5);
  const valid = Float64Array.from([0.25, 0.5, 0.75, 0.1, 0.9]);

  it("defect: the card's probe: a short query silently found nothing; it is refused now", () => {
    const search = createKdSearch(tree, 5, Infinity);
    expect(() => search.nearest(Float64Array.from([0.25, 0.5]))).toThrow(RangeError);
    expect(() => search.nearest(Float64Array.from([0.25, 0.5]))).toThrow(/5 coordinates/);
  });

  it.each([0, 1, 4, 6, 10])(
    'defect: a query of length %s is refused for a 5-dimensional tree (long ones were silently truncated)',
    (length) => {
      const search = createKdSearch(tree, 5, Infinity);
      expect(() => search.nearest(new Float64Array(length))).toThrow(RangeError);
    }
  );

  it.each(BAD_NUMBERS)('defect: a query coordinate of %s is refused, at every position', (bad) => {
    const search = createKdSearch(tree, 5, Infinity);
    for (let at = 0; at < 5; at++) {
      const query = valid.slice();
      query[at] = bad;
      expect(() => search.nearest(query), `position ${at}`).toThrow(RangeError);
      expect(() => search.nearest(query), `position ${at}`).toThrow(/finite/);
    }
  });

  it('defect: an empty tree still wants a query of its own dimensions', () => {
    const empty = createKdSearch(buildKdTree(new Float64Array(0), 3), 4, Infinity);
    expect(() => empty.nearest(new Float64Array(2))).toThrow(RangeError);
    expect(() => empty.nearest(Float64Array.from([0, Number.NaN, 0]))).toThrow(RangeError);
    expect(empty.nearest(new Float64Array(3))).toBe(0);
  });

  it('defect: a refused query leaves the result of the last good query untouched, and the next good query is right', () => {
    const search = createKdSearch(tree, 6, Infinity);
    const found = search.nearest(valid);
    expect(found).toBeGreaterThan(0);
    const ids = Array.from(search.ids);
    const distSq = Array.from(search.distSq);
    for (const bad of [Float64Array.from([1, 2]), Float64Array.from([0, 0, 0, 0, Number.NaN]), new Float64Array(9)]) {
      expect(() => search.nearest(bad)).toThrow(RangeError);
      expect(Array.from(search.ids)).toEqual(ids);
      expect(Array.from(search.distSq)).toEqual(distSq);
    }
    const other = Float64Array.from([0.9, 0.1, 0.4, 0.6, 0.3]);
    const again = search.nearest(other);
    const expected = oracle(points, 5, other, 6, Infinity);
    expect(again).toBe(expected.length);
    expect(Array.from(search.ids.subarray(0, again))).toEqual(expected.map((row) => row[1]));
    expect(search.nearest(valid)).toBe(found);
    expect(Array.from(search.ids)).toEqual(ids);
  });

  it('control: a query that is a view of a larger buffer is accepted when the view has the right length', () => {
    const big = new Float64Array(20).fill(0.5);
    big.set(valid, 5);
    const search = createKdSearch(tree, 4, Infinity);
    expect(search.nearest(big.subarray(5, 10))).toBe(4);
    expect(Array.from(search.ids)).toEqual(oracle(points, 5, valid, 4, Infinity).map((row) => row[1]));
  });
});

describe('valid input still matches the brute-force oracle', () => {
  it('on random 5-D data with many exact ties, duplicates, a radius bound, k above the size and the unbounded case', () => {
    const random = seeded(363);
    const count = 600;
    const points = new Float64Array(count * 5);
    for (let i = 0; i < points.length; i++) points[i] = Math.round(random() * 10) / 10;
    const queries = Array.from({ length: 50 }, (_, q) =>
      Float64Array.from({ length: 5 }, () => Math.round(random() * 10) / 10 + (q % 3 === 0 ? 0 : 0.017))
    );
    for (const [k, maxDistSq] of [
      [1, Infinity],
      [8, Infinity],
      [8, 0.2],
      [60, 0.6],
      [5000, Infinity],
      [8, 0],
      [8, Number.MIN_VALUE],
    ] as const) {
      expectMatchesOracle(points, 5, k, maxDistSq, queries, `k ${k} bound ${maxDistSq}`);
    }
  });

  it('breaks equal-distance ties by id, on identical points and on a symmetric line', () => {
    const same = new Float64Array(40 * 2).fill(0.25);
    expectMatchesOracle(
      same,
      2,
      7,
      Infinity,
      [Float64Array.from([0.25, 0.25]), Float64Array.from([1, 1])],
      'identical'
    );
    // Ids 0..3 at 0, 2, 1, 3: the query 1.5 is equally far from ids 1 (at 2) and 2 (at 1).
    expectMatchesOracle(Float64Array.from([0, 2, 1, 3]), 1, 2, Infinity, [Float64Array.from([1.5])], 'line');
  });

  it('a point exactly on the bound is outside it, an empty tree finds nothing, and k above the size returns the size', () => {
    const tree = buildKdTree(Float64Array.from([0, 0, 3, 4, 6, 8]), 2);
    expect(createKdSearch(tree, 9, 25).nearest(Float64Array.from([0, 0]))).toBe(1);
    expect(createKdSearch(tree, 9, Infinity).nearest(Float64Array.from([0, 0]))).toBe(3);
    expect(createKdSearch(buildKdTree(new Float64Array(0), 2), 3, Infinity).nearest(Float64Array.from([1, 1]))).toBe(0);
  });

  it('on one dimension, sorted and all-equal input of a few thousand points', () => {
    const sorted = Float64Array.from({ length: 3000 }, (_, i) => i);
    const equal = new Float64Array(3000);
    const queries = [
      Float64Array.from([1499.4]),
      Float64Array.from([-5]),
      Float64Array.from([3500]),
      Float64Array.from([0]),
    ];
    expectMatchesOracle(sorted, 1, 3, Infinity, queries, 'sorted');
    expectMatchesOracle(equal, 1, 4, Infinity, queries, 'equal');
  });

  it('defect: a query repeated after a refusal gives the same answer as one that was never refused', () => {
    const random = seeded(7);
    const points = Float64Array.from({ length: 200 * 3 }, () => random());
    const search = createKdSearch(buildKdTree(points, 3), 5, 0.3);
    const q = Float64Array.from([0.4, 0.4, 0.4]);
    const first = search.nearest(q);
    const ids = Array.from(search.ids.subarray(0, first));
    expect(() => search.nearest(Float64Array.from([Number.NaN, 0, 0]))).toThrow(RangeError);
    expect(search.nearest(q)).toBe(first);
    expect(Array.from(search.ids.subarray(0, first))).toEqual(ids);
  });
});
