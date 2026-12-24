/**
 * PEWORK-266 (A9): the raster checkpoint cache, hand-computed cases. Sizes are small integers so every byte count is
 * checkable by eye. The randomized comparison against an independent model is in raster-checkpoint-cache-model.test.ts.
 */
import { describe, expect, it } from 'vitest';

import {
  LedgerError,
  WorkspaceMemoryLedger,
  type HolderCapability,
} from '../../memory/architecture-workspace-memory-ledger.ts';
import type { HolderLedger } from '../../memory/workspace-holder-lease.ts';
import {
  DEFAULT_CHECKPOINT_BUDGET_BYTES,
  createRasterCheckpointCache,
  type CheckpointCacheOptions,
  type CheckpointKey,
  type RasterCheckpointCache,
  type RetireReason,
} from '../raster-checkpoint-cache.ts';
import { prefixIdentities, resolveReplayStarts } from '../raster-checkpoint-plan.ts';

type FakeLedger = HolderLedger & {
  adopts: Array<{ identity: unknown; bytes: number }>;
  releases: unknown[];
  live: Map<unknown, number>;
  holders: Map<HolderCapability, unknown>;
  failAdopt?: 'over-budget' | 'fault';
  failRelease?: boolean;
  onAdopt?: () => void;
};

const fakeLedger = (): FakeLedger => {
  const ledger: FakeLedger = {
    adopts: [],
    releases: [],
    live: new Map(),
    holders: new Map(),
    adopt(identity, bytes) {
      ledger.onAdopt?.();
      if (ledger.failAdopt === 'over-budget') {
        throw new LedgerError('over-budget', 'full', { needed: bytes, available: 0 });
      }
      if (ledger.failAdopt === 'fault') throw new TypeError('ledger bug');
      ledger.adopts.push({ identity, bytes });
      ledger.live.set(identity, bytes);
      const capability: HolderCapability = Object.freeze({
        release: () => {
          const heldIdentity = ledger.holders.get(capability);
          if (heldIdentity === undefined) return false;
          ledger.releases.push(heldIdentity);
          if (ledger.failRelease) throw new TypeError('release bug');
          ledger.holders.delete(capability);
          ledger.live.delete(heldIdentity);
          return true;
        },
      }) as HolderCapability;
      ledger.holders.set(capability, identity);
      return capability;
    },
  };
  return ledger;
};

const revoked = (base: object = {}): never => {
  const { proxy, revoke } = Proxy.revocable(base, {});
  revoke();
  return proxy as never;
};

const key = (
  entryId: string,
  layerId = 'L',
  prefixIdentity = `p-${entryId}`,
  documentId = 'doc',
  documentRevision = 0,
  scaleKey = 'dpr=1'
): CheckpointKey => ({ documentId, documentRevision, layerId, scaleKey, entryId, prefixIdentity });

type Value = { name: string };

const setup = (options: Partial<CheckpointCacheOptions<Value>> = {}) => {
  const ledger = fakeLedger();
  const disposed: Array<{ name: string; reason: RetireReason }> = [];
  const created = createRasterCheckpointCache<Value>({
    ledger,
    budgetBytes: 300,
    dispose: (value, reason) => disposed.push({ name: value.name, reason }),
    ...options,
  });
  if (!created.ok) throw new Error(created.message);
  const cache: RasterCheckpointCache<Value> = created.cache;
  const put = (entryId: string, bytes: number, k: CheckpointKey = key(entryId)) =>
    cache.put({ key: k, value: { name: entryId }, bytes });
  const order = () => cache.snapshot().map((e) => e.key.entryId);
  /** Everything a refused put must leave alone. */
  const fingerprint = () => {
    const { refusals, ...rest } = cache.stats();
    void refusals;
    return JSON.stringify({
      rest,
      snapshot: cache.snapshot(),
      adopts: ledger.adopts.length,
      releases: ledger.releases.length,
      disposed,
    });
  };
  return { cache, ledger, disposed, put, order, fingerprint };
};

