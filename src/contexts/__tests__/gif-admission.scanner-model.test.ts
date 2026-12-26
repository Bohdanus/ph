/**
 * Differential check of the GIF preflight against an independent block scanner written from the GIF89a format
 * (header, logical screen descriptor, global colour table, extensions with sub-block chains, image descriptors with a
 * local colour table and an LZW size byte, trailer), not from the production code.
 *
 * The production comment says "counted blocks" without listing them, so the budget-edge tests below pin the list: every
 * top-level introducer (extension, image descriptor and the trailer), every non-empty data sub-block, and every
 * zero-length terminator is counted; a sub-block is counted when it is reached, before its length byte or its payload
 * is bounds-checked. The label byte, descriptor fields, colour tables and the LZW size byte are not counted.
 *
 * Seeded and deterministic. GIF_MODEL_FILES raises the number of generated files (default 400).
 *
 * Mutants this kills that the landed gif-frame-admission tests leave alive (ids are the review's): G10 (a sub-block
 * counted after, not before, its length byte is read), G13, G14, G26, G28 (a truncation reported as the wrong kind), G17,
 * G18 (a missing LZW size or label byte at the budget edge), G19 (a file shorter than the header preflighted), G25 (the
 * global colour table size mask), G43 (a zero byte accepted as a block introducer).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../raster-utils.ts';
import { loadImageFile } from '../image-load-save-utils.ts';

const BLOCK_BUDGET = 1_048_576;

type Verdict = 'accept' | 'skip' | string;

const u16 = (value: number) => [value & 0xff, (value >>> 8) & 0xff];
const ascii = (value: string) => Array.from(value, (character) => character.charCodeAt(0));

/** The independent scanner. Returns 'accept', 'skip' (not preflighted), or the name of the refusal. */
function scan(bytes: Uint8Array): { verdict: Verdict; counted: number } {
  const size = bytes.length;
  let counted = 0;
  const short = (offset: number) => (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
  if (size < 13) return { verdict: 'skip', counted };
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  if (signature !== 'GIF87a' && signature !== 'GIF89a') return { verdict: 'skip', counted };
  const screenWidth = short(6);
  const screenHeight = short(8);
  if (screenWidth * screenHeight > MAX_CREATABLE_DOCUMENT_PIXELS) return { verdict: 'screen', counted };
  let offset = 13;
  if (bytes[10]! & 0x80) {
    offset += 3 * 2 ** ((bytes[10]! & 7) + 1);
    if (offset > size) return { verdict: 'global-table', counted };
  }
  let canvasWidth = screenWidth;
  let canvasHeight = screenHeight;
  /** Walks a sub-block chain starting at `offset`; returns a refusal name or undefined. */
  const chain = (): string | undefined => {
    for (;;) {
      // A sub-block is counted when it is reached, before its length byte is read.
      counted += 1;
      if (counted > BLOCK_BUDGET) return 'blocks';
      if (offset >= size) return 'header-boundary';
      const length = bytes[offset]!;
      offset += 1;
      if (length === 0) return undefined;
      if (offset + length > size) return 'sub-block';
      offset += length;
    }
  };
  for (;;) {
    if (offset >= size) return { verdict: 'trailer', counted };
    const introducer = bytes[offset]!;
    offset += 1;
    counted += 1;
    if (counted > BLOCK_BUDGET) return { verdict: 'blocks', counted };
    if (introducer === 0x3b) return { verdict: 'accept', counted };
    if (introducer === 0x21) {
      if (offset >= size) return { verdict: 'header-boundary', counted };
      offset += 1;
      const refusal = chain();
      if (refusal) return { verdict: refusal, counted };
      continue;
    }
    if (introducer !== 0x2c) return { verdict: 'introducer', counted };
    if (offset + 9 > size) return { verdict: 'header-boundary', counted };
    const left = short(offset);
    const top = short(offset + 2);
    const width = short(offset + 4);
    const height = short(offset + 6);
    const flags = bytes[offset + 8]!;
    offset += 9;
    if (width === 0 || height === 0) return { verdict: 'frame-size', counted };
    if (width * height > MAX_CREATABLE_DOCUMENT_PIXELS) return { verdict: 'frame', counted };
    canvasWidth = Math.max(canvasWidth, left + width);
    canvasHeight = Math.max(canvasHeight, top + height);
    if (canvasWidth * canvasHeight > MAX_CREATABLE_DOCUMENT_PIXELS) return { verdict: 'canvas', counted };
    if (flags & 0x80) {
      offset += 3 * 2 ** ((flags & 7) + 1);
      if (offset > size) return { verdict: 'local-table', counted };
    }
    if (offset >= size) return { verdict: 'header-boundary', counted };
    offset += 1;
    const refusal = chain();
    if (refusal) return { verdict: refusal, counted };
  }
}

const REFUSAL_TEXT: Record<string, RegExp> = {
  screen: /GIF image is too large to open/,
  frame: /GIF frame is too large to open/,
  canvas: /GIF canvas is too large to open/,
  'frame-size': /GIF image has invalid frame dimensions/,
  'global-table': /GIF has a truncated global color table/,
  'local-table': /GIF has a truncated local color table/,
  'sub-block': /GIF has a truncated data sub-block/,
  'header-boundary': /Image header exceeds its container boundary/,
  trailer: /GIF is missing its trailer/,
  introducer: /GIF has an invalid block introducer/,
  blocks: /GIF has too many blocks to inspect/,
};

// ---- seeded generator ------------------------------------------------------------------------------------------

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)]!;
  return { next, int, pick };
}

