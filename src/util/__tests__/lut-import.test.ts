import { createHash } from 'node:crypto';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CubeFileError,
  type CubeFileErrorCode,
  HEADER_SCAN_BYTES,
  MAX_CUBE_FILE_BYTES,
  MAX_ROW_BYTES,
  lutContentId,
  readCubeFile,
} from '../lut-import';
import { CubeLutParseError, type Lut3D, buildLut3D } from '../lut3d';

const enc = (text: string) => new TextEncoder().encode(text);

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
const cube = (
  rows: number[][] | string[],
  options: { size?: number; before?: string; title?: string; eol?: string } = {}
) => {
  const { size = 2, before = '', title = 'TITLE "tiny"', eol = '\n' } = options;
  const lines = rows.map((row) => (Array.isArray(row) ? row.join(' ') : row));
  return `${title}${eol}LUT_3D_SIZE ${size}${eol}${before}${lines.join(eol)}${eol}`;
};
const TINY = cube(TINY_ROWS);
// Computed outside this code base: struct.pack of "PHLT", 1, 2, six doubles, 24 float32, then sha256.
const TINY_ID = 'sha256:c35211fe33fa97421262e8bc529c341b737e2f3a6a0bcdd03f60bb6029cbbdb4';
const TINY_ID_DOMAIN = 'sha256:710961a8ad008f59c91c83390775033fa5113dc1c6cffc014eb9cc02b6d829a4';

const fileCode = (fn: () => unknown): CubeFileErrorCode | 'no-error' | 'parse-error' => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CubeFileError) return error.code;
    if (error instanceof CubeLutParseError) return 'parse-error';
    throw error;
  }
  return 'no-error';
};

const lutToCube = (lut: Lut3D) => {
  const rows: string[] = [];
  for (let i = 0; i < lut.data.length; i += 3) rows.push(`${lut.data[i]} ${lut.data[i + 1]} ${lut.data[i + 2]}`);
  return `LUT_3D_SIZE ${lut.size}\n${rows.join('\n')}\n`;
};

afterEach(() => vi.restoreAllMocks());

describe('reading a valid file', () => {
  it('returns the LUT and an id pinned against a value computed outside this code base', () => {
    const { lut, id } = readCubeFile(enc(TINY));
    expect(lut.size).toBe(2);
    expect(lut.title).toBe('tiny');
    expect([...lut.data]).toEqual(TINY_ROWS.flat());
    expect(id).toBe(TINY_ID);
    expect(lutContentId(lut)).toBe(TINY_ID);
  });

  it('puts the domain in the identity', () => {
    const { id } = readCubeFile(enc(cube(TINY_ROWS, { before: 'DOMAIN_MIN -1 -1 -1\nDOMAIN_MAX 2 2 2\n' })));
    expect(id).toBe(TINY_ID_DOMAIN);
  });

  it('round-trips a 17-point identity LUT exactly', () => {
    const identity = buildLut3D(17, (r, g, b) => [r, g, b]);
    const read = readCubeFile(enc(lutToCube(identity)));
    expect(read.lut.data).toEqual(identity.data);
    expect(read.id).toBe(lutContentId(identity));
  });

  it('accepts a UTF-8 byte order mark and a title in UTF-8 without changing the id', () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc(cube(TINY_ROWS, { title: 'TITLE "Café ☕"' }))]);
    const read = readCubeFile(bom);
    expect(read.lut.title).toBe('Café ☕');
    expect(read.id).toBe(TINY_ID);
  });
});

