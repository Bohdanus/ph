import { describe, expect, it } from 'vitest';
import { downloadLockName, VAULT_HEADROOM_BYTES } from '../../../util/model-vault.ts';
import { ConsentLedger, memoryConsentStorage, type ConsentStorage } from '../ledger.ts';
import { ModelConsentSession, type SessionEvent } from '../session.ts';
import type { ModelSet } from '../types.ts';
import { assetManifest, hasKnownSize } from '../validate.ts';
import { FakeWorld } from './fake-world.ts';
import { fixture, mulberry32, type FixtureAssetSpec } from './fixtures.ts';

const ev = (type: SessionEvent['type']): SessionEvent => ({ type });

const fileOf = (set: ModelSet, id: string) => {
  const asset = set.assets.find((a) => a.id === id)!;
  if (!hasKnownSize(asset)) throw new Error('unknown size');
  return assetManifest(set, asset);
};

type Tab = { session: ModelConsentSession; ledger: ConsentLedger; name: string };

const tabOn = (
  world: FakeWorld,
  set: ModelSet,
  name: string,
  consent: ConsentStorage = memoryConsentStorage(),
  bundled?: ReadonlySet<string>
): Tab => {
  const ledger = new ConsentLedger(name, consent);
  const session = new ModelConsentSession(set, {
    storage: world.storage(name),
    network: world.network(name),
    ledger,
    bundled,
  });
  return { session, ledger, name };
};

const setup = (specs: readonly FixtureAssetSpec[], options: { version?: string } = {}) => {
  const fx = fixture(specs, options);
  const world = new FakeWorld(fx.byUrl);
  const tab = tabOn(world, fx.set, 'tab-a');
  return { ...fx, world, ...tab };
};

const pumpAll = (session: ModelConsentSession): void => {
  for (let i = 0; i < 10_000; i++) {
    const r = session.pump();
    if (r !== 'running') return;
  }
  throw new Error('pump did not settle');
};

