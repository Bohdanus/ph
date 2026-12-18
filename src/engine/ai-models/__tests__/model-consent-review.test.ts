import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConsentLedger, memoryConsentStorage } from '../ledger.ts';
import { consentCovers, consentKeyText, planFirstUse, sameConsentKey } from '../plan.ts';
import { ModelConsentSession, type SessionEvent } from '../session.ts';
import type { AssetCacheState, ConsentKey, ModelSet } from '../types.ts';
import { assetManifest, hasKnownSize } from '../validate.ts';
import { FakeWorld } from './fake-world.ts';
import { fixture, type FixtureAssetSpec } from './fixtures.ts';

/**
 * PEWORK-1025 independent review: gaps the first slice's tests leave open, found by mutation testing.
 * Each block names the mutant it was written to kill (ids from the review report).
 */

const ev = (type: SessionEvent['type']): SessionEvent => ({ type });

const states = (entries: Record<string, AssetCacheState>): ReadonlyMap<string, AssetCacheState> =>
  new Map(Object.entries(entries));

const fileOf = (set: ModelSet, id: string) => {
  const asset = set.assets.find((a) => a.id === id)!;
  if (!hasKnownSize(asset)) throw new Error('unknown size');
  return assetManifest(set, asset);
};

const urlOf = (set: ModelSet, id: string): string => set.assets.find((a) => a.id === id)!.url;

const setup = (specs: readonly FixtureAssetSpec[]) => {
  const fx = fixture(specs);
  const world = new FakeWorld(fx.byUrl);
  const ledger = new ConsentLedger('tab-a', memoryConsentStorage());
  const session = new ModelConsentSession(fx.set, {
    storage: world.storage('tab-a'),
    network: world.network('tab-a'),
    ledger,
  });
  return { ...fx, world, ledger, session };
};

const pumpAll = (session: ModelConsentSession): void => {
  for (let i = 0; i < 10_000; i++) {
    if (session.pump() !== 'running') return;
  }
  throw new Error('pump did not settle');
};

// ---------------------------------------------------------------------------------------------------------------------
// A29: consent never covers a file the user was not told about.

