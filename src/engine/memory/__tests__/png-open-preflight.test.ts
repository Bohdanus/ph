import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { PNG_HEADER_BYTES, PNG_MAX_DIMENSION, admitPngHeader, preflightPngHeader } from '../png-open-preflight.ts';

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The classic 1x1 RGBA8 PNG, as literal bytes with its real CRC (1F15C489): the fixed point of every test. */
const ONE_BY_ONE = Uint8Array.from([
  ...SIGNATURE,
  0x00,
  0x00,
  0x00,
  0x0d,
  0x49,
  0x48,
  0x44,
  0x52,
  0x00,
  0x00,
  0x00,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01,
  0x08,
  0x06,
  0x00,
  0x00,
  0x00,
  0x1f,
  0x15,
  0xc4,
  0x89,
]);

const be32 = (n: number): number[] => [(n / 0x1000000) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

/** A 33-byte header for width x height, CRC from node's independent implementation. Fields overridable. */
function header(
  width: number,
  height: number,
  o: {
    depth?: number;
    color?: number;
    comp?: number;
    filter?: number;
    interlace?: number;
    length?: number;
    type?: number[];
    crc?: number;
  } = {}
): Uint8Array {
  const type = o.type ?? [0x49, 0x48, 0x44, 0x52];
  const data = [
    ...be32(width),
    ...be32(height),
    o.depth ?? 8,
    o.color ?? 6,
    o.comp ?? 0,
    o.filter ?? 0,
    o.interlace ?? 0,
  ];
  const crc = o.crc ?? nodeCrc32(Buffer.from([...type, ...data]));
  return Uint8Array.from([...SIGNATURE, ...be32(o.length ?? 13), ...type, ...data, ...be32(crc)]);
}

describe('reason order (PEWORK-289): a size is believed only from a verified header', () => {
  const wrongCrc = (h: Uint8Array): number => (nodeCrc32(Buffer.from(h.subarray(12, 29))) ^ 1) >>> 0;

  it('a wrong CRC wins over zero, oversized and overflowing dimensions and over illegal fields', () => {
    for (const [w, hgt, o] of [
      [0, 5, {}],
      [5, 0, {}],
      [2 ** 31, 4, {}],
      [2 ** 32 - 1, 2 ** 32 - 1, {}],
      [2 ** 31 - 1, 2 ** 31 - 1, {}],
      [10, 10, { depth: 7 }],
      [10, 10, { interlace: 2 }],
    ] as const) {
      const good = header(w, hgt, o);
      expect(
        preflightPngHeader(header(w, hgt, { ...o, crc: wrongCrc(good) })),
        `${w}x${hgt} ${JSON.stringify(o)}`
      ).toEqual({
        kind: 'invalid',
        reason: 'crc-mismatch',
      });
    }
  });

  it('with a valid CRC, illegal fields win over dimensions, and dimensions are then judged', () => {
    expect(preflightPngHeader(header(0, 5, { depth: 7 }))).toEqual({ kind: 'invalid', reason: 'ihdr-fields' });
    expect(preflightPngHeader(header(2 ** 31, 5, { interlace: 2 }))).toEqual({
      kind: 'invalid',
      reason: 'ihdr-fields',
    });
    expect(preflightPngHeader(header(0, 5))).toEqual({ kind: 'invalid', reason: 'zero-dimension' });
    expect(preflightPngHeader(header(2 ** 31, 5))).toEqual({ kind: 'invalid', reason: 'dimension-too-large' });
  });
});

describe('literal fixtures', () => {
  it('the hand-written 1x1 literal agrees with the generated one, so the generator and the CRC are not shared bugs', () => {
    expect(header(1, 1)).toEqual(ONE_BY_ONE);
    expect(nodeCrc32(Buffer.from([0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]))).toBe(0x1f15c489);
  });

  it('reads 1x1 as 4 bytes', () => {
    expect(preflightPngHeader(ONE_BY_ONE)).toEqual({ kind: 'png', width: 1, height: 1, rgba8Bytes: 4 });
  });

  it('reads 5000x5000 as exactly 100000000 bytes', () => {
    expect(preflightPngHeader(header(5000, 5000))).toEqual({
      kind: 'png',
      width: 5000,
      height: 5000,
      rgba8Bytes: 100_000_000,
    });
  });

  it('keeps width and height apart and big-endian: 258 x 65537 is not 65537 x 258 and not byte-swapped', () => {
    expect(preflightPngHeader(header(258, 65_537))).toMatchObject({
      kind: 'png',
      width: 258,
      height: 65_537,
      rgba8Bytes: 258 * 65_537 * 4,
    });
    expect(preflightPngHeader(header(65_537, 258))).toMatchObject({ width: 65_537, height: 258 });
    expect(preflightPngHeader(header(0x01020304 % (PNG_MAX_DIMENSION + 1), 1))).toMatchObject({ width: 0x01020304 });
    expect(preflightPngHeader(header(0x04030201, 1))).toMatchObject({ width: 0x04030201 }); // would be 0x01020304 if reversed
  });

  it('accepts every legal colour type / bit depth pair and interlace 0 and 1, and refuses the rest', () => {
    const legal: Array<[number, number[]]> = [
      [0, [1, 2, 4, 8, 16]],
      [2, [8, 16]],
      [3, [1, 2, 4, 8]],
      [4, [8, 16]],
      [6, [8, 16]],
    ];
    for (const [color, depths] of legal) {
      for (const depth of [0, 1, 2, 4, 8, 16, 32]) {
        const expected = depths.includes(depth) ? 'png' : 'invalid';
        expect(preflightPngHeader(header(3, 3, { color, depth })).kind, `color ${color} depth ${depth}`).toBe(expected);
      }
    }
    for (const color of [1, 5, 7, 255])
      expect(preflightPngHeader(header(3, 3, { color })), `color ${color}`).toEqual({
        kind: 'invalid',
        reason: 'ihdr-fields',
      });
    expect(preflightPngHeader(header(3, 3, { interlace: 1 })).kind).toBe('png');
    for (const [k, v] of [
      ['interlace', 2],
      ['comp', 1],
      ['filter', 1],
    ] as const) {
      expect(preflightPngHeader(header(3, 3, { [k]: v })), k).toEqual({ kind: 'invalid', reason: 'ihdr-fields' });
    }
  });
});

describe('legal dimension bounds', () => {
  it('refuses zero in either dimension, and over 2^31 - 1', () => {
    expect(preflightPngHeader(header(0, 5))).toEqual({ kind: 'invalid', reason: 'zero-dimension' });
    expect(preflightPngHeader(header(5, 0))).toEqual({ kind: 'invalid', reason: 'zero-dimension' });
    expect(preflightPngHeader(header(PNG_MAX_DIMENSION + 1, 1))).toEqual({
      kind: 'invalid',
      reason: 'dimension-too-large',
    });
    expect(preflightPngHeader(header(1, 0xffffffff))).toEqual({ kind: 'invalid', reason: 'dimension-too-large' });
    expect(preflightPngHeader(header(0x80000000, 0x80000000))).toEqual({
      kind: 'invalid',
      reason: 'dimension-too-large',
    });
  });

  it('extreme legal dimensions: the byte product is checked, never wrapped', () => {
    // 2^31-1 x 1 x 4 fits; 2^31-1 squared x 4 is about 1.8e19: legal header, unrepresentable floor.
    expect(preflightPngHeader(header(PNG_MAX_DIMENSION, 1))).toEqual({
      kind: 'png',
      width: PNG_MAX_DIMENSION,
      height: 1,
      rgba8Bytes: PNG_MAX_DIMENSION * 4,
    });
    expect(preflightPngHeader(header(PNG_MAX_DIMENSION, PNG_MAX_DIMENSION))).toEqual({
      kind: 'invalid',
      reason: 'rgba8-overflow',
    });
    // The safe-integer edge: 2^26 x 2^26 x 4 = 2^54 overflows, 2^25 x 2^26 x 4 = 2^53 does too, 2^24 x 2^26 x 4 = 2^52 fits.
    expect(preflightPngHeader(header(2 ** 26, 2 ** 26))).toEqual({ kind: 'invalid', reason: 'rgba8-overflow' });
    expect(preflightPngHeader(header(2 ** 25, 2 ** 26))).toEqual({ kind: 'invalid', reason: 'rgba8-overflow' });
    expect(preflightPngHeader(header(2 ** 24, 2 ** 26))).toMatchObject({ kind: 'png', rgba8Bytes: 2 ** 52 });
  });
});

describe('malformed first chunk and CRC', () => {
  it('refuses a first chunk that is not length 13, and not IHDR', () => {
    for (const length of [0, 12, 14, 25, 0xffffffff]) {
      expect(preflightPngHeader(header(4, 4, { length })), `length ${length}`).toEqual({
        kind: 'invalid',
        reason: 'first-chunk-length',
      });
    }
    for (const type of [
      [0x49, 0x48, 0x44, 0x53],
      [0x69, 0x48, 0x44, 0x52],
      [0x49, 0x44, 0x41, 0x54],
      [0, 0, 0, 0],
    ]) {
      expect(preflightPngHeader(header(4, 4, { type })), String(type)).toEqual({
        kind: 'invalid',
        reason: 'first-chunk-type',
      });
    }
  });

  it('refuses a wrong CRC, whichever byte of the type or data it covers is changed', () => {
    const good = header(7, 9);
    expect(preflightPngHeader(good).kind).toBe('png');
    for (let at = 16; at <= 28; at += 1) {
      const bad = good.slice();
      bad[at] ^= 0x01;
      const outcome = preflightPngHeader(bad);
      expect(outcome.kind, `flip byte ${at}`).toBe('invalid');
    }
    for (let at = 29; at <= 32; at += 1) {
      const bad = good.slice();
      bad[at] ^= 0x80;
      expect(preflightPngHeader(bad), `crc byte ${at}`).toEqual({ kind: 'invalid', reason: 'crc-mismatch' });
    }
  });
});

describe('truncation, non-PNG and forged signatures', () => {
  it('every prefix of a good header is incomplete, never a size and never a zero cost', () => {
    const good = header(10, 10);
    expect(preflightPngHeader(good.subarray(0, 0))).toEqual({ kind: 'incomplete', have: 0, need: 33 });
    for (let n = 1; n < PNG_HEADER_BYTES; n += 1) {
      expect(preflightPngHeader(good.subarray(0, n)), `prefix ${n}`).toEqual({ kind: 'incomplete', have: n, need: 33 });
    }
    expect(preflightPngHeader(good.subarray(0, 33)).kind).toBe('png');
  });

  it('a short prefix that already contradicts a PNG is decided now, not left incomplete', () => {
    expect(preflightPngHeader(Uint8Array.from([0x89, 0x50, 0x4e, 0x48]))).toEqual({
      kind: 'unsupported',
      reason: 'not-png',
    });
    expect(preflightPngHeader(Uint8Array.from([...SIGNATURE, 0, 0, 0, 12]))).toEqual({
      kind: 'invalid',
      reason: 'first-chunk-length',
    });
    expect(preflightPngHeader(Uint8Array.from([...SIGNATURE, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x53]))).toEqual({
      kind: 'invalid',
      reason: 'first-chunk-type',
    });
    expect(preflightPngHeader(Uint8Array.from([...SIGNATURE, 0, 0, 0, 13, 0x49, 0x58]))).toEqual({
      kind: 'invalid',
      reason: 'first-chunk-type',
    });
  });

  it('JPEG, GIF, WebP, SVG text, a RIFF and zero bytes are unsupported; a signature missing one byte is too', () => {
    const samples: number[][] = [
      [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0],
      [...Buffer.from('GIF89a')],
      [...Buffer.from('RIFF\0\0\0\0WEBPVP8 ')],
      [...Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
      new Array(64).fill(0),
      [...SIGNATURE.slice(0, 7), 0x0b, ...header(1, 1).slice(8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b, ...header(1, 1).slice(8)],
    ];
    for (const sample of samples)
      expect(preflightPngHeader(Uint8Array.from(sample)), String(sample.slice(0, 8))).toEqual({
        kind: 'unsupported',
        reason: 'not-png',
      });
  });

  it('a forged signature over a hostile body is invalid or incomplete, never a size', () => {
    for (const filler of [0x00, 0xff, 0x41]) {
      const forged = Uint8Array.from([...SIGNATURE, ...new Array(64).fill(filler)]);
      const outcome = preflightPngHeader(forged);
      expect(outcome.kind).toBe('invalid');
    }
  });
});

describe('byte views', () => {
  it('honours byteOffset and length of a view into a larger buffer, and never reads past byte 33', () => {
    const good = header(321, 123);
    const buffer = new ArrayBuffer(200);
    new Uint8Array(buffer).fill(0xee);
    const view = new Uint8Array(buffer, 77, 90);
    view.set(good, 0);
    expect(view.byteOffset).toBe(77);
    expect(preflightPngHeader(view)).toEqual({ kind: 'png', width: 321, height: 123, rgba8Bytes: 321 * 123 * 4 });
    // The same bytes with hostile data after byte 33 (and before the view) give the same answer.
    new Uint8Array(buffer).fill(0x00, 0, 77);
    expect(preflightPngHeader(view)).toEqual({ kind: 'png', width: 321, height: 123, rgba8Bytes: 321 * 123 * 4 });
    // A view that ends inside the header is incomplete even though the buffer behind it holds the rest.
    new Uint8Array(buffer, 77, 40).set(good.subarray(0, 40 > good.length ? good.length : 40));
    expect(preflightPngHeader(new Uint8Array(buffer, 77, 20))).toEqual({ kind: 'incomplete', have: 20, need: 33 });
  });

  it('reads a Node Buffer view with a nonzero pool offset the same as a plain Uint8Array', () => {
    const pooled = Buffer.from(header(640, 480));
    expect(preflightPngHeader(pooled)).toEqual({ kind: 'png', width: 640, height: 480, rgba8Bytes: 640 * 480 * 4 });
  });

  it('a value that is not a Uint8Array is a caller defect (TypeError); other typed views and plain arrays too', () => {
    for (const value of [
      null,
      undefined,
      5,
      'png',
      [0x89],
      new Uint8ClampedArray(40),
      new Int8Array(40),
      new Uint16Array(40),
      new ArrayBuffer(40),
    ]) {
      expect(() => preflightPngHeader(value as unknown as Uint8Array), String(value)).toThrow(TypeError);
    }
  });
});

describe('admission against caller limits', () => {
  const photo = header(5000, 5000);

  it('has no default policy: with no limits a legal header is admitted at any size', () => {
    expect(admitPngHeader(photo)).toEqual({ ok: true, width: 5000, height: 5000, rgba8Bytes: 100_000_000 });
    expect(admitPngHeader(header(PNG_MAX_DIMENSION, 1))).toMatchObject({ ok: true });
  });

  it('admits at exactly the supplied byte cap and refuses one byte under it, with the numbers', () => {
    expect(admitPngHeader(photo, { maxRgba8Bytes: 100_000_000 })).toMatchObject({ ok: true });
    expect(admitPngHeader(photo, { maxRgba8Bytes: 99_999_999 })).toEqual({
      ok: false,
      reason: 'over-bytes',
      declared: 100_000_000,
      limit: 99_999_999,
    });
  });

  it('applies width and height caps on their own, at the edge and one past it', () => {
    expect(admitPngHeader(header(300, 200), { maxWidth: 300, maxHeight: 200 })).toMatchObject({ ok: true });
    expect(admitPngHeader(header(301, 200), { maxWidth: 300 })).toEqual({
      ok: false,
      reason: 'over-width',
      declared: 301,
      limit: 300,
    });
    expect(admitPngHeader(header(300, 201), { maxHeight: 200 })).toEqual({
      ok: false,
      reason: 'over-height',
      declared: 201,
      limit: 200,
    });
  });

  it('a limit of zero refuses everything, and a malformed limit is a RangeError', () => {
    expect(admitPngHeader(ONE_BY_ONE, { maxRgba8Bytes: 0 })).toMatchObject({ ok: false, reason: 'over-bytes' });
    for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 60]) {
      expect(() => admitPngHeader(ONE_BY_ONE, { maxRgba8Bytes: bad }), String(bad)).toThrow(RangeError);
    }
  });

  it('an invalid header names the failing check in `detail`, so a caller can log or branch on it', () => {
    expect(admitPngHeader(header(0, 4))).toEqual({ ok: false, reason: 'invalid', detail: 'zero-dimension' });
    expect(admitPngHeader(header(4, 4, { length: 12 }))).toEqual({
      ok: false,
      reason: 'invalid',
      detail: 'first-chunk-length',
    });
    expect(admitPngHeader(header(4, 4, { depth: 7 }))).toEqual({ ok: false, reason: 'invalid', detail: 'ihdr-fields' });
    expect(admitPngHeader(header(PNG_MAX_DIMENSION, PNG_MAX_DIMENSION))).toEqual({
      ok: false,
      reason: 'invalid',
      detail: 'rgba8-overflow',
    });
    // The other refusals carry no `detail`.
    expect(admitPngHeader(new Uint8Array(0))).toEqual({ ok: false, reason: 'incomplete' });
    expect(admitPngHeader(Uint8Array.from([1, 2, 3]))).toEqual({ ok: false, reason: 'unsupported' });
  });

  it('when several limits are exceeded at once the refusal names width first, then height, then bytes', () => {
    // 5000 x 4000 is over every one of these limits.
    const big = header(5000, 4000);
    const all = { maxWidth: 100, maxHeight: 100, maxRgba8Bytes: 10 };
    expect(admitPngHeader(big, all)).toEqual({ ok: false, reason: 'over-width', declared: 5000, limit: 100 });
    expect(admitPngHeader(big, { maxHeight: 100, maxRgba8Bytes: 10 })).toEqual({
      ok: false,
      reason: 'over-height',
      declared: 4000,
      limit: 100,
    });
    expect(admitPngHeader(big, { maxRgba8Bytes: 10 })).toEqual({
      ok: false,
      reason: 'over-bytes',
      declared: 80_000_000,
      limit: 10,
    });
  });

  it('unsupported, truncated and invalid headers are refused whatever the limits, and carry no size', () => {
    const generous = { maxWidth: 2 ** 31, maxHeight: 2 ** 31, maxRgba8Bytes: Number.MAX_SAFE_INTEGER };
    for (const [bytes, reason] of [
      [Uint8Array.from([1, 2, 3]), 'unsupported'],
      [photo.subarray(0, 20), 'incomplete'],
      [new Uint8Array(0), 'incomplete'],
      [header(0, 4), 'invalid'],
      [header(PNG_MAX_DIMENSION, PNG_MAX_DIMENSION), 'invalid'],
    ] as const) {
      const result = admitPngHeader(bytes, generous);
      expect(result).toMatchObject({ ok: false, reason });
      expect(result).not.toHaveProperty('rgba8Bytes');
      expect(result).not.toHaveProperty('width');
    }
  });
});

describe('seeded randomized prefixes', () => {
  /** Integer LCG: the same sequence on every engine. */
  const lcg = (seed: number) => {
    let s = seed >>> 0;
    return (n: number) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0), (s >>> 8) % n);
  };

  it('10000 bounded random byte strings, half seeded from a real header: no throw, never an allocation-sized claim', () => {
    const next = lcg(284);
    const seen = { png: 0, incomplete: 0, unsupported: 0, invalid: 0 };
    for (let i = 0; i < 10_000; i += 1) {
      const length = next(48);
      let bytes: Uint8Array;
      if (i % 2 === 0) {
        bytes = Uint8Array.from({ length }, () => next(256));
      } else {
        // Start from a valid header and corrupt a few bytes, then cut it anywhere.
        const base = header(1 + next(9000), 1 + next(9000)).slice();
        for (let k = next(4); k > 0; k -= 1) base[next(base.length)] = next(256);
        bytes = base.subarray(0, length);
      }
      const outcome = preflightPngHeader(bytes);
      seen[outcome.kind] += 1;
      if (outcome.kind === 'png') {
        expect(Number.isSafeInteger(outcome.rgba8Bytes)).toBe(true);
        expect(outcome.rgba8Bytes).toBe(outcome.width * outcome.height * 4);
        expect(bytes.length).toBeGreaterThanOrEqual(PNG_HEADER_BYTES);
      }
      if (outcome.kind === 'incomplete') expect(outcome).toEqual({ kind: 'incomplete', have: bytes.length, need: 33 });
      if (bytes.length < PNG_HEADER_BYTES) expect(outcome.kind).not.toBe('png');
    }
    // The generator must actually reach every outcome, or the loop above proves nothing.
    expect(seen.png).toBeGreaterThan(100);
    expect(seen.incomplete).toBeGreaterThan(100);
    expect(seen.unsupported).toBeGreaterThan(100);
    expect(seen.invalid).toBeGreaterThan(100);
  });

  it('a 64 MiB view is read in constant time: only the first 33 bytes matter', () => {
    const big = new Uint8Array(64 * 1024 * 1024);
    big.set(header(10, 20), 0);
    big.fill(0xff, 33);
    const start = performance.now();
    expect(preflightPngHeader(big)).toEqual({ kind: 'png', width: 10, height: 20, rgba8Bytes: 800 });
    expect(performance.now() - start).toBeLessThan(2500);
  });
});