describe('no network before an explicit Download', () => {
  const consentCases: [string, FixtureAssetSpec[]][] = [
    ['500,000 bytes', [{ id: 'w', bytes: 500_000 }]],
    ['500,001 bytes', [{ id: 'w', bytes: 500_001 }]],
    [
      'two 300,000-byte files',
      [
        { id: 'w', bytes: 300_000 },
        { id: 'r', bytes: 300_000 },
      ],
    ],
  ];
  for (const [name, specs] of consentCases) {
    it(`${name}: open, hover, idle, Escape and Cancel make zero network calls; Download fetches each file once`, () => {
      const { session, world, set } = setup(specs);
      // Hover and idle before anything: no network and no storage either.
      session.dispatch(ev('hover'));
      session.dispatch(ev('idle'));
      expect(world.net).toEqual([]);
      expect(world.storageCalls).toEqual([]);

      expect(session.dispatch(ev('request')).phase).toBe('prompting');
      session.dispatch(ev('hover'));
      session.dispatch(ev('idle'));
      for (let i = 0; i < 5; i++) expect(session.pump()).toBe('no-download');
      expect(session.dispatch(ev('escape')).phase).toBe('cancelled');
      session.dispatch(ev('dismiss'));
      session.dispatch(ev('request'));
      expect(session.dispatch(ev('cancel')).phase).toBe('cancelled');
      session.dispatch(ev('retry'));
      session.dispatch(ev('confirm'));
      session.pump();
      expect(world.net).toEqual([]);

      session.dispatch(ev('request'));
      const plan = session.view().plan!;
      expect(plan.kind).toBe('needs-consent');
      expect(plan.totalMissingBytes).toBe(specs.reduce((s, a) => s + a.bytes, 0));
      expect(world.net).toEqual([]);
      expect(session.dispatch(ev('confirm')).phase).toBe('downloading');
      expect(session.view().silent).toBe(false);
      pumpAll(session);
      expect(session.view().phase).toBe('ready');

      const opens = world.opens();
      expect(opens.map((r) => r.url).sort()).toEqual(set.assets.map((a) => a.url).sort());
      for (const request of opens) {
        const asset = set.assets.find((a) => a.url === request.url)!;
        // Literal values, not the module's own constant: the transport contract is what is pinned here.
        expect(request).toEqual({
          url: asset.url,
          method: 'GET',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          cache: 'no-store',
          mode: 'cors',
          expectedBytes: asset.bytes,
          sha256: asset.sha256,
        });
        expect(Object.isFrozen(request)).toBe(true);
      }
      for (const asset of set.assets) {
        const stored = world.stored(fileOf(set, asset.id));
        expect(stored.manifest).not.toBe(null);
        expect(stored.data?.length).toBe(asset.bytes);
      }
      expect(world.heldLocks()).toEqual([]);
    });
  }

  it('499,999 bytes start on the request itself, without a dialog', () => {
    const { session, world } = setup([{ id: 'w', bytes: 499_999 }]);
    const view = session.dispatch(ev('request'));
    expect(view.phase).toBe('downloading');
    expect(view.silent).toBe(true);
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
    expect(world.opens()).toHaveLength(1);
  });

  it('a set with an unknown size cannot be downloaded at all, however small', () => {
    const { session, world } = setup([
      { id: 'w', bytes: 10 },
      { id: 'r', bytes: 10, unknownSize: true },
    ]);
    const view = session.dispatch(ev('request'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.kind).toBe('blocked');
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('prompting');
    expect(world.net).toEqual([]);
  });

  it('a Download whose consent could not be recorded starts nothing (the guard in front of the network)', () => {
    const fx = fixture([{ id: 'w', bytes: 600_000 }]);
    const world = new FakeWorld(fx.byUrl);
    const forgetful: ConsentStorage = { read: () => null, write: () => {}, remove: () => {} };
    const { session } = tabOn(world, fx.set, 'tab-a', forgetful);
    session.dispatch(ev('request'));
    expect(session.dispatch(ev('confirm')).phase).toBe('prompting');
    pumpAll(session);
    expect(world.net).toEqual([]);
  });
});

describe('cancel, failure and retry', () => {
  it('Cancel mid-fetch aborts the stream, removes the partial file, releases the lock and forgets the consent', () => {
    const { session, world, set, ledger } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    const key = session.view().plan!.consentKey!;
    expect(ledger.covers(key)).toBe(true);
    let guard = 0;
    while (world.stored(fileOf(set, 'w')).data === null && guard++ < 100) session.pump(1);
    session.pump(2);
    expect(world.stored(fileOf(set, 'w')).data!.length).toBeGreaterThan(0);
    expect(session.view().loaded).toBeGreaterThan(0);
    session.dispatch(ev('cancel'));
    pumpAll(session);
    expect(session.view().phase).toBe('cancelled');
    expect(world.stored(fileOf(set, 'w'))).toEqual({ data: null, manifest: null });
    const calls = world.net.map((c) => c.kind);
    expect(calls).toContain('abort');
    expect(calls.lastIndexOf('next')).toBeLessThan(calls.indexOf('abort'));
    expect(world.heldLocks()).toEqual([]);
    expect(ledger.covers(key)).toBe(false);
    expect(world.free).toBe(1 << 30);
  });

  it('Cancel after Download but before the stream opened makes no request at all', () => {
    const { session, world } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    session.pump(2);
    expect(world.heldLocks()).toHaveLength(1);
    session.dispatch(ev('cancel'));
    pumpAll(session);
    expect(session.view().phase).toBe('cancelled');
    expect(world.net).toEqual([]);
    expect(world.heldLocks()).toEqual([]);
  });

  it('Escape during a download is Cancel too', () => {
    const { session, world } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    session.pump(1);
    session.dispatch(ev('escape'));
    pumpAll(session);
    expect(session.view().phase).toBe('cancelled');
    expect(world.heldLocks()).toEqual([]);
  });

  it('Cancel while waiting for another tab’s lock opens nothing and withdraws the request', () => {
    const { session, world, set } = setup([{ id: 'w', bytes: 600_000 }]);
    const lock = downloadLockName(fileOf(set, 'w'));
    world.storage('other-tab').requestLock(lock);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    expect(session.pump()).toBe('waiting');
    session.dispatch(ev('cancel'));
    pumpAll(session);
    expect(session.view().phase).toBe('cancelled');
    expect(world.net).toEqual([]);
    expect(world.locks.get(lock)).toEqual({ holder: 'other-tab', queue: [] });
  });

  const failures: [string, (w: FakeWorld, url: string) => void, string, boolean][] = [
    ['a longer stream', (w, url) => w.faults.set(url, { extraBytes: 5 }), 'oversize', true],
    ['a shorter stream', (w, url) => w.faults.set(url, { truncateBy: 1 }), 'truncated', true],
    ['wrong bytes', (w, url) => w.faults.set(url, { flipFirstByte: true }), 'digest-mismatch', true],
    ['a network error', (w, url) => w.faults.set(url, { failAfterChunks: 2 }), 'network', true],
    ['no quota up front', (w) => (w.free = VAULT_HEADROOM_BYTES), 'quota', false],
    ['quota exceeded while writing', (w) => (w.appendError = 'QuotaExceededError'), 'quota', true],
    ['another write error', (w) => (w.appendError = 'InvalidStateError'), 'storage', true],
  ];
  for (const [name, inject, kind, opened] of failures) {
    it(`${name} -> failed:${kind}, nothing kept, no automatic retry, explicit Retry fetches again`, () => {
      const { session, world, set } = setup([{ id: 'w', bytes: 600_000 }]);
      const url = set.assets[0]!.url;
      inject(world, url);
      session.dispatch(ev('request'));
      session.dispatch(ev('confirm'));
      pumpAll(session);
      expect(session.view()).toMatchObject({ phase: 'failed', failure: kind });
      expect(world.stored(fileOf(set, 'w'))).toEqual({ data: null, manifest: null });
      expect(world.heldLocks()).toEqual([]);
      expect(world.opens()).toHaveLength(opened ? 1 : 0);
      if (kind === 'oversize') {
        // At most one byte past the pinned length reached storage; the stream was aborted.
        expect(world.peakBytes.get(FakeWorld.key(fileOf(set, 'w')))).toBe(600_001);
        expect(world.net.some((c) => c.kind === 'abort')).toBe(true);
      }
      const before = world.net.length;
      for (let i = 0; i < 20; i++) session.pump();
      session.dispatch(ev('idle'));
      session.dispatch(ev('hover'));
      expect(world.net.length).toBe(before);

      world.faults.clear();
      world.free = 1 << 30;
      world.appendError = null;
      expect(session.dispatch(ev('retry')).phase).toBe('downloading');
      pumpAll(session);
      expect(session.view().phase).toBe('ready');
      expect(world.opens()).toHaveLength(opened ? 2 : 1);
    });
  }

  it('a retry after a partial failure asks no question for the smaller remainder', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    world.faults.set(set.assets.find((a) => a.id === 'w')!.url, { failAfterChunks: 1 });
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view()).toMatchObject({ phase: 'failed', failure: 'network' });
    expect(world.stored(fileOf(set, 'r')).manifest).not.toBe(null);
    world.faults.clear();
    expect(session.dispatch(ev('retry')).phase).toBe('downloading');
    expect(session.view().plan?.totalMissingBytes).toBe(300_000);
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
    expect(world.opens().map((r) => r.url.split('/').pop())).toEqual(['r.bin', 'w.bin', 'w.bin']);
  });

  it('a retry whose question grew (a file was evicted meanwhile) asks again and fetches nothing', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 500_000 },
      { id: 'r', bytes: 100_000 },
    ]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    world.evict(fileOf(set, 'w'));
    expect(session.dispatch(ev('request')).plan?.totalMissingBytes).toBe(500_000);
    world.faults.set(set.assets.find((a) => a.id === 'w')!.url, { failAfterChunks: 1 });
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('failed');
    world.faults.clear();
    world.evict(fileOf(set, 'r'));
    const before = world.net.length;
    const view = session.dispatch(ev('retry'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.totalMissingBytes).toBe(600_000);
    pumpAll(session);
    expect(world.net.length).toBe(before);
  });
});