describe('createRasterCheckpointCache', () => {
  it('defaults to a 512 MiB budget and 1024 entries', () => {
    const created = createRasterCheckpointCache({ ledger: fakeLedger() });
    expect(created.ok && created.cache.stats()).toMatchObject({ budgetBytes: 536_870_912, maxEntries: 1024 });
    expect(DEFAULT_CHECKPOINT_BUDGET_BYTES).toBe(512 * 1024 * 1024);
  });

  it('refuses bad options without throwing, revoked proxies included', () => {
    const ledger = fakeLedger();
    const bad: unknown[] = [
      null,
      1,
      {},
      { ledger: {} },
      { ledger: { release: () => undefined } },
      { ledger: revoked() },
      { ledger, budgetBytes: 0 },
      { ledger, budgetBytes: 1.5 },
      { ledger, budgetBytes: 2 ** 53 },
      { ledger, maxEntries: 0 },
      { ledger, maxEntries: 4097 },
      { ledger, dispose: 'x' },
      revoked(),
    ];
    for (const options of bad) {
      expect(createRasterCheckpointCache(options as never)).toMatchObject({ ok: false, code: 'invalid-options' });
    }
    expect(createRasterCheckpointCache({ ledger, maxEntries: 4096 }).ok).toBe(true);
  });
});

describe('put and get', () => {
  it('stores, serves and accounts one ledger hold per checkpoint', () => {
    const { cache, ledger, put } = setup();
    expect(put('e1', 100)).toEqual({ ok: true, evicted: 0 });
    expect(ledger.adopts).toEqual([{ identity: expect.anything(), bytes: 100 }]);
    const hit = cache.get(key('e1'));
    expect(hit).toEqual({ hit: true, value: { name: 'e1' }, bytes: 100 });
    expect(Object.isFrozen(hit)).toBe(true);
    expect(cache.get(key('e2'))).toEqual({ hit: false, reason: 'absent' });
    expect(cache.stats()).toMatchObject({ bytes: 100, liveEntries: 1, hits: 1, misses: 1 });
  });

  it('every key component matters: another prefix, layer, scale, revision or document is a miss', () => {
    const { cache, put } = setup();
    put('e1', 10);
    for (const other of [
      key('e1', 'L', 'p-other'),
      key('e1', 'M'),
      key('e1', 'L', 'p-e1', 'doc2'),
      key('e1', 'L', 'p-e1', 'doc', 1),
      key('e1', 'L', 'p-e1', 'doc', 0, 'dpr=2'),
    ]) {
      expect(cache.get(other)).toEqual({ hit: false, reason: 'absent' });
    }
    expect(cache.get(key('e1')).hit).toBe(true);
  });

  it('treats ids that would collide under naive joining as different keys', () => {
    const { cache } = setup();
    cache.put({ key: key('a|b', 'c'), value: { name: '1' }, bytes: 1 });
    expect(cache.get(key('a', 'b|c'))).toEqual({ hit: false, reason: 'absent' });
    expect(cache.get(key('a|b', 'c')).hit).toBe(true);
  });

  it('reads the key once (a getter that changes its answer cannot split the key)', () => {
    const { cache } = setup();
    let reads = 0;
    const shifty = {
      ...key('e1'),
      get entryId() {
        reads += 1;
        return reads === 1 ? 'e1' : 'e2';
      },
    };
    expect(cache.put({ key: shifty, value: { name: 'x' }, bytes: 1 })).toMatchObject({ ok: true });
    expect(reads).toBe(1);
    expect(cache.get(key('e1')).hit).toBe(true);
  });
});

