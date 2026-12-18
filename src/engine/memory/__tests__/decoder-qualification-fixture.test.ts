import { crc32 as nodeCrc32, deflateSync, inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_FIXTURE_PIXELS,
  EXPECTED_PREFLIGHT,
  fingerprintBytes,
  fixtureIdOf,
  makeMalformedPng,
  makeSyntheticPng,
  type FixturePattern,
  type MalformedKind,
} from '../decoder-qualification-fixture.ts';
import { preflightPngHeader } from '../png-open-preflight.ts';

const u32 = (b: Uint8Array, at: number) => b[at]! * 0x1000000 + b[at + 1]! * 0x10000 + b[at + 2]! * 0x100 + b[at + 3]!;

/** Walk the chunks of a PNG with a reader that shares no code with the generator; return type -> data. */
function readChunks(bytes: Uint8Array): { type: string; data: Uint8Array; crcOk: boolean }[] {
  const out: { type: string; data: Uint8Array; crcOk: boolean }[] = [];
  let at = 8;
  while (at < bytes.length) {
    const length = u32(bytes, at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + length);
    const crc = u32(bytes, at + 8 + length);
    out.push({ type, data, crcOk: nodeCrc32(bytes.subarray(at + 4, at + 8 + length)) === crc });
    at += 12 + length;
  }
  return out;
}

/** The scanline bytes by an independent route: inflate the IDAT with Node's zlib. */
const inflateIdat = (bytes: Uint8Array) =>
  new Uint8Array(inflateSync(Buffer.from(readChunks(bytes).find((c) => c.type === 'IDAT')!.data)));

describe('a synthetic PNG is valid and exactly what its spec says', () => {
  it.each([
    [1, 1, 'flat'],
    [3, 2, 'gradient'],
    [17, 9, 'noise'],
    [300, 200, 'gradient'],
  ] as const)(
    '%i x %i %s: every chunk CRC verifies, IHDR is RGBA8, and the stream inflates to the scanlines',
    (w, h, pattern) => {
      const fixture = makeSyntheticPng({ width: w, height: h, pattern, seed: 7 });
      const chunks = readChunks(fixture.bytes);
      expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);
      expect(chunks.every((c) => c.crcOk)).toBe(true);
      const ihdr = chunks[0]!.data;
      expect([u32(ihdr, 0), u32(ihdr, 4), ...ihdr.subarray(8)]).toEqual([w, h, 8, 6, 0, 0, 0]);
      const raw = inflateIdat(fixture.bytes);
      expect(raw.length).toBe(h * (1 + w * 4));
      for (let y = 0; y < h; y += 1) expect(raw[y * (1 + w * 4)]).toBe(0); // filter type 0 on every row
      expect(fixture.rgba8FloorBytes).toBe(w * h * 4);
      expect(fixture.encodedBytes).toBe(fixture.bytes.length);
    }
  );

  it('pixels follow the pattern: flat is constant, gradient is hand-checked at its corners, noise differs by seed', () => {
    const flat = inflateIdat(makeSyntheticPng({ width: 2, height: 2, pattern: 'flat' }).bytes);
    expect([...flat.subarray(1, 5)]).toEqual([17, 34, 51, 255]);
    expect([...flat.subarray(10, 14)]).toEqual([17, 34, 51, 255]);
    const g = inflateIdat(makeSyntheticPng({ width: 3, height: 2, pattern: 'gradient' }).bytes);
    // row 0: x=0..2 of 3 -> r 0,127,255 ; g 0 (y=0) ; b (x+y)&255 ; a 255
    expect([...g.subarray(1, 13)]).toEqual([0, 0, 0, 255, 127, 0, 1, 255, 255, 0, 2, 255]);
    // row 1 (y = 1 of 1 -> 255)
    expect([...g.subarray(14, 18)]).toEqual([0, 255, 1, 255]);
    const a = makeSyntheticPng({ width: 8, height: 8, pattern: 'noise', seed: 1 });
    const b = makeSyntheticPng({ width: 8, height: 8, pattern: 'noise', seed: 2 });
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });

  it.each([
    // First two xorshift32 words per seed, derived by hand (seed 0 falls back to 0x9e3779b9), little-endian per pixel.
    [0, [25, 70, 12, 81, 62, 85, 46, 224]],
    [1, [33, 32, 4, 0, 1, 6, 8, 4]],
    [0xffffffff, [31, 224, 3, 0, 255, 253, 7, 252]],
  ] as const)(
    'noise for seed %i starts with the exact xorshift32 bytes (and the largest seed is accepted)',
    (seed, bytes) => {
      const raw = inflateIdat(makeSyntheticPng({ width: 2, height: 2, pattern: 'noise', seed }).bytes);
      expect([...raw.subarray(1, 9)]).toEqual(bytes);
    }
  );

  it('the stored packing spans several deflate blocks when the raster is larger than 65 535 bytes', () => {
    const fixture = makeSyntheticPng({ width: 200, height: 100, pattern: 'noise', seed: 3 }); // 80 100 raw bytes
    expect(inflateIdat(fixture.bytes).length).toBe(100 * (1 + 800));
  });

  it('is deterministic: the same spec gives the same bytes, id and fingerprint; any change moves the fingerprint', () => {
    const spec = { width: 40, height: 30, pattern: 'noise', seed: 9 } as const;
    const a = makeSyntheticPng(spec);
    const b = makeSyntheticPng(spec);
    expect(Buffer.from(a.bytes).equals(Buffer.from(b.bytes))).toBe(true);
    expect(a.fixtureId).toBe('png:40x30:noise:s9:stored');
    expect(a.fingerprint).toBe(b.fingerprint);
    const fingerprints = new Set(
      [spec, { ...spec, seed: 10 }, { ...spec, width: 41 }, { ...spec, pattern: 'flat' as FixturePattern }].map(
        (s) => makeSyntheticPng(s).fingerprint
      )
    );
    expect(fingerprints.size).toBe(4);
  });

  it('the fingerprint is FNV-1a 64: published vectors, and a long input against an independent BigInt walk', () => {
    expect(fingerprintBytes(new Uint8Array(0))).toBe('cbf29ce484222325');
    expect(fingerprintBytes(Uint8Array.from([0x61]))).toBe('af63dc4c8601ec8c'); // FNV-1a64("a")
    expect(fingerprintBytes(new TextEncoder().encode('foobar'))).toBe('85944171f73967e8'); // FNV-1a64("foobar")
    const long = makeSyntheticPng({ width: 60, height: 40, pattern: 'noise', seed: 5 }).bytes;
    let hash = 14695981039346656037n;
    for (const byte of long) hash = ((hash ^ BigInt(byte)) * 1099511628211n) % 2n ** 64n;
    expect(fingerprintBytes(long)).toBe(hash.toString(16).padStart(16, '0'));
    expect(long.length).toBeGreaterThan(9000);
  });
});

