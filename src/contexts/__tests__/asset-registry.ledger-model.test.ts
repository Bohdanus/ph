/**
 * Model-based check of the asset registry's materialization cache accounting. The ledger below is written from the
 * stated rules, not from the registry code:
 *
 *   - a produced bitmap whose width and height are not both positive safe integers is closed once, never cached, and
 *     materialize rejects with a RangeError;
 *   - otherwise it is charged width * height * 4, raised (never lowered) by a valid byteSize override;
 *   - an unsafe charge, or one that would push the running total past the safe range, is refused the same way;
 *   - while the cache holds more entries than maxCacheEntries or more bytes than maxCacheBytes, the least recently
 *     used entry nobody holds is closed and dropped; held entries are never dropped, so the cache may stay over budget.
 *
 * After every step of every seeded sequence the registry's byte total, retained entries (with charge and holders) and
 * per-bitmap close counts must equal the model's. Seeded and deterministic. ASSET_LEDGER_SEQUENCES raises the number
 * of sequences (default 250).
 *
 * Mutants this kills (ids are the review's): every registry mutant of the review except the five equivalent ones (R09, R13,
 * R14, R15, R19), among them R30, the entry budget `>` changed to `>=`, which the landed tests leave alive: no landed test
 * keeps exactly maxCacheEntries entries.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';

type Side = number | string | undefined;
type Spec = Readonly<{ width: Side; height: Side }>;

const isSide = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isByteCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** The charge the stated rules give, or null when the bitmap is refused. */
function charge(spec: Spec, override: number | undefined): number | null {
  if (!isSide(spec.width) || !isSide(spec.height)) return null;
  const pixels = spec.width * spec.height * 4;
  const total = override === undefined ? pixels : Math.max(pixels, override);
  return isByteCount(total) ? total : null;
}

type ModelEntry = {
  ck: string;
  document: string | undefined;
  id: number;
  charge: number;
  pixels: number;
  holders: number;
  used: number;
  invalidated: boolean;
};

class Ledger {
  readonly entries = new Map<string, ModelEntry>();
  readonly closes = new Map<number, number>();
  bytes = 0;
  private clock = 0;
  private shut = false;
  private readonly generations = new Map<string, number>();
  private readonly disposed = new Set<string>();

  private readonly maxBytes: number;
  private readonly maxEntries: number;

  constructor(maxBytes: number, maxEntries: number) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }

  private close(id: number) {
    this.closes.set(id, (this.closes.get(id) ?? 0) + 1);
  }
  private cacheKey(key: string, document: string | undefined) {
    if (document === undefined) return `g|${key}`;
    if (!this.generations.has(document)) this.generations.set(document, 0);
    return `d|${key}|${document}|${this.generations.get(document)}`;
  }
  private drop(entry: ModelEntry) {
    if (this.entries.get(entry.ck) !== entry) return;
    this.entries.delete(entry.ck);
    this.bytes -= entry.charge;
    this.close(entry.id);
  }
  private evict() {
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      let victim: ModelEntry | undefined;
      for (const entry of this.entries.values())
        if (entry.holders === 0 && (!victim || entry.used < victim.used)) victim = entry;
      if (!victim) break;
      this.drop(victim);
    }
  }

  materialize(key: string, document: string | undefined, spec: Spec, id: number, override: number | undefined) {
    if (this.shut) return 'AbortError' as const;
    if (override !== undefined && !isByteCount(override)) return 'RangeError' as const;
    if (document !== undefined) {
      if (!this.generations.has(document)) this.generations.set(document, 0);
      this.disposed.delete(document);
    }
    const ck = this.cacheKey(key, document);
    const hit = this.entries.get(ck);
    if (hit) {
      hit.holders += 1;
      hit.used = ++this.clock;
      return hit;
    }
    const owed = charge(spec, override);
    if (owed === null || !Number.isSafeInteger(this.bytes + owed)) {
      this.close(id);
      return 'RangeError' as const;
    }
    const entry: ModelEntry = {
      ck,
      document,
      id,
      charge: owed,
      pixels: (spec.width as number) * (spec.height as number) * 4,
      holders: 1,
      used: ++this.clock,
      invalidated: false,
    };
    this.entries.set(ck, entry);
    this.bytes += owed;
    this.evict();
    return entry;
  }
  join(entry: ModelEntry) {
    entry.holders += 1;
    entry.used = ++this.clock;
    return entry;
  }
  release(entry: ModelEntry) {
    entry.holders = Math.max(0, entry.holders - 1);
    entry.used = ++this.clock;
    if (entry.invalidated && entry.holders === 0) this.drop(entry);
    else this.evict();
  }
  clear() {
    for (const entry of [...this.entries.values()]) if (entry.holders === 0) this.drop(entry);
  }
  disposeDocument(document: string) {
    if (this.disposed.has(document)) return;
    this.disposed.add(document);
    this.generations.set(document, (this.generations.get(document) ?? 0) + 1);
    for (const entry of [...this.entries.values()]) {
      if (entry.document !== document) continue;
      entry.invalidated = true;
      if (entry.holders === 0) this.drop(entry);
    }
  }
  shutdown() {
    if (this.shut) return;
    this.shut = true;
    for (const document of [...this.generations.keys()]) this.disposeDocument(document);
    for (const entry of this.entries.values()) if (entry.holders > 0) entry.invalidated = true;
    this.clear();
  }
  snapshot() {
    return {
      bytes: this.bytes,
      entries: [...this.entries.values()].map((entry) => `${entry.ck}#${entry.charge}#${entry.holders}`).sort(),
      closes: [...this.closes].sort((a, b) => a[0] - b[0]).map(([id, count]) => `${id}:${count}`),
    };
  }
}

