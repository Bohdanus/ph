import { describe, expect, it } from 'vitest';
import { sha256, toHex } from '../../../util/sha256.ts';
import { MAX_SET_ASSETS } from '../types.ts';
import { setDigest, validateModelSet } from '../validate.ts';
import { FIXTURE_HOST, TEST_OPTIONS, fixture, rawFixture } from './fixtures.ts';

type Raw = Record<string, unknown>;
const assetsOf = (raw: Raw): Raw[] => raw.assets as Raw[];

const codes = (value: unknown, options = TEST_OPTIONS): string[] => {
  const result = validateModelSet(value, options);
  return result.ok ? [] : result.refusals.map((r) => r.code);
};

const disabledCodes = (value: unknown, options = TEST_OPTIONS): string[] => {
  const result = validateModelSet(value, options);
  if (!result.ok) throw new Error(JSON.stringify(result.refusals));
  return result.set.disabled.map((r) => `${r.code}:${r.assetId ?? '-'}`);
};

const base = (): Raw =>
  rawFixture([
    { id: 'w', bytes: 3000 },
    { id: 'r', bytes: 2000 },
  ]).raw;

describe('validateModelSet: a valid set', () => {
  it('returns a frozen set with assets sorted by id, the set id, hosts and total', () => {
    const { raw, payloads } = rawFixture([
      { id: 'w', bytes: 3000 },
      { id: 'r', bytes: 2000 },
    ]);
    const result = validateModelSet(raw, TEST_OPTIONS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { set } = result;
    expect(set.assets.map((a) => a.id)).toEqual(['r', 'w']);
    expect(set.totalBytes).toBe(5000);
    expect(set.sourceHosts).toEqual([FIXTURE_HOST]);
    expect(set.disabled).toEqual([]);
    // Independent oracle: the digest of the two hex digests, sorted, joined by LF.
    const hexes = [toHex(sha256(payloads.get('w')!)), toHex(sha256(payloads.get('r')!))].sort();
    expect(set.setId).toBe(toHex(sha256(new TextEncoder().encode(`${hexes[0]}\n${hexes[1]}`))));
    expect(Object.isFrozen(set)).toBe(true);
    expect(Object.isFrozen(set.assets)).toBe(true);
    expect(Object.isFrozen(set.assets[0])).toBe(true);
    expect(Object.isFrozen(set.assets[0]!.license)).toBe(true);
  });

  it('gives the same set id whatever the asset order, and another id when any digest changes', () => {
    const a = fixture([
      { id: 'w', bytes: 3000 },
      { id: 'r', bytes: 2000 },
    ]).set;
    const swapped = base();
    swapped.assets = [...assetsOf(swapped)].reverse();
    const b = validateModelSet(swapped, TEST_OPTIONS);
    expect(b.ok && b.set.setId).toBe(a.setId);
    const changed = fixture([
      { id: 'w', bytes: 3000, seed: 99 },
      { id: 'r', bytes: 2000 },
    ]).set;
    expect(changed.setId).not.toBe(a.setId);
    expect(setDigest(['b'.repeat(64), 'a'.repeat(64)])).toBe(setDigest(['a'.repeat(64), 'b'.repeat(64)]));
  });
});

describe('validateModelSet: refusals, never throws', () => {
  it('refuses non-objects and odd prototypes as malformed', () => {
    for (const bad of [null, undefined, 1, 'x', [], new Map(), Object.create({ schema: 1 })]) {
      expect(codes(bad)).toEqual(['malformed']);
    }
  });

  it('refuses another schema and unknown top-level keys', () => {
    expect(codes({ ...base(), schema: 2 })).toEqual(['unsupported-schema']);
    expect(codes({ ...base(), extra: true })).toEqual(['unknown-key']);
  });

  it('refuses a getter without calling it, and reads each field once', () => {
    let calls = 0;
    const raw = base();
    Object.defineProperty(raw, 'purpose', {
      enumerable: true,
      get: () => {
        calls++;
        throw new Error('hostile');
      },
    });
    expect(codes(raw)).toEqual(['malformed']);
    expect(calls).toBe(0);

    const asset = base();
    const first = assetsOf(asset)[0]!;
    Object.defineProperty(first, 'bytes', { enumerable: true, get: () => ++calls });
    expect(codes(asset)).toEqual(['malformed']);
    expect(calls).toBe(0);
  });

  it('cannot be fooled by a value that changes between reads (snapshot)', () => {
    // A Proxy that answers differently on every read would otherwise pass a check and store another value.
    let reads = 0;
    const raw = base();
    const proxy = new Proxy(raw, {
      getOwnPropertyDescriptor(target, key) {
        reads++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    const result = validateModelSet(proxy, TEST_OPTIONS);
    expect(result.ok).toBe(true);
    expect(reads).toBe(Object.keys(raw).length);
  });

  it('refuses bad text: empty, untrimmed, multi-line purpose, controls, bidi overrides, too long', () => {
    for (const bad of ['', ' x', 'a\nb', 'a\u0007b', 'a‮b', 'x'.repeat(121), 5]) {
      expect(codes({ ...base(), purpose: bad })).toEqual(['bad-text']);
    }
    expect(codes({ ...base(), displayName: 'x'.repeat(81) })).toEqual(['bad-text']);
    expect(codes({ ...base(), backend: 'cuda' })).toEqual(['bad-text']);
    expect(codes({ ...base(), status: 'admitted-ish' })).toEqual(['bad-text']);
    expect(codes({ ...base(), family: '../x' })).toEqual(['bad-text']);
  });

  it('refuses an empty, holey or oversized asset list', () => {
    expect(codes({ ...base(), assets: [] })).toEqual(['malformed']);
    // eslint-disable-next-line no-sparse-arrays
    expect(codes({ ...base(), assets: [, assetsOf(base())[0]] })).toEqual(['malformed']);
    const many = Array.from({ length: MAX_SET_ASSETS + 1 }, () => assetsOf(base())[0]);
    expect(codes({ ...base(), assets: many })).toEqual(['too-many-assets']);
  });

  it('refuses bad asset fields with the asset named', () => {
    const variants: [string, unknown, string][] = [
      ['role', 'model', 'bad-asset'],
      ['file', 'a/b', 'bad-asset'],
      ['fetchable', 'yes', 'bad-asset'],
      ['bytes', 0, 'bad-asset'],
      ['bytes', 1.5, 'bad-asset'],
      ['bytes', '3000', 'bad-asset'],
      ['bytes', 2 ** 31, 'bad-asset'],
      ['sha256', 'ABC', 'bad-asset'],
      ['license', { spdx: 'x' }, 'bad-license'],
      ['license', { ...(assetsOf(base())[0]!.license as Raw), reviewedOn: '2026-02-30' }, 'bad-license'],
      ['license', { ...(assetsOf(base())[0]!.license as Raw), extra: 1 }, 'unknown-key'],
      ['extra', 1, 'unknown-key'],
    ];
    for (const [key, value, code] of variants) {
      const raw = base();
      assetsOf(raw)[0]![key] = value;
      const result = validateModelSet(raw, TEST_OPTIONS);
      expect(result.ok).toBe(false);
      // An unknown asset key is refused before the asset's id is read (the asset has not been read yet).
      const assetId = key === 'extra' ? null : 'w';
      if (!result.ok) expect(result.refusals.map((r) => [r.code, r.assetId])).toEqual([[code, assetId]]);
    }
  });

  it('refuses URLs that are not pinned https artifacts', () => {
    const at = (url: string): string[] => {
      const raw = base();
      assetsOf(raw)[0]!.url = url;
      return codes(raw);
    };
    expect(at(`http://${FIXTURE_HOST}/synthetic/v1/w.bin`)).toEqual(['bad-url']);
    expect(at(`https://user:pw@${FIXTURE_HOST}/synthetic/v1/w.bin`)).toEqual(['bad-url']);
    expect(at(`https://${FIXTURE_HOST}:8443/synthetic/v1/w.bin`)).toEqual(['bad-url']);
    expect(at(`https://${FIXTURE_HOST}/synthetic/v1/w.bin?token=1`)).toEqual(['bad-url']);
    expect(at(`https://${FIXTURE_HOST}/synthetic/v1/w.bin?`)).toEqual(['bad-url']);
    expect(at(`https://${FIXTURE_HOST}/synthetic/v1/w.bin#x`)).toEqual(['bad-url']);
    expect(at('not a url')).toEqual(['bad-url']);
    expect(at(`https://${FIXTURE_HOST}/synthetic/latest/v1/w.bin`)).toEqual(['mutable-url']);
    expect(at(`https://${FIXTURE_HOST}/resolve/MAIN/v1/w.bin`)).toEqual(['mutable-url']);
    expect(at(`https://${FIXTURE_HOST}/synthetic/v2/w.bin`)).toEqual(['mutable-url']);
    expect(at(`https://${FIXTURE_HOST}/synthetic/v1x/w.bin`)).toEqual(['mutable-url']);
  });

  it('refuses URLs that are not canonical or carry encoded, empty or dot segments', () => {
    const at = (url: string): string[] => {
      const raw = base();
      assetsOf(raw)[0]!.url = url;
      return codes(raw);
    };
    for (const url of [
      `https://${FIXTURE_HOST}/synthetic/v1/%6Catest/w.bin`,
      `https://${FIXTURE_HOST}/synthetic/v1/latest%2F/w.bin`,
      `https://${FIXTURE_HOST}/synthetic/v1/w%2Ebin`,
      `https://${FIXTURE_HOST}\\synthetic\\v1\\w.bin`,
      `https:${FIXTURE_HOST}/synthetic/v1/w.bin`,
      `https://${FIXTURE_HOST}:443/synthetic/v1/w.bin`,
      `https://${FIXTURE_HOST.toUpperCase()}/synthetic/v1/w.bin`,
      `https://${FIXTURE_HOST}/synthetic/./v1/w.bin`,
      `https://${FIXTURE_HOST}/x/../synthetic/v1/w.bin`,
      `https://${FIXTURE_HOST}/synthetic//v1/w.bin`,
      `https://${FIXTURE_HOST}/synthetic/v1/`,
      `https://${FIXTURE_HOST}/synthetic/v1/.w`,
    ]) {
      expect(at(url), url).toEqual(['bad-url']);
    }
    expect(at(`https://${FIXTURE_HOST}/synthetic/v1/w.bin`)).toEqual([]);
  });

  it('stays fast and bounded on objects with very many keys', () => {
    const huge: Raw = base();
    for (let i = 0; i < 100_000; i++) huge[`k${i}`] = i;
    const asset = base();
    const first = assetsOf(asset)[0]!;
    for (let i = 0; i < 100_000; i++) first[`k${'x'.repeat(100)}${i}`] = i;
    const started = performance.now();
    const top = validateModelSet(huge, TEST_OPTIONS);
    const inner = validateModelSet(asset, TEST_OPTIONS);
    expect(performance.now() - started).toBeLessThan(10_000);
    for (const result of [top, inner]) {
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.refusals.map((r) => r.code)).toEqual(['unknown-key']);
      expect(result.refusals[0]!.detail.length).toBeLessThan(400);
      expect(result.refusals[0]!.detail).toContain('more)');
    }
  });

  it('refuses duplicate ids and digests, and a set with no weights', () => {
    const raw = base();
    assetsOf(raw)[1]!.id = 'w';
    expect(codes(raw)).toEqual(['duplicate-asset']);
    const same = base();
    assetsOf(same)[1]!.sha256 = assetsOf(same)[0]!.sha256;
    expect(codes(same)).toEqual(['duplicate-asset']);
    const noWeights = base();
    assetsOf(noWeights)[0]!.role = 'runtime';
    expect(codes(noWeights)).toEqual(['no-weights']);
  });

  it('survives a fuzz of hostile shapes without throwing', () => {
    const values: unknown[] = [
      Symbol('x'),
      () => 1,
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error('x');
          },
        }
      ),
    ];
    for (let i = 0; i < 200; i++) {
      const raw = base();
      const keys = Object.keys(raw);
      const key = keys[i % keys.length]!;
      raw[key] = [null, 1, 'x', {}, [], [{}], -1, Number.NaN][i % 8];
      values.push(raw);
    }
    for (const value of values) {
      let threw = false;
      try {
        validateModelSet(value, TEST_OPTIONS);
      } catch {
        threw = true;
      }
      // A Proxy whose traps throw is the one thing we cannot read without risk; it must still not escape.
      expect(threw).toBe(false);
    }
  });
});