function chainBytes(length: number, piece: number): number[] {
  const out: number[] = [];
  for (let left = length; left > 0; left -= piece) {
    const take = Math.min(piece, left);
    out.push(take);
    for (let index = 0; index < take; index++) out.push(0x11);
  }
  out.push(0);
  return out;
}

const commentBlock = (length: number, piece: number) => [0x21, 0xfe, ...chainBytes(length, piece)];
const graphicsControl = () => [0x21, 0xf9, 4, 0, 0, 0, 0, 0];
function imageBlock(
  left: number,
  top: number,
  width: number,
  height: number,
  tableBits: number,
  payload: number,
  piece: number
) {
  const flags = tableBits < 0 ? 0 : 0x80 | tableBits;
  const table = tableBits < 0 ? [] : new Array<number>(3 * 2 ** (tableBits + 1)).fill(0);
  return [
    0x2c,
    ...u16(left),
    ...u16(top),
    ...u16(width),
    ...u16(height),
    flags,
    ...table,
    2,
    ...chainBytes(payload, piece),
  ];
}

function assemble(
  width: number,
  height: number,
  tableBits: number,
  blocks: number[][],
  trailer = true,
  version = 'GIF89a'
): Uint8Array {
  const table = tableBits < 0 ? [] : new Array<number>(3 * 2 ** (tableBits + 1)).fill(0);
  const out: number[] = [
    ...ascii(version),
    ...u16(width),
    ...u16(height),
    tableBits < 0 ? 0 : 0x80 | tableBits,
    0,
    0,
    ...table,
  ];
  for (const block of blocks) for (const byte of block) out.push(byte);
  if (trailer) out.push(0x3b);
  return Uint8Array.from(out);
}

const MUTATIONS = [
  'none',
  'none',
  'truncate',
  'flip',
  'no-trailer',
  'garbage',
  'double-trailer',
  'unknown',
  'drop-terminator',
  'zero-frame',
  'big-frame',
  'offset-frame',
  'big-screen',
  'table-flags',
  'one-byte-flood',
  'empty-extensions',
] as const;