describe('a refused put changes nothing but its refusal counter', () => {
  it.each([
    ['oversized', (h: ReturnType<typeof setup>) => h.put('big', 301)],
    ['invalid-bytes', (h: ReturnType<typeof setup>) => h.put('x', 0)],
    ['invalid-key', (h: ReturnType<typeof setup>) => h.put('', 1)],
    ['invalid-key', (h: ReturnType<typeof setup>) => h.cache.put(revoked())],
    ['invalid-key', (h: ReturnType<typeof setup>) => h.cache.put({ key: revoked(), value: { name: 'x' }, bytes: 1 })],
    ['duplicate', (h: ReturnType<typeof setup>) => h.put('a', 5)],
    [
      'no-room',
      (h: ReturnType<typeof setup>) => {
        const p = h.cache.pin(key('a'));
        const r = h.put('c', 250);
        if (p.ok) p.pin.release();
        return r;
      },
    ],
    [
      'ledger-refused',
      (h: ReturnType<typeof setup>) => {
        h.ledger.failAdopt = 'over-budget';
        const r = h.put('c', 250);
        h.ledger.failAdopt = undefined;
        return r;
      },
    ],
    [
      'ledger-fault',
      (h: ReturnType<typeof setup>) => {
        h.ledger.failAdopt = 'fault';
        const r = h.put('c', 250);
        h.ledger.failAdopt = undefined;
        return r;
      },
    ],
  ] as const)('%s', (code, act) => {
    const h = setup();
    h.put('a', 100);
    h.put('b', 100);
    h.cache.get(key('a'));
    const before = h.fingerprint();
    // `a` is already the most recent, so the pin and unpin in the no-room case leave the order as it was.
    expect(act(h)).toMatchObject({ ok: false, code });
    expect(h.fingerprint()).toBe(before);
    expect(h.cache.stats().refusals[code]).toBe(1);
  });

  it('reentrant', () => {
    const h = setup();
    h.put('a', 100);
    let before = '';
    let inner: unknown;
    h.ledger.onAdopt = () => {
      h.ledger.onAdopt = undefined;
      before = h.fingerprint();
      inner = h.put('nested', 1);
      expect(h.fingerprint()).toBe(before);
    };
    h.put('b', 100);
    expect(inner).toMatchObject({ ok: false, code: 'reentrant' });
  });
});

describe('content addressing: a stale checkpoint is never served', () => {
  const timeline = ['e0', 'e1', 'e2', 'e3'];
  const identitiesOf = (disabled: Record<string, boolean>, baseline = 'frame:f0|sel:none') => {
    const r = prefixIdentities(
      timeline.map((entryId) => ({ entryId, disabled: disabled[entryId] === true })),
      baseline
    );
    if (!r.ok) throw new Error(r.message);
    return r.identities;
  };
  const query = (identities: readonly string[], targetIndex: number) => ({
    documentId: 'doc',
    documentRevision: 0,
    layerId: 'L',
    scaleKey: 'dpr=1',
    timelineEntryIds: timeline,
    prefixIdentities: identities,
    targetIndex,
  });

  it('a rolled-back toggle followed by a different toggle (the same derived revision) misses', () => {
    const { cache } = setup({ budgetBytes: 1000 });
    // Toggle e1 off: checkpoints are made for that timeline.
    const toggledE1 = identitiesOf({ e1: true });
    timeline.forEach((entryId, i) =>
      cache.put({ key: key(entryId, 'L', toggledE1[i]), value: { name: entryId }, bytes: 10 })
    );
    expect(cache.nearestCheckpoint(query(toggledE1, 3))).toMatchObject({ start: 'checkpoint', index: 3 });
    // The replay is rolled back, then e2 is toggled instead: same entry ids, different content from index 1 on.
    const toggledE2 = identitiesOf({ e2: true });
    expect(cache.nearestCheckpoint(query(toggledE2, 3))).toMatchObject({ start: 'checkpoint', index: 0 });
    for (let i = 1; i < 4; i += 1) {
      expect(cache.get(key(timeline[i], 'L', toggledE2[i]))).toEqual({ hit: false, reason: 'absent' });
    }
  });

  it('a changed baseline identity misses every checkpoint', () => {
    const { cache } = setup({ budgetBytes: 1000 });
    const before = identitiesOf({});
    timeline.forEach((entryId, i) =>
      cache.put({ key: key(entryId, 'L', before[i]), value: { name: entryId }, bytes: 10 })
    );
    const after = identitiesOf({}, 'frame:f9|sel:none');
    for (let t = 0; t < 4; t += 1) {
      expect(cache.nearestCheckpoint(query(after, t))).toEqual({ ok: true, start: 'origin', replaySteps: t + 1 });
    }
    expect(cache.nearestCheckpoint(query(before, 2))).toMatchObject({ start: 'checkpoint', index: 2 });
  });
});

