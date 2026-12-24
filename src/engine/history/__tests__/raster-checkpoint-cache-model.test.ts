/**
 * PEWORK-266 (A9): seeded random operation sequences against an independent reference model.
 *
 * The model is written from the contract, differently from the implementation: one flat array of records, recency as a
 * use clock (least recent = smallest clock), eviction by repeated minimum search, keys compared field by field. After
 * every operation the test compares the result, the live order, the byte and entry counts, the dispose log and the
 * ledger holds, and checks the invariants: the budget is never exceeded, one ledger hold per owned value, every value
 * disposed at most once and released exactly once, and ANY refused put leaves everything but its refusal counter as it
 * was.
 */
import { describe, expect, it } from 'vitest';

import { LedgerError, type HolderCapability } from '../../memory/architecture-workspace-memory-ledger.ts';
import type { HolderLedger } from '../../memory/workspace-holder-lease.ts';
import {
  createRasterCheckpointCache,
  type CheckpointKey,
  type PinHandle,
  type RetireReason,
} from '../raster-checkpoint-cache.ts';

const mulberry32 = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Rec = {
  name: string;
  k: CheckpointKey;
  bytes: number;
  pins: number;
  use: number;
  gone: RetireReason | null;
  finished: boolean;
};

const sameKey = (a: CheckpointKey, b: CheckpointKey) =>
  a.documentId === b.documentId &&
  a.documentRevision === b.documentRevision &&
  a.layerId === b.layerId &&
  a.scaleKey === b.scaleKey &&
  a.entryId === b.entryId &&
  a.prefixIdentity === b.prefixIdentity;

class Model {
  recs: Rec[] = [];
  clock = 0;
  log: string[] = [];
  readonly budget: number;
  readonly maxEntries: number;
  constructor(budget: number, maxEntries: number) {
    this.budget = budget;
    this.maxEntries = maxEntries;
  }

  owned = () => this.recs.filter((r) => !r.finished);
  live = () => this.recs.filter((r) => r.gone === null).sort((a, b) => a.use - b.use);
  ownedBytes = () => this.owned().reduce((sum, r) => sum + r.bytes, 0);

  private leave(r: Rec, reason: RetireReason) {
    r.gone = reason;
    if (r.pins === 0) {
      r.finished = true;
      this.log.push(`${r.name}:${reason}`);
    }
  }

  put(name: string, k: CheckpointKey, bytes: number, ledgerFull: boolean): string {
    if (bytes > this.budget) return 'oversized';
    if (this.live().some((r) => sameKey(r.k, k))) return 'duplicate';
    let free = this.budget - this.ownedBytes();
    let slots = this.maxEntries - this.owned().length;
    const pool = this.live().filter((r) => r.pins === 0);
    const victims: Rec[] = [];
    while ((free < bytes || slots < 1) && pool.length > 0) {
      let min = 0;
      for (let i = 1; i < pool.length; i += 1) if (pool[i].use < pool[min].use) min = i;
      const [v] = pool.splice(min, 1);
      victims.push(v);
      free += v.bytes;
      slots += 1;
    }
    if (free < bytes || slots < 1) return 'no-room';
    if (ledgerFull) return 'ledger-refused';
    for (const v of victims) this.leave(v, 'evicted');
    this.recs.push({ name, k, bytes, pins: 0, use: ++this.clock, gone: null, finished: false });
    return 'ok';
  }

  get(k: CheckpointKey): string {
    const r = this.live().find((x) => sameKey(x.k, k));
    if (!r) return 'absent';
    r.use = ++this.clock;
    return `hit:${r.name}`;
  }

  pin(k: CheckpointKey): Rec | null {
    const r = this.live().find((x) => sameKey(x.k, k));
    if (!r) return null;
    r.pins += 1;
    r.use = ++this.clock;
    return r;
  }

  unpin(r: Rec) {
    r.pins -= 1;
    if (r.pins === 0 && r.gone !== null && !r.finished) {
      r.finished = true;
      this.log.push(`${r.name}:${r.gone}`);
    }
  }

  retireWhere(pred: (r: Rec) => boolean, reason: RetireReason) {
    for (const r of this.live().filter(pred)) this.leave(r, reason);
  }

  trim(target: number) {
    for (const r of this.live()) {
      if (this.ownedBytes() <= target) break;
      if (r.pins === 0) this.leave(r, 'trimmed');
    }
  }

  nearest(base: Omit<CheckpointKey, 'entryId' | 'prefixIdentity'>, entries: string[], prefixes: string[], t: number) {
    for (let i = t; i >= 0; i -= 1) {
      const k = { ...base, entryId: entries[i], prefixIdentity: prefixes[i] };
      if (this.live().some((r) => sameKey(r.k, k))) return `checkpoint:${i}`;
    }
    return 'origin';
  }
}