describe('cache, eviction and versions', () => {
  it('a verified cached set is ready offline: no dialog, no network, in a new tab too', () => {
    const { session, world, set, byUrl } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    const netBefore = world.net.length;
    // A new tab, with a network that throws if touched at all.
    const offline = new ModelConsentSession(set, {
      storage: world.storage('tab-b'),
      network: {
        open: () => {
          throw new Error('offline');
        },
      },
      ledger: new ConsentLedger('tab-b'),
    });
    expect(offline.dispatch(ev('request')).phase).toBe('ready');
    expect(world.storageCalls.filter((c) => c === 'tab-b:readChunk').length).toBeGreaterThan(0);
    expect(session.dispatch(ev('request')).phase).toBe('ready');
    expect(world.net.length).toBe(netBefore);
    expect(byUrl.size).toBe(1);
  });

  it('a stored file with a flipped bit is removed and asked for again, not used', () => {
    const { session, world, set } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    world.stored(fileOf(set, 'w')).data![100] ^= 1;
    const fresh = tabOn(world, set, 'tab-b').session;
    const view = fresh.dispatch(ev('request'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.missing.map((m) => m.state)).toEqual(['corrupt']);
    expect(world.stored(fileOf(set, 'w'))).toEqual({ data: null, manifest: null });
  });

  it('a re-download after eviction asks again (the consent was used up)', () => {
    const { session, world, set, ledger } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(ledger.recordFor(set.setId!)).toBe(null);
    world.evict(fileOf(set, 'w'));
    const view = session.dispatch(ev('request'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.missing.map((m) => m.state)).toEqual(['evicted']);
    expect(world.opens()).toHaveLength(1);
  });

  it('a new version asks again even with the old one cached', () => {
    const v1 = setup([{ id: 'w', bytes: 600_000 }]);
    v1.session.dispatch(ev('request'));
    v1.session.dispatch(ev('confirm'));
    pumpAll(v1.session);
    const v2 = fixture([{ id: 'w', bytes: 600_000, seed: 77 }], { version: 'v2' });
    const tab = tabOn(v1.world, v2.set, 'tab-a');
    expect(tab.session.dispatch(ev('request')).phase).toBe('prompting');
    expect(v1.world.opens()).toHaveLength(1);
  });

  it('a question that grows while the dialog is up is asked again, not answered by the old Download', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 500_000 },
      { id: 'r', bytes: 100_000 },
    ]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    world.evict(fileOf(set, 'w'));
    const before = world.net.length;
    expect(session.dispatch(ev('request')).plan?.totalMissingBytes).toBe(500_000);
    world.evict(fileOf(set, 'r'));
    const after = session.dispatch(ev('confirm'));
    expect(after.phase).toBe('prompting');
    expect(after.plan?.totalMissingBytes).toBe(600_000);
    expect(world.net.length).toBe(before);
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
  });

  it('a question that shrinks while the dialog is up (another tab stored a file) proceeds with the remainder', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 500_000 },
      { id: 'r', bytes: 100_000 },
    ]);
    expect(session.dispatch(ev('request')).plan?.totalMissingBytes).toBe(600_000);
    const other = tabOn(world, set, 'tab-b');
    other.session.dispatch(ev('request'));
    other.session.dispatch(ev('confirm'));
    pumpAll(other.session);
    expect(session.dispatch(ev('confirm')).phase).toBe('ready');
    expect(world.opens('tab-a')).toEqual([]);
  });
});

