import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { lutContentId, readCubeFile } from '../lut-import';
import { type Lut3D, parseCubeLut } from '../lut3d';
import { Sha256 } from '../sha256';

const TINY_ROWS = [
  [0, 0, 0],
  [1, 0, 0],
  [0, 1, 0],
  [1, 1, 0.25],
  [0, 0, 0.5],
  [1, 0, 0.5],
  [0, 1, 1],
  [1, 1, 1],
];
// Computed outside this code base (struct.pack of the canonical bytes, then sha256) on the unmodified
// code: the same ids existing lut-import tests pin, and one more anisotropic domain.
const TINY_ID = 'sha256:c35211fe33fa97421262e8bc529c341b737e2f3a6a0bcdd03f60bb6029cbbdb4';
const TINY_ID_DOMAIN = 'sha256:710961a8ad008f59c91c83390775033fa5113dc1c6cffc014eb9cc02b6d829a4';
const TINY_ID_ANISOTROPIC = 'sha256:1b1bc6b980ba2354d7e454681908b21d4bd457bc8a3795d51364570fe6998c45';

const tiny = (domainMin: unknown = [0, 0, 0], domainMax: unknown = [1, 1, 1]): Lut3D =>
  ({
    size: 2,
    domainMin,
    domainMax,
    data: Float32Array.from(TINY_ROWS.flat()),
  }) as unknown as Lut3D;

afterEach(() => vi.restoreAllMocks());