describe('what the identity does and does not depend on', () => {
  const idOf = (text: string) => readCubeFile(enc(text)).id;

  it.each([
    ['CRLF line endings', cube(TINY_ROWS, { eol: '\r\n' })],
    ['CR line endings', cube(TINY_ROWS, { eol: '\r' })],
    ['a different title', cube(TINY_ROWS, { title: 'TITLE "something else"' })],
    ['comments and blank lines', cube(TINY_ROWS, { before: '# made by hand\n\n# another\n' })],
    [
      'other number spellings',
      cube(TINY_ROWS.map((row) => row.map((v) => (v === 0.5 ? '5e-1' : v === 0 ? '+0.000' : String(v)))) as never),
    ],
    ['negative zero written out', cube(TINY_ROWS.map((row) => row.map((v) => (v === 0 ? '-0' : String(v)))) as never)],
    ['padding and tabs', cube(TINY_ROWS.map((row) => `  ${row.join('\t')}  `))],
  ])('does not change with %s', (_, text) => {
    expect(idOf(text)).toBe(TINY_ID);
  });

  it('treats a negative zero in the domain as zero', () => {
    expect(idOf(cube(TINY_ROWS, { before: 'DOMAIN_MIN -0 -0 -0\n' }))).toBe(TINY_ID);
  });

  it('changes when one table value differs by one float32 step', () => {
    const rows = TINY_ROWS.map((row) => row.slice());
    rows[3][2] = 0.25000003; // next float32 above 0.25
    expect(idOf(cube(rows))).not.toBe(TINY_ID);
  });

  it('changes with the domain, the order of rows and a swapped red and blue channel', () => {
    const ids = new Set([
      TINY_ID,
      idOf(cube(TINY_ROWS, { before: 'DOMAIN_MAX 1 1 1.0000000001\n' })),
      idOf(cube(TINY_ROWS, { before: 'DOMAIN_MIN -0.5 0 0\n' })),
      idOf(cube([...TINY_ROWS].reverse())),
      idOf(cube(TINY_ROWS.map(([r, g, b]) => [b, g, r]))),
    ]);
    expect(ids.size).toBe(5);
  });

  it('matches an independent encoding of the canonical bytes across hashing chunk boundaries', () => {
    const size = 33; // 107,811 values: several full hashing chunks and a partial one
    let seed = 7;
    const next = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const lut = buildLut3D(size, () => [next() * 4 - 2, next(), next() * 1e-3]);
    lut.data[0] = -0; // normalised to +0 in the canonical form
    const canonical = Buffer.alloc(56 + lut.data.length * 4);
    canonical.write('PHLT', 0, 'latin1');
    canonical.writeUInt16LE(1, 4);
    canonical.writeUInt16LE(size, 6);
    [...lut.domainMin, ...lut.domainMax].forEach((value, i) => canonical.writeDoubleLE(value, 8 + i * 8));
    lut.data.forEach((value, i) => canonical.writeFloatLE(value === 0 ? 0 : value, 56 + i * 4));
    expect(lutContentId(lut)).toBe(`sha256:${createHash('sha256').update(canonical).digest('hex')}`);
  });

  it('keeps tables of different sizes apart even when the numbers repeat', () => {
    const two = buildLut3D(2, () => [0.5, 0.5, 0.5]);
    const three = buildLut3D(3, () => [0.5, 0.5, 0.5]);
    expect(lutContentId(two)).not.toBe(lutContentId(three));
  });

  it('refuses to name a LUT that holds a non-finite number or a wrong length', () => {
    const lut = buildLut3D(2, () => [0, 0, 0]);
    const nan = { ...lut, data: Float32Array.from(lut.data) };
    nan.data[5] = Number.NaN;
    expect(() => lutContentId(nan)).toThrow(RangeError);
    expect(() => lutContentId({ ...lut, domainMax: [1, 1, Infinity] })).toThrow(RangeError);
    expect(() => lutContentId({ ...lut, data: new Float32Array(23) })).toThrow(RangeError);
    expect(() => lutContentId({ ...lut, size: 1 })).toThrow(RangeError);
  });
});

