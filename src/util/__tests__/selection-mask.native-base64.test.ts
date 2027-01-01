/**
 * PEWORK-2094: a packed selection is written and read with the engine's own Base64 conversion where it has one, and with
 * `btoa` and `atob` where it does not. The two must give the same text and bytes. The native pair is stood in for here
 * by one over `Buffer`, so that both routes run whatever the test engine offers.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { decodeRasterSelectionMask, encodeRasterSelectionMask } from '../selection-mask.ts';

const natives = [
  [Uint8Array.prototype, 'toBase64'],
  [Uint8Array, 'fromBase64'],
] as const;
const originals = natives.map(([target, key]) => Object.getOwnPropertyDescriptor(target, key));

const remove = () => natives.forEach(([target, key]) => Reflect.deleteProperty(target, key));

const install = () => {
  const toBase64 = vi.fn(function (this: Uint8Array) {
    return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString('base64');
  });
  const fromBase64 = vi.fn((data: string) => new Uint8Array(Buffer.from(data, 'base64')));
  Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: toBase64, configurable: true });
  Object.defineProperty(Uint8Array, 'fromBase64', { value: fromBase64, configurable: true });
  return { toBase64, fromBase64 };
};

beforeEach(remove);
afterEach(() => {
  remove();
  natives.forEach(([target, key], index) => {
    const original = originals[index];
    if (original) Object.defineProperty(target, key, original);
  });
});

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** A one-row selection of `pixels`, with the packed bytes it must produce: one bit a pixel, lowest first. */
const row = (pixels: number, fill: number, seed: number) => {
  const random = seeded(seed);
  const mask = new Uint8Array(pixels);
  const packed = new Uint8Array(Math.ceil(pixels / 8));
  for (let index = 0; index < pixels; index += 1) {
    if (index !== 0 && random() >= fill) continue;
    mask[index] = 1;
    packed[index >>> 3]! |= 1 << (index & 7);
  }
  return {
    encode: () => encodeRasterSelectionMask(mask, pixels, 1, { x: 0, y: 0, width: pixels, height: 1 })!,
    packed,
    text: Buffer.from(packed).toString('base64'),
  };
};

const firstDifferingByte = (actual: Uint8Array, expected: Uint8Array) =>
  actual.length === expected.length ? actual.findIndex((byte, index) => byte !== expected[index]) : 0;

describe('the Base64 of a packed selection', () => {
  // Byte counts around the three-byte groups and around the 24,576-byte chunk of the fallback, and a dense 12 MP.
  const pixelCounts = [1, 8, 9, 17, 24, 31, 8 * 24_575, 8 * 24_576, 8 * 24_576 + 3, 8 * 65_537 - 5, 12_000_000];

  it.each(pixelCounts)(
    'is the same text and the same bytes with and without the native pair, at %i pixels',
    (pixels) => {
      const plain = row(pixels, 0.5, pixels);
      const plainMask = plain.encode();

      expect(plainMask.data === plain.text).toBe(true);
      expect(firstDifferingByte(decodeRasterSelectionMask(plainMask)!, plain.packed)).toBe(-1);

      const { toBase64, fromBase64 } = install();
      // Other bits, so that the decoder's cache does not answer for it.
      const native = row(pixels, 0.5, pixels + 1);
      const nativeMask = native.encode();
      expect(nativeMask.data === native.text).toBe(true);
      expect(toBase64).toHaveBeenCalledTimes(1);
      // No options: the default alphabet, with padding.
      expect(toBase64).toHaveBeenCalledWith();

      const decoded = decodeRasterSelectionMask(nativeMask)!;
      expect(firstDifferingByte(decoded, native.packed)).toBe(-1);
      decoded.fill(0);
      expect(firstDifferingByte(decodeRasterSelectionMask(nativeMask)!, native.packed)).toBe(-1);
      // A one-byte mask can repeat the previous one, and is then answered from the cache.
      expect(fromBase64.mock.calls.length).toBeLessThanOrEqual(1);
      if (pixels > 64) expect(fromBase64).toHaveBeenCalledTimes(1);
      for (const call of fromBase64.mock.calls) expect(call).toEqual([nativeMask.data]);
    }
  );

  it.each([
    ['text that is not Base64', { width: 8, height: 1, data: '!!==' }],
    ['a wrong length', { width: 8, height: 1, data: 'AQ==AQ==' }],
    ['junk in the unused bits', { width: 4, height: 1, data: '/w==' }],
    ['a character that only the alphabet check refuses', { width: 48, height: 1, data: '!AAAAAAQ' }],
    ['a size over the budget', { width: 100_000, height: 100_000, data: 'AQ==' }],
  ])('never reaches the native decoder with %s', (_, mask) => {
    const { fromBase64 } = install();

    expect(decodeRasterSelectionMask(mask)).toBeNull();
    expect(fromBase64).not.toHaveBeenCalled();
  });

  // A size of its own for each, so that the cache of one case does not answer the next.
  it.each([
    [
      'throws',
      40,
      () => {
        throw new SyntaxError('refused');
      },
    ],
    ['answers with the wrong number of bytes', 48, () => new Uint8Array(3)],
  ])('answers null, and remembers nothing, when the native decoder %s', (_, pixels, decode) => {
    const { fromBase64 } = install();
    const selection = row(pixels, 1, 5);
    const mask = { width: pixels, height: 1, data: selection.text };
    fromBase64.mockImplementationOnce(decode);

    expect(decodeRasterSelectionMask(mask)).toBeNull();
    expect(firstDifferingByte(decodeRasterSelectionMask(mask)!, selection.packed)).toBe(-1);
  });
});