describe('eviction', () => {
  it('evicts least recently used first; a get refreshes recency', () => {
    const { put, cache, order, disposed } = setup();
    put('a', 100);
    put('b', 100);
    put('c', 100);
    cache.get(key('a'));
    expect(order()).toEqual(['b', 'c', 'a']);
    expect(put('d', 100)).toEqual({ ok: true, evicted: 1 });
    expect(order()).toEqual(['c', 'a', 'd']);
    expect(disposed).toEqual([{ name: 'b', reason: 'evicted' }]);
    expect(put('e', 200)).toMatchObject({ ok: true, evicted: 2 });
    expect(order()).toEqual(['d', 'e']);
    expect(cache.stats()).toMatchObject({ bytes: 300, evictions: 3 });
  });

  it('never evicts a pinned entry', () => {
    const { put, cache, order } = setup();
    put('a', 100);
    put('b', 100);
    put('c', 100);
    const pinA = cache.pin(key('a'));
    if (!pinA.ok) throw new Error('pin');
    expect(order()).toEqual(['b', 'c', 'a']);
    expect(put('d', 250)).toMatchObject({ ok: false, code: 'no-room', needed: 250, available: 200 });
    pinA.pin.release();
    expect(put('d', 250)).toMatchObject({ ok: true, evicted: 3 });
    expect(order()).toEqual(['d']);
  });

  it('the most recent entry goes last, but it does go: with room for one checkpoint the newer one replaces it', () => {
    const { put, order, disposed } = setup({ budgetBytes: 100 });
    put('a', 60);
    expect(put('b', 60)).toEqual({ ok: true, evicted: 1 });
    expect(order()).toEqual(['b']);
    expect(disposed).toEqual([{ name: 'a', reason: 'evicted' }]);
  });

  it('bounds the number of entries as well as the bytes', () => {
    const { put, order } = setup({ maxEntries: 2, budgetBytes: 1000 });
    put('a', 1);
    put('b', 1);
    expect(put('c', 1)).toMatchObject({ ok: true, evicted: 1 });
    expect(order()).toEqual(['b', 'c']);
  });

  it('trim evicts least recent unpinned entries down to a target', () => {
    const { put, cache, order, disposed } = setup();
    put('a', 100);
    put('b', 100);
    put('c', 100);
    expect(cache.pin(key('a')).ok).toBe(true);
    expect(cache.trim(50)).toEqual({ ok: true, retired: 2, deferred: 0, kept: 1 });
    expect(order()).toEqual(['a']);
    expect(disposed.map((d) => d.reason)).toEqual(['trimmed', 'trimmed']);
    expect(cache.trim(-1)).toMatchObject({ ok: false, code: 'invalid-bytes' });
    expect(cache.trim(revoked())).toMatchObject({ ok: false, code: 'invalid-bytes' });
  });
});