describe('work bound: the header preflight reads only its 33 bytes', () => {
  /**
   * A real Uint8Array with every numeric index read recorded. The preflight's type guard reads
   * `Object.prototype.toString`, which reads `Symbol.toStringTag` through the proxy, so the proxy reports the tag a
   * real Uint8Array has; every other access is forwarded to the real array. The preflight indexes bytes directly
   * (no subarray or DataView), so the index reads are the honest thing to count.
   */
  function spyOnBytes(real: Uint8Array): { view: Uint8Array; reads: number[] } {
    const reads: number[] = [];
    const view = new Proxy(real, {
      get(target, key) {
        if (key === Symbol.toStringTag) return 'Uint8Array';
        if (typeof key === 'string' && /^(?:0|[1-9]\d*)$/.test(key)) reads.push(Number(key));
        return Reflect.get(target, key);
      },
    });
    return { view, reads };
  }

  it('a header claiming the largest legal size is read at indexes 0..32 only, a bounded number of times', () => {
    // 64 KiB behind the header, all hostile 0xff: nothing past byte 33 may influence or be read by the outcome.
    const real = new Uint8Array(64 * 1024).fill(0xff);
    real.set(header(PNG_MAX_DIMENSION, 1), 0);
    const { view, reads } = spyOnBytes(real);
    expect(preflightPngHeader(view)).toEqual({
      kind: 'png',
      width: PNG_MAX_DIMENSION,
      height: 1,
      rgba8Bytes: PNG_MAX_DIMENSION * 4,
    });
    expect(Math.max(...reads)).toBeLessThanOrEqual(PNG_HEADER_BYTES - 1);
    expect(new Set(reads).size).toBe(PNG_HEADER_BYTES);
    expect(reads.length).toBeLessThanOrEqual(64);
  });

  it('a corrupt CRC, a wrong signature, illegal fields and an admission refusal are each decided inside the same 33 bytes', () => {
    const hostile = (head: Uint8Array): Uint8Array => {
      const real = new Uint8Array(64 * 1024).fill(0xff);
      real.set(head, 0);
      return real;
    };
    const badCrc = Uint8Array.from(header(10, 20));
    badCrc[32] ^= 0xff;
    const wrongSignature = Uint8Array.from(header(10, 20));
    wrongSignature[1] = 0x00;
    const badFields = header(10, 20, { color: 1 });

    const corrupt = spyOnBytes(hostile(badCrc));
    expect(preflightPngHeader(corrupt.view)).toEqual({ kind: 'invalid', reason: 'crc-mismatch' });
    const notPng = spyOnBytes(hostile(wrongSignature));
    expect(preflightPngHeader(notPng.view)).toEqual({ kind: 'unsupported', reason: 'not-png' });
    const illegal = spyOnBytes(hostile(badFields));
    expect(preflightPngHeader(illegal.view)).toEqual({ kind: 'invalid', reason: 'ihdr-fields' });
    const admitted = spyOnBytes(hostile(header(10, 20)));
    expect(admitPngHeader(admitted.view, { maxWidth: 5 })).toMatchObject({ ok: false, reason: 'over-width' });

    for (const { reads } of [corrupt, notPng, illegal, admitted]) {
      expect(Math.max(...reads)).toBeLessThanOrEqual(PNG_HEADER_BYTES - 1);
      expect(reads.length).toBeLessThanOrEqual(64);
    }
  });

  it('negative control: the spy records a read past the header, so a tail read would fail the bound above', () => {
    const { view, reads } = spyOnBytes(new Uint8Array(64 * 1024));
    void view[PNG_HEADER_BYTES];
    void view[40_000];
    expect(Math.max(...reads)).toBeGreaterThan(PNG_HEADER_BYTES - 1);
  });
});

describe('source scan', () => {
  it('reuses the ledger checked arithmetic rather than a second implementation and has no decoder or DOM dependency', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync('src/engine/memory/png-open-preflight.ts', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    expect(source).toMatch(/from '\.\/architecture-workspace-memory-ledger\.ts'/);
    expect(source).not.toMatch(/createImageBitmap|new Image\(|HTMLCanvasElement|Blob|FileReader|document\./);
    expect(source).not.toMatch(/Math\.(random|pow|log|sqrt)/);
  });
});
