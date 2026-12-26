import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAX_CREATABLE_DOCUMENT_PIXELS } from '../raster-utils.ts';
import { loadImageFile } from '../image-load-save-utils.ts';

const MAX_PIXELS = MAX_CREATABLE_DOCUMENT_PIXELS;
const ascii = (value: string) => Uint8Array.from(value, (character) => character.charCodeAt(0));
const u16le = (value: number) => [value & 0xff, (value >>> 8) & 0xff];
const join = (...parts: Array<Uint8Array | number[]>) => Uint8Array.from(parts.flatMap((part) => [...part]));
const asArrayBuffer = (bytes: Uint8Array): ArrayBuffer => {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
};

function subBlocks(data: Uint8Array): number[] {
  const result: number[] = [];
  for (let offset = 0; offset < data.length; offset += 255) {
    const block = data.subarray(offset, Math.min(data.length, offset + 255));
    result.push(block.length, ...block);
  }
  return [...result, 0];
}

function imageFrame(
  x: number,
  y: number,
  width: number,
  height: number,
  options: { localColorTable?: boolean; payload?: Uint8Array } = {}
): Uint8Array {
  const localColorTable = options.localColorTable ?? false;
  const packed = localColorTable ? 0x81 : 0;
  return join(
    [0x2c, ...u16le(x), ...u16le(y), ...u16le(width), ...u16le(height), packed],
    ...(localColorTable ? [new Uint8Array(12)] : []),
    [2],
    options.payload ? subBlocks(options.payload) : [2, 0x44, 0x01, 0]
  );
}

function gif(width: number, height: number, blocks: Uint8Array[], options: { globalColorTable?: boolean } = {}): File {
  const hasGlobalColorTable = options.globalColorTable ?? false;
  const header = join(ascii('GIF89a'), [...u16le(width), ...u16le(height), hasGlobalColorTable ? 0x80 : 0, 0, 0]);
  return new File(
    [header, ...(hasGlobalColorTable ? [new Uint8Array(6)] : []), ...blocks, Uint8Array.of(0x3b)].map(asArrayBuffer),
    'fixture.gif',
    { type: 'image/gif' }
  );
}