describe('retirement', () => {
  it('retireBranch keeps the live prefixes at the live revision and retires the rest of that document', () => {
    const { put, cache, disposed, order } = setup();
    put('e1', 10, key('e1', 'L', 'p1'));
    put('e1', 10, key('e1', 'M', 'p1'));
    put('e2', 10, key('e2', 'L', 'p2'));
    put('e3', 10, key('e3', 'L', 'p3'));
    put('old', 10, key('old', 'L', 'p1', 'doc', 7));
    put('x', 10, key('x', 'L', 'p9', 'other'));
    const r = cache.retireBranch({ documentId: 'doc', documentRevision: 0, livePrefixIdentities: ['p1', 'p2'] });
    expect(r).toEqual({ ok: true, retired: 2, deferred: 0, kept: 4 });
    expect(disposed.map((d) => `${d.name}:${d.reason}`)).toEqual(['e3:retired-branch', 'old:retired-branch']);
    expect(order()).toEqual(['e1', 'e1', 'e2', 'x']);
  });

  it('retireBranch validates its input, revoked proxies included', () => {
    const { cache } = setup();
    const base = { documentId: 'doc', documentRevision: 0 };
    expect(cache.retireBranch({ ...base, livePrefixIdentities: [''] })).toMatchObject({ code: 'invalid-list' });
    expect(cache.retireBranch({ ...base, livePrefixIdentities: 'p' as never })).toMatchObject({ code: 'invalid-list' });
    expect(cache.retireBranch({ ...base, livePrefixIdentities: revoked([]) })).toMatchObject({ code: 'invalid-list' });
    expect(cache.retireBranch(revoked())).toMatchObject({ code: 'invalid-key' });
    expect(cache.retireBranch({ ...base, documentRevision: -1, livePrefixIdentities: [] })).toMatchObject({
      code: 'invalid-key',
    });
  });

  it('retireEntry retires every layer, scale and prefix of one entry in one document', () => {
    const { put, cache, order } = setup();
    put('e1', 10, key('e1', 'L'));
    put('e1', 10, key('e1', 'M', 'q'));
    put('e2', 10, key('e2', 'L'));
    put('e1', 10, key('e1', 'L', 'p-e1', 'doc2'));
    expect(cache.retireEntry('doc', 'e1')).toEqual({ ok: true, retired: 2, deferred: 0, kept: 2 });
    expect(order()).toEqual(['e2', 'e1']);
    expect(cache.retireEntry('', 'e1')).toMatchObject({ ok: false, code: 'invalid-key' });
    expect(cache.retireEntry(revoked(), 'e1')).toMatchObject({ ok: false, code: 'invalid-key' });
  });

  it('dropDocument and dropAll', () => {
    const { put, cache, order } = setup();
    put('a', 10);
    put('b', 10, key('b', 'L', 'p', 'doc2'));
    expect(cache.dropDocument('doc')).toEqual({ ok: true, retired: 1, deferred: 0, kept: 1 });
    expect(order()).toEqual(['b']);
    expect(cache.dropDocument(revoked())).toMatchObject({ ok: false, code: 'invalid-key' });
    expect(cache.dropAll()).toEqual({ ok: true, retired: 1, deferred: 0, kept: 0 });
    expect(cache.stats()).toMatchObject({ bytes: 0, liveEntries: 0 });
  });
});

