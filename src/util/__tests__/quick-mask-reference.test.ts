import { describe, expect, it } from 'vitest';

import { createFeatheredAlphaMask, createSelectionAlphaMask } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';

const size = { width: 4, height: 1 };
const bounds = { x: 0, y: 0, ...size };
const coverage = () => Uint8Array.of(0, 64, 192, 255);

// PEWORK-1355: analytical qualification of the existing conversion boundaries, not a
// Quick Mask implementation or a native Photoshop capture.
describe('Quick Mask reference: coverage storage boundaries', () => {
  it('preserves all four supplied alpha bytes without feathering or thresholding', () => {
    const input = coverage();
    const result = createFeatheredAlphaMask(input, 4, 1, 0, true, true);

    expect(result).toEqual(coverage());
    expect(result).not.toBe(input);
    result[1] = 255;
    expect(input).toEqual(coverage());
  });

  it('preserves low alpha bytes only with an explicit coverage interpretation', () => {
    const input = Uint8Array.of(0, 1, 0, 1);
    expect(createFeatheredAlphaMask(input, 4, 1, 0, true, true)).toEqual(input);
    expect(createFeatheredAlphaMask(input, 4, 1, 0, true, false)).toEqual(Uint8Array.of(0, 255, 0, 255));
  });

  it('documents why disabling antialias is not a lossless conversion of a soft mask', () => {
    expect(createFeatheredAlphaMask(coverage(), 4, 1, 0, false, true)).toEqual(Uint8Array.of(0, 0, 255, 255));
  });

  it('shows that the legacy bit encoder requires 0/1 input, not arbitrary 8-bit coverage', () => {
    expect(encodeRasterSelectionMask(coverage(), 4, 1, bounds)).toBeNull();
    const mixed = Uint8Array.of(1, 64, 192, 255);
    const mask = encodeRasterSelectionMask(mixed, 4, 1, bounds);
    expect(mask).toEqual({ ...size, data: 'AQ==' });
    expect(createSelectionAlphaMask({ points: [], rasterMask: { ...mask!, x: 0, y: 0 } }, size)).toEqual(
      Uint8Array.of(255, 0, 0, 0)
    );
  });

  it('demonstrates the irreversible loss when coverage is thresholded before bit packing', () => {
    const input = coverage();
    const binary = input.map((alpha) => (alpha >= 128 ? 1 : 0));
    const mask = encodeRasterSelectionMask(binary, 4, 1, bounds);
    expect(mask).toEqual({ ...size, data: 'DA==' });
    const output = createSelectionAlphaMask({ points: [], rasterMask: { ...mask!, x: 0, y: 0 } }, size);
    expect(output).toEqual(Uint8Array.of(0, 0, 255, 255));
    expect(output).not.toEqual(input);
  });

  it('distinguishes generated edge coverage from stored arbitrary gray values', () => {
    const mask = encodeRasterSelectionMask(Uint8Array.of(0, 1, 1, 0), 4, 1, bounds);
    expect(mask).not.toBeNull();
    // A shifted two-pixel block overlaps the four output pixels by 0, 1/4, 1, 3/4.
    const result = createSelectionAlphaMask({ points: [], rasterMask: { ...mask!, x: 0.75, y: 0 } }, size);
    expect(result).toEqual(Uint8Array.of(0, 64, 255, 191));
  });
});