describe('bounds applied to the bytes, before any decode', () => {
  const decodes = () => vi.spyOn(TextDecoder.prototype, 'decode');

  it('refuses an empty file and a file over the limit without decoding anything', () => {
    const spy = decodes();
    expect(fileCode(() => readCubeFile(new Uint8Array()))).toBe('empty');
    expect(fileCode(() => readCubeFile(enc(TINY), { maxBytes: TINY.length - 1 }))).toBe('too-large');
    expect(spy).not.toHaveBeenCalled();
    // At exactly the limit the same file is read (header window first, then the body).
    expect(fileCode(() => readCubeFile(enc(TINY), { maxBytes: TINY.length }))).toBe('no-error');
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('cannot be asked to raise the limit above the module cap', () => {
    expect(fileCode(() => readCubeFile(new Uint8Array(MAX_CUBE_FILE_BYTES + 1), { maxBytes: Infinity }))).toBe(
      'too-large'
    );
  });

  it('refuses NUL bytes, UTF-16 and invalid UTF-8 as not text', () => {
    const nul = enc(TINY);
    nul[20] = 0;
    expect(fileCode(() => readCubeFile(nul))).toBe('not-text');
    const utf16le = new Uint8Array([0xff, 0xfe, ...[...TINY].flatMap((c) => [c.charCodeAt(0), 0])]);
    expect(fileCode(() => readCubeFile(utf16le))).toBe('not-text');
    expect(fileCode(() => readCubeFile(new Uint8Array([0xfe, 0xff, 0x00, 0x4c])))).toBe('not-text');
    // UTF-16 text of characters with no zero byte (here U+4E4E) has no NUL to give it away; the mark does.
    expect(fileCode(() => readCubeFile(new Uint8Array([0xff, 0xfe, 0x4e, 0x4e, 0x4e, 0x4e])))).toBe('not-text');
    expect(fileCode(() => readCubeFile(new Uint8Array([0xfe, 0xff, 0x4e, 0x4e, 0x4e, 0x4e])))).toBe('not-text');
    const bad = enc(cube(TINY_ROWS, { before: '# ab\n' }));
    bad.set([0xc3, 0x28], bad.indexOf(0x61)); // a lone lead byte followed by '('
    expect(fileCode(() => readCubeFile(bad))).toBe('not-text');
  });

  it('refuses a file whose length is wrong for the lattice it declares, decoding only the header window', () => {
    const spy = decodes();
    // Declares 2 points (8 rows) but is two megabytes of rows.
    const huge = enc(`LUT_3D_SIZE 2\n${'0 0 0\n'.repeat(350000)}`);
    expect(huge.length).toBeGreaterThan(2_000_000);
    expect(fileCode(() => readCubeFile(huge))).toBe('size-mismatch');
    const lengths = spy.mock.calls.map(([input]) => (input as Uint8Array).length);
    expect(Math.max(...lengths)).toBeLessThanOrEqual(HEADER_SCAN_BYTES);
    // Declares 33 points but holds a few bytes.
    expect(fileCode(() => readCubeFile(enc('LUT_3D_SIZE 33\n0 0 0\n1 1 1\n')))).toBe('size-mismatch');
  });

  it('puts the upper byte bound exactly at the header allowance plus rows times MAX_ROW_BYTES', () => {
    const most = HEADER_SCAN_BYTES + 8 * MAX_ROW_BYTES;
    const body = cube(TINY_ROWS, { title: '#' });
    const pad = (length: number) => `${body}#${'x'.repeat(length - body.length - 1)}`;
    expect(fileCode(() => readCubeFile(enc(pad(most))))).toBe('no-error');
    expect(fileCode(() => readCubeFile(enc(pad(most + 1))))).toBe('size-mismatch');
  });

  it('puts the lower byte bound exactly at six bytes a row less one', () => {
    const header = 'LUT_3D_SIZE 2\n'; // 14 bytes; 8 rows need at least 8 * 6 - 1 = 47 bytes in all
    const atLeast = enc(`${header}${'0 0 0\n'.repeat(5)}0 0`); // 14 + 30 + 3 = 47
    const tooShort = enc(`${header}${'0 0 0\n'.repeat(5)}0 `); // 46
    expect(atLeast.length).toBe(47);
    expect(fileCode(() => readCubeFile(tooShort))).toBe('size-mismatch');
    // 47 passes the byte gate and is then the parser's to refuse, for missing rows.
    expect(fileCode(() => readCubeFile(atLeast))).toBe('parse-error');
  });
});

describe('the declared size', () => {
  it.each([
    ['1', 'bad-size'],
    ['130', 'bad-size'],
    ['2.5', 'bad-size'],
    ['abc', 'bad-size'],
    ['-3', 'bad-size'],
  ])('refuses LUT_3D_SIZE %s', (value, code) => {
    expect(fileCode(() => readCubeFile(enc(`LUT_3D_SIZE ${value}\n${'0 0 0\n'.repeat(8)}`)))).toBe(code);
  });

  it('refuses a file with no size, with data first, or whose size is past the header window', () => {
    expect(fileCode(() => readCubeFile(enc('# only a comment\n')))).toBe('no-size');
    expect(fileCode(() => readCubeFile(enc(`0 0 0\nLUT_3D_SIZE 2\n${'0 0 0\n'.repeat(8)}`)))).toBe('no-size');
    const late = enc(`#${'x'.repeat(HEADER_SCAN_BYTES + 10)}\nLUT_3D_SIZE 2\n${'0 0 0\n'.repeat(8)}`);
    expect(fileCode(() => readCubeFile(late))).toBe('no-size');
  });

  it('never reads a size from half a number at the end of the header window', () => {
    // "LUT_3D_SIZE 17" begins so that the window ends after "LUT_3D_SIZE 1".
    const padding = `#${'x'.repeat(HEADER_SCAN_BYTES - 13 - 2)}\n`;
    expect(padding.length).toBe(HEADER_SCAN_BYTES - 13);
    const bytes = enc(`${padding}LUT_3D_SIZE 17\n0 0 0\n`);
    expect(String.fromCharCode(...bytes.subarray(HEADER_SCAN_BYTES - 13, HEADER_SCAN_BYTES))).toBe('LUT_3D_SIZE 1');
    expect(fileCode(() => readCubeFile(bytes))).toBe('no-size');
  });

  it('keeps a size line that the window ends exactly on, when the next byte ends the line', () => {
    const sizeLine = 'LUT_3D_SIZE 2';
    const comment = `#${'x'.repeat(HEADER_SCAN_BYTES - sizeLine.length - 2)}\n`; // the size line then ends at the window edge
    const rows = TINY_ROWS.map((row) => row.join(' ')).join('\n');
    for (const eol of ['\n', '\r\n', '\r']) {
      const bytes = enc(`${comment}${sizeLine}${eol}${rows}\n`);
      expect(String.fromCharCode(...bytes.subarray(HEADER_SCAN_BYTES - sizeLine.length, HEADER_SCAN_BYTES))).toBe(
        sizeLine
      );
      expect(
        fileCode(() => readCubeFile(bytes)),
        JSON.stringify(eol)
      ).toBe('no-error');
    }
  });

  it('still cannot tell a size line is whole when the next byte continues it', () => {
    // "LUT_3D_SIZE 2" followed by "5" is LUT_3D_SIZE 25, so the window's last line is not trusted.
    const sizeLine = 'LUT_3D_SIZE 2';
    const comment = `#${'x'.repeat(HEADER_SCAN_BYTES - sizeLine.length - 2)}\n`;
    expect(fileCode(() => readCubeFile(enc(`${comment}${sizeLine}5\n0 0 0\n`)))).toBe('no-size');
  });

  it('finds the size after a long comment that still fits the window', () => {
    const comment = `#${'x'.repeat(60000)}\n`;
    expect(fileCode(() => readCubeFile(enc(`${comment}${cube(TINY_ROWS)}`)))).toBe('no-error');
  });

  it('is case-insensitive like the parser, and a 1D LUT is refused as the parser would', () => {
    expect(fileCode(() => readCubeFile(enc(`lut_3d_size 2\n${TINY_ROWS.map((r) => r.join(' ')).join('\n')}\n`)))).toBe(
      'no-error'
    );
    expect(fileCode(() => readCubeFile(enc('LUT_1D_SIZE 16\n0 0 0\n')))).toBe('parse-error');
  });
});

describe('text the parser rejects stays rejected', () => {
  const bad: [string, string][] = [
    ['a missing row', cube(TINY_ROWS.slice(0, 7))],
    ['an extra row', cube([...TINY_ROWS, [0, 0, 0]])],
    ['a non-number', cube([...TINY_ROWS.slice(0, 7), ['0', '0', 'abc']] as never)],
    ['an infinite number', cube([...TINY_ROWS.slice(0, 7), ['0', '0', '1e999']] as never)],
    ['a number that overflows float32', cube([...TINY_ROWS.slice(0, 7), ['0', '0', '1e39']] as never)],
    ['a duplicate size', cube(TINY_ROWS, { before: 'LUT_3D_SIZE 2\n' })],
    ['an empty domain', cube(TINY_ROWS, { before: 'DOMAIN_MIN 1 1 1\nDOMAIN_MAX 0 0 0\n' })],
    ['a header after data', `${cube(TINY_ROWS)}DOMAIN_MAX 1 1 1\n`],
  ];
  it.each(bad)('refuses %s', (_, text) => {
    expect(fileCode(() => readCubeFile(enc(text)))).toBe('parse-error');
  });
});