describe('pins and deferred disposal', () => {
  it('a pin hands out the value; a retired pinned entry is not served, keeps its bytes, is disposed once at the end', () => {
    const { put, cache, ledger, disposed } = setup();
    put('e1', 100);
    const p1 = cache.pin(key('e1'));
    const p2 = cache.pin(key('e1'));
    if (!p1.ok || !p2.ok) throw new Error('pin');
    expect(p1.value).toEqual({ name: 'e1' });
    expect(p1.bytes).toBe(100);
    expect(cache.retireEntry('doc', 'e1')).toEqual({ ok: true, retired: 0, deferred: 1, kept: 0 });
    expect(cache.get(key('e1'))).toEqual({ hit: false, reason: 'absent' });
    expect(cache.stats()).toMatchObject({ bytes: 100, liveEntries: 0, deferredEntries: 1, pinnedEntries: 1 });
    expect(put('big', 201)).toMatchObject({ ok: false, code: 'no-room' });
    p1.pin.release();
    p1.pin.release();
    expect(disposed).toEqual([]);
    expect(ledger.releases).toHaveLength(0);
    p2.pin.release();
    expect(p2.pin.released).toBe(true);
    expect(disposed).toEqual([{ name: 'e1', reason: 'retired-entry' }]);
    expect(ledger.releases).toHaveLength(1);
    expect(cache.stats()).toMatchObject({ bytes: 0, deferredEntries: 0 });
  });

  it('a pinned entry dropped on device loss is disposed with that reason later', () => {
    const { put, cache, disposed } = setup();
    put('e1', 10);
    const p = cache.pin(key('e1'));
    if (!p.ok) throw new Error('pin');
    expect(cache.dropAll()).toEqual({ ok: true, retired: 0, deferred: 1, kept: 0 });
    p.pin.release();
    expect(disposed).toEqual([{ name: 'e1', reason: 'dropped-all' }]);
  });

  it('a pin released from inside the ledger adopt queues its disposal until the mutation ends', () => {
    const ledger = fakeLedger();
    let inAdopt = false;
    const events: string[] = [];
    const created = createRasterCheckpointCache<Value>({
      ledger,
      budgetBytes: 300,
      dispose: (value) => events.push(`dispose ${value.name} inAdopt=${inAdopt}`),
    });
    if (!created.ok) throw new Error('create');
    const c = created.cache;
    c.put({ key: key('a'), value: { name: 'a' }, bytes: 10 });
    const p = c.pin(key('a'));
    if (!p.ok) throw new Error('pin');
    c.retireEntry('doc', 'a');
    ledger.onAdopt = () => {
      ledger.onAdopt = undefined;
      inAdopt = true;
      p.pin.release();
      events.push(`released, bytes=${c.stats().bytes}`);
      inAdopt = false;
    };
    expect(c.put({ key: key('b'), value: { name: 'b' }, bytes: 10 })).toMatchObject({ ok: true });
    expect(events).toEqual(['released, bytes=0', 'dispose a inAdopt=false']);
    expect(c.stats()).toMatchObject({ bytes: 10, deferredEntries: 0 });
  });

  it('pin refusals', () => {
    const { cache } = setup();
    expect(cache.pin(key('none'))).toMatchObject({ ok: false, code: 'absent' });
    expect(cache.pin(null as never)).toMatchObject({ ok: false, code: 'invalid-key' });
    expect(cache.pin(revoked())).toMatchObject({ ok: false, code: 'invalid-key' });
    expect(cache.get(revoked())).toEqual({ hit: false, reason: 'invalid-key' });
  });
});

describe('ledger accounting', () => {
  it('releases every hold exactly once across evict, retire, trim and drop', () => {
    const { put, cache, ledger } = setup();
    put('a', 100);
    put('b', 100);
    put('c', 100);
    put('d', 100); // evicts a
    cache.retireEntry('doc', 'b');
    put('e', 50);
    cache.trim(150); // evicts c
    cache.dropAll();
    expect(ledger.adopts).toHaveLength(5);
    expect(ledger.releases).toHaveLength(5);
    expect(new Set(ledger.releases).size).toBe(5);
    expect(ledger.live.size).toBe(0);
  });

  it('works against the real workspace ledger, and a workspace refusal changes nothing in the cache', () => {
    const ledger = new WorkspaceMemoryLedger(250);
    const created = createRasterCheckpointCache<Value>({ ledger, budgetBytes: 300 });
    if (!created.ok) throw new Error('create');
    const { cache } = created;
    cache.put({ key: key('a'), value: { name: 'a' }, bytes: 100 });
    cache.put({ key: key('b'), value: { name: 'b' }, bytes: 100 });
    expect(ledger.snapshot().liveBytes).toBe(200);
    expect(cache.put({ key: key('c'), value: { name: 'c' }, bytes: 100 })).toMatchObject({
      ok: false,
      code: 'ledger-refused',
      ledgerCode: 'over-budget',
      needed: 100,
      available: 50,
    });
    expect(cache.snapshot().map((e) => e.key.entryId)).toEqual(['a', 'b']);
    cache.dropAll();
    expect(ledger.snapshot().liveBytes).toBe(0);
    ledger.assertConsistent();
  });

  it('a throwing release or dispose is counted, not thrown, and the entry still leaves', () => {
    const ledger = fakeLedger();
    const created = createRasterCheckpointCache<Value>({
      ledger,
      budgetBytes: 100,
      dispose: () => {
        throw new Error('close failed');
      },
    });
    if (!created.ok) throw new Error('create');
    const { cache } = created;
    cache.put({ key: key('a'), value: { name: 'a' }, bytes: 10 });
    ledger.failRelease = true;
    expect(cache.dropAll()).toMatchObject({ ok: true, retired: 1 });
    expect(cache.stats()).toMatchObject({ bytes: 0, liveEntries: 0, disposeFailures: 1, releaseFailures: 1 });
  });
});

