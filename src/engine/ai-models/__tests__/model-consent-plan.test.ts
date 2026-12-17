import { describe, expect, it } from 'vitest';
import { ConsentLedger, CONSENT_STORAGE_PREFIX, memoryConsentStorage } from '../ledger.ts';
import { consentCovers, consentKeyText, needsConsentFor, planFirstUse } from '../plan.ts';
import { CONSENT_THRESHOLD_BYTES, type AssetCacheState, type ConsentKey } from '../types.ts';
import { fixture } from './fixtures.ts';

const states = (entries: Record<string, AssetCacheState>): ReadonlyMap<string, AssetCacheState> =>
  new Map(Object.entries(entries));

describe('the owner small-download rule (17 Dec 2026), hand-written cases', () => {
  // Expected kinds written from the rule text, not from the code: strictly below 500,000 is silent.
  const cases: [string, number[], 'silent-download' | 'needs-consent', number][] = [
    ['499,999 bytes: no modal', [499_999], 'silent-download', 499_999],
    ['500,000 bytes: consent', [500_000], 'needs-consent', 500_000],
    ['500,001 bytes: consent', [500_001], 'needs-consent', 500_001],
    ['two 300,000 files: ONE consent for 600,000', [300_000, 300_000], 'needs-consent', 600_000],
    ['250,000 + 249,999: no modal', [250_000, 249_999], 'silent-download', 499_999],
    ['250,000 + 250,000: consent', [250_000, 250_000], 'needs-consent', 500_000],
    ['a tiny file: no modal', [1], 'silent-download', 1],
  ];
  for (const [name, sizes, kind, total] of cases) {
    it(name, () => {
      const { set } = fixture(sizes.map((bytes, i) => ({ id: `a${i}`, bytes })));
      const plan = planFirstUse(set, new Map());
      expect(plan.kind).toBe(kind);
      expect(plan.totalMissingBytes).toBe(total);
      expect(plan.missing.map((m) => m.id)).toEqual(sizes.map((_, i) => `a${i}`));
      expect(plan.consentKey?.totalBytes).toBe(total);
    });
  }

  it('the threshold constant is the owner figure and the comparison is strict', () => {
    expect(CONSENT_THRESHOLD_BYTES).toBe(500_000);
    expect([0, 499_999, 500_000, 500_001, null].map(needsConsentFor)).toEqual([false, false, true, true, true]);
  });

  it('a stored file shrinks the disclosed figure but never makes a consent-sized set silent', () => {
    const { set } = fixture([
      { id: 'w', bytes: 300_000 },
      { id: 'r', bytes: 300_000 },
    ]);
    // After a Cancel, a failure or an eviction of part of the set: still a dialog, for the 300,000 left.
    const remainder = planFirstUse(set, states({ w: 'ready' }));
    expect(remainder.kind).toBe('needs-consent');
    expect(remainder.totalMissingBytes).toBe(300_000);
    expect(remainder.consentKey?.totalBytes).toBe(300_000);
    // A file shipped with the app (or a shared runtime another set installed) is not part of this install.
    const shipped = planFirstUse(set, states({ r: 'bundled' }));
    expect(shipped.kind).toBe('silent-download');
    expect(shipped.totalMissingBytes).toBe(300_000);
    // A small set stays silent for its remainder.
    const small = fixture([
      { id: 'w', bytes: 250_000 },
      { id: 'r', bytes: 249_999 },
    ]).set;
    expect(planFirstUse(small, states({ w: 'ready' })).kind).toBe('silent-download');
    const exact = fixture([
      { id: 'w', bytes: 250_000 },
      { id: 'r', bytes: 250_000 },
    ]).set;
    expect(planFirstUse(exact, states({ w: 'ready' })).kind).toBe('needs-consent');
    for (const s of ['partial', 'corrupt', 'evicted', 'absent'] as const) {
      const plan = planFirstUse(set, states({ w: s }));
      expect(plan.kind).toBe('needs-consent');
      expect(plan.totalMissingBytes).toBe(600_000);
    }
    const ready = planFirstUse(set, states({ w: 'ready', r: 'bundled' }));
    expect(ready).toEqual({ kind: 'ready', missing: [], totalMissingBytes: 0, reasons: [], consentKey: null });
  });

  it('unknown size is never silent: a tiny file of unknown size is blocked, with the reason', () => {
    const { set } = fixture([
      { id: 'w', bytes: 10 },
      { id: 'r', bytes: 10, unknownSize: true },
    ]);
    const plan = planFirstUse(set, new Map());
    expect(plan.kind).toBe('blocked');
    expect(plan.totalMissingBytes).toBe(null);
    expect(plan.consentKey).toBe(null);
    expect(plan.reasons.map((r) => r.code)).toEqual(['unknown-size']);
    // Once only the known file is missing (the other one is shipped), it is a normal plan.
    expect(planFirstUse(set, states({ r: 'bundled' })).kind).toBe('silent-download');
  });

  it('a reason on a file that is already cached does not block', () => {
    const { set } = fixture([
      { id: 'w', bytes: 10 },
      { id: 'r', bytes: 10, fetchable: false },
    ]);
    expect(planFirstUse(set, new Map()).kind).toBe('blocked');
    expect(planFirstUse(set, states({ r: 'ready' })).kind).toBe('silent-download');
  });

  it('unknown sizes on bundled files do not matter; on stored ones the install is consent-sized', () => {
    const { set } = fixture([
      { id: 'w', bytes: 10 },
      { id: 'r', bytes: 10, unknownSize: true },
    ]);
    expect(planFirstUse(set, states({ r: 'bundled' })).kind).toBe('silent-download');
    // A stored file of unknown size cannot exist through this module (it is never downloadable), but if a caller
    // says so, the unknown install total is treated as needing consent, never as silent.
    expect(planFirstUse(set, states({ r: 'ready' })).kind).toBe('needs-consent');
  });

  it('a set-level block stands even when everything is cached', () => {
    const { set } = fixture([{ id: 'w', bytes: 10 }], { validate: { allowedHosts: ['models.example.test'] } });
    const plan = planFirstUse(set, states({ w: 'ready' }));
    expect(plan.kind).toBe('blocked');
    expect(plan.reasons.map((r) => r.code)).toEqual(['test-fixture-outside-tests']);
  });

  it('returns frozen plans', () => {
    const { set } = fixture([{ id: 'w', bytes: 600_000 }]);
    const plan = planFirstUse(set, new Map());
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.missing)).toBe(true);
    expect(Object.isFrozen(plan.consentKey)).toBe(true);
  });
});

