// A deterministic (seeded) fuzz of the content store whose backing
// re-enters it from every callback and sometimes throws. After every top-level operation it audits the store
// against facts this file keeps itself (references per id, live leases, the bytes of each seed, SHA-256), never
// against the store's own counters. Set FUZZ_RUNS and FUZZ_BASE to widen or move the search.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { RasterStoreError, type ContentId, type TileContentMeta, encodeContentHeader } from '../content';
import { ContentStore, type ReadLease } from '../content-store';
import { MemoryBacking, meta, randomPixels, rng } from './helpers';

const M = meta();
const TILE = 64;
const SEEDS = 7;
const tile = (seed: number) => randomPixels('rgba8-unorm', 16, seed);
const digest = (m: TileContentMeta, bytes: Uint8Array): string =>
  `sha256:${createHash('sha256').update(encodeContentHeader(m, bytes.length)).update(bytes).digest('hex')}`;
const IDS = new Map<number, ContentId>();
for (let s = 1; s <= SEEDS; s++) IDS.set(s, digest(M, tile(s)) as ContentId);
const SEED_OF = new Map([...IDS].map(([s, id]) => [id, s]));

type Call = 'has' | 'save' | 'load' | 'delete';

class ChaosBacking extends MemoryBacking {
  hook: ((when: 'before' | 'after', call: Call, id: ContentId) => void) | null = null;
  override has(id: ContentId): boolean {
    this.hook?.('before', 'has', id);
    const r = super.has(id);
    this.hook?.('after', 'has', id);
    return r;
  }
  override save(id: ContentId, payload: Uint8Array): void {
    this.hook?.('before', 'save', id);
    super.save(id, payload);
    this.hook?.('after', 'save', id);
  }
  override async load(id: ContentId): Promise<Uint8Array> {
    this.hook?.('before', 'load', id);
    const r = await super.load(id);
    this.hook?.('after', 'load', id);
    return r;
  }
  override delete(id: ContentId): void {
    this.hook?.('before', 'delete', id);
    super.delete(id);
    this.hook?.('after', 'delete', id);
  }
}