describe('re-entrancy', () => {
  it('a pin from inside adopt is refused; a put from inside dispose works on final state', () => {
    const { put, cache, ledger } = setup({ budgetBytes: 100 });
    put('a', 50);
    put('x', 10);
    let innerPin: unknown;
    ledger.onAdopt = () => {
      ledger.onAdopt = undefined;
      innerPin = cache.pin(key('a'));
    };
    expect(put('b', 50)).toMatchObject({ ok: true, evicted: 1 });
    expect(innerPin).toMatchObject({ ok: false, code: 'reentrant' });
    expect(cache.stats()).toMatchObject({ bytes: 60, deferredEntries: 0 });

    const results: unknown[] = [];
    const created2: ReturnType<typeof createRasterCheckpointCache<Value>> = createRasterCheckpointCache<Value>({
      ledger: fakeLedger(),
      budgetBytes: 100,
      dispose: (value) => {
        if (value.name === 'a' && created2.ok) {
          results.push(created2.cache.stats().bytes);
          results.push(created2.cache.put({ key: key('from-dispose'), value: { name: 'x' }, bytes: 10 }));
        }
      },
    });
    if (!created2.ok) throw new Error('create');
    created2.cache.put({ key: key('a'), value: { name: 'a' }, bytes: 60 });
    created2.cache.put({ key: key('b'), value: { name: 'b' }, bytes: 10 });
    expect(created2.cache.put({ key: key('c'), value: { name: 'c' }, bytes: 40 })).toMatchObject({
      ok: true,
      evicted: 1,
    });
    expect(results[0]).toBe(50);
    expect(results[1]).toMatchObject({ ok: true });
    expect(created2.cache.snapshot().map((e) => e.key.entryId)).toEqual(['b', 'c', 'from-dispose']);
  });
});