describe('a consent covers only files that were disclosed (A29)', () => {
  const key = (digests: string[], totalBytes: number): ConsentKey => ({
    setId: 'a'.repeat(64),
    digests: digests.map((d) => d.repeat(64)),
    totalBytes,
  });

  it('a question with one disclosed file and one undisclosed file is not covered, however few bytes it adds up to', () => {
    const granted = key(['1', '2'], 600_000);
    expect(consentCovers(granted, key(['2'], 300_000))).toBe(true);
    expect(consentCovers(granted, key(['2', '3'], 100_000))).toBe(false);
    expect(consentCovers(granted, key(['3', '2'], 100_000))).toBe(false);
    expect(consentCovers(granted, key(['3'], 100_000))).toBe(false);
  });

  it('Retry after a failure does not fetch a file that was stored when the user said Download and was evicted since', () => {
    // a, b are missing and c is stored when the user answers Download for 600,000 bytes. a is fetched, b fails; the
    // browser then evicts c. The Retry question is b + c = 400,000 bytes (fewer than disclosed) but c was never part
    // of what the user agreed to: it must be asked again and nothing may reach the network.
    const { session, world, set, ledger } = setup([
      { id: 'a', bytes: 300_000 },
      { id: 'b', bytes: 300_000 },
      { id: 'c', bytes: 100_000 },
    ]);
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
    world.evict(fileOf(set, 'a'));
    world.evict(fileOf(set, 'b'));
    world.faults.set(urlOf(set, 'b'), { failAfterChunks: 1 });
    const asked = session.dispatch(ev('request'));
    expect(asked.phase).toBe('prompting');
    expect(asked.plan?.totalMissingBytes).toBe(600_000);
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view()).toMatchObject({ phase: 'failed', failure: 'network' });
    expect(world.stored(fileOf(set, 'a')).manifest).not.toBe(null);
    expect(ledger.covers(asked.plan!.consentKey!)).toBe(true);

    world.faults.clear();
    world.evict(fileOf(set, 'c'));
    const before = world.net.length;
    const view = session.dispatch(ev('retry'));
    expect(view.phase).toBe('prompting');
    expect(view.plan?.missing.map((m) => m.id)).toEqual(['b', 'c']);
    expect(view.plan?.totalMissingBytes).toBe(400_000);
    expect(ledger.covers(view.plan!.consentKey!)).toBe(false);
    pumpAll(session);
    expect(world.net.length).toBe(before);
    expect(world.heldLocks()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A48, A49, A64, A65: one click is one download; nothing re-enters a running one.

describe('a running download is not restarted by any event (A48, A49, A64, A65)', () => {
  const sets: [string, FixtureAssetSpec[], boolean][] = [
    ['a consent-sized set after Download', [{ id: 'w', bytes: 600_000 }], false],
    [
      'two files after Download',
      [
        { id: 'w', bytes: 300_000 },
        { id: 'r', bytes: 300_000 },
      ],
      false,
    ],
    ['a silent set', [{ id: 'w', bytes: 499_999 }], true],
  ];
  for (const [name, specs, silent] of sets) {
    it(`${name}: request, confirm (double click), retry, hover, idle and dismiss while the stream is open start nothing`, () => {
      const { session, world, set } = setup(specs);
      session.dispatch(ev('request'));
      if (!silent) session.dispatch(ev('confirm'));
      expect(session.view().phase).toBe('downloading');
      for (let i = 0; i < 50 && world.opens().length === 0; i++) session.pump(1);
      expect(world.opens().length).toBeGreaterThan(0);
      const opened = world.opens().length;
      const lock = world.heldLocks();
      expect(lock).toHaveLength(1);

      for (const type of ['confirm', 'confirm', 'request', 'retry', 'hover', 'idle', 'dismiss'] as const) {
        const view = session.dispatch(ev(type));
        expect(view.phase, type).toBe('downloading');
        expect(view.silent, type).toBe(silent);
        expect(world.opens().length, type).toBe(opened);
        expect(world.heldLocks(), type).toEqual(lock);
        session.pump(1);
      }
      pumpAll(session);
      expect(session.view().phase).toBe('ready');
      expect(
        world
          .opens()
          .map((r) => r.url)
          .sort()
      ).toEqual(set.assets.map((a) => a.url).sort());
      expect(world.net.filter((c) => c.kind === 'abort')).toEqual([]);
      expect(world.heldLocks()).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// A34, A34c, A34d: the ledger is memory-only.

describe('the consent ledger keeps nothing outside memory (A34, A34c, A34d)', () => {
  const cookieWrites: string[] = [];
  const indexedDb = { open: vi.fn(), deleteDatabase: vi.fn(), databases: vi.fn() };

  const expectNothingPersisted = (at: string): void => {
    expect(localStorage.length, `localStorage ${at}`).toBe(0);
    expect(sessionStorage.length, `sessionStorage ${at}`).toBe(0);
    expect(cookieWrites, `cookie ${at}`).toEqual([]);
    expect(indexedDb.open, `indexedDB ${at}`).not.toHaveBeenCalled();
    expect(indexedDb.deleteDatabase, `indexedDB ${at}`).not.toHaveBeenCalled();
    expect(indexedDb.databases, `indexedDB ${at}`).not.toHaveBeenCalled();
    expect(Storage.prototype.setItem, `setItem ${at}`).not.toHaveBeenCalled();
    expect(Storage.prototype.getItem, `getItem ${at}`).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    cookieWrites.length = 0;
    vi.stubGlobal('indexedDB', indexedDb);
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: (value: string) => void cookieWrites.push(value),
    });
    vi.spyOn(Storage.prototype, 'setItem');
    vi.spyOn(Storage.prototype, 'getItem');
  });

  afterEach(() => {
    Reflect.deleteProperty(document, 'cookie');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
  });

  it('a full request, Download, Cancel, request, Download, failure, Retry cycle writes to no web storage', () => {
    const { session, world, set } = setup([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    session.dispatch(ev('request'));
    expectNothingPersisted('after the dialog opened');
    session.dispatch(ev('confirm'));
    expect(session.view().phase).toBe('downloading');
    expectNothingPersisted('after Download (consent granted)');
    session.pump(3);
    session.dispatch(ev('cancel'));
    pumpAll(session);
    expect(session.view().phase).toBe('cancelled');
    expectNothingPersisted('after Cancel');

    world.faults.set(urlOf(set, 'w'), { failAfterChunks: 1 });
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    pumpAll(session);
    expect(session.view().phase).toBe('failed');
    expectNothingPersisted('after a failure (consent retained for Retry)');
    world.faults.clear();
    session.dispatch(ev('retry'));
    pumpAll(session);
    expect(session.view().phase).toBe('ready');
    expectNothingPersisted('after ready');
  });

  it('two ledgers with the same session id and the default storage do not share a grant', () => {
    const { set } = fixture([{ id: 'w', bytes: 600_000 }]);
    const key = planFirstUse(set, new Map()).consentKey!;
    const first = new ConsentLedger('same-session');
    const second = new ConsentLedger('same-session');
    first.grant(key);
    expect(first.covers(key)).toBe(true);
    expect(second.covers(key)).toBe(false);
    expectNothingPersisted('after grants');
  });

  it('plan, ledger and session do not even mention a persistent store', () => {
    const strip = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    for (const file of ['plan.ts', 'ledger.ts', 'session.ts', 'types.ts']) {
      // A variable, not a literal: Vite rewrites `new URL('literal', import.meta.url)` to a dev server URL.
      const path = `../${file}`;
      const source = strip(readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'));
      expect(source, file).not.toMatch(
        /localStorage|sessionStorage|indexedDB|document\s*\.\s*cookie|navigator\s*\.\s*storage|\bcaches\b|BroadcastChannel/
      );
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A50: Cancel on the dialog forgets a consent kept for Retry.

describe('Cancel in the dialog forgets the consent a failure kept (A50)', () => {
  it('failed (consent kept) -> request -> dialog -> Cancel leaves no consent behind', () => {
    const { session, world, set, ledger } = setup([{ id: 'w', bytes: 600_000 }]);
    world.faults.set(urlOf(set, 'w'), { failAfterChunks: 1 });
    session.dispatch(ev('request'));
    session.dispatch(ev('confirm'));
    const key = session.view().plan!.consentKey!;
    pumpAll(session);
    expect(session.view().phase).toBe('failed');
    expect(ledger.covers(key)).toBe(true);
    expect(session.dispatch(ev('request')).phase).toBe('prompting');
    expect(session.dispatch(ev('cancel')).phase).toBe('cancelled');
    expect(ledger.covers(key)).toBe(false);
    expect(ledger.recordFor(set.setId!)).toBe(null);
    expect(session.dispatch(ev('retry')).phase).toBe('cancelled');
    expect(world.opens()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A22, A24, A30, A38: small pure checks.

describe('plan and ledger details (A22, A24, A30, A38)', () => {
  it('a file with an unknown digest is never planned, even when it ships with the app (A22)', () => {
    const { set } = fixture([
      { id: 'w', bytes: 10 },
      { id: 'r', bytes: 10, unknownDigest: true },
    ]);
    expect(set.setId).toBe(null);
    const plan = planFirstUse(set, states({ r: 'bundled' }));
    expect(plan.kind).toBe('blocked');
    expect(plan.consentKey).toBe(null);
    expect(planFirstUse(set, new Map()).kind).toBe('blocked');
  });

  it('a consent key lists its digests sorted, whatever order the files come in (A24)', () => {
    const { set } = fixture(
      ['a', 'b', 'c', 'd', 'e', 'f'].map((id, i) => ({ id, bytes: 100_000, seed: 31 * (i + 1) }))
    );
    const inSetOrder = set.assets.map((a) => a.sha256 as string);
    // The oracle only has teeth when the set order is not already the sorted order.
    expect(inSetOrder).not.toEqual([...inSetOrder].sort());
    const key = planFirstUse(set, new Map()).consentKey!;
    expect(key.digests).toEqual([...inSetOrder].sort());
  });

  it('the text of a consent key tells keys of different sizes apart (A30)', () => {
    const key: ConsentKey = { setId: 'a'.repeat(64), digests: ['b'.repeat(64)], totalBytes: 600_000 };
    expect(sameConsentKey(key, { ...key })).toBe(true);
    expect(consentKeyText(key)).not.toBe(consentKeyText({ ...key, totalBytes: 600_001 }));
    expect(sameConsentKey(key, { ...key, totalBytes: 600_001 })).toBe(false);
  });

  it('a record longer than the bound is no consent even when it is valid JSON of the right shape (A38)', () => {
    const { set } = fixture([{ id: 'w', bytes: 600_000 }]);
    const key = planFirstUse(set, new Map()).consentKey!;
    const storage = memoryConsentStorage();
    const ledger = new ConsentLedger('tab', storage);
    ledger.grant(key);
    const slot = [...storage.entries().keys()][0]!;
    const good = JSON.parse(storage.read(slot)!) as Record<string, unknown>;
    storage.write(slot, JSON.stringify({ ...good, padding: 'x'.repeat(9000) }));
    expect(ledger.covers(key)).toBe(false);
    storage.write(slot, JSON.stringify({ ...good, padding: 'x'.repeat(100) }));
    expect(ledger.covers(key)).toBe(true);
  });
});
