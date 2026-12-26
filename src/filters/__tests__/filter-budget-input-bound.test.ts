import { describe, expect, it } from 'vitest';
import { filterBudgetDigest, qualifyFilterBudgetProfile, readFilterStressReceipt } from '../filter-budget-profile';
import { FINGERPRINT, RECEIPT, profileFor } from './filter-budget-fixtures';

describe('bounded budget profile data', () => {
  it('refuses long keys rather than allocating their canonical JSON', () => {
    const diagnostic = { ['x'.repeat(513)]: 1 };
    expect(filterBudgetDigest(diagnostic)).toBeNull();
    expect(readFilterStressReceipt({ ...RECEIPT, diagnostics: diagnostic })).toMatch(/not plain data/);
  });

  it('does not silently omit non-JSON array properties from a reviewed digest', () => {
    const cases = [...RECEIPT.cases];
    Object.defineProperty(cases, 'unreviewed', { value: 'extra', enumerable: true });
    const receipt = { ...RECEIPT, cases };
    expect(filterBudgetDigest(receipt)).toBeNull();
    const profile = profileFor([RECEIPT]);
    expect(
      qualifyFilterBudgetProfile({
        profile,
        expectedDigest: filterBudgetDigest(profile),
        receipts: [receipt],
        observedFingerprint: FINGERPRINT,
      })
    ).toMatchObject({ ok: false, kind: 'invalid-input' });
  });

  it('refuses aggregate escaped JSON above the envelope before hashing', () => {
    // All individual strings, arrays, depth and node counts are within the old limits.
    const string = '\u0000'.repeat(512);
    const input = [Array(5500).fill(string)];
    expect(filterBudgetDigest(input)).toBeNull();
  });
});

describe('positive and negative metadata envelope boundaries', () => {
  it('preserves the reviewed ordinary JSON digest and accepts the exact key-length limit', () => {
    expect(filterBudgetDigest(RECEIPT)).toBe('sha256:9fcb81ec47d03c4d717d7339c8415e6178b0020bb1081ddf63de2fa7d64103d4');
    expect(filterBudgetDigest({ ['x'.repeat(512)]: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(filterBudgetDigest(Object.freeze([1, 'x']))).toBe(filterBudgetDigest([1, 'x']));
  });

  it.each([
    ['symbol', (a: unknown[]) => Object.defineProperty(a, Symbol('extra'), { value: 1 })],
    ['nonenumerable field', (a: unknown[]) => Object.defineProperty(a, 'hidden', { value: 1 })],
    [
      'extra field in place of a hole',
      (a: unknown[]) => {
        delete a[0];
        Object.defineProperty(a, 'extra', { value: 1 });
      },
    ],
    ['nonenumerable index', (a: unknown[]) => Object.defineProperty(a, '0', { enumerable: false })],
    ['subclass prototype', (a: unknown[]) => Object.setPrototypeOf(a, class extends Array {}.prototype)],
  ])('refuses array %s', (_name, mutate) => {
    const array = [1, 2];
    mutate(array);
    expect(filterBudgetDigest(array)).toBeNull();
  });

  it('refuses array accessor properties without invoking them', () => {
    let calls = 0;
    const getter = () => {
      calls += 1;
      return 42;
    };
    const extra = Object.defineProperty([1, 2], 'extra', { get: getter, enumerable: true });
    const index = Object.defineProperty([1, 2], '0', { get: getter, enumerable: true });
    expect(filterBudgetDigest(extra)).toBeNull();
    expect(filterBudgetDigest(index)).toBeNull();
    expect(calls).toBe(0);
  });

  it('refuses inconsistent reported array keys even if their count matches', () => {
    const input = new Proxy([1, 2], { ownKeys: () => ['0', 'extra', 'length'] });
    expect(filterBudgetDigest(input)).toBeNull();
  });

  it('snapshots array length through a data descriptor instead of invoking a get trap', () => {
    let reads = 0;
    const input = new Proxy([1, 2], {
      get() {
        throw new Error('ordinary property access is forbidden');
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === 'length') reads += 1;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(filterBudgetDigest(input)).toBe(filterBudgetDigest([1, 2]));
    expect(reads).toBe(1);
  });

  it('accepts the exact total escaped JSON limit, and refuses one extra character', () => {
    const prefix = Array(5456).fill('\u0000'.repeat(512));
    // 1 + 5456 * (3074 + 1) + (12 + 2) + 1 = 16 * 1024 * 1024.
    const at = [...prefix, 'x'.repeat(12)];
    expect(filterBudgetDigest(at)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(filterBudgetDigest([...prefix, 'x'.repeat(13)])).toBeNull();
  });

  it('rejects large aggregate escaped keys even when each key is individually valid', () => {
    // Shared references do not reduce the canonical JSON size: each object occurrence is serialized.
    const object = { ['\u0000'.repeat(512)]: true };
    const over = Array(5500).fill(object);
    expect(filterBudgetDigest(over)).toBeNull();
  });
});
