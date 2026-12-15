/**
 * PEWORK-289: the importer's PNG header decision must be the one `preflightPngHeader` makes, with no change in what
 * a user sees. The oracle below is a verbatim copy of the importer's former private parser (`pngCrc32` and
 * `pngHeaderDimensions` from `image-load-save-utils.ts` at origin/main a7878bc10) plus the product check both call
 * sites applied to it, so "same decision" is measured against the code that shipped, not against the new code.
 */
import { join } from 'node:path';
import { crc32 as nodeCrc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../../util/raster-limits.ts';
import { checkPngHeader, type PngHeaderCheck } from '../png-header-check.ts';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

// ---- verbatim former importer code (oracle) ------------------------------------------------------------------
function oldPngCrc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function oldPngHeaderDimensions(header: Uint8Array): { width: number; height: number } | undefined {
  if (header.byteLength < 33 || !PNG_SIGNATURE.every((byte, index) => header[index] === byte)) return undefined;

  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint32(8, false) !== 13 || asciiAt(header, 12, 4) !== 'IHDR') return undefined;
  if (oldPngCrc32(header.subarray(12, 29)) !== view.getUint32(29, false)) return undefined;
  const bitDepth = header[24];
  const colorType = header[25];
  const validBitDepth =
    (colorType === 0 && [1, 2, 4, 8, 16].includes(bitDepth)) ||
    (colorType === 2 && [8, 16].includes(bitDepth)) ||
    (colorType === 3 && [1, 2, 4, 8].includes(bitDepth)) ||
    ((colorType === 4 || colorType === 6) && [8, 16].includes(bitDepth));
  if (!validBitDepth || header[26] !== 0 || header[27] !== 0 || header[28] > 1) return undefined;

  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** What both call sites did with the old parser's answer: invalid, too large, or go on with the size. */
function oldDecision(header: Uint8Array): PngHeaderCheck {
  const dimensions = oldPngHeaderDimensions(header);
  if (!dimensions) return { kind: 'invalid' };
  if (dimensions.width * dimensions.height > MAX_CREATABLE_DOCUMENT_PIXELS) return { kind: 'too-large', ...dimensions };
  return { kind: 'ok', ...dimensions };
}
// ---------------------------------------------------------------------------------------------------------------

const be32 = (n: number): number[] => [(n / 0x1000000) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];

function makeHeader(
  width: number,
  height: number,
  o: { depth?: number; color?: number; comp?: number; filter?: number; interlace?: number; crc?: number } = {}
): Uint8Array {
  const type = [0x49, 0x48, 0x44, 0x52];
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
  return Uint8Array.from([...PNG_SIGNATURE, ...be32(13), ...type, ...data, ...be32(crc)]);
}

const lcg = (seed: number) => {
  let s = seed >>> 0;
  return (n: number): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s >>> 8) % n;
  };
};

