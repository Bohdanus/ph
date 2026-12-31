import sharp from 'sharp';
import { describe, expect, it } from 'vitest';

import {
  encodeSelectionMask,
  maskSize,
  referenceExtrema,
  selectionInputs,
} from '../export-selection-modify-fixtures.mjs';

const read = (mask, x, y) => mask[y * maskSize + x];
const count = (mask) => mask.filter((value) => value === 255).length;

describe('PEWORK-1358 selection-modification references', () => {
  const inputs = selectionInputs();

  it.each(Object.entries(inputs))('preserves the %s alpha samples in a grayscale PNG', async (_name, alpha) => {
    const png = sharp(await encodeSelectionMask(alpha));
    expect(await png.metadata()).toMatchObject({ width: 16, height: 16, channels: 1, depth: 'uchar' });
    const data = await png.greyscale().raw().toBuffer();
    expect(data.equals(Buffer.from(alpha))).toBe(true);
  });

  it.each([
    { radius: 1, square: 9, diamond: 5, disk: 5 },
    { radius: 2, square: 25, diamond: 13, disk: 13 },
    { radius: 5, square: 121, diamond: 61, disk: 81 },
  ])('distinguishes candidate point footprints at radius $radius', ({ radius, ...expected }) => {
    for (const [shape, samples] of Object.entries(expected)) {
      expect(count(referenceExtrema(inputs.point, { operation: 'expand', radius, shape }))).toBe(samples);
    }
    if (radius === 5) {
      expect(read(referenceExtrema(inputs.point, { operation: 'expand', radius, shape: 'disk' }), 11, 11)).toBe(255);
      expect(read(referenceExtrema(inputs.point, { operation: 'expand', radius, shape: 'diamond' }), 11, 11)).toBe(0);
    }
  });

  it('distinguishes zero padding from edge extension without changing unaffected patch geometry', () => {
    const options = { operation: 'contract', radius: 1, shape: 'square' };
    const zero = referenceExtrema(inputs.edge, { ...options, edge: 'zero' });
    const clamp = referenceExtrema(inputs.edge, { ...options, edge: 'clamp' });
    expect([count(zero), count(clamp)]).toEqual([12, 18]);
    for (let y = 0; y < 16; y++) {
      expect(read(zero, 0, y)).toBe(0);
      expect(read(clamp, 0, y)).toBe(y >= 5 && y <= 10 ? 255 : 0);
      for (let x = 1; x < 16; x++) expect(read(clamp, x, y)).toBe(read(zero, x, y));
    }
  });

  it('keeps low and near-threshold values available to distinguish a hard cutoff', () => {
    const row = Array.from(inputs.ramp.subarray(8 * 16 + 4, 8 * 16 + 12));
    expect(row).toEqual([0, 1, 64, 127, 128, 192, 254, 255]);
    const expanded = referenceExtrema(inputs.ramp, { operation: 'expand', radius: 1, shape: 'diamond' });
    expect(Array.from(expanded.subarray(8 * 16 + 4, 8 * 16 + 12))).toEqual([1, 64, 127, 128, 192, 254, 255, 255]);
    expect(read(expanded, 5, 7)).toBe(1);
    expect(read(expanded, 4, 7)).toBe(0);
  });

  it('contracts both a fully selected square and a thick fractional plateau at radius 5', () => {
    const options = { operation: 'contract', radius: 5, shape: 'square' };
    const solid = referenceExtrema(inputs.square, options);
    const soft = referenceExtrema(inputs.plateau, options);
    expect(count(solid)).toBe(4);
    expect(soft.filter((value) => value !== 0)).toEqual(new Uint8Array([64, 64, 64, 64]));
    for (const x of [7, 8])
      for (const y of [7, 8]) {
        expect(read(solid, x, y)).toBe(255);
        expect(read(soft, x, y)).toBe(64);
      }
  });

  it('covers an interior hole and exposes a one-pixel diagonal', () => {
    expect(count(inputs.square)).toBe(144);
    expect(count(inputs.hole)).toBe(140);
    expect(count(inputs.diagonal)).toBe(7);
    const expanded = referenceExtrema(inputs.hole, { operation: 'expand', radius: 1, shape: 'diamond' });
    for (const x of [7, 8]) for (const y of [7, 8]) expect(read(expanded, x, y)).toBe(255);
    expect(read(expanded, 0, 0)).toBe(0);
  });
});
