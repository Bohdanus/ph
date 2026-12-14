import { describe, expect, it } from 'vitest';

import { createMaterializationKeyInterner, type KeyInterner } from '../materialization-key-interner.ts';

/**
 * PEWORK-361: the bounded interner for nested materialization keys. The behaviour is pinned three ways: hand-worked
 * scenarios for each rule, a deterministic reference LRU (an independent array implementation of the same spec)
 * compared id for id on seeded random sequences, and a verbatim copy of the original `internNestedKey` that must be
 * indistinguishable from the new interner while only the entry bound is active.
 */

const MAX = Number.MAX_SAFE_INTEGER;
const make = (maxEntries: number, maxCodeUnits: number, firstId?: number): KeyInterner =>
  createMaterializationKeyInterner({ maxEntries, maxCodeUnits }, firstId === undefined ? {} : { firstId });
const key = (length: number, tag = 'k') => tag + 'x'.repeat(Math.max(0, length - tag.length));

describe('ids', () => {
  it('gives the same key the same id and different keys different ids, counting up from 0', () => {
    const interner = make(10, 1000);
    expect([interner.intern('a'), interner.intern('b'), interner.intern('c')]).toEqual([0, 1, 2]);
    expect([interner.intern('a'), interner.intern('b'), interner.intern('c')]).toEqual([0, 1, 2]);
    expect(interner.stats()).toMatchObject({ entries: 3, retainedCodeUnits: 3, hits: 3, misses: 3, nextId: 3 });
  });

  it('compares keys by content, not identity: equal strings built differently share an id', () => {
    const interner = make(10, 1000);
    const id = interner.intern('prefix-' + 'suffix');
    expect(interner.intern(['prefix', 'suffix'].join('-'))).toBe(id);
  });

  it('two long keys that differ only in their last code unit never share an id, retained or not', () => {
    const prefix = 'p'.repeat(100_000);
    const retained = make(10, 1_000_000);
    expect(retained.intern(prefix + 'a')).not.toBe(retained.intern(prefix + 'b'));
    const oversize = make(10, 50_000);
    const first = oversize.intern(prefix + 'a');
    const second = oversize.intern(prefix + 'b');
    expect(new Set([first, second, oversize.intern(prefix + 'a')]).size).toBe(3);
  });

  it('interners are independent: each has its own id space and table', () => {
    const one = make(4, 100);
    const two = make(4, 100);
    one.intern('x');
    one.intern('y');
    expect(two.intern('y')).toBe(0);
    expect(one.stats().entries).toBe(2);
    expect(two.stats().entries).toBe(1);
  });

  it('rejects a key that is not a string instead of keying a table on it', () => {
    const interner = make(4, 100);
    for (const bad of [undefined, null, 5, {}, [], Symbol('s'), new String('a'), true]) {
      expect(() => interner.intern(bad as never), String(typeof bad)).toThrow(TypeError);
    }
    expect(interner.stats()).toMatchObject({ entries: 0, misses: 0, nextId: 0 });
  });

  it('retains the empty string as an entry that costs nothing', () => {
    const interner = make(2, 5);
    const id = interner.intern('');
    expect(interner.intern('')).toBe(id);
    expect(interner.stats()).toMatchObject({ entries: 1, retainedCodeUnits: 0 });
  });
});

