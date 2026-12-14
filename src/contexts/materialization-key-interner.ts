/**
 * A bounded interner for nested materialization keys (PEWORK-361).
 *
 * A Sample All Layers stroke's materialization key names the keys of every layer it composited, and those can name
 * earlier composites in turn. `materialization.ts` therefore replaces each nested key with a small numeric id, so keys
 * grow linearly instead of geometrically. This module is the same idea with an explicit memory bound: where the
 * original table is capped only by an entry count (1024), here a table is capped by an entry count AND by the total
 * length of the keys it retains, because a single key can be large (320 alternating strokes retained about 25 million
 * characters).
 *
 * Semantics, all of which keep a hit exactly as safe as in the original:
 *  - An id stands for exactly one key string for as long as that key is retained, and an id is NEVER reissued, to the
 *    same key after eviction or to any other. Equal ids always mean equal keys. A key that was evicted is given a fresh
 *    id the next time it is seen, which costs a cache miss in the caller and never a wrong hit.
 *  - Recency is updated on a hit. When room is needed the OLDEST keys are evicted first, until both bounds hold.
 *  - Charge is measured in UTF-16 code units, `key.length`: exact, and not bytes or code points. The retained charge
 *    is the sum of the lengths of the retained keys and nothing else.
 *  - A key that can never fit (longer than the code-unit budget, or any key when the entry budget is 0) is given a
 *    unique id and is NOT retained: it neither evicts what is already retained nor can it alias another key.
 *  - Ids are exact integers. When no further exact id exists, a miss throws RangeError before anything is changed,
 *    rather than wrapping or reusing an id. Hits keep working.
 *  - Nothing is allocated from a budget or a key length: a budget of Number.MAX_SAFE_INTEGER costs nothing.
 *
 * The budget is injected. This module deliberately has no default: the production cap must come from an existing
 * approved resource contract or be dispositioned separately, and is not chosen here. It is not wired into
 * `materialization.ts`, which keeps its own table.
 */

export type KeyInternerBudget = Readonly<{
  /** The most keys retained at once: a non-negative safe integer. 0 retains nothing. */
  maxEntries: number;
  /** The most UTF-16 code units retained in total (the sum of `key.length`): a non-negative safe integer. */
  maxCodeUnits: number;
}>;

export type KeyInternerOptions = Readonly<{
  /** The first id issued (default 0): a non-negative safe integer. Mostly a seam to test exhaustion. */
  firstId?: number;
}>;

export type KeyInternerStats = Readonly<{
  /** Keys retained now. */
  entries: number;
  /** The sum of the lengths of the retained keys, in code units. */
  retainedCodeUnits: number;
  hits: number;
  /** Every call that was not a hit, retained or not. Each one issued a fresh id. */
  misses: number;
  evictions: number;
  /** Misses that were not retained because the key could never fit. */
  nonRetained: number;
  /** The id the next miss will receive. */
  nextId: number;
}>;

export interface KeyInterner {
  /** The id of `key`: the same id while `key` stays retained, a fresh never-reused id otherwise. */
  intern(key: string): number;
  stats(): KeyInternerStats;
}

const requireCount = (name: string, value: number): number => {
  // `Number.isSafeInteger` does not coerce, so a string, null, bigint or undefined is refused here too.
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`materialization-key-interner: ${name} must be a non-negative safe integer`);
  }
  return value;
};

export const createMaterializationKeyInterner = (
  budget: KeyInternerBudget,
  options: KeyInternerOptions = {}
): KeyInterner => {
  const maxEntries = requireCount('maxEntries', budget.maxEntries);
  const maxCodeUnits = requireCount('maxCodeUnits', budget.maxCodeUnits);
  let nextId = options.firstId === undefined ? 0 : requireCount('firstId', options.firstId);

  /** Retained keys in recency order: the first entry is the oldest. */
  const ids = new Map<string, number>();
  let retained = 0;
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let nonRetained = 0;

  return {
    intern(key) {
      if (typeof key !== 'string') throw new TypeError('materialization-key-interner: key must be a string');
      const existing = ids.get(key);
      if (existing !== undefined) {
        ids.delete(key);
        ids.set(key, existing);
        hits++;
        return existing;
      }
      // Issue the id first: if none is left this throws before anything below has changed.
      if (nextId > Number.MAX_SAFE_INTEGER) {
        throw new RangeError('materialization-key-interner: no exact id is left to issue');
      }
      const id = nextId++;
      misses++;
      const size = key.length;
      if (maxEntries === 0 || size > maxCodeUnits) {
        nonRetained++;
        return id;
      }
      // Evict the oldest keys until this one fits both bounds. `maxCodeUnits - retained` is exact: both are safe
      // integers and retained never exceeds the budget.
      for (const oldest of ids.keys()) {
        if (ids.size < maxEntries && maxCodeUnits - retained >= size) break;
        ids.delete(oldest);
        retained -= oldest.length;
        evictions++;
      }
      ids.set(key, id);
      retained += size;
      return id;
    },
    stats: () => ({ entries: ids.size, retainedCodeUnits: retained, hits, misses, evictions, nonRetained, nextId }),
  };
};