function mockImageLoad(width = 8, height = 8) {
  class MockImage {
    width = width;
    height = height;
    onload: ((event: Event) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    private currentSrc = '';

    set src(value: string) {
      this.currentSrc = value;
      queueMicrotask(() => this.onload?.(new Event('load')));
    }

    get src() {
      return this.currentSrc;
    }
  }

  return vi.spyOn(globalThis, 'Image').mockImplementation(MockImage as unknown as typeof Image);
}

afterEach(() => vi.restoreAllMocks());

describe('GIF frame geometry admission', () => {
  it('keeps a small static GIF with a local color table on the existing native path', async () => {
    const file = gif(8, 8, [imageFrame(1, 2, 2, 2, { localColorTable: true })]);
    const image = mockImageLoad();
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:small-gif');
    const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    await expect(loadImageFile(file)).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(file);
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:small-gif');
  });

  it('accepts a frame at the existing document pixel limit without allocating decoded pixels in the test', async () => {
    const frameWidth = 10_000;
    const frameHeight = MAX_PIXELS / frameWidth;
    expect(frameWidth * frameHeight).toBe(MAX_PIXELS);
    const file = gif(1, 1, [imageFrame(0, 0, frameWidth, frameHeight)]);
    const image = mockImageLoad();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:limit-gif');

    await expect(loadImageFile(file)).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
  });

  it('walks an extension payload and offset multi-frame descriptors without mistaking payload bytes for blocks', async () => {
    const extensionPayload = Uint8Array.from({ length: 9_000 }, (_, index) =>
      index % 251 === 0 ? 0x2c : index & 0xff
    );
    const graphicControl = Uint8Array.of(0x21, 0xf9, 0x04, 0, 1, 0, 0, 0);
    const plainText = Uint8Array.from([0x21, 0x01, 0x0c, ...new Uint8Array(12), ...subBlocks(ascii('A'))]);
    const application = Uint8Array.from([
      0x21,
      0xff,
      0x0b,
      ...ascii('NETSCAPE'),
      0x32,
      0x2e,
      0x30,
      0x03,
      0x01,
      0x00,
      0x00,
      0x00,
    ]);
    const file = gif(
      8,
      8,
      [
        graphicControl,
        plainText,
        application,
        Uint8Array.from([0x21, 0xfe, ...subBlocks(extensionPayload)]),
        imageFrame(1, 2, 2, 2),
        graphicControl,
        imageFrame(5, 6, 1, 1, { localColorTable: true }),
      ],
      { globalColorTable: true }
    );
    const image = mockImageLoad();
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:multi-frame-gif');
    const slice = vi.spyOn(file, 'slice');

    await expect(loadImageFile(file)).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(file);
    const ranges = slice.mock.calls.map(([start, end]) => [Number(start), Number(end)]);
    expect(ranges.every(([start, end]) => end - start <= 4 * 1024)).toBe(true);
    expect(ranges).not.toContainEqual([0, file.size]);
  });

  it.each([
    [10_001, 10_000],
    [65_535, 65_535],
  ])('refuses an oversized frame (%i×%i) before constructing an Image or object URL', async (width, height) => {
    expect(width * height).toBeGreaterThan(MAX_PIXELS);
    const file = gif(1, 1, [imageFrame(0, 0, width, height)]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('GIF frame is too large to open');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('finds an oversized later frame after skipping a large extension by checked sub-block lengths', async () => {
    const extensionPayload = Uint8Array.from({ length: 9_000 }, (_, index) => index & 0xff);
    const file = gif(1, 1, [
      Uint8Array.from([0x21, 0xfe, ...subBlocks(extensionPayload)]),
      imageFrame(0, 0, 10_001, 10_000),
    ]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');
    const slice = vi.spyOn(file, 'slice');

    await expect(loadImageFile(file)).rejects.toThrow('GIF frame is too large to open');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
    expect(slice).toHaveBeenCalled();
    expect(slice.mock.calls.every(([start, end]) => Number(end) - Number(start) <= 4 * 1024)).toBe(true);
    expect(slice.mock.calls.map(([start, end]) => [Number(start), Number(end)])).not.toContainEqual([0, file.size]);
  });

  it.each([
    ['one offset frame', [imageFrame(10_000, 10_000, 1, 1)]],
    ['the union of separate offset frames', [imageFrame(10_000, 0, 1, 1), imageFrame(0, 10_000, 1, 1)]],
  ])('refuses an oversized canvas from %s before native decode', async (_label, frames) => {
    const file = gif(1, 1, frames);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('GIF canvas is too large to open (10001×10001)');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('accepts offset frame extents at the existing canvas pixel ceiling', async () => {
    const file = gif(1, 1, [imageFrame(9_999, 9_999, 1, 1)]);
    const image = mockImageLoad();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:limit-offset-gif');

    await expect(loadImageFile(file)).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
  });

  it('includes the logical screen when an offset frame expands the other axis', async () => {
    const file = gif(10_000, 1, [imageFrame(0, 10_000, 1, 1)]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('GIF canvas is too large to open (10000×10001)');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('refuses a truncated global color table before native decode', async () => {
    const file = new File([join(ascii('GIF89a'), [...u16le(8), ...u16le(8), 0x80, 0, 0], [0x3b])], 'truncated.gif', {
      type: 'image/gif',
    });
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('truncated global color table');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('refuses a truncated local color table before native decode', async () => {
    const header = join(ascii('GIF89a'), [...u16le(8), ...u16le(8), 0, 0, 0]);
    const descriptor = Uint8Array.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x80]);
    const file = new File(
      [header, descriptor, Uint8Array.of(0, 0, 0), Uint8Array.of(0x3b)],
      'truncated-local-table.gif',
      {
        type: 'image/gif',
      }
    );
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('truncated local color table');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it.each([
    ['truncated extension data', [0x21, 0xfe, 0x08, 0x2c]],
    ['truncated image descriptor', [0x2c, 1, 0, 1]],
  ])('refuses %s before starting native decode', async (_label, block) => {
    const file = gif(8, 8, [Uint8Array.from(block)]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow();
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it.each([
    ['missing LZW minimum code size', [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]],
    ['missing image data terminator', [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 1, 0x44]],
  ])('refuses %s before starting native decode', async (_label, block) => {
    const file = gif(8, 8, [Uint8Array.from(block)]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow();
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('refuses a zero-sized frame even when its image-data blocks are complete', async () => {
    const file = gif(8, 8, [imageFrame(0, 0, 0, 1)]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('invalid frame dimensions');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('refuses a complete frame when the required GIF trailer is missing', async () => {
    const header = join(ascii('GIF89a'), [...u16le(8), ...u16le(8), 0, 0, 0]);
    const file = new File([asArrayBuffer(header), asArrayBuffer(imageFrame(0, 0, 1, 1))], 'missing-trailer.gif', {
      type: 'image/gif',
    });
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('GIF is missing its trailer');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('opens a large ordinary animation of 55 frames and about 19 MiB in full-size sub-blocks', async () => {
    const frame = imageFrame(0, 0, 8, 8, { payload: new Uint8Array(360_000) });
    const file = gif(
      8,
      8,
      Array.from({ length: 55 }, () => frame)
    );
    expect(file.size).toBeGreaterThan(18.9 * 1024 * 1024);
    const image = mockImageLoad();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:large-animation');
    const slice = vi.spyOn(file, 'slice');

    await expect(loadImageFile(file)).resolves.toMatchObject({ width: 8, height: 8 });
    expect(image).toHaveBeenCalledOnce();
    expect(slice.mock.calls.every(([start, end]) => Number(end) - Number(start) <= 4 * 1024)).toBe(true);
  }, 30_000);

  it('bounds block traversal before native decode', async () => {
    // Empty comment extensions count two blocks each, so these and the trailer are one block over the budget.
    const manyExtensions = new Uint8Array(3 * 524_288);
    for (let offset = 0; offset < manyExtensions.length; offset += 3) manyExtensions.set([0x21, 0xfe, 0], offset);
    const file = gif(1, 1, [manyExtensions]);
    const createUrl = vi.spyOn(URL, 'createObjectURL');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(file)).rejects.toThrow('GIF has too many blocks to inspect');
    expect(createUrl).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  }, 30_000);
});