describe('eviction and recency', () => {
  it('a hit refreshes recency: the key that was touched survives, the untouched one is evicted', () => {
    const interner = make(2, 1000);
    const a = interner.intern('a');
    const b = interner.intern('b');
    expect(interner.intern('a')).toBe(a); // a is now the newest
    interner.intern('c'); // evicts b, not a
    expect(interner.intern('a')).toBe(a);
    expect(interner.intern('b')).not.toBe(b); // b was evicted: a fresh id
  });

  it('an evicted key comes back with a FRESH id, never its old one and never any id issued before', () => {
    const interner = make(1, 1000);
    const issued: number[] = [];
    for (const k of ['a', 'b', 'a', 'b', 'a']) issued.push(interner.intern(k));
    expect(issued).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(issued).size).toBe(issued.length);
  });

  it('the entry cap alone bounds the table when the code-unit budget is unlimited', () => {
    const interner = make(3, MAX);
    for (let i = 0; i < 20; i++) interner.intern(`key-${i}`);
    expect(interner.stats()).toMatchObject({ entries: 3, evictions: 17 });
    // The three newest are the ones retained.
    expect([17, 18, 19].map((i) => interner.intern(`key-${i}`))).toEqual([17, 18, 19]);
  });

  it('the code-unit cap alone bounds the table when the entry cap is unlimited', () => {
    const interner = make(MAX, 10);
    interner.intern(key(4, 'a'));
    interner.intern(key(4, 'b'));
    expect(interner.stats()).toMatchObject({ entries: 2, retainedCodeUnits: 8, evictions: 0 });
    interner.intern(key(4, 'c')); // 12 > 10: the oldest goes
    expect(interner.stats()).toMatchObject({ entries: 2, retainedCodeUnits: 8, evictions: 1 });
    expect(interner.intern(key(4, 'b'))).toBe(1);
    expect(interner.intern(key(4, 'a'))).not.toBe(0);
  });

  it('evicts as many of the oldest keys as it takes to make room for one large key, and not one more', () => {
    const interner = make(10, 10);
    const [a, b, c, d] = [key(3, 'a'), key(3, 'b'), key(3, 'c'), key(3, 'd')];
    interner.intern(a);
    interner.intern(b);
    interner.intern(c);
    expect(interner.stats().retainedCodeUnits).toBe(9);
    const big = interner.intern(key(7, 'big')); // needs 7 with 1 free: a goes (4 free), b goes (7 free), c stays
    expect(interner.stats()).toMatchObject({ entries: 2, retainedCodeUnits: 10, evictions: 2 });
    expect(interner.intern(c)).toBe(2); // a hit, and now c is newer than big
    interner.intern(d); // needs 3 with 0 free: the oldest is now big, and its 7 is enough
    expect(interner.stats()).toMatchObject({ entries: 2, retainedCodeUnits: 6, evictions: 3 });
    expect(interner.intern(c)).toBe(2);
    expect(interner.intern(key(7, 'big'))).not.toBe(big);
  });

  it('both caps can bind at once, and each keeps holding as the stream goes on', () => {
    const interner = make(3, 12);
    for (let i = 0; i < 200; i++) {
      interner.intern(key(1 + (i % 7), `s${i % 11}`));
      const stats = interner.stats();
      expect(stats.entries).toBeLessThanOrEqual(3);
      expect(stats.retainedCodeUnits).toBeLessThanOrEqual(12);
    }
  });

  it('the retained charge is exact through a hand-worked run of evictions and insertions', () => {
    // Budget 20 code units. Lengths 5, 9, 3, 7, 2, 8, 6.
    const interner = make(MAX, 20);
    const keys = [5, 9, 3, 7, 2, 8, 6].map((length, i) => key(length, `t${i}`));
    const expected = [5, 14, 17, 19, 12, 20, 16]; // after each insert
    const evicted = [0, 0, 0, 1, 2, 2, 4]; // cumulative
    keys.forEach((k, i) => {
      interner.intern(k);
      expect(interner.stats(), `after t${i}`).toMatchObject({ retainedCodeUnits: expected[i], evictions: evicted[i] });
    });
    // t4 (2), t5 (8) and t6 (6) survive: 16 code units in 3 entries; t0..t3 are gone.
    expect(interner.stats()).toMatchObject({ entries: 3, retainedCodeUnits: 16 });
    expect([4, 5, 6].map((i) => interner.intern(keys[i]!))).toEqual([4, 5, 6]);
    expect(interner.stats()).toMatchObject({ entries: 3, retainedCodeUnits: 16, misses: 7 });
  });
});

describe('what counts as a code unit', () => {
  it('measures UTF-16 code units: ASCII 1, accented 1, CJK 1, an emoji 2, a lone surrogate 1', () => {
    const interner = make(MAX, MAX);
    const lengths: [string, number][] = [
      ['abc', 3],
      ['é', 1],
      ['日本語', 3],
      ['😀', 2],
      ['\ud800', 1],
      ['a😀é日', 5],
    ];
    let total = 0;
    for (const [k, length] of lengths) {
      expect(k.length).toBe(length);
      interner.intern(k);
      total += length;
      expect(interner.stats().retainedCodeUnits).toBe(total);
    }
  });

  it('a budget of 4 code units holds two emoji (4 units, not 2 characters or 8 bytes) and no more', () => {
    const interner = make(MAX, 4);
    const id = interner.intern('😀😀');
    expect(interner.intern('😀😀')).toBe(id); // fits exactly: retained
    expect(interner.stats().retainedCodeUnits).toBe(4);
    interner.intern('a'); // 5 > 4: the emoji pair goes
    expect(interner.stats()).toMatchObject({ entries: 1, retainedCodeUnits: 1, evictions: 1 });
    expect(interner.intern('😀😀')).not.toBe(id);
  });
});