describe('nearestCheckpoint', () => {
  const q = {
    documentId: 'doc',
    documentRevision: 0,
    layerId: 'L',
    scaleKey: 'dpr=1',
    timelineEntryIds: ['e0', 'e1', 'e2', 'e3', 'e4', 'e5'],
    prefixIdentities: ['p-e0', 'p-e1', 'p-e2', 'p-e3', 'p-e4', 'p-e5'],
  };

  it('finds the newest checkpoint at or before the target by entry id and prefix identity, without touching recency', () => {
    const { put, cache, order } = setup({ budgetBytes: 1000 });
    put('e1', 10);
    put('e3', 10);
    put('e4', 10, key('e4', 'M'));
    put('e5', 10, key('e5', 'L', 'p-wrong'));
    expect(cache.nearestCheckpoint({ ...q, targetIndex: 5 })).toEqual({
      ok: true,
      start: 'checkpoint',
      index: 3,
      replaySteps: 2,
      key: key('e3'),
    });
    expect(cache.nearestCheckpoint({ ...q, targetIndex: 3 })).toMatchObject({ index: 3, replaySteps: 0 });
    expect(cache.nearestCheckpoint({ ...q, targetIndex: 2 })).toMatchObject({ index: 1, replaySteps: 1 });
    expect(cache.nearestCheckpoint({ ...q, targetIndex: 0 })).toEqual({ ok: true, start: 'origin', replaySteps: 1 });
    expect(cache.nearestCheckpoint({ ...q, scaleKey: 'dpr=2', targetIndex: 5 })).toMatchObject({ start: 'origin' });
    expect(order()).toEqual(['e1', 'e3', 'e4', 'e5']);
  });

  it('cachedIndices lists every live checkpoint of one layer and scale on this timeline, for resolveReplayStarts', () => {
    const { put, cache, order } = setup({ budgetBytes: 1000 });
    put('e1', 10);
    put('e3', 10);
    put('e5', 10);
    put('e4', 10, key('e4', 'M'));
    put('e2', 10, key('e2', 'L', 'p-wrong'));
    put('e0', 10, key('e0', 'L', 'p-e0', 'doc', 1));
    expect(cache.cachedIndices(q)).toEqual({ ok: true, indices: [1, 3, 5] });
    expect(cache.cachedIndices({ ...q, targetIndex: 4 })).toEqual({ ok: true, indices: [1, 3] });
    expect(cache.cachedIndices({ ...q, targetIndex: 1 })).toEqual({ ok: true, indices: [1] });
    expect(cache.cachedIndices({ ...q, layerId: 'M' })).toEqual({ ok: true, indices: [4] });
    expect(cache.cachedIndices({ ...q, documentRevision: 1 })).toEqual({ ok: true, indices: [0] });
    expect(cache.cachedIndices({ ...q, scaleKey: 'dpr=2' })).toEqual({ ok: true, indices: [] });
    expect(cache.cachedIndices({ ...q, timelineEntryIds: [], prefixIdentities: [] })).toEqual({
      ok: true,
      indices: [],
    });
    const out = cache.cachedIndices(q);
    if (!out.ok) throw new Error(out.message);
    expect(Object.isFrozen(out) && Object.isFrozen(out.indices)).toBe(true);
    // Fed to the barrier resolver: L's start at target 5 is its newest checkpoint, 5.
    const steps = q.timelineEntryIds.map(() => ({ layerId: 'L' }));
    expect(resolveReplayStarts(steps, 5, { L: out.indices })).toMatchObject({ ok: true, starts: { L: 5 } });
    expect(order()).toEqual(['e1', 'e3', 'e5', 'e4', 'e2', 'e0']);
    expect(cache.cachedIndices({ ...q, targetIndex: 6 })).toMatchObject({ code: 'invalid-key' });
    expect(cache.cachedIndices({ ...q, targetIndex: -1 })).toMatchObject({ code: 'invalid-key' });
    expect(cache.cachedIndices({ ...q, prefixIdentities: ['p'] })).toMatchObject({ code: 'invalid-list' });
    expect(cache.cachedIndices(revoked())).toMatchObject({ code: 'invalid-key' });
  });

  it('refuses bad queries, revoked proxies included', () => {
    const { cache } = setup();
    expect(cache.nearestCheckpoint({ ...q, targetIndex: 6 })).toMatchObject({ code: 'invalid-key' });
    expect(cache.nearestCheckpoint({ ...q, prefixIdentities: ['p'], targetIndex: 0 })).toMatchObject({
      code: 'invalid-list',
    });
    expect(cache.nearestCheckpoint({ ...q, timelineEntryIds: [3 as never], targetIndex: 0 })).toMatchObject({
      code: 'invalid-list',
    });
    expect(cache.nearestCheckpoint({ ...q, timelineEntryIds: revoked([]), targetIndex: 0 })).toMatchObject({
      code: 'invalid-list',
    });
    expect(cache.nearestCheckpoint(revoked())).toMatchObject({ code: 'invalid-key' });
    expect(cache.nearestCheckpoint(null as never)).toMatchObject({ code: 'invalid-key' });
  });
});

describe('outputs', () => {
  it('results, snapshots and stats are frozen', () => {
    const { put, cache } = setup();
    expect(Object.isFrozen(put('a', 1))).toBe(true);
    expect(Object.isFrozen(cache.snapshot())).toBe(true);
    expect(Object.isFrozen(cache.snapshot()[0])).toBe(true);
    expect(Object.isFrozen(cache.snapshot()[0].key)).toBe(true);
    expect(Object.isFrozen(cache.stats())).toBe(true);
    expect(Object.isFrozen(cache.stats().refusals)).toBe(true);
    expect(Object.isFrozen(cache)).toBe(true);
  });
});
