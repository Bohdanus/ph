/**
 * PEWORK-1025: the one formatter for download sizes in the consent dialog (ADR 0008).
 *
 * Decimal units with fixed steps, as the owner writes them (3,758,596 bytes is "3.76 MB"): bytes below 1 kB, whole kB
 * below 1 MB, MB with two decimals below 1 GB, GB with two decimals above. The displayed figure is ROUNDED UP at its
 * last digit, never to nearest: a disclosure must not show less than the bytes it stands for, so 500,001 bytes reads
 * "501 kB", not "500 kB" (which would look like the threshold). The exact count is always available beside it.
 * Integer arithmetic only; no locale.
 */

const ceilDiv = (n: number, d: number): number => Math.floor((n + d - 1) / d);

/** `3758596` -> `"3,758,596"`; fixed separators so the text does not depend on the locale. */
export function formatExactBytes(bytes: number): string {
  const digits = String(Math.trunc(bytes));
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Hundredths as `"x.yz"`. */
const hundredths = (h: number): string => `${Math.floor(h / 100)}.${String(h % 100).padStart(2, '0')}`;

/** Disclosed size, rounded up at its last displayed digit. Non-integers and negatives are a caller bug: `?`. */
export function formatDownloadSize(bytes: number): string {
  if (!Number.isSafeInteger(bytes) || bytes < 0) return '?';
  if (bytes < 1000) return `${bytes} B`;
  const kb = ceilDiv(bytes, 1000);
  if (kb < 1000) return `${kb} kB`;
  const mbHundredths = ceilDiv(bytes, 10_000);
  if (mbHundredths < 100_000) return `${hundredths(mbHundredths)} MB`;
  return `${hundredths(ceilDiv(bytes, 10_000_000))} GB`;
}