describe('the importer decision is unchanged', () => {
  it('matches the former parser on every colour type x bit depth pair, valid CRC, a size that is fine', () => {
    for (let color = 0; color < 9; color += 1) {
      for (const depth of [0, 1, 2, 3, 4, 8, 15, 16, 32]) {
        for (const interlace of [0, 1, 2]) {
          const h = makeHeader(40, 30, { color, depth, interlace });
          expect(checkPngHeader(h), `color ${color} depth ${depth} interlace ${interlace}`).toEqual(oldDecision(h));
        }
      }
    }
  });

  it('matches at the dimension boundaries, including the 2^31 - 1 specification bound and the 32-bit range above it', () => {
    const edges = [0, 1, 2, 4095, 16383, 16384, 46340, 46341, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1];
    for (const w of edges) {
      for (const h of edges) {
        const bytes = makeHeader(w, h);
        expect(checkPngHeader(bytes), `${w}x${h}`).toEqual(oldDecision(bytes));
      }
    }
  });

  it('a header with a wrong CRC is invalid whatever else it declares, never "too large" (the reason order is the importer\'s)', () => {
    for (const [w, h] of [
      [0, 5],
      [5, 0],
      [2 ** 31, 4],
      [2 ** 32 - 1, 2 ** 32 - 1],
      [40, 30],
    ] as const) {
      const good = makeHeader(w, h);
      const bad = makeHeader(w, h, { crc: (nodeCrc32(Buffer.from(good.subarray(12, 29))) ^ 1) >>> 0 });
      expect(checkPngHeader(bad), `${w}x${h}`).toEqual({ kind: 'invalid' });
      expect(oldDecision(bad)).toEqual({ kind: 'invalid' });
    }
  });

  it('matches on 6,000 seeded random headers: valid ones, one to three corrupted bytes, wrong CRC, random lengths', () => {
    const next = lcg(289);
    const sizes = [1, 7, 100, 4000, 20000, 46340, 46341, 65535, 2 ** 24, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1];
    const counts = { invalid: 0, 'too-large': 0, ok: 0 };
    for (let i = 0; i < 6000; i += 1) {
      const w = sizes[next(sizes.length)];
      const h = sizes[next(sizes.length)];
      const colors = [0, 2, 3, 4, 6];
      const color = colors[next(colors.length)];
      const depths = [1, 2, 4, 8, 16];
      const depth = depths[next(depths.length)];
      const bytes = makeHeader(w, h, { color, depth, interlace: next(2) });
      for (let k = next(4); k > 0; k -= 1) bytes[next(33)] = next(256);
      const input = next(11) === 0 ? bytes.subarray(0, next(40)) : bytes;
      const expected = oldDecision(input);
      counts[expected.kind] += 1;
      expect(checkPngHeader(input), `case ${i}`).toEqual(expected);
    }
    // The corpus must exercise all three decisions, or the equality above proves little.
    expect(counts.invalid).toBeGreaterThan(500);
    expect(counts['too-large']).toBeGreaterThan(200);
    expect(counts.ok).toBeGreaterThan(200);
  });

  it('matches for truncated, empty, oversized and offset-view inputs', () => {
    const full = makeHeader(640, 480);
    for (let n = 0; n <= 40; n += 1) {
      const view = n <= 33 ? full.subarray(0, n) : Uint8Array.from([...full, ...new Array(n - 33).fill(7)]);
      expect(checkPngHeader(view), `length ${n}`).toEqual(oldDecision(view));
    }
    const padded = Uint8Array.from([9, 9, 9, ...full, 5, 5]);
    const view = padded.subarray(3);
    expect(checkPngHeader(view)).toEqual(oldDecision(view));
    expect(checkPngHeader(view)).toEqual({ kind: 'ok', width: 640, height: 480 });
  });

  it("reads the declared size of an oversized header from the view's own bytes, not from the bytes before it", () => {
    // Only the `invalid` outcomes that mean "too large" read the declared size back through a DataView of
    // their own (the `png` outcome carries its size). They are a width or height past the specification's
    // 2^31 - 1 and a legal header whose raster is not a safe integer; the first shape is the `png` control.
    // A DIFFERENT valid header sits before the view in the same buffer, so a DataView that ignores the
    // view's offset reports that header's size.
    const shapes = [
      ['over the pixel budget', 100_000_001, 1],
      ['a width past 2^31 - 1', 2 ** 31, 7],
      ['a height past 2^31 - 1', 7, 2 ** 32 - 1],
      ['a raster that is not a safe integer', 2 ** 31 - 1, 2 ** 31 - 1],
    ] as const;
    const before = makeHeader(1111, 2222);
    for (const [label, width, height] of shapes) {
      const header = makeHeader(width, height);
      const expected = { kind: 'too-large', width, height };
      const padded = Uint8Array.from([...before, 9, 9, 9, ...header, 5, 5]);
      const offset = before.length + 3;
      const view = padded.subarray(offset, offset + header.length);
      expect(view.byteOffset, label).toBe(offset);
      expect(view.buffer.byteLength, label).toBeGreaterThan(view.byteLength);

      expect(checkPngHeader(header), label).toEqual(expected);
      expect(checkPngHeader(view), `${label} through an offset view`).toEqual(expected);
      expect(checkPngHeader(view), label).toEqual(oldDecision(view));
    }
  });

  it('the pixel limit is inclusive: exactly 100,000,000 pixels opens, one more does not, in every aspect ratio', () => {
    expect(MAX_CREATABLE_DOCUMENT_PIXELS).toBe(100_000_000);
    for (const [w, h] of [
      [10_000, 10_000],
      [100_000_000, 1],
      [1, 100_000_000],
      [50_000, 2_000],
    ] as const) {
      expect(checkPngHeader(makeHeader(w, h)), `${w}x${h}`).toEqual({ kind: 'ok', width: w, height: h });
      expect(oldDecision(makeHeader(w, h)).kind).toBe('ok');
    }
    for (const [w, h] of [
      [10_000, 10_001],
      [100_000_001, 1],
      [1, 100_000_001],
    ] as const) {
      expect(checkPngHeader(makeHeader(w, h)), `${w}x${h}`).toEqual({ kind: 'too-large', width: w, height: h });
    }
  });

  it('a non-PNG file is invalid and the fixed too-large and ok answers carry the declared size', () => {
    expect(checkPngHeader(new Uint8Array(33))).toEqual({ kind: 'invalid' });
    expect(checkPngHeader(makeHeader(2 ** 31, 2 ** 31))).toEqual({
      kind: 'too-large',
      width: 2 ** 31,
      height: 2 ** 31,
    });
    expect(checkPngHeader(makeHeader(2 ** 32 - 1, 1))).toEqual({ kind: 'too-large', width: 2 ** 32 - 1, height: 1 });
    expect(checkPngHeader(makeHeader(10, 10))).toEqual({ kind: 'ok', width: 10, height: 10 });
  });
});

describe('what the shared primitive adds, now reachable from the importer', () => {
  it('refuses a header whose raster byte size is not a safe integer as too large, not as invalid', () => {
    const w = 2 ** 31 - 1;
    const bytes = makeHeader(w, w);
    expect(checkPngHeader(bytes)).toEqual({ kind: 'too-large', width: w, height: w });
  });

  it('reads at most 33 bytes: bytes after the header cannot change the answer', () => {
    const base = makeHeader(123, 456);
    const longer = Uint8Array.from([...base, ...new Array(5000).fill(0xff)]);
    expect(checkPngHeader(longer)).toEqual(checkPngHeader(base));
  });

  it('the importer has exactly one PNG header parser: the private copy is gone', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(join(process.cwd(), 'src/contexts/image-load-save-utils.ts'), 'utf8');
    expect(source).not.toMatch(/function pngHeaderDimensions/);
    expect(source).not.toMatch(/function pngCrc32/);
    expect(source).toMatch(/checkPngHeader\(/);
  });
});
