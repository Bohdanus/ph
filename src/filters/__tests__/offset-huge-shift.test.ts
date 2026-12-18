import { describe, expect, it } from 'vitest';
import { offset } from '../offset';

const row = (width: number) => ({
  width,
  height: 1,
  data: new Uint8ClampedArray(Array.from({ length: width }, (_, i) => [i * 10 + 1, 0, 0, 255]).flat()),
});

const sourceIndexes = (data: Uint8ClampedArray, width: number): number[] =>
  Array.from({ length: width }, (_, x) => (data[x * 4]! - 1) / 10);

const expectedWrap = (width: number, dx: number): number[] =>
  Array.from({ length: width }, (_, x) =>
    Number((((BigInt(x) - BigInt(dx)) % BigInt(width)) + BigInt(width)) % BigInt(width))
  );

describe('offset wrap with shifts at the safe-integer limit', () => {
  it('wraps a huge negative dx exactly', () => {
    const dx = -Number.MAX_SAFE_INTEGER;
    expect(sourceIndexes(offset(row(3), dx, 0, 'wrap').data, 3)).toEqual(expectedWrap(3, dx));
  });

  it('wraps a huge positive dx exactly', () => {
    const dx = Number.MAX_SAFE_INTEGER;
    expect(sourceIndexes(offset(row(5), dx, 0, 'wrap').data, 5)).toEqual(expectedWrap(5, dx));
  });

  it('keeps the ordinary small shift unchanged', () => {
    expect(sourceIndexes(offset(row(4), 1, 0, 'wrap').data, 4)).toEqual([3, 0, 1, 2]);
  });
});