// ---- seeded sequences ------------------------------------------------------------------------------------------

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  return { next, int, pick };
}

type Op =
  | { kind: 'materialize'; key: string; document?: string; spec: Spec; override?: number; id: number }
  | {
      kind: 'pair';
      key: string;
      document?: string;
      spec: Spec;
      override?: number;
      spec2: Spec;
      override2?: number;
      id: number;
    }
  | { kind: 'release' | 'release-twice'; pick: number }
  | { kind: 'clear' }
  | { kind: 'dispose'; document: string }
  | { kind: 'shutdown' };

const BAD_OVERRIDES = [Number.NaN, Infinity, -Infinity, -1, -0.5, 1.5, 2 ** 53, Number.MAX_SAFE_INTEGER + 2, 1e300];

function randomSpec(rand: ReturnType<typeof random>): Spec {
  const small = () => rand.int(1, 16);
  switch (
    rand.pick([
      'ok',
      'ok',
      'ok',
      'ok',
      'ok',
      'ok',
      'ok',
      'ok',
      'zero',
      'zero-height',
      'nan',
      'negative',
      'fraction',
      'infinite',
      'huge',
      'missing',
      'text',
      'large',
    ])
  ) {
    case 'zero':
      return { width: 0, height: small() };
    case 'zero-height':
      return { width: small(), height: 0 };
    case 'nan':
      return { width: Number.NaN, height: small() };
    case 'negative':
      return { width: -small(), height: small() };
    case 'fraction':
      return { width: small() + 0.5, height: small() };
    case 'infinite':
      return { width: Infinity, height: 2 };
    case 'huge':
      return { width: 2 ** 31, height: 2 ** 31 };
    case 'missing':
      return { width: undefined, height: undefined };
    case 'text':
      return { width: '4', height: '4' };
    case 'large':
      return { width: 2 ** 24, height: 2 ** 24 };
    default:
      return { width: small(), height: small() };
  }
}

function randomOverride(rand: ReturnType<typeof random>, spec: Spec): number | undefined {
  const floor =
    typeof spec.width === 'number' && typeof spec.height === 'number' ? Math.max(0, spec.width * spec.height * 4) : 0;
  const roll = rand.next();
  if (roll < 0.45) return undefined;
  if (roll < 0.53) return 0;
  if (roll < 0.6) return Math.max(0, floor - 1);
  if (roll < 0.68) return floor;
  if (roll < 0.76) return floor + rand.int(1, 5000);
  if (roll < 0.8) return rand.int(1, 20);
  if (roll < 0.83) return Number.MAX_SAFE_INTEGER;
  return rand.pick(BAD_OVERRIDES);
}