function generate(seed: number): Uint8Array {
  const rand = random(seed);
  const screenWidth = rand.int(1, 40);
  const screenHeight = rand.int(1, 40);
  const tableBits = rand.pick([-1, -1, 0, 1, 2, 7]);
  const blocks: number[][] = [];
  if (rand.next() < 0.5) blocks.push([0x21, 0xff, 11, ...ascii('NETSCAPE2.0'), 3, 1, 0, 0, 0]);
  for (let index = rand.pick([0, 1, 1, 2, 3, 6]); index > 0; index--) {
    if (rand.next() < 0.7) blocks.push(graphicsControl());
    if (rand.next() < 0.2) blocks.push(commentBlock(rand.int(0, 700), rand.pick([1, 7, 255])));
    const width = rand.int(1, screenWidth);
    const height = rand.int(1, screenHeight);
    blocks.push(
      imageBlock(
        rand.int(0, screenWidth - width),
        rand.int(0, screenHeight - height),
        width,
        height,
        rand.pick([-1, -1, 0, 3, 7]),
        rand.int(0, 600),
        rand.pick([255, 100, 1])
      )
    );
  }
  const mutation = rand.pick(MUTATIONS);
  let width = screenWidth;
  let height = screenHeight;
  let trailer = true;
  let tail: number[] = [];
  switch (mutation) {
    case 'no-trailer':
      trailer = false;
      break;
    case 'garbage':
      tail = Array.from({ length: rand.int(1, 30) }, () => rand.int(0, 255));
      break;
    case 'double-trailer':
      tail = [0x3b, 0x3b, 0x3b];
      break;
    case 'unknown':
      blocks.splice(rand.int(0, blocks.length), 0, [rand.pick([0x00, 0x01, 0x2b, 0x3a, 0xff, 0x22])]);
      break;
    case 'zero-frame':
      blocks.push(imageBlock(0, 0, rand.pick([0, 1]), rand.pick([0, 1]) || 0, -1, 3, 255));
      break;
    case 'big-frame':
      blocks.push(imageBlock(0, 0, rand.pick([65535, 20000, 10001]), rand.pick([65535, 10001, 2]), -1, 3, 255));
      break;
    case 'offset-frame':
      blocks.push(
        imageBlock(
          rand.pick([65000, 40000, 9999]),
          rand.pick([65000, 40000, 0]),
          rand.int(1, 10),
          rand.int(1, 10),
          -1,
          3,
          255
        )
      );
      break;
    case 'big-screen':
      width = rand.pick([65535, 10001, 20000]);
      height = rand.pick([65535, 10001, 5]);
      break;
    case 'one-byte-flood':
      blocks.push(commentBlock(rand.int(1, 3000), 1));
      break;
    case 'empty-extensions':
      for (let index = rand.int(1, 2000); index > 0; index--) blocks.push([0x21, 0xfe, 0]);
      break;
    default:
      break;
  }
  let bytes = assemble(width, height, tableBits, blocks, trailer, rand.next() < 0.2 ? 'GIF87a' : 'GIF89a');
  if (tail.length) bytes = Uint8Array.from([...bytes, ...tail]);
  if (mutation === 'truncate') bytes = bytes.slice(0, rand.int(0, bytes.length));
  else if (mutation === 'flip') {
    bytes = bytes.slice();
    bytes[rand.int(13, bytes.length - 1)]! ^= 1 << rand.int(0, 7);
  } else if (mutation === 'drop-terminator') {
    const zeros: number[] = [];
    for (let index = 13; index < bytes.length; index++) if (bytes[index] === 0) zeros.push(index);
    if (zeros.length) {
      const at = rand.pick(zeros);
      bytes = Uint8Array.from([...bytes.subarray(0, at), ...bytes.subarray(at + 1)]);
    }
  } else if (mutation === 'table-flags') {
    bytes = bytes.slice();
    bytes[10] = rand.int(0, 255);
  }
  return bytes;
}

// ---- harness ---------------------------------------------------------------------------------------------------

function mockImageLoad() {
  class MockImage {
    width = 8;
    height = 8;
    onload: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.(new Event('load')));
    }
  }
  const image = vi.spyOn(globalThis, 'Image').mockImplementation(MockImage as unknown as typeof Image);
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:model-gif');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  return { image, create };
}

const gifFile = (bytes: Uint8Array) => new File([bytes as BlobPart], 'fixture.gif', { type: 'image/gif' });

/** Opens `bytes`; returns the refusal text, or 'opened', and how often the native decoder path was entered. */
async function open(bytes: Uint8Array) {
  const { image, create } = mockImageLoad();
  try {
    await loadImageFile(gifFile(bytes));
    return { outcome: 'opened', image: image.mock.calls.length, create: create.mock.calls.length };
  } catch (error) {
    return { outcome: (error as Error).message, image: image.mock.calls.length, create: create.mock.calls.length };
  } finally {
    vi.restoreAllMocks();
  }
}

afterEach(() => vi.restoreAllMocks());