describe('validateModelSet: download-disabled reasons', () => {
  it('disables unknown size, unknown digest, not-fetchable and non-allowlisted hosts per asset', () => {
    const { raw } = rawFixture([
      { id: 'w', bytes: 3000, unknownSize: true },
      { id: 'r', bytes: 2000, unknownDigest: true },
      { id: 'x', bytes: 10, fetchable: false, host: 'cdn.elsewhere.test' },
    ]);
    expect(disabledCodes(raw)).toEqual([
      'unknown-digest:r',
      'unknown-size:w',
      'host-not-allowlisted:x',
      'not-fetchable:x',
    ]);
    const result = validateModelSet(raw, TEST_OPTIONS);
    expect(result.ok && result.set.setId).toBe(null);
    expect(result.ok && result.set.totalBytes).toBe(null);
  });

  it('disables unknown provenance', () => {
    const raw = base();
    assetsOf(raw)[0]!.license = { ...(assetsOf(raw)[0]!.license as Raw), weightsOrigin: '' };
    expect(disabledCodes(raw)).toEqual(['unknown-provenance:w']);
  });

  it('refuses to make test fixtures downloadable unless told it runs under test, and allowlists nothing by default', () => {
    expect(disabledCodes(base(), {})).toEqual([
      'test-fixture-outside-tests:-',
      'host-not-allowlisted:r',
      'host-not-allowlisted:w',
    ]);
  });

  it('checks admitted sets against the vault admission rule, asset by asset', () => {
    const raw = { ...base(), status: 'admitted' };
    expect(disabledCodes(raw)).toEqual([]);
    assetsOf(raw)[1]!.license = { ...(assetsOf(raw)[1]!.license as Raw), reviewedOn: '' };
    expect(disabledCodes(raw)).toEqual(['not-admitted:r']);
  });
});