function sequence(seed: number) {
  const rand = random(seed);
  const maxBytes = rand.pick([0, 8, 50, 200, 1000, 4000, 2 ** 50, 2 ** 51, 64 * 1024 * 1024]);
  const maxEntries = rand.pick([0, 1, 2, 3, 5, 64]);
  const ops: Op[] = [];
  for (let step = 0; step < 40; step++) {
    const roll = rand.next();
    const document = rand.next() < 0.3 ? rand.pick(['D1', 'D2']) : undefined;
    if (roll < 0.5) {
      const spec = randomSpec(rand);
      const override = randomOverride(rand, spec);
      ops.push({
        kind: 'materialize',
        key: rand.pick(['a', 'b', 'c', 'd', 'e']),
        ...(document ? { document } : {}),
        spec,
        ...(override === undefined ? {} : { override }),
        id: step * 2,
      });
    } else if (roll < 0.6) {
      const spec = randomSpec(rand);
      const spec2 = randomSpec(rand);
      const override = randomOverride(rand, spec);
      const override2 = randomOverride(rand, spec2);
      ops.push({
        kind: 'pair',
        key: rand.pick(['a', 'b', 'c', 'd', 'e']),
        ...(document ? { document } : {}),
        spec,
        ...(override === undefined ? {} : { override }),
        spec2,
        ...(override2 === undefined ? {} : { override2 }),
        id: step * 2,
      });
    } else if (roll < 0.85) ops.push({ kind: 'release', pick: rand.int(0, 1000) });
    else if (roll < 0.9) ops.push({ kind: 'release-twice', pick: rand.int(0, 1000) });
    else if (roll < 0.95) ops.push({ kind: 'clear' });
    else ops.push({ kind: 'dispose', document: rand.pick(['D1', 'D2']) });
  }
  if (rand.next() < 0.15) ops.push({ kind: 'shutdown' });
  return { maxBytes, maxEntries, ops };
}

type Internals = {
  cacheBytes: number;
  cache: Map<string, { cacheKey: string; byteSize: number; retainCount: number }>;
};

function registryState(registry: AssetRegistry, closes: Map<number, number>) {
  const { cacheBytes, cache } = registry as unknown as Internals;
  const entries = [...cache.values()].map((entry) => {
    const parsed = JSON.parse(entry.cacheKey) as string[];
    const label = parsed[0] === 'global' ? `g|${parsed[1]}` : `d|${parsed[1]}|${parsed[2]}|${parsed[3]}`;
    return { label, byteSize: entry.byteSize, retainCount: entry.retainCount };
  });
  return {
    bytes: cacheBytes,
    entries: entries.map((entry) => `${entry.label}#${entry.byteSize}#${entry.retainCount}`).sort(),
    closes: [...closes].sort((a, b) => a[0] - b[0]).map(([id, count]) => `${id}:${count}`),
  };
}

const bitmapOf = (spec: Spec, id: number, closes: Map<number, number>) => {
  const bitmap: Record<string, unknown> = {
    close: () => closes.set(id, (closes.get(id) ?? 0) + 1),
  };
  if (spec.width !== undefined) bitmap.width = spec.width;
  if (spec.height !== undefined) bitmap.height = spec.height;
  return bitmap as unknown as ImageBitmap;
};

afterEach(() => vi.restoreAllMocks());