describe('keys that can never fit', () => {
  it('an oversize key gets a unique id, is not retained and does not evict what is retained', () => {
    const interner = make(10, 10);
    const small = interner.intern('abc');
    const huge = key(11, 'huge');
    const first = interner.intern(huge);
    const second = interner.intern(huge); // seen again: still not retained, so a fresh id (a safe miss)
    expect(new Set([small, first, second]).size).toBe(3);
    expect(interner.stats()).toMatchObject({ entries: 1, retainedCodeUnits: 3, nonRetained: 2, evictions: 0 });
    expect(interner.intern('abc')).toBe(small); // untouched
  });

  it('the boundary: a key exactly as long as the budget is retained, one more code unit is not', () => {
    const interner = make(10, 8);
    const exact = key(8, 'e');
    const id = interner.intern(exact);
    expect(interner.intern(exact)).toBe(id);
    expect(interner.stats().retainedCodeUnits).toBe(8);
    const over = key(9, 'o');
    expect(interner.intern(over)).not.toBe(interner.intern(over));
  });

  it('a huge key is judged by its length alone: a 2-million-code-unit key is not retained or copied', () => {
    const interner = make(10, 1000);
    const huge = 'z'.repeat(2_000_000);
    const first = interner.intern(huge);
    expect(interner.stats()).toMatchObject({ entries: 0, retainedCodeUnits: 0, nonRetained: 1 });
    expect(interner.intern(huge)).not.toBe(first);
  });

  it('an entry budget of 0 retains nothing: every call is a miss with its own id', () => {
    const interner = make(0, MAX);
    expect([interner.intern('a'), interner.intern('a'), interner.intern('b')]).toEqual([0, 1, 2]);
    expect(interner.stats()).toMatchObject({ entries: 0, retainedCodeUnits: 0, hits: 0, misses: 3, nonRetained: 3 });
  });

  it('a code-unit budget of 0 retains only the empty string', () => {
    const interner = make(5, 0);
    const empty = interner.intern('');
    expect(interner.intern('')).toBe(empty);
    expect(interner.intern('a')).not.toBe(interner.intern('a'));
    expect(interner.stats()).toMatchObject({ entries: 1, retainedCodeUnits: 0 });
  });
});

describe('no allocation from a caller-provided size', () => {
  it('budgets as large as an exact integer can be create and run instantly: nothing is sized from them', () => {
    const interner = make(MAX, MAX);
    expect(interner.intern('a')).toBe(0);
    expect(interner.intern('a')).toBe(0);
    expect(interner.stats()).toMatchObject({ entries: 1, retainedCodeUnits: 1 });
  });

  it('retains no more than it was handed: a budget of 1000 code units never holds 1001 however keys arrive', () => {
    const interner = make(MAX, 1000);
    for (let i = 0; i < 500; i++) {
      interner.intern(key(1 + ((i * 37) % 400), `n${i}`));
      expect(interner.stats().retainedCodeUnits).toBeLessThanOrEqual(1000);
    }
  });
});

describe('id exhaustion', () => {
  it('issues the last exact id, then refuses with RangeError instead of wrapping or reusing one', () => {
    const interner = make(10, 100, MAX - 1);
    expect(interner.intern('a')).toBe(MAX - 1);
    expect(interner.intern('b')).toBe(MAX);
    expect(() => interner.intern('c')).toThrow(RangeError);
    expect(() => interner.intern('c')).toThrow(RangeError); // and it keeps refusing
    expect(() => interner.intern('x'.repeat(500))).toThrow(RangeError); // an oversize key needs an id too
  });

  it('a refused miss changes nothing: no eviction, no charge, no counter; hits still work', () => {
    const interner = make(1, 100, MAX);
    expect(interner.intern('only')).toBe(MAX);
    const before = interner.stats();
    expect(() => interner.intern('another')).toThrow(RangeError);
    expect(interner.stats()).toEqual(before);
    expect(interner.intern('only')).toBe(MAX); // the retained key was not evicted by the refused one
    expect(interner.stats().hits).toBe(before.hits + 1);
  });

  it('never returns an id that is not an exact integer', () => {
    const interner = make(0, 0, MAX - 3);
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) ids.push(interner.intern(String(i)));
    for (const id of ids) expect(Number.isSafeInteger(id)).toBe(true);
    expect(() => interner.intern('more')).toThrow(RangeError);
  });
});

