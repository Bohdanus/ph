import { describe, expect, it, vi } from 'vitest';
import { deflateSync } from 'node:zlib';

import { DEFAULT_MAX_FIXTURE_PIXELS, PNG_MAX_DIMENSION, makeSyntheticPng } from '../decoder-qualification-fixture.ts';

// PEWORK-333. The generator checked only that width and height were safe integers and that their product was under the
// caller's `maxPixels`. A caller with an oversized cap could therefore ask for a side no PNG can have, or sizes whose
// products are no longer exact, and the scanline buffer and the final PNG were allocated before anything was checked
// against a byte limit. These tests drive the real generator with real (small) specs and with specs that would need
// enormous buffers: for the latter, the point is that nothing is allocated and a spy compressor is never called.

const refuses = (run: () => unknown, pattern: RegExp) => {
  let thrown: unknown;
  try {
    run();
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(RangeError);
  expect((thrown as Error).message).toMatch(pattern);
};

describe('valid fixtures are unchanged', () => {
  it('1x1 flat: exact literal bytes, id, floor and fingerprint', () => {
    const f = makeSyntheticPng({ width: 1, height: 1, pattern: 'flat' });
    expect(f.fixtureId).toBe('png:1x1:flat:s0:stored');
    expect(f.rgba8FloorBytes).toBe(4);
    expect(Array.from(f.bytes.slice(0, 8))).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(f.encodedBytes).toBe(f.bytes.length);
    // signature 8 + IHDR 25 + IDAT (12 + zlib header 2 + one stored block 5 + 5 raw bytes + adler 4) + IEND 12
    expect(f.bytes.length).toBe(8 + 25 + (12 + 2 + 5 + 5 + 4) + 12);
    expect(f.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('a non-square golden: 3x2 gradient', () => {
    const f = makeSyntheticPng({ width: 3, height: 2, pattern: 'gradient', seed: 9 });
    expect(f.fixtureId).toBe('png:3x2:gradient:s9:stored');
    expect(f.rgba8FloorBytes).toBe(24);
    expect(f.bytes.length).toBe(8 + 25 + (12 + 2 + 5 + 2 * 13 + 4) + 12);
  });

  it('the default cap still admits its widest and its squarest specs', () => {
    // One pixel wide has the longest scanlines per pixel (5 raw bytes each): the widest the default envelope allows.
    const tall = makeSyntheticPng({ width: 1, height: DEFAULT_MAX_FIXTURE_PIXELS, pattern: 'flat' });
    expect(tall.rgba8FloorBytes).toBe(DEFAULT_MAX_FIXTURE_PIXELS * 4);
    const square = makeSyntheticPng({ width: 1024, height: 1024, pattern: 'flat' });
    expect(square.width).toBe(1024);
  });

  it('a compressed fixture within the envelope still builds', () => {
    const f = makeSyntheticPng(
      { width: 64, height: 64, pattern: 'noise', seed: 3, packing: 'compressed' },
      { compress: (raw) => new Uint8Array(deflateSync(raw)), compressorId: 'zlib-deflate-l6' }
    );
    expect(f.fixtureId).toContain('compressed(zlib-deflate-l6)');
  });
});

describe('valid specs the bounds must not refuse', () => {
  it('a compressor that expands past the stored size (level 0, Z_FIXED) still builds at the widest default spec', () => {
    const tall = {
      width: 1,
      height: DEFAULT_MAX_FIXTURE_PIXELS,
      pattern: 'noise' as const,
      packing: 'compressed' as const,
    };
    for (const [id, opts] of [
      ['zlib-l0', { level: 0 }],
      ['zlib-fixed', { level: 6, strategy: 4 }],
    ] as const) {
      const f = makeSyntheticPng(tall, { compress: (raw) => new Uint8Array(deflateSync(raw, opts)), compressorId: id });
      expect(f.encodedBytes).toBeGreaterThan(5_243_348); // past the stored-PNG size: the old envelope would refuse it
    }
  });

  it('a huge pixel cap does not refuse a small spec (default or explicit envelope)', () => {
    const base = makeSyntheticPng({ width: 1, height: 1, pattern: 'flat' });
    for (const maxPixels of [2 ** 52, Number.MAX_SAFE_INTEGER]) {
      expect(makeSyntheticPng({ width: 1, height: 1, pattern: 'flat' }, { maxPixels }).fingerprint).toBe(
        base.fingerprint
      );
      expect(
        makeSyntheticPng({ width: 1, height: 1, pattern: 'flat' }, { maxPixels, maxBytes: 1000 }).fingerprint
      ).toBe(base.fingerprint);
    }
  });

  it('the pixel cap is reported before the other argument errors, as it always was', () => {
    const bad = { width: 2000, height: 2000 };
    refuses(
      () => makeSyntheticPng({ ...bad, pattern: 'x' as never }, { maxPixels: 10 }),
      /exceeds the fixture cap of 10 pixels/
    );
    refuses(
      () => makeSyntheticPng({ ...bad, pattern: 'flat', packing: 'compressed' }, { maxPixels: 10 }),
      /exceeds the fixture cap/
    );
    refuses(
      () => makeSyntheticPng({ ...bad, pattern: 'flat', seed: -1 }, { maxPixels: 10 }),
      /exceeds the fixture cap/
    );
  });
});

describe('impossible geometry is refused before anything is allocated or compressed', () => {
  const spy = () => vi.fn((raw: Uint8Array) => new Uint8Array(deflateSync(raw)));
  const compressed = (compress: ReturnType<typeof spy>) => ({ compress, compressorId: 'spy' });
  const HUGE = Number.MAX_SAFE_INTEGER;

  it.each([
    ['a width past the PNG limit', { width: PNG_MAX_DIMENSION + 1, height: 1 }],
    ['a height past the PNG limit', { width: 1, height: PNG_MAX_DIMENSION + 1 }],
    ['both sides past the limit', { width: 2 ** 40, height: 2 ** 40 }],
    ['a safe-integer side that is not a PNG side', { width: HUGE, height: 1 }],
  ])('%s, even with maxPixels overridden to the largest safe integer', (_name, size) => {
    const compress = spy();
    refuses(
      () =>
        makeSyntheticPng(
          { ...size, pattern: 'flat', packing: 'compressed' },
          { ...compressed(compress), maxPixels: HUGE, maxBytes: HUGE }
        ),
      /PNG side|safe integer|exceeds/
    );
    expect(compress).not.toHaveBeenCalled();
  });

  it('a pixel product that is not an exact integer is refused as such (2^27 x 2^27 pixels, a legal side each)', () => {
    const compress = spy();
    refuses(
      () =>
        makeSyntheticPng(
          { width: 2 ** 27, height: 2 ** 27, pattern: 'flat', packing: 'compressed' },
          { ...compressed(compress), maxPixels: HUGE, maxBytes: HUGE }
        ),
      /pixel count: .* not a safe integer/
    );
    expect(compress).not.toHaveBeenCalled();
  });

  it('a scanline-byte product that overflows: legal sides, exact pixels, inexact bytes', () => {
    const compress = spy();
    refuses(
      () =>
        makeSyntheticPng(
          { width: 2 ** 30, height: 2 ** 22, pattern: 'flat', packing: 'compressed' },
          { ...compressed(compress), maxPixels: HUGE, maxBytes: HUGE }
        ),
      /scanline bytes|safe integer|exceeds|envelope/
    );
    expect(compress).not.toHaveBeenCalled();
  });

  it('a spec within maxPixels but over an explicit byte envelope is refused before the scanlines are built', () => {
    const compress = spy();
    const alloc = vi.spyOn(globalThis, 'Uint8Array');
    try {
      refuses(
        () =>
          makeSyntheticPng(
            { width: 1000, height: 1000, pattern: 'noise', packing: 'compressed' },
            { ...compressed(compress), maxBytes: 1_000_000 }
          ),
        /scanlines need 4001000 bytes, more than the 1000000 byte envelope/
      );
      // No buffer anywhere near the scanline size was constructed on the way to the refusal.
      for (const call of alloc.mock.calls) {
        const first = (call as unknown[])[0];
        if (typeof first === 'number') expect(first).toBeLessThan(1_000_000);
      }
    } finally {
      alloc.mockRestore();
    }
    expect(compress).not.toHaveBeenCalled();
  });

  it('the envelope is exact: the byte count that fits is accepted and one byte fewer is refused', () => {
    const spec = { width: 8, height: 8, pattern: 'flat' as const };
    const probe = makeSyntheticPng(spec);
    expect(makeSyntheticPng(spec, { maxBytes: probe.bytes.length }).fingerprint).toBe(probe.fingerprint);
    refuses(() => makeSyntheticPng(spec, { maxBytes: probe.bytes.length - 1 }), /envelope/);
    // The scanlines alone are 8 * 33 bytes: an envelope below that is refused first, naming the scanlines.
    refuses(() => makeSyntheticPng(spec, { maxBytes: 263 }), /scanlines need 264/);
  });

  it('the PNG side limit is checked on its own, and its boundary is exact', () => {
    // maxPixels is tiny so the pixel cap cannot be what refuses: only the side limit speaks first.
    refuses(
      () => makeSyntheticPng({ width: PNG_MAX_DIMENSION + 1, height: 1, pattern: 'flat' }, { maxPixels: 5 }),
      /PNG side is at most 2147483647/
    );
    refuses(
      () => makeSyntheticPng({ width: 1, height: PNG_MAX_DIMENSION + 1, pattern: 'flat' }, { maxPixels: 5 }),
      /PNG side is at most/
    );
    // A legal side is passed on to the next check, which is the pixel cap here.
    refuses(
      () => makeSyntheticPng({ width: PNG_MAX_DIMENSION, height: 1, pattern: 'flat' }, { maxPixels: 5 }),
      /exceeds the fixture cap of 5 pixels/
    );
  });

  it('a stored PNG is refused for its own size when only the scanlines fit the envelope', () => {
    const spec = { width: 8, height: 8, pattern: 'flat' as const };
    refuses(() => makeSyntheticPng(spec, { maxBytes: 8 * 33 + 1 }), /the stored PNG needs \d+ bytes/);
  });

  it('a compressed fixture whose scanlines exactly fill the envelope is accepted (the scanline bound is inclusive)', () => {
    const spec = { width: 16, height: 16, pattern: 'flat' as const, packing: 'compressed' as const };
    const options = {
      compress: (raw: Uint8Array) => new Uint8Array(deflateSync(raw)),
      compressorId: 'zlib-deflate-l6',
    };
    expect(makeSyntheticPng(spec, { ...options, maxBytes: 16 * 65 }).width).toBe(16);
    refuses(() => makeSyntheticPng(spec, { ...options, maxBytes: 16 * 65 - 1 }), /the scanlines need 1040/);
  });

  it('a stored stream that cannot fit one PNG chunk is refused before the scanlines are allocated', () => {
    // These specs need about 2 GiB of scanlines. maxPixels admits them and so does an unbounded envelope: only the PNG
    // chunk limit (2^31 - 1) speaks. The stored size is raw + 5 * ceil(raw / 65535) + 6, which steps over 2^31 - 1
    // without landing on it, so the boundary is a pair: 1 x 429 463 962 stores 2 147 483 646 bytes (fits) and the next
    // raw size that any width and height can make, 3 x 165 178 447, stores 2 147 483 652 (does not).
    // No spec stores exactly 2^31 - 1, which is why `>` and `>=` cannot be told apart by a test.
    for (let raw = 2_147_300_000; raw < 2_147_340_000; raw += 1) {
      expect(raw + 5 * Math.ceil(raw / 65_535) + 6).not.toBe(PNG_MAX_DIMENSION);
    }
    const NativeUint8Array = Uint8Array;
    class Allocation extends Error {}
    // Any allocation of a gigabyte or more throws instead of happening, so a missing refusal fails fast and cheaply.
    vi.stubGlobal(
      'Uint8Array',
      new Proxy(NativeUint8Array, {
        construct(target, args, newTarget) {
          if (typeof args[0] === 'number' && args[0] >= 1_000_000_000) throw new Allocation(`allocated ${args[0]}`);
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    const options = { maxPixels: 600_000_000, maxBytes: Number.MAX_SAFE_INTEGER };
    try {
      refuses(
        () => makeSyntheticPng({ width: 3, height: 165_178_447, pattern: 'flat' }, options),
        /the stored stream does not fit one PNG chunk/
      );
      refuses(
        () => makeSyntheticPng({ width: 1, height: 430_000_000, pattern: 'flat' }, options),
        /the stored stream does not fit one PNG chunk/
      );
      // One row fewer fits one chunk, so nothing refuses it here and it goes on to allocate its scanlines: the
      // allocation guard above is what stops this test from really doing that.
      expect(() => makeSyntheticPng({ width: 1, height: 429_463_962, pattern: 'flat' }, options)).toThrow(Allocation);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('a compressor result too long for one PNG chunk is refused', () => {
    const fake = new Uint8Array(8);
    fake.set([0x78, 0x01]);
    Object.defineProperty(fake, 'length', { value: PNG_MAX_DIMENSION + 1 });
    refuses(
      () =>
        makeSyntheticPng(
          { width: 1, height: 1, pattern: 'flat', packing: 'compressed' },
          { compress: () => fake, compressorId: 'liar', maxBytes: Number.MAX_SAFE_INTEGER }
        ),
      /more than one PNG chunk/
    );
  });

  it('maxBytes must itself be a positive safe integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      refuses(() => makeSyntheticPng({ width: 1, height: 1, pattern: 'flat' }, { maxBytes: bad }), /maxBytes/);
    }
  });

  it('a deliberately small pixel cap refuses a big spec without building it', () => {
    const compress = spy();
    refuses(
      () =>
        makeSyntheticPng(
          { width: 4096, height: 4096, pattern: 'noise', packing: 'compressed' },
          { ...compressed(compress), maxPixels: 100 }
        ),
      /exceeds the fixture cap of 100 pixels/
    );
    expect(compress).not.toHaveBeenCalled();
  });
});

describe('a compressor that returns too much is refused after the fact', () => {
  it('output over the envelope is a RangeError, and the compressor ran exactly once', () => {
    const compress = vi.fn((raw: Uint8Array) => {
      const stream = new Uint8Array(raw.length + 4096);
      stream.set([0x78, 0x01], 0);
      return stream;
    });
    refuses(
      () =>
        makeSyntheticPng(
          { width: 16, height: 16, pattern: 'flat', packing: 'compressed' },
          { compress, compressorId: 'bloat', maxBytes: 16 * 65 + 100 }
        ),
      /compress returned \d+ bytes, more than the \d+ byte envelope/
    );
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it('a compressor output that exactly fits is accepted', () => {
    const real = (raw: Uint8Array) => new Uint8Array(deflateSync(raw));
    const spec = { width: 16, height: 16, pattern: 'noise' as const, seed: 5, packing: 'compressed' as const };
    const options = { compress: real, compressorId: 'zlib-deflate-l6' };
    const fit = makeSyntheticPng(spec, options).bytes.length;
    expect(makeSyntheticPng(spec, { ...options, maxBytes: fit }).bytes.length).toBe(fit);
    refuses(() => makeSyntheticPng(spec, { ...options, maxBytes: fit - 1 }), /envelope/);
  });
});