describe('asset registry cache ledger against an independent model', () => {
  it('matches the model after every step of every seeded sequence', async () => {
    const sequences = Number(process.env.ASSET_LEDGER_SEQUENCES ?? 250);
    const problems: string[] = [];
    let produced = 0;
    let refused = 0;
    for (let seed = 1; seed <= sequences; seed++) {
      const plan = sequence(seed * 104_729);
      const registry = new AssetRegistry({ maxCacheBytes: plan.maxBytes, maxCacheEntries: plan.maxEntries });
      const closes = new Map<number, number>();
      const ledger = new Ledger(plan.maxBytes, plan.maxEntries);
      const leases: Array<{ release: () => void; entry: ModelEntry; released: boolean }> = [];

      for (const [step, op] of plan.ops.entries()) {
        const where = `seed ${seed} step ${step} (${op.kind})`;
        const actual: string[] = [];
        const expected: string[] = [];
        if (op.kind === 'materialize' || op.kind === 'pair') {
          const calls = [{ spec: op.spec, override: op.override, id: op.id }];
          if (op.kind === 'pair') calls.push({ spec: op.spec2, override: op.override2, id: op.id + 1 });
          const pending = calls.map((call) =>
            registry.materialize({
              key: op.key,
              ...(op.document ? { documentId: op.document } : {}),
              ...(call.override === undefined ? {} : { byteSize: call.override }),
              producer: () => bitmapOf(call.spec, call.id, closes),
            })
          );
          // Both calls start before either settles, so the second shares the first call's producer when one runs.
          const first = ledger.materialize(op.key, op.document, op.spec, op.id, op.override);
          const results: Array<ModelEntry | 'RangeError' | 'AbortError'> = [first];
          if (op.kind === 'pair') {
            if (op.override2 !== undefined && !isByteCount(op.override2)) results.push('RangeError');
            else if (typeof first === 'string') {
              // A refused first call is shared, unless it was refused for its own override before any producer ran.
              const ownOverrideRefused = op.override !== undefined && !isByteCount(op.override);
              results.push(
                ownOverrideRefused ? ledger.materialize(op.key, op.document, op.spec2, op.id + 1, op.override2) : first
              );
            } else results.push(ledger.join(first));
          }
          const settled = await Promise.all(
            pending.map((promise) =>
              promise.then(
                (lease) => ({ lease }),
                (error: unknown) => ({ error: (error as Error).name })
              )
            )
          );
          for (const [index, outcome] of settled.entries()) {
            const result = results[index]!;
            expected.push(typeof result === 'string' ? `error:${result}` : `lease:${result.charge}`);
            if ('lease' in outcome) {
              produced++;
              actual.push(`lease:${outcome.lease.byteSize}`);
              if (typeof result !== 'string')
                leases.push({ release: outcome.lease.release, entry: result, released: false });
              // A charge is never below the pixels of the bitmap the entry was made from (a cache hit shares that entry).
              if (typeof result !== 'string' && outcome.lease.byteSize < result.pixels) {
                problems.push(`${where}: charge ${outcome.lease.byteSize} is below the ${result.pixels} pixel bytes`);
              }
            } else {
              refused++;
              actual.push(`error:${outcome.error}`);
            }
          }
        } else if (op.kind === 'release' || op.kind === 'release-twice') {
          const lease = leases[op.pick % Math.max(1, leases.length)];
          if (lease) {
            lease.release();
            if (op.kind === 'release-twice') lease.release();
            if (!lease.released) ledger.release(lease.entry);
            lease.released = true;
          }
        } else if (op.kind === 'clear') {
          registry.clearMaterializations();
          ledger.clear();
        } else if (op.kind === 'dispose') {
          registry.disposeDocument(op.document);
          ledger.disposeDocument(op.document);
        } else {
          registry.shutdown();
          ledger.shutdown();
        }

        if (JSON.stringify(actual) !== JSON.stringify(expected))
          problems.push(`${where}: results ${actual.join()} but the model has ${expected.join()}`);
        const state = registryState(registry, closes);
        if (!Number.isSafeInteger(state.bytes) || state.bytes < 0) problems.push(`${where}: byte total ${state.bytes}`);
        if (JSON.stringify(state) !== JSON.stringify(ledger.snapshot())) {
          problems.push(
            `${where}: registry ${JSON.stringify(state)} but the model has ${JSON.stringify(ledger.snapshot())}`
          );
        }
        if ([...closes.values()].some((count) => count !== 1))
          problems.push(`${where}: a bitmap was closed more than once`);
        if (problems.length) break;
      }
      if (problems.length) break;
    }
    expect(problems).toEqual([]);
    // The generated sequences must produce both caches and refusals, or the comparison proves nothing.
    expect(produced).toBeGreaterThan(sequences * 4);
    expect(refused).toBeGreaterThan(sequences * 2);
  }, 120_000);
});