describe('two tabs', () => {
  it('a racing tab does not consent for another: B still asks while A downloads, and fetches nothing itself', () => {
    const fx = fixture([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    const world = new FakeWorld(fx.byUrl);
    const consent = memoryConsentStorage();
    const a = tabOn(world, fx.set, 'tab-a', consent);
    const b = tabOn(world, fx.set, 'tab-b', consent);
    a.session.dispatch(ev('request'));
    a.session.dispatch(ev('confirm'));
    a.session.pump(3);
    expect(b.session.dispatch(ev('request')).phase).toBe('prompting');
    expect(b.ledger.covers(a.session.view().plan!.consentKey!)).toBe(false);
    pumpAll(a.session);
    pumpAll(b.session);
    expect(b.session.view().phase).toBe('prompting');
    expect(world.opens('tab-b')).toEqual([]);
    expect(b.session.dispatch(ev('confirm')).phase).toBe('ready');
    expect(world.opens('tab-b')).toEqual([]);
  });

  const races: [string, number, boolean][] = [
    ['A asks first, even chunks', 120_000, false],
    ['B asks first, uneven chunks', 70_001, true],
  ];
  for (const [label, chunkBytes, reversed] of races) {
    it(`two tabs that both said Download fetch each file once between them (${label}, 200 random schedules)`, () => {
      const fx = fixture([
        { id: 'w', bytes: 300_000 },
        { id: 'r', bytes: 250_000 },
      ]);
      let overlapping = 0;
      for (let seed = 1; seed <= 200; seed++) {
        let overlapped = false;
        const world = new FakeWorld(fx.byUrl);
        world.chunkBytes = chunkBytes;
        const consent = memoryConsentStorage();
        const tabs = [tabOn(world, fx.set, 'tab-a', consent), tabOn(world, fx.set, 'tab-b', consent)];
        if (reversed) tabs.reverse();
        const random = mulberry32(seed * 7 + (reversed ? 1 : 0));
        const pending = tabs.map(() => ['request', 'confirm'] as SessionEvent['type'][]);
        // The first tab always asks first.
        tabs[0]!.session.dispatch(ev(pending[0]!.shift()!));
        for (let i = 0; i < 3000; i++) {
          const t = Math.floor(random() * 2);
          const tab = tabs[t]!;
          const next = pending[t]!;
          if (next.length > 0 && random() < 0.3) tab.session.dispatch(ev(next.shift()!));
          else tab.session.pump(1);
          if (tabs.every((x) => x.session.view().phase === 'downloading')) overlapped = true;
          if (tabs.every((x, k) => pending[k]!.length === 0 && x.session.view().phase === 'ready')) break;
        }
        tabs.forEach((tab, k) => pending[k]!.forEach((e) => tab.session.dispatch(ev(e))));
        for (let i = 0; i < 100; i++) tabs.forEach((tab) => tab.session.pump(1));
        for (const tab of tabs) expect(tab.session.view().phase, `seed ${seed}`).toBe('ready');
        expect(
          world
            .opens()
            .map((r) => r.url)
            .sort(),
          `seed ${seed}`
        ).toEqual(fx.set.assets.map((x) => x.url).sort());
        expect(world.heldLocks()).toEqual([]);
        if (overlapped) overlapping++;
      }
      // The property is only interesting if the tabs really raced.
      expect(overlapping).toBeGreaterThan(100);
      // Each schedule downloads and verifies about 550 kB with the pure-JS SHA-256 (about 12 ms a file on a laptop), 200
      // schedules per test. The hosted unit shard runs this file under v8 coverage on a shared runner and took 31 to 36 s
      // against the 30 s default (runs 50197879448 and 50205905444), so the test gets room instead of fewer schedules.
    }, 120_000);
  }

  it('uses the vault’s own lock names, one per asset', () => {
    const { session, world, set } = setup([{ id: 'w', bytes: 600_000 }]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    session.pump(3);
    expect(world.heldLocks()).toEqual([downloadLockName(fileOf(set, 'w'))]);
    expect(world.heldLocks()[0]).toBe(`model-download:synthetic/v1.w`);
  });
});

describe('bundled files', () => {
  it('are never fetched or counted', () => {
    const fx = fixture([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    const world = new FakeWorld(fx.byUrl);
    const tab = tabOn(world, fx.set, 'tab-a', memoryConsentStorage(), new Set(['r']));
    const view = tab.session.dispatch(ev('request'));
    expect(view.phase).toBe('downloading');
    expect(view.plan?.totalMissingBytes).toBe(300_000);
    pumpAll(tab.session);
    expect(world.opens().map((r) => r.url.split('/').pop())).toEqual(['w.bin']);
  });
});

describe('review fixes', () => {
  it('Cancel after part of a consent-sized set was stored, then request: the remainder still asks', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    let guard = 0;
    while (world.stored(fileOf(set, 'r')).manifest === null && guard++ < 1000) session.pump(1);
    session.dispatch(ev('cancel'));
    pumpAll(session);
    expect(session.view().phase).toBe('cancelled');
    expect(world.stored(fileOf(set, 'r')).manifest).not.toBe(null);
    session.dispatch(ev('dismiss'));
    const before = world.net.length;
    const view = session.dispatch(ev('request'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.totalMissingBytes).toBe(300_000);
    pumpAll(session);
    expect(world.net.length).toBe(before);
  });

  it('a failure then a plain request (not Retry) asks again for the remainder', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    world.faults.set(set.assets.find((a) => a.id === 'w')!.url, { failAfterChunks: 1 });
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('failed');
    world.faults.clear();
    const before = world.net.length;
    const view = session.dispatch(ev('request'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.totalMissingBytes).toBe(300_000);
    pumpAll(session);
    expect(world.net.length).toBe(before);
  });

  it('dismissing a failure forgets the consent kept for Retry', () => {
    const { session, world, set, ledger } = setup([{ id: 'w', bytes: 600_000 }]);
    world.faults.set(set.assets[0]!.url, { failAfterChunks: 1 });
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    const key = session.view().plan!.consentKey!;
    expect(ledger.covers(key)).toBe(true);
    session.dispatch(ev('dismiss'));
    expect(ledger.covers(key)).toBe(false);
  });

  it('a silent start forgets an older consent, so a later Retry cannot replay it', () => {
    const { session, set, ledger } = setup([{ id: 'w', bytes: 400_000 }]);
    const stale = { setId: set.setId!, digests: [set.assets[0]!.sha256!], totalBytes: 400_000 };
    ledger.grant(stale);
    session.dispatch(ev('request'));
    expect(session.view().silent).toBe(true);
    expect(ledger.covers(stale)).toBe(false);
  });

  it('a file evicted during the download of the others is caught before ready, and the consent is kept', () => {
    const { session, world, set, ledger } = setup([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    const key = session.view().plan!.consentKey!;
    let guard = 0;
    while (world.stored(fileOf(set, 'r')).manifest === null && guard++ < 1000) session.pump(1);
    world.evict(fileOf(set, 'r'));
    pumpAll(session);
    expect(session.view()).toMatchObject({ phase: 'failed', failure: 'evicted' });
    expect(ledger.covers(key)).toBe(true);
    // The evicted file was part of the consent: an explicit Retry fetches it without asking.
    expect(session.dispatch(ev('retry')).phase).toBe('downloading');
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
    expect(ledger.covers(key)).toBe(false);
  });

  it('a network port that throws on open is a network failure, not an exception out of pump', () => {
    const fx = fixture([{ id: 'w', bytes: 600_000 }]);
    const world = new FakeWorld(fx.byUrl);
    const session = new ModelConsentSession(fx.set, {
      storage: world.storage('tab-a'),
      network: {
        open: () => {
          throw new TypeError('Failed to fetch');
        },
      },
      ledger: new ConsentLedger('tab-a'),
    });
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    expect(() => pumpAll(session)).not.toThrow();
    expect(session.view()).toMatchObject({ phase: 'failed', failure: 'network' });
    expect(world.heldLocks()).toEqual([]);
  });

  it('a storage port that throws at the last write fails as storage, with the lock released', () => {
    const fx = fixture([{ id: 'w', bytes: 600_000 }]);
    const world = new FakeWorld(fx.byUrl);
    const storage = world.storage('tab-a');
    let failWrites = false;
    const session = new ModelConsentSession(fx.set, {
      storage: {
        ...storage,
        writeManifest: (file, text) => {
          if (failWrites) throw new Error('disk gone');
          storage.writeManifest(file, text);
        },
      },
      network: world.network('tab-a'),
      ledger: new ConsentLedger('tab-a'),
    });
    failWrites = true;
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    expect(() => pumpAll(session)).not.toThrow();
    expect(session.view()).toMatchObject({ phase: 'failed', failure: 'storage' });
    expect(world.heldLocks()).toEqual([]);
  });

  it('storage reads that throw on request leave a failure, not an exception', () => {
    const fx = fixture([{ id: 'w', bytes: 600_000 }]);
    const world = new FakeWorld(fx.byUrl);
    const session = new ModelConsentSession(fx.set, {
      storage: {
        ...world.storage('tab-a'),
        readDisk: () => {
          throw new Error('SecurityError');
        },
      },
      network: world.network('tab-a'),
      ledger: new ConsentLedger('tab-a'),
    });
    expect(session.dispatch(ev('request'))).toMatchObject({ phase: 'failed', failure: 'storage' });
    expect(world.net).toEqual([]);
  });

  it('a ledger that cannot record keeps the dialog up with a failure and fetches nothing', () => {
    const fx = fixture([{ id: 'w', bytes: 600_000 }]);
    const world = new FakeWorld(fx.byUrl);
    const throwing: ConsentStorage = {
      read: () => null,
      write: () => {
        throw new Error('QuotaExceededError');
      },
      remove: () => {},
    };
    const { session } = tabOn(world, fx.set, 'tab-a', throwing);
    session.dispatch(ev('request'));
    expect(session.dispatch(ev('confirm'))).toMatchObject({ phase: 'prompting', failure: 'storage' });
    pumpAll(session);
    expect(world.net).toEqual([]);
  });

  it('a stream chunk larger than 1 MiB is re-cut before it reaches storage', () => {
    const { session, world } = setup([{ id: 'w', bytes: 2_500_000 }]);
    world.chunkBytes = 3 * 1024 * 1024;
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
    expect(world.maxAppend).toBe(1024 * 1024);
  });
});