describe('encoded size varies independently of dimensions through the compressed packing', () => {
  const compress = (raw: Uint8Array) => new Uint8Array(deflateSync(Buffer.from(raw)));

  it('a flat image compresses far below its stored size and noise does not, at the same dimensions', () => {
    const dims = { width: 128, height: 128 } as const;
    const stored = makeSyntheticPng({ ...dims, pattern: 'flat' });
    const flat = makeSyntheticPng(
      { ...dims, pattern: 'flat', packing: 'compressed' },
      { compress, compressorId: 'node-zlib-deflate-default' }
    );
    const noise = makeSyntheticPng(
      { ...dims, pattern: 'noise', seed: 4, packing: 'compressed' },
      { compress, compressorId: 'node-zlib-deflate-default' }
    );
    expect(flat.encodedBytes).toBeLessThan(stored.encodedBytes / 20);
    expect(noise.encodedBytes).toBeGreaterThan(flat.encodedBytes * 20);
    expect(flat.rgba8FloorBytes).toBe(noise.rgba8FloorBytes);
    expect(flat.fixtureId).toBe('png:128x128:flat:s0:compressed(node-zlib-deflate-default)');
    // The compressed stream still decodes to the same scanlines as the stored one.
    expect(Buffer.from(inflateIdat(flat.bytes)).equals(Buffer.from(inflateIdat(stored.bytes)))).toBe(true);
  });

  it('compressed packing without a compressor is a caller defect, not silently stored', () => {
    expect(() => makeSyntheticPng({ width: 2, height: 2, pattern: 'flat', packing: 'compressed' })).toThrow(RangeError);
  });
});