describe('consent keys', () => {
  const { set } = fixture([
    { id: 'w', bytes: 300_000 },
    { id: 'r', bytes: 300_000 },
  ]);
  const both = planFirstUse(set, new Map()).consentKey!;
  const onlyW = planFirstUse(set, states({ r: 'ready' })).consentKey!;

  it('carry the set id, the sorted missing digests and the total', () => {
    expect(both.setId).toBe(set.setId);
    expect(both.digests).toEqual(set.assets.map((a) => a.sha256).sort());
    expect(both.totalBytes).toBe(600_000);
    expect(onlyW.digests).toEqual([set.assets.find((a) => a.id === 'w')!.sha256]);
  });

  it('cover a smaller question of the same set, never a larger or another one', () => {
    expect(consentCovers(both, both)).toBe(true);
    expect(consentCovers(both, onlyW)).toBe(true);
    expect(consentCovers(onlyW, both)).toBe(false);
    const otherSet: ConsentKey = { ...both, setId: 'f'.repeat(64) };
    expect(consentCovers(both, otherSet)).toBe(false);
    const otherDigest: ConsentKey = { ...onlyW, digests: ['e'.repeat(64)] };
    expect(consentCovers(both, otherDigest)).toBe(false);
    const moreBytes: ConsentKey = { ...both, totalBytes: both.totalBytes + 1 };
    expect(consentCovers(both, moreBytes)).toBe(false);
  });

  it('a new version of the model is a new set id', () => {
    const v2 = fixture(
      [
        { id: 'w', bytes: 300_000, seed: 5 },
        { id: 'r', bytes: 300_000 },
      ],
      { version: 'v2' }
    ).set;
    const key = planFirstUse(v2, new Map()).consentKey!;
    expect(key.setId).not.toBe(both.setId);
    expect(consentCovers(both, key)).toBe(false);
    expect(consentKeyText(key)).not.toBe(consentKeyText(both));
  });
});

