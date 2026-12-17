import { describe, expect, it } from 'vitest';
import { formatDownloadSize, formatExactBytes } from '../format-size.ts';

describe('formatDownloadSize', () => {
  // Every expected string is written by hand from the rule: decimal units, rounded UP at the last shown digit.
  const cases: [number, string][] = [
    [0, '0 B'],
    [1, '1 B'],
    [999, '999 B'],
    [1000, '1 kB'],
    [1001, '2 kB'],
    [499_999, '500 kB'],
    [500_000, '500 kB'],
    [500_001, '501 kB'],
    [600_000, '600 kB'],
    [999_000, '999 kB'],
    [999_001, '1.00 MB'],
    [1_000_000, '1.00 MB'],
    [1_000_001, '1.01 MB'],
    [3_758_596, '3.76 MB'],
    [4_574_861, '4.58 MB'],
    [8_333_457, '8.34 MB'],
    [10_000_000, '10.00 MB'],
    [999_990_000, '999.99 MB'],
    [999_990_001, '1.00 GB'],
    [1_000_000_000, '1.00 GB'],
    [2_147_483_647, '2.15 GB'],
  ];
  for (const [bytes, text] of cases) {
    it(`${bytes} -> ${text}`, () => expect(formatDownloadSize(bytes)).toBe(text));
  }

  it('never shows less than the exact bytes: the shown figure times its unit is at least the bytes', () => {
    const unit: Record<string, number> = { B: 1, kB: 1000, MB: 1_000_000, GB: 1_000_000_000 };
    for (let seed = 1, i = 0; i < 2000; i++) {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      const bytes = seed % (i % 2 === 0 ? 3_000_000 : 2 ** 31);
      const [value, u] = formatDownloadSize(bytes).split(' ') as [string, string];
      const shown = Math.round(Number(value) * 100) * unit[u]!;
      expect(shown).toBeGreaterThanOrEqual(bytes * 100);
      // And never by more than one step of the last digit.
      const step = u === 'B' ? 1 : u === 'kB' ? 1000 : u === 'MB' ? 10_000 : 10_000_000;
      expect(shown - bytes * 100).toBeLessThan(step * 100);
    }
  });

  it('rejects what is not a size', () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])
      expect(formatDownloadSize(bad)).toBe('?');
  });
});

describe('formatExactBytes', () => {
  it('groups digits with commas, independent of locale', () => {
    expect(formatExactBytes(0)).toBe('0');
    expect(formatExactBytes(999)).toBe('999');
    expect(formatExactBytes(1000)).toBe('1,000');
    expect(formatExactBytes(500_000)).toBe('500,000');
    expect(formatExactBytes(3_758_596)).toBe('3,758,596');
    expect(formatExactBytes(2_147_483_647)).toBe('2,147,483,647');
  });
});