describe('GIF preflight against an independent block scanner', () => {
  it('agrees on every seeded file, and never reaches the native decoder for a refusal', async () => {
    const files = Number(process.env.GIF_MODEL_FILES ?? 400);
    const disagreements: string[] = [];
    let refused = 0;
    let opened = 0;
    for (let seed = 1; seed <= files; seed++) {
      const bytes = generate(seed * 7919);
      const model = scan(bytes);
      const actual = await open(bytes);
      if (model.verdict === 'accept' || model.verdict === 'skip') {
        opened++;
        if (actual.outcome !== 'opened' || actual.image !== 1 || actual.create !== 1)
          disagreements.push(`seed ${seed}: model ${model.verdict}, got ${actual.outcome}`);
      } else {
        refused++;
        const text = REFUSAL_TEXT[model.verdict];
        if (!text || !text.test(actual.outcome) || actual.image !== 0 || actual.create !== 0)
          disagreements.push(
            `seed ${seed}: model ${model.verdict}, got ${actual.outcome} (image ${actual.image}, url ${actual.create})`
          );
      }
    }
    expect(disagreements).toEqual([]);
    // The corpus must exercise both sides, or the comparison proves nothing.
    expect(refused).toBeGreaterThan(files * 0.3);
    expect(opened).toBeGreaterThan(files * 0.3);
  }, 60_000);

  it('agrees on every prefix of a small valid file', async () => {
    const full = assemble(9, 7, 0, [
      [0x21, 0xff, 11, ...ascii('NETSCAPE2.0'), 3, 1, 0, 0, 0],
      graphicsControl(),
      commentBlock(5, 2),
      imageBlock(1, 2, 4, 3, 0, 6, 4),
      imageBlock(0, 0, 9, 7, -1, 2, 255),
    ]);
    const disagreements: string[] = [];
    for (let length = 0; length <= full.length; length++) {
      const bytes = full.slice(0, length);
      const model = scan(bytes);
      const actual = await open(bytes);
      const expectedOpen = model.verdict === 'accept' || model.verdict === 'skip';
      const matches = expectedOpen
        ? actual.outcome === 'opened'
        : REFUSAL_TEXT[model.verdict]?.test(actual.outcome) && actual.image === 0;
      if (!matches) disagreements.push(`prefix ${length}: model ${model.verdict}, got ${actual.outcome}`);
    }
    expect(disagreements).toEqual([]);
  }, 60_000);
});

// ---- the budget edge, on every counted kind --------------------------------------------------------------------

const oneByteBlocks = (count: number) => {
  const out = new Uint8Array(2 * count);
  for (let index = 0; index < count; index++) out.set([1, 0x41], 2 * index);
  return out;
};
const concat = (...parts: Array<number[] | Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const header = (tableBits = -1) => assemble(8, 8, tableBits, [], false);

/** Files whose model count is exactly `counted`, one per shape. */
const SHAPES: Record<string, (counted: number) => Uint8Array> = {
  'image data sub-blocks': (counted) =>
    concat(header(), [0x2c, 0, 0, 0, 0, 8, 0, 8, 0, 0, 2], oneByteBlocks(counted - 3), [0, 0x3b]),
  'image data with a local colour table': (counted) =>
    concat(header(), [0x2c, 0, 0, 0, 0, 8, 0, 8, 0, 0x80, 0, 0, 0, 0, 0, 0, 2], oneByteBlocks(counted - 3), [0, 0x3b]),
  'empty extensions': (counted) => {
    const odd = counted % 2 === 1;
    const empties = odd ? (counted - 1) / 2 : (counted - 4) / 2;
    const body = new Uint8Array(3 * empties);
    for (let index = 0; index < empties; index++) body.set([0x21, 0xfe, 0], 3 * index);
    return concat(header(), body, odd ? [] : [0x21, 0xfe, 1, 0x41, 0], [0x3b]);
  },
  'a thousand tiny frames and a comment': (counted) => {
    const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0x44, 0];
    const frames = new Uint8Array(frame.length * 1000);
    for (let index = 0; index < 1000; index++) frames.set(frame, frame.length * index);
    return concat(header(), frames, [0x21, 0xfe], oneByteBlocks(counted - 1 - 3000 - 2), [0, 0x3b]);
  },
};