describe('lutContentId: a domain tuple is three numbers, validated before it is hashed', () => {
  it('refuses the regrouping pair that serialises the same six doubles as a legal domain', () => {
    // [0,0] + [0,1,1,1] flattens to 0,0,0,1,1,1: the legal [0,0,0] / [1,1,1].
    expect(() => lutContentId(tiny([0, 0], [0, 1, 1, 1]))).toThrow(RangeError);
    expect(() => lutContentId(tiny([0, 0], [0, 1, 1, 1]))).toThrow(/domain/i);
  });

  it('keeps a legal [0,0,0] / [1,1,1] domain on the id it always had', () => {
    expect(lutContentId(tiny([0, 0, 0], [1, 1, 1]))).toBe(TINY_ID);
  });

  it.each([
    ['a short min', [0, 0], [1, 1, 1]],
    ['a short max', [0, 0, 0], [1, 1]],
    ['an empty min', [], [1, 1, 1]],
    ['an empty max', [0, 0, 0], []],
    ['an extra min element', [0, 0, 0, 0], [1, 1, 1]],
    ['an extra max element', [0, 0, 0], [1, 1, 1, 1]],
    ['a sparse min (hole)', [0, , 0], [1, 1, 1]], // eslint-disable-line no-sparse-arrays
    ['a sparse max (hole)', [0, 0, 0], [1, 1, ,]], // eslint-disable-line no-sparse-arrays
    ['a never-filled min', new Array(3), [1, 1, 1]],
    ['an undefined element', [0, 0, undefined], [1, 1, 1]],
    ['a non-array min', {}, [1, 1, 1]],
    ['a null max', [0, 0, 0], null],
    ['a numeric string element', ['0', 0, 0], [1, 1, 1]],
    ['a string standing in for a tuple', '000', [1, 1, 1]],
    ['a NaN min', [0, Number.NaN, 0], [1, 1, 1]],
    ['a NaN max', [0, 0, 0], [1, Number.NaN, 1]],
    ['an infinite max', [0, 0, 0], [1, 1, Infinity]],
    ['an infinite min', [-Infinity, 0, 0], [1, 1, 1]],
  ])('refuses %s', (_, min, max) => {
    // The domain's own message, not the incidental DataView overflow a seven-number flatten would hit.
    expect(() => lutContentId(tiny(min, max))).toThrow(/^LUT domain /);
  });

  it.each([
    ['red', [0, 0, 0], [0, 1, 1]],
    ['green', [0, 0, 0], [1, 0, 1]],
    ['blue', [0, 0, 0], [1, 1, 0]],
    ['red reversed', [1, 0, 0], [0, 1, 1]],
    ['green reversed', [0, 1, 0], [1, 0, 1]],
    ['blue reversed', [0, 0, 1], [1, 1, 0]],
    ['every channel reversed', [1, 1, 1], [0, 0, 0]],
    ['a negative range collapsed to a point', [-2, -2, -2], [-2, -2, -2]],
  ])('refuses an equal or reversed domain on %s', (_, min, max) => {
    expect(() => lutContentId(tiny(min, max))).toThrow(/^LUT domain max must be greater/);
  });

  it('hashes the indexed numbers it validated, not whatever the iterator yields', () => {
    const tuple = (values: number[]) => ({
      0: values[0],
      1: values[1],
      2: values[2],
      length: 3,
      *[Symbol.iterator]() {
        yield Number.NaN;
        yield Number.NaN;
        yield Number.NaN;
      },
    });
    expect(lutContentId(tiny(tuple([0, 0, 0]), tuple([1, 1, 1])))).toBe(TINY_ID);
  });

  it('reads each domain index once, so a getter that flips after the check cannot be hashed', () => {
    const flipping = (first: number, later: number) => {
      let reads = 0;
      return {
        length: 3,
        get 0() {
          reads += 1;
          return reads === 1 ? first : later;
        },
        1: 0,
        2: 0,
      };
    };
    const max = [1, 1, 1];
    expect(() => lutContentId(tiny(flipping(0, Infinity), max))).not.toThrow();
    expect(lutContentId(tiny(flipping(0, Infinity), max))).toBe(TINY_ID);
    expect(lutContentId(tiny(flipping(0, Number.NaN), max))).toBe(TINY_ID);
  });

  it('refuses a LUT with no domain at all', () => {
    expect(() => lutContentId({ ...tiny(), domainMin: undefined } as unknown as Lut3D)).toThrow(RangeError);
    expect(() => lutContentId({ ...tiny(), domainMax: undefined } as unknown as Lut3D)).toThrow(RangeError);
  });

  it('refuses a malformed domain before any byte is hashed', () => {
    const update = vi.spyOn(Sha256.prototype, 'update');
    expect(() => lutContentId(tiny([0, 0], [0, 1, 1, 1]))).toThrow(RangeError);
    expect(() => lutContentId(tiny([0, 0, 0], [1, 1, 1, 1]))).toThrow(RangeError);
    expect(() => lutContentId(tiny([1, 0, 0], [0, 1, 1]))).toThrow(RangeError);
    expect(update).not.toHaveBeenCalled();
  });

  it('never returns a digest for an invalid domain, whatever the data', () => {
    const result = (() => {
      try {
        return lutContentId(tiny([0, 0], [0, 1, 1, 1]));
      } catch (error) {
        return error;
      }
    })();
    expect(result).toBeInstanceOf(RangeError);
  });

  it('still checks the data length and finite values for a valid domain', () => {
    const lut = tiny();
    expect(() => lutContentId({ ...lut, data: new Float32Array(23) })).toThrow(RangeError);
    const nan = { ...lut, data: Float32Array.from(lut.data) };
    nan.data[5] = Number.NaN;
    expect(() => lutContentId(nan)).toThrow(RangeError);
    expect(() => lutContentId({ ...lut, size: 1 })).toThrow(RangeError);
  });

  it('names a valid anisotropic domain exactly as before', () => {
    const lut = tiny([-1, 0, 0.5], [2, 3, 4]);
    expect(lutContentId(lut)).toBe(TINY_ID_ANISOTROPIC);
    const canonical = Buffer.alloc(56 + 24 * 4);
    canonical.write('PHLT', 0, 'latin1');
    canonical.writeUInt16LE(1, 4);
    canonical.writeUInt16LE(2, 6);
    [-1, 0, 0.5, 2, 3, 4].forEach((value, i) => canonical.writeDoubleLE(value, 8 + i * 8));
    lut.data.forEach((value, i) => canonical.writeFloatLE(value, 56 + i * 4));
    expect(lutContentId(lut)).toBe(`sha256:${createHash('sha256').update(canonical).digest('hex')}`);
  });

  it('names the isotropic [-1,2] domain exactly as before', () => {
    expect(lutContentId(tiny([-1, -1, -1], [2, 2, 2]))).toBe(TINY_ID_DOMAIN);
  });

  it('treats signed zero in either tuple as zero', () => {
    expect(lutContentId(tiny([-0, -0, -0], [1, 1, 1]))).toBe(TINY_ID);
    expect(lutContentId(tiny([-0, 0, -0], [1, 1, 1]))).toBe(TINY_ID);
  });

  it('accepts a tiny positive span and a subnormal-scale domain', () => {
    expect(() => lutContentId(tiny([0, 0, 0], [Number.MIN_VALUE, 1, 1]))).not.toThrow();
    expect(() => lutContentId(tiny([-Number.MAX_VALUE, 0, 0], [Number.MAX_VALUE, 1, 1]))).not.toThrow();
  });

  it('gives the same id to a parser-generated LUT and a hand-built one', () => {
    const text = `LUT_3D_SIZE 2\n${TINY_ROWS.map((row) => row.join(' ')).join('\n')}\n`;
    const parsed = parseCubeLut(text);
    expect(lutContentId(parsed)).toBe(TINY_ID);
    expect(readCubeFile(new TextEncoder().encode(text)).id).toBe(TINY_ID);
    const anisotropic = parseCubeLut(`DOMAIN_MIN -1 0 0.5\nDOMAIN_MAX 2 3 4\n${text}`);
    expect(lutContentId(anisotropic)).toBe(TINY_ID_ANISOTROPIC);
  });

  it('does not let a title change the id', () => {
    expect(lutContentId({ ...tiny(), title: 'one' })).toBe(lutContentId({ ...tiny(), title: 'another' }));
    expect(lutContentId({ ...tiny(), title: 'one' })).toBe(TINY_ID);
  });
});