const seen = new Map<string, number>();
const tally = (outcome: string) => seen.set(outcome, (seen.get(outcome) ?? 0) + 1);

const runSequence = (seed: number, steps: number) => {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const budget = 100 + Math.floor(rnd() * 300);
  const maxEntries = 2 + Math.floor(rnd() * 8);

  let ledgerFull = false;
  const adopted = new Map<unknown, number>();
  const holderIdentity = new Map<HolderCapability, unknown>();
  const releaseCount = new Map<unknown, number>();
  const ledger: HolderLedger = {
    adopt(identity, bytes) {
      if (ledgerFull) throw new LedgerError('over-budget', 'full', { needed: bytes, available: 0 });
      if (adopted.has(identity)) throw new Error('identity reused');
      adopted.set(identity, bytes);
      const capability: HolderCapability = Object.freeze({
        release: () => {
          const heldIdentity = holderIdentity.get(capability);
          if (heldIdentity === undefined) return false;
          holderIdentity.delete(capability);
          releaseCount.set(heldIdentity, (releaseCount.get(heldIdentity) ?? 0) + 1);
          return true;
        },
      }) as HolderCapability;
      holderIdentity.set(capability, identity);
      return capability;
    },
  };
  const log: string[] = [];
  const created = createRasterCheckpointCache<string>({
    ledger,
    budgetBytes: budget,
    maxEntries,
    dispose: (value, reason) => log.push(`${value}:${reason}`),
  });
  if (!created.ok) throw new Error(created.message);
  const cache = created.cache;
  const model = new Model(budget, maxEntries);
  const pins: Array<{ handle: PinHandle; rec: Rec; released: boolean }> = [];
  const docs = ['d1', 'd2'];
  const entries = ['e0', 'e1', 'e2', 'e3', 'e4', 'e5'];
  const layers = ['L', 'M'];
  const prefixes = ['p0', 'p1', 'p2'];
  let serial = 0;

  const fingerprint = () => {
    const { refusals, ...rest } = cache.stats();
    void refusals;
    return JSON.stringify({
      rest,
      snapshot: cache.snapshot(),
      adopted: adopted.size,
      released: [...releaseCount],
      log,
    });
  };

  for (let step = 0; step < steps; step += 1) {
    const op = rnd();
    const k: CheckpointKey = {
      documentId: pick(docs),
      documentRevision: rnd() < 0.85 ? 0 : 1,
      layerId: pick(layers),
      scaleKey: rnd() < 0.9 ? 'dpr=1' : 'dpr=2',
      entryId: pick(entries),
      prefixIdentity: pick(prefixes),
    };
    let label: string;
    if (op < 0.4) {
      const name = `v${(serial += 1)}`;
      const roll = rnd();
      const bytes =
        roll < 0.05
          ? budget + 1
          : roll < 0.25
            ? Math.floor(budget * (0.5 + rnd() * 0.5)) + 1
            : 1 + Math.floor(rnd() * budget * 0.3);
      ledgerFull = rnd() < 0.05;
      const before = fingerprint();
      const r = cache.put({ key: k, value: name, bytes });
      const expected = model.put(name, k, bytes, ledgerFull);
      ledgerFull = false;
      label = `put ${JSON.stringify(k)} ${bytes}`;
      expect(r.ok ? 'ok' : r.code, label).toBe(expected);
      if (!r.ok) expect(fingerprint(), `refused ${label} changed state`).toBe(before);
      tally(`put:${expected}`);
      if (r.ok && r.evicted > 0) tally('put:evicted');
    } else if (op < 0.6) {
      const r = cache.get(k);
      label = `get ${JSON.stringify(k)}`;
      expect(r.hit ? `hit:${r.value}` : r.reason, label).toBe(model.get(k));
      tally(`get:${r.hit ? 'hit' : r.reason}`);
    } else if (op < 0.68) {
      const r = cache.pin(k);
      const rec = model.pin(k);
      label = `pin ${JSON.stringify(k)}`;
      expect(r.ok, label).toBe(rec !== null);
      if (r.ok && rec) {
        expect(r.value).toBe(rec.name);
        pins.push({ handle: r.pin, rec, released: false });
      }
    } else if (op < 0.76) {
      label = 'unpin';
      const open = pins.filter((p) => !p.released);
      if (open.length > 0) {
        const p = pick(open);
        p.handle.release();
        p.released = true;
        model.unpin(p.rec);
        p.handle.release(); // idempotent
      }
    } else if (op < 0.82) {
      label = `retireEntry ${k.documentId} ${k.entryId}`;
      expect(cache.retireEntry(k.documentId, k.entryId).ok).toBe(true);
      model.retireWhere((r) => r.k.documentId === k.documentId && r.k.entryId === k.entryId, 'retired-entry');
    } else if (op < 0.9) {
      const keep = prefixes.filter(() => rnd() < 0.5);
      label = `retireBranch ${k.documentId} ${k.documentRevision} keep ${keep}`;
      const r = cache.retireBranch({
        documentId: k.documentId,
        documentRevision: k.documentRevision,
        livePrefixIdentities: keep,
      });
      expect(r.ok).toBe(true);
      if (r.ok && r.retired + r.deferred > 0) tally('branch:retired');
      if (r.ok && r.deferred > 0) tally('branch:deferred');
      model.retireWhere(
        (x) =>
          x.k.documentId === k.documentId &&
          (x.k.documentRevision !== k.documentRevision || !keep.includes(x.k.prefixIdentity)),
        'retired-branch'
      );
    } else if (op < 0.93) {
      label = 'trim';
      const target = Math.floor(rnd() * budget);
      expect(cache.trim(target).ok).toBe(true);
      model.trim(target);
    } else if (op < 0.95) {
      label = `dropDocument ${k.documentId}`;
      cache.dropDocument(k.documentId);
      model.retireWhere((r) => r.k.documentId === k.documentId, 'dropped-document');
    } else if (op < 0.96) {
      label = 'dropAll';
      cache.dropAll();
      model.retireWhere(() => true, 'dropped-all');
    } else {
      const timeline = [...entries].sort(() => rnd() - 0.5);
      const identities = timeline.map(() => pick(prefixes));
      const target = Math.floor(rnd() * timeline.length);
      label = `nearest ${timeline} ${identities} ${target}`;
      const base = {
        documentId: k.documentId,
        documentRevision: k.documentRevision,
        layerId: k.layerId,
        scaleKey: k.scaleKey,
      };
      const r = cache.nearestCheckpoint({
        ...base,
        timelineEntryIds: timeline,
        prefixIdentities: identities,
        targetIndex: target,
      });
      if (!r.ok) throw new Error(r.message);
      tally(`nearest:${r.start}`);
      expect(r.start === 'checkpoint' ? `checkpoint:${r.index}` : 'origin', label).toBe(
        model.nearest(base, timeline, identities, target)
      );
    }

    const snapshot = cache.snapshot().map((e) => `${JSON.stringify(e.key)}:${e.bytes}:${e.pins}`);
    const expectedSnapshot = model.live().map((r) => `${JSON.stringify(r.k)}:${r.bytes}:${r.pins}`);
    expect(snapshot, `after ${label}`).toEqual(expectedSnapshot);
    const stats = cache.stats();
    expect(stats.bytes, `bytes after ${label}`).toBe(model.ownedBytes());
    expect(stats.liveEntries + stats.deferredEntries).toBe(model.owned().length);
    if (stats.deferredEntries > 0) tally('deferred');
    expect(log, `dispose log after ${label}`).toEqual(model.log);
    expect(stats.bytes).toBeLessThanOrEqual(budget);
    expect(stats.liveEntries + stats.deferredEntries).toBeLessThanOrEqual(maxEntries);
    let held = 0;
    let heldBytes = 0;
    for (const [identity, bytes] of adopted) {
      const released = releaseCount.get(identity) ?? 0;
      expect(released).toBeLessThanOrEqual(1);
      if (released === 0) {
        held += 1;
        heldBytes += bytes;
      }
    }
    expect(held).toBe(model.owned().length);
    expect(heldBytes).toBe(model.ownedBytes());
    expect(new Set(log).size).toBe(log.length);
  }

  for (const p of pins) if (!p.released) p.handle.release();
  cache.dropAll();
  for (const identity of adopted.keys()) expect(releaseCount.get(identity)).toBe(1);
  expect(cache.stats().bytes).toBe(0);
  return { puts: serial, disposed: log.length };
};

describe('raster checkpoint cache against a reference model', () => {
  it('agrees on 100 seeded random sequences of 200 operations, reaching every outcome', () => {
    seen.clear();
    for (let seed = 1; seed <= 100; seed += 1) runSequence(seed, 200);
    for (const outcome of [
      'put:ok',
      'put:evicted',
      'put:no-room',
      'put:oversized',
      'put:duplicate',
      'put:ledger-refused',
      'get:hit',
      'get:absent',
      'branch:retired',
      'branch:deferred',
      'deferred',
      'nearest:checkpoint',
      'nearest:origin',
    ]) {
      expect(seen.get(outcome) ?? 0, outcome).toBeGreaterThan(0);
    }
    // 120 s: 20,000 operations take a few seconds alone but exceeded the 30 s default under a loaded push gate.
  }, 120_000);

  it('is deterministic: the same seed gives the same run', () => {
    expect(runSequence(42, 500)).toEqual(runSequence(42, 500));
  });
});
