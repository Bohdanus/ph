/**
 * Pins gaps found by the independent review of 24 Dec 2026 for PEWORK-1125 (e62f7ac9b) and PEWORK-1152 (a541b3e60, f77e03d7b).
 *
 * Edges of the GIF preflight that the landed gif-frame-admission.test.ts and signatures tests leave open. Mutants this kills (ids are the review's):
 *   GO04 file.type no longer marks a file as a GIF (only the detected MIME and the extension were exercised),
 *   GO08 GIF87a no longer preflighted,
 *   GO15 block budget `>` -> `>=`, GO17 block budget off by one (the budget is pinned nowhere at its edge),
 *   GO31 an unknown block introducer is accepted,
 *   GO42 the canvas union forgets the logical screen HEIGHT (the width variant, GO41, is covered),
 *   GO50 the local colour table size mask (only a 2-entry table is exercised).
 * Not killed, and why (equivalent in verdict, they change the message of a refusal that happens anyway):
 *   GO19, GO20 (sub-block end vs file size), GO25, GO51 (colour table end vs file size).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadImageFile } from '../image-load-save-utils.ts';

const ascii = (value: string) => Array.from(value, (character) => character.charCodeAt(0));
const u16 = (value: number) => [value & 0xff, (value >>> 8) & 0xff];

/** Header (13 bytes), optional blocks, trailer. */
function gifBytes(
  width: number,
  height: number,
  body: number[] | Uint8Array,
  signature = 'GIF89a',
  trailer = true
): Uint8Array {
  const head = [...ascii(signature), ...u16(width), ...u16(height), 0, 0, 0];
  const out = new Uint8Array(head.length + body.length + (trailer ? 1 : 0));
  out.set(head, 0);
  out.set(body, head.length);
  if (trailer) out[out.length - 1] = 0x3b;
  return out;
}

const file = (bytes: Uint8Array, name = 'fixture.gif', type = 'image/gif') =>
  new File([bytes as BlobPart], name, { type });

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
  const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:edge-gif');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  return { image, create };
}

afterEach(() => vi.restoreAllMocks());

/** One image block: x, y, w, h, optional local table of 2^(size+1) entries, LZW code size, one data sub-block. */
function frame(x: number, y: number, width: number, height: number, localTableSizeBits?: number): number[] {
  const packed = localTableSizeBits === undefined ? 0 : 0x80 | localTableSizeBits;
  const table = localTableSizeBits === undefined ? [] : new Array(3 * 2 ** (localTableSizeBits + 1)).fill(0);
  return [0x2c, ...u16(x), ...u16(y), ...u16(width), ...u16(height), packed, ...table, 2, 2, 0x44, 0x01, 0];
}

/** A comment extension of `subBlocks` one-byte sub-blocks: introducer + subBlocks + terminator + trailer = subBlocks + 3 counted blocks. */
function commentExtension(subBlocks: number): number[] {
  const body = [0x21, 0xfe];
  for (let index = 0; index < subBlocks; index++) body.push(1, 0x41);
  body.push(0);
  return body;
}

describe('GIF preflight: what marks a file as a GIF', () => {
  it('preflights a file that only its media type says is a GIF (no .gif name, no detected type)', async () => {
    const oversized = gifBytes(10_001, 10_000, []);
    const { image, create } = mockImageLoad();
    await expect(loadImageFile(file(oversized, 'upload', 'image/gif'))).rejects.toThrow(
      'GIF image is too large to open (10001×10000)'
    );
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('preflights GIF87a as well as GIF89a', async () => {
    const { image, create } = mockImageLoad();
    await expect(loadImageFile(file(gifBytes(10_001, 10_000, [], 'GIF87a')))).rejects.toThrow(
      'GIF image is too large to open (10001×10000)'
    );
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('GIF preflight: the block budget is exactly 1,048,576', () => {
  it('opens a GIF that uses exactly 1,048,576 counted blocks', async () => {
    const bytes = gifBytes(8, 8, commentExtension(1_048_573)); // 1 introducer + 1,048,573 sub-blocks + 1 terminator + 1 trailer
    const { image, create } = mockImageLoad();
    await expect(loadImageFile(file(bytes))).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
  }, 30_000);

  it('refuses a GIF that uses 1,048,577 counted blocks, before any URL or Image exists', async () => {
    const bytes = gifBytes(8, 8, commentExtension(1_048_574));
    const { image, create } = mockImageLoad();
    await expect(loadImageFile(file(bytes))).rejects.toThrow('GIF has too many blocks to inspect');
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  }, 30_000);
});

describe('GIF preflight: block structure', () => {
  it('refuses an unknown block introducer by name', async () => {
    const { image, create } = mockImageLoad();
    await expect(loadImageFile(file(gifBytes(8, 8, [0x05])))).rejects.toThrow('GIF has an invalid block introducer');
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('walks a 256-entry local colour table (size bits 7) and still finds the trailer', async () => {
    const bytes = gifBytes(8, 8, frame(0, 0, 2, 2, 7));
    const { image } = mockImageLoad();
    await expect(loadImageFile(file(bytes))).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
  });

  it('adds the logical screen height to the canvas union: a 10000 x 10000 screen plus a 1 x 1 frame at x = 10000 is refused', async () => {
    const bytes = gifBytes(10_000, 10_000, frame(10_000, 0, 1, 1));
    const { image, create } = mockImageLoad();
    await expect(loadImageFile(file(bytes))).rejects.toThrow('GIF canvas is too large to open (10001×10000)');
    expect(image).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });
});