describe('the consent ledger', () => {
  const { set } = fixture([{ id: 'w', bytes: 600_000 }]);
  const key = planFirstUse(set, new Map()).consentKey!;

  it('grants for the session that answered, and only that session, over shared storage', () => {
    const shared = memoryConsentStorage();
    const tabA = new ConsentLedger('tab-a', shared, () => 42);
    const tabB = new ConsentLedger('tab-b', shared);
    expect(tabA.covers(key)).toBe(false);
    tabA.grant(key);
    expect(tabA.covers(key)).toBe(true);
    expect(tabB.covers(key)).toBe(false);
    expect(tabA.recordFor(set.setId!)?.grantedAt).toBe(42);
    tabB.grant(key);
    tabB.consume(set.setId!);
    // B consuming its own record leaves A's alone.
    expect(tabA.covers(key)).toBe(true);
    expect(tabB.covers(key)).toBe(false);
  });

  it('ignores a record of another session even if it sits in this session’s slot', () => {
    const storage = memoryConsentStorage();
    const ledger = new ConsentLedger('tab-a', storage);
    ledger.grant(key);
    const slot = [...storage.entries().keys()][0]!;
    const record = JSON.parse(storage.read(slot)!) as Record<string, unknown>;
    storage.write(slot, JSON.stringify({ ...record, sessionId: 'tab-b' }));
    expect(ledger.covers(key)).toBe(false);
  });

  it('consume and revoke forget the consent', () => {
    const ledger = new ConsentLedger('tab');
    ledger.grant(key);
    ledger.consume(set.setId!);
    expect(ledger.covers(key)).toBe(false);
    ledger.grant(key);
    ledger.revoke(set.setId!);
    expect(ledger.covers(key)).toBe(false);
  });

  it('treats a storage that throws as no consent', () => {
    const ledger = new ConsentLedger('tab', {
      read: () => {
        throw new Error('SecurityError');
      },
      write: () => {},
      remove: () => {},
    });
    expect(ledger.covers(key)).toBe(false);
    expect(ledger.recordFor(set.setId!)).toBe(null);
  });

  it('treats any stored text it cannot trust as no consent', () => {
    const storage = memoryConsentStorage();
    const ledger = new ConsentLedger('tab', storage);
    ledger.grant(key);
    const slot = [...storage.entries().keys()][0]!;
    expect(slot.startsWith(CONSENT_STORAGE_PREFIX)).toBe(true);
    const good = JSON.parse(storage.read(slot)!) as Record<string, unknown>;
    const bad: unknown[] = [
      'not json',
      'null',
      '[]',
      JSON.stringify({ ...good, v: 2 }),
      JSON.stringify({ ...good, sessionId: '' }),
      JSON.stringify({ ...good, grantedAt: 'now' }),
      JSON.stringify({ ...good, key: { ...key, setId: 'x' } }),
      JSON.stringify({ ...good, key: { ...key, totalBytes: -1 } }),
      JSON.stringify({ ...good, key: { ...key, digests: [] } }),
      JSON.stringify({ ...good, key: { ...key, digests: ['nope'] } }),
      JSON.stringify({ ...good, key: { ...key, digests: [...key.digests, 'A'.repeat(64)] } }),
      JSON.stringify({ ...good, key: { ...key, digests: key.digests[0] } }),
      JSON.stringify({ ...good, key: { ...key, digests: [123] } }),
      JSON.stringify({ ...good, key: null }),
      JSON.stringify({ ...good, key: { ...key, setId: 'a'.repeat(64) } }),
      'x'.repeat(9000),
    ];
    for (const text of bad) {
      storage.write(slot, text as string);
      expect(ledger.covers(key)).toBe(false);
    }
    storage.write(slot, JSON.stringify(good));
    expect(ledger.covers(key)).toBe(true);
  });
});