function runOne(seed: number, steps: number, chaosRate: number, throwRate: number) {
  const rand = rng(seed * 7919 + 13);
  const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
  const backing = new ChaosBacking();
  const budgetTiles = 2 + Math.floor(rand() * 3);
  const store = new ContentStore({ budgetBytes: budgetTiles * TILE, backing });
  const refs = new Map<ContentId, number>();
  const leases: ReadLease[] = [];
  const pending: Promise<unknown>[] = [];
  let depth = 0;
  const log: string[] = [];

  const bump = (id: ContentId, d: number) => refs.set(id, (refs.get(id) ?? 0) + d);

  function op(kind: string, s: number, nested: boolean): void {
    const id = IDS.get(s)!;
    log.push(`${nested ? '  ' : ''}${kind}(${s})`);
    try {
      switch (kind) {
        case 'put':
          store.put(M, tile(s));
          bump(id, +1);
          break;
        case 'release':
          if ((refs.get(id) ?? 0) > 0) {
            bump(id, -1); // the reference is gone as soon as release starts, even if the backing then fails to delete
            try {
              store.release(id);
            } catch (error) {
              if (error instanceof RasterStoreError) bump(id, +1); // refused before anything changed
              throw error;
            }
          }
          break;
        case 'retain':
          if ((refs.get(id) ?? 0) > 0) {
            store.retain(id);
            bump(id, +1);
          }
          break;
        case 'tryAcquire': {
          const lease = store.tryAcquire(id, 'fuzz');
          if (lease) leases.push(lease);
          break;
        }
        case 'releaseLease':
          if (leases.length) {
            const lease = leases.splice(Math.floor(rand() * leases.length), 1)[0];
            lease.release();
          }
          break;
        case 'evict':
          if (store.has(id)) store.evict(id);
          break;
        case 'acquire':
          if (store.has(id)) {
            pending.push(
              store.acquire(id, 'fuzz').then(
                (lease) => leases.push(lease),
                () => undefined
              )
            );
          }
          break;
      }
    } catch (error) {
      log.push(`${nested ? '  ' : ''}  -> ${error instanceof Error ? error.message.slice(0, 60) : String(error)}`);
      if (nested) return;
      // top-level: only typed store errors or the injected one are acceptable
      if (!(error instanceof RasterStoreError) && !(error instanceof Error && error.message === 'chaos')) throw error;
    }
  }
  const kinds = ['put', 'put', 'put', 'release', 'release', 'retain', 'tryAcquire', 'releaseLease', 'evict', 'acquire'];

  backing.hook = (when, call, id) => {
    if (depth >= 3 || rand() >= chaosRate) return;
    depth++;
    try {
      log.push(`hook ${when} ${call} ${SEED_OF.get(id)}`);
      const n = 1 + Math.floor(rand() * 2);
      for (let i = 0; i < n; i++)
        op(pick(kinds), rand() < 0.5 ? SEED_OF.get(id)! : 1 + Math.floor(rand() * SEEDS), true);
      if (rand() < throwRate) throw new Error('chaos');
    } finally {
      depth--;
    }
  };

  const audit = (where: string) => {
    const fail = (what: string) => `seed ${seed} step ${where}: ${what}\n${log.slice(-40).join('\n')}`;
    const stats = store.stats();
    expect(stats.reservedBytes, fail('reserved')).toBe(0);
    expect(stats.pins, fail('pins')).toBe(leases.length);
    let resident = 0;
    let contents = 0;
    for (const [s, id] of IDS) {
      const r = refs.get(id) ?? 0;
      const pinned = leases.filter((l) => l.id === id).length;
      expect(store.refsOf(id), fail(`refs of ${s}`)).toBe(r);
      const held = r > 0 || pinned > 0;
      expect(store.has(id), fail(`held ${s}`)).toBe(held);
      if (!held) continue;
      contents++;
      if (store.isResident(id)) {
        resident++;
        const own = r > 0 ? store.tryAcquire(id, 'audit') : null;
        const lease = own ?? leases.find((l) => l.id === id)!;
        expect(lease, fail(`readable ${s}`)).toBeTruthy();
        expect(Buffer.from(lease.copy()).equals(Buffer.from(tile(s))), fail(`bytes of ${s}`)).toBe(true);
        own?.release();
      } else {
        expect(pinned, fail(`pinned ${s} not resident`)).toBe(0);
        const saved = backing.saved.get(id);
        expect(saved !== undefined && digest(M, saved) === id, fail(`sole copy of ${s}`)).toBe(true);
      }
    }
    expect(stats.residentBytes, fail('resident bytes')).toBe(resident * TILE);
    expect(stats.residentBytes, fail('budget')).toBeLessThanOrEqual(store.budgetBytes);
    expect(stats.contents, fail('contents')).toBe(contents);
    expect(store.verify(), fail('verify')).toEqual([]);
    expect(store.pinsByOwner().get('fuzz') ?? 0, fail('owner pins')).toBe(leases.length);
    expect(store.pinsByOwner().has('audit'), fail('audit pin')).toBe(false);
  };

  return (async () => {
    for (let step = 0; step < steps; step++) {
      op(pick(kinds), 1 + Math.floor(rand() * SEEDS), false);
      for (let guard = 0; pending.length && guard < 100; guard++) await Promise.allSettled(pending.splice(0));
      audit(String(step));
    }
    // drain
    backing.hook = null;
    while (leases.length) leases.pop()!.release();
    for (const [id, n] of [...refs]) for (let i = 0; i < n; i++) store.release(id);
    expect(store.stats(), `seed ${seed} drain`).toMatchObject({
      contents: 0,
      residentBytes: 0,
      pins: 0,
      reservedBytes: 0,
    });
  })();
}

describe('fuzz: re-entrant and throwing backing', () => {
  const runs = Number(process.env.FUZZ_RUNS ?? 120);
  const base = Number(process.env.FUZZ_BASE ?? 1);
  it(`${runs} sequences, re-entry only`, async () => {
    for (let s = base; s < base + runs; s++) await runOne(s, 60, 0.3, 0);
  });
  it(`${runs} sequences, re-entry and throws`, async () => {
    for (let s = base; s < base + runs; s++) await runOne(s + 100000, 60, 0.3, 0.3);
  });
});