describe('configuration', () => {
  it('rejects a budget or first id that is not a non-negative safe integer', () => {
    for (const bad of [-1, 0.5, Number.NaN, Infinity, -Infinity, MAX + 1, '5', null, undefined, true, 5n]) {
      expect(() => make(bad as never, 10), `maxEntries ${String(bad)}`).toThrow(RangeError);
      expect(() => make(10, bad as never), `maxCodeUnits ${String(bad)}`).toThrow(RangeError);
    }
    for (const bad of [-1, 0.5, Number.NaN, Infinity, MAX + 1, '5', null]) {
      expect(() => make(10, 10, bad as never), `firstId ${String(bad)}`).toThrow(RangeError);
    }
    expect(() => make(0, 0)).not.toThrow();
    expect(() => make(MAX, MAX, MAX)).not.toThrow();
  });

  it('stats are a snapshot: changing one does not reach the interner', () => {
    const interner = make(4, 100);
    interner.intern('a');
    const snapshot = interner.stats() as { entries: number };
    try {
      snapshot.entries = 99;
    } catch {
      // a frozen snapshot may refuse the write
    }
    expect(interner.stats().entries).toBe(1);
  });
});

/** An independent reference: an array in recency order, linear search, bounds enforced after insertion. */
const referenceInterner = (maxEntries: number, maxCodeUnits: number) => {
  const list: { key: string; id: number }[] = [];
  let next = 0;
  return {
    intern(k: string): number {
      const at = list.findIndex((entry) => entry.key === k);
      if (at >= 0) {
        const [entry] = list.splice(at, 1);
        list.push(entry!);
        return entry!.id;
      }
      const id = next++;
      if (maxEntries === 0 || k.length > maxCodeUnits) return id;
      list.push({ key: k, id });
      while (list.length > maxEntries || list.reduce((sum, entry) => sum + entry.key.length, 0) > maxCodeUnits)
        list.shift();
      return id;
    },
    entries: () => list.length,
    retained: () => list.reduce((sum, entry) => sum + entry.key.length, 0),
  };
};

const lcg = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
};

/** A pool of keys of assorted lengths, with non-ASCII and surrogate pairs mixed in. */
const keyPool = (count: number, random: () => number): string[] =>
  Array.from({ length: count }, (_, i) => {
    const alphabet = ['a', 'b', 'é', '日', '😀', '\ud800'];
    let text = `k${i}:`;
    const extra = Math.floor(random() ** 2 * 30);
    for (let n = 0; n < extra; n++) text += alphabet[Math.floor(random() * alphabet.length)];
    return text;
  });

describe('against a deterministic reference LRU', () => {
  it('returns the same id and holds the same entries and charge on seeded random streams, across budgets', () => {
    let compared = 0;
    for (const [maxEntries, maxCodeUnits] of [
      [1, 50],
      [3, MAX],
      [MAX, 40],
      [4, 60],
      [8, 120],
      [5, 25],
      [0, 10],
      [6, 0],
      [2, 7],
    ] as const) {
      for (const seed of [1, 2, 3, 4]) {
        const random = lcg(seed * 7919 + maxEntries);
        const pool = keyPool(24, random);
        const actual = make(maxEntries, maxCodeUnits);
        const reference = referenceInterner(maxEntries, maxCodeUnits);
        for (let step = 0; step < 600; step++) {
          const k = pool[Math.floor(random() ** 1.5 * pool.length)]!;
          expect(actual.intern(k), `budget ${maxEntries}/${maxCodeUnits} seed ${seed} step ${step}`).toBe(
            reference.intern(k)
          );
          const stats = actual.stats();
          expect(stats.entries).toBe(reference.entries());
          expect(stats.retainedCodeUnits).toBe(reference.retained());
          compared++;
        }
      }
    }
    expect(compared).toBe(9 * 4 * 600);
  });

  /** The original table from `materialization.ts`, verbatim except that its entry cap is a parameter. */
  const originalInternNestedKey = (maxIds: number) => {
    const nestedKeyIds = new Map<string, number>();
    let nextNestedKeyId = 0;
    return (k: string): number => {
      const existing = nestedKeyIds.get(k);
      if (existing !== undefined) {
        nestedKeyIds.delete(k);
        nestedKeyIds.set(k, existing);
        return existing;
      }
      const id = nextNestedKeyId++;
      nestedKeyIds.set(k, id);
      if (nestedKeyIds.size > maxIds) {
        const oldest = nestedKeyIds.keys().next();
        if (!oldest.done) nestedKeyIds.delete(oldest.value);
      }
      return id;
    };
  };

  it('is indistinguishable from the original interner while only the entry bound is active', () => {
    for (const cap of [1, 2, 5, 16, 1024]) {
      const random = lcg(cap * 31 + 5);
      const pool = keyPool(cap * 2 + 7, random);
      const original = originalInternNestedKey(cap);
      const next = make(cap, MAX);
      for (let step = 0; step < 3000; step++) {
        const k = pool[Math.floor(random() * pool.length)]!;
        expect(next.intern(k), `cap ${cap} step ${step}`).toBe(original(k));
      }
    }
  });
});