describe('GIF preflight: the budget on every counted kind', () => {
  for (const [name, build] of Object.entries(SHAPES)) {
    it(`${name}: the scanner counts exactly the requested blocks, opens at the budget and refuses one more`, async () => {
      const atBudget = build(BLOCK_BUDGET);
      const overBudget = build(BLOCK_BUDGET + 1);
      // The shapes are only meaningful if the independent count matches what they were built to count.
      expect(scan(atBudget)).toEqual({ verdict: 'accept', counted: BLOCK_BUDGET });
      expect(scan(overBudget)).toEqual({ verdict: 'blocks', counted: BLOCK_BUDGET + 1 });

      expect(await open(atBudget)).toEqual({ outcome: 'opened', image: 1, create: 1 });
      const refused = await open(overBudget);
      expect(refused.outcome).toMatch(REFUSAL_TEXT.blocks!);
      expect([refused.image, refused.create]).toEqual([0, 0]);
    }, 30_000);
  }

  it('counts a sub-block before it checks that its payload exists', async () => {
    // The last sub-block claims 5 bytes and has 1, and is the budget-th block: the file is truncated.
    // One more block and it is the budget+1-th: the budget refuses first.
    const truncatedAt = (counted: number) => concat(header(), [0x21, 0xfe], oneByteBlocks(counted - 2), [5, 1]);
    expect(scan(truncatedAt(BLOCK_BUDGET))).toEqual({ verdict: 'sub-block', counted: BLOCK_BUDGET });
    expect(scan(truncatedAt(BLOCK_BUDGET + 1))).toEqual({ verdict: 'blocks', counted: BLOCK_BUDGET + 1 });
    expect((await open(truncatedAt(BLOCK_BUDGET))).outcome).toMatch(REFUSAL_TEXT['sub-block']!);
    expect((await open(truncatedAt(BLOCK_BUDGET + 1))).outcome).toMatch(REFUSAL_TEXT.blocks!);
  }, 30_000);

  it('counts the block it is about to read, even when the file ends there', async () => {
    // Each file ends where a length byte, a label byte or the LZW size byte belongs; the walk has counted
    // `counted` blocks by then. Reading past the end is refused, but the budget is checked first.
    const endsInChain = (counted: number) => concat(header(), [0x21, 0xfe], oneByteBlocks(counted - 1));
    expect(scan(endsInChain(BLOCK_BUDGET))).toEqual({ verdict: 'blocks', counted: BLOCK_BUDGET + 1 });
    expect(scan(endsInChain(BLOCK_BUDGET - 1))).toEqual({ verdict: 'header-boundary', counted: BLOCK_BUDGET });
    expect((await open(endsInChain(BLOCK_BUDGET))).outcome).toMatch(REFUSAL_TEXT.blocks!);
    expect((await open(endsInChain(BLOCK_BUDGET - 1))).outcome).toMatch(REFUSAL_TEXT['header-boundary']!);

    // The same budget edge with a missing LZW size byte and with a missing extension label.
    const endsAtLzwByte = (before: number) =>
      concat(header(), [0x21, 0xfe], oneByteBlocks(before - 3), [0], [0x2c, 0, 0, 0, 0, 8, 0, 8, 0, 0]);
    const endsAtLabel = (before: number) => concat(header(), [0x21, 0xfe], oneByteBlocks(before - 3), [0, 0x21]);
    for (const make of [endsAtLzwByte, endsAtLabel]) {
      // `before` counts the blocks up to and including the introducer that precedes the missing byte.
      expect(scan(make(BLOCK_BUDGET))).toEqual({ verdict: 'header-boundary', counted: BLOCK_BUDGET });
      expect((await open(make(BLOCK_BUDGET))).outcome).toMatch(REFUSAL_TEXT['header-boundary']!);
    }
  }, 30_000);

  it('walks a 256-entry global colour table (size bits 7) and still finds the trailer', async () => {
    const bytes = assemble(8, 8, 7, [imageBlock(0, 0, 2, 2, -1, 3, 255)]);
    expect(scan(bytes).verdict).toBe('accept');
    expect(await open(bytes)).toEqual({ outcome: 'opened', image: 1, create: 1 });
  });

  it('refuses a zero byte where a block introducer belongs instead of reading it as an image block', async () => {
    // Nine bytes follow the zero that would make a valid image descriptor if the zero were taken for 0x2c.
    const bytes = assemble(8, 8, -1, [[0x00, 0, 0, 0, 0, 8, 0, 8, 0, 0, 2, 2, 0x44, 1, 0]]);
    expect(scan(bytes).verdict).toBe('introducer');
    const refused = await open(bytes);
    expect(refused.outcome).toMatch(REFUSAL_TEXT.introducer!);
    expect([refused.image, refused.create]).toEqual([0, 0]);
  });

  it('does not preflight a file shorter than the header, but does refuse a header-sized file with no trailer', async () => {
    const twelve = assemble(8, 8, -1, [], false).slice(0, 12);
    expect((await open(twelve)).outcome).toBe('opened');
    const thirteen = assemble(8, 8, -1, [], false);
    expect(thirteen.length).toBe(13);
    expect((await open(thirteen)).outcome).toMatch(REFUSAL_TEXT.trailer!);
  });
});