describe('a spec that cannot be built is refused, never clamped', () => {
  it.each([
    ['zero width', { width: 0, height: 1, pattern: 'flat' }],
    ['negative height', { width: 1, height: -1, pattern: 'flat' }],
    ['fractional width', { width: 1.5, height: 1, pattern: 'flat' }],
    ['NaN height', { width: 1, height: Number.NaN, pattern: 'flat' }],
    ['unknown pattern', { width: 1, height: 1, pattern: 'checker' }],
    ['unknown packing', { width: 1, height: 1, pattern: 'flat', packing: 'lz4' }],
  ] as const)('%s', (_name, spec) => {
    expect(() => makeSyntheticPng(spec as never)).toThrow(RangeError);
  });

  it.each([
    ['a negative seed', { seed: -1 }],
    ['a fractional seed', { seed: 1.5 }],
    ['NaN as the seed', { seed: Number.NaN }],
    ['a seed above 32 bits', { seed: 2 ** 32 }],
  ] as const)('%s is refused, so two ids can never share bytes', (_name, over) => {
    expect(() => makeSyntheticPng({ width: 2, height: 2, pattern: 'noise', ...over })).toThrow(RangeError);
  });

  it('a NaN or non-positive pixel cap is refused instead of disabling the cap', () => {
    for (const maxPixels of [Number.NaN, 0, -5, 1.5]) {
      expect(() => makeSyntheticPng({ width: 2, height: 2, pattern: 'flat' }, { maxPixels })).toThrow(RangeError);
    }
  });

  it('a compressor must be named and must return a real zlib stream', () => {
    const spec = { width: 2, height: 2, pattern: 'flat', packing: 'compressed' } as const;
    const good = (raw: Uint8Array) => new Uint8Array(deflateSync(Buffer.from(raw)));
    expect(() => makeSyntheticPng(spec, { compress: good })).toThrow(/compressorId/);
    expect(() => makeSyntheticPng(spec, { compress: () => new Uint8Array(0), compressorId: 'empty' })).toThrow(/zlib/);
    expect(() => makeSyntheticPng(spec, { compress: () => new Uint8Array(40), compressorId: 'zeros' })).toThrow(/zlib/);
    const a = makeSyntheticPng(spec, { compress: good, compressorId: 'zlib-default' });
    const b = makeSyntheticPng(spec, { compress: good, compressorId: 'zlib-other' });
    expect(a.fixtureId).not.toBe(b.fixtureId); // the compressor is part of the identity
  });

  it('a blank compressor name is refused, and so are a too-short stream and a bad zlib header check', () => {
    const spec = { width: 2, height: 2, pattern: 'flat', packing: 'compressed' } as const;
    const good = (raw: Uint8Array) => new Uint8Array(deflateSync(Buffer.from(raw)));
    expect(() => makeSyntheticPng(spec, { compress: good, compressorId: '  ' })).toThrow(/compressorId/);
    // 0x78 0x01 is a valid header, but five bytes can never hold header + adler32.
    const short = new Uint8Array([0x78, 0x01, 0, 0, 0]);
    expect(() => makeSyntheticPng(spec, { compress: () => short, compressorId: 'short' })).toThrow(/zlib/);
    // 0x78 0x02: method 8, but (0x78 * 256 + 0x02) % 31 === 1, so the header check bits are wrong.
    const badCheck = new Uint8Array([0x78, 0x02, 0, 0, 0, 0, 0, 0]);
    expect(() => makeSyntheticPng(spec, { compress: () => badCheck, compressorId: 'bad-fcheck' })).toThrow(/zlib/);
    const okHeader = new Uint8Array([0x78, 0x01, 0, 0, 0, 0, 0, 0]);
    expect(makeSyntheticPng(spec, { compress: () => okHeader, compressorId: 'ok-header' }).width).toBe(2);
  });

  it('the pixel cap is exact: at the cap builds, one pixel over refuses; the default cap is 1 048 576', () => {
    expect(DEFAULT_MAX_FIXTURE_PIXELS).toBe(1_048_576);
    expect(makeSyntheticPng({ width: 10, height: 10, pattern: 'flat' }, { maxPixels: 100 }).width).toBe(10);
    expect(() => makeSyntheticPng({ width: 101, height: 1, pattern: 'flat' }, { maxPixels: 100 })).toThrow(/cap/);
    expect(() => makeSyntheticPng({ width: 2 ** 31, height: 2 ** 31, pattern: 'flat' })).toThrow(RangeError);
  });

  it('fixtureIdOf spells the spec including defaults', () => {
    expect(fixtureIdOf({ width: 5, height: 6, pattern: 'gradient' })).toBe('png:5x6:gradient:s0:stored');
  });
});

describe('malformed controls: each is refused by the existing preflight with its own named outcome', () => {
  const base = makeSyntheticPng({ width: 12, height: 9, pattern: 'gradient' });
  const kinds = Object.keys(EXPECTED_PREFLIGHT) as MalformedKind[];

  it('the valid base is a png with the independently computed floor', () => {
    expect(preflightPngHeader(base.bytes)).toEqual({ kind: 'png', width: 12, height: 9, rgba8Bytes: 12 * 9 * 4 });
  });

  it.each(kinds)('%s', (kind) => {
    const outcome = preflightPngHeader(makeMalformedPng(kind, base));
    expect(outcome.kind).toBe(EXPECTED_PREFLIGHT[kind]);
  });

  it('the controls cover every outcome kind except a valid header, and the specific invalid reasons differ', () => {
    const reasons = new Set(
      kinds.map((kind) => {
        const o = preflightPngHeader(makeMalformedPng(kind, base));
        return o.kind === 'invalid' ? `invalid:${o.reason}` : o.kind;
      })
    );
    expect(reasons).toEqual(
      new Set([
        'incomplete',
        'unsupported',
        'invalid:crc-mismatch',
        'invalid:zero-dimension',
        'invalid:dimension-too-large',
        'invalid:first-chunk-type',
      ])
    );
  });

  it('a malformed control never mutates its base fixture', () => {
    const before = fingerprintBytes(base.bytes);
    for (const kind of kinds) makeMalformedPng(kind, base);
    expect(fingerprintBytes(base.bytes)).toBe(before);
  });
});
