import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deflate, gzip } from 'pako';
import { encodeTiff, loadTiffFile } from '../tiff-utils.ts';

const { decode, decodeImage, encodeImage, toRGBA8, readIfd } = vi.hoisted(() => ({
  decode: vi.fn(),
  decodeImage: vi.fn(),
  encodeImage: vi.fn(),
  toRGBA8: vi.fn(),
  readIfd: vi.fn(() => 0),
}));

vi.mock('utif', () => ({
  default: { decode, decodeImage, encodeImage, toRGBA8, _readIFD: readIfd },
}));

function blobFromBytes(bytes: Uint8Array, options?: BlobPropertyBag): Blob {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return new Blob([buffer], options);
}

type StubImage = HTMLImageElement;

let imageStub: StubImage | null = null;
let putImageData: ReturnType<typeof vi.fn<(imageData: ImageData) => void>>;
const originalCanvasToBlobDescriptor = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'toBlob');
const originalCreateObjectURLDescriptor = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectURLDescriptor = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

/**
 * `loadTiffFile` finishes by encoding a bounded PNG Blob and loading it through an object URL.
 * jsdom needs a pixel-capable canvas context and Image stub for this path. The image stub is a
 * real constructor so `new Image()` keeps its type identity.
 */
function recordImage(image: StubImage) {
  imageStub = image;
}

class ImageStub {
  onload: HTMLImageElement['onload'] = null;
  onerror: HTMLImageElement['onerror'] = null;
  src = '';
  constructor() {
    recordImage(this as unknown as HTMLImageElement);
  }
}

function consumeStubSegments(buffer: ArrayBuffer, page: StubIfd) {
  const width = (page.t256 as number[])[0];
  const height = (page.t257 as number[])[0];
  const bits = page.t258 as number[] | undefined;
  const samples = (page.t277 as number[] | undefined)?.[0] ?? 1;
  const bitsPerPixel = bits ? Math.min(32, bits[0]) * bits.length : samples;
  const rowBytes = Math.ceil((width * bitsPerPixel) / 8);
  const target = new Uint8Array(rowBytes * height);
  const rowsPerStrip = Math.min((page.t278 as number[] | undefined)?.[0] ?? height, height);
  const tileWidth = (page.t322 as number[] | undefined)?.[0];
  const tileHeight = (page.t323 as number[] | undefined)?.[0];
  const tiled = tileWidth !== undefined && tileHeight !== undefined;
  const offsets = page[tiled ? 't324' : 't273'] as number[];
  const counts = page[tiled ? 't325' : 't279'] as number[] | undefined;
  const data = new Uint8Array(buffer);
  page.width = width;
  page.height = height;
  page.data = target;
  if (tiled) {
    if (offsets.length !== 1 || tileWidth !== width || tileHeight !== height) {
      throw new Error('The stub supports a single page-sized TIFF tile.');
    }
    decodeWithDecompressor._decompress!(
      page,
      undefined,
      data,
      offsets[0],
      counts?.[0] ?? target.length,
      (page.t259 as number[] | undefined)?.[0] ?? 1,
      target,
      0,
      1
    );
    return;
  }
  for (let index = 0; index < offsets.length; index += 1) {
    const rowCount = Math.min(rowsPerStrip, height - index * rowsPerStrip);
    const expectedBytes = rowBytes * rowCount;
    decodeWithDecompressor._decompress!(
      page,
      undefined,
      data,
      offsets[index],
      counts?.[index] ?? expectedBytes,
      (page.t259 as number[] | undefined)?.[0] ?? 1,
      target,
      index * rowsPerStrip * rowBytes,
      1
    );
  }
}

function installImageHarness() {
  decodeWithDecompressor._decompress ??= vi.fn<StubDecompressor>();
  decodeImage.mockImplementation(consumeStubSegments);
  imageStub = null;
  putImageData = vi.fn<(imageData: ImageData) => void>();
  vi.stubGlobal('Image', ImageStub);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
    createImageData: (width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
    }),
    putImageData,
  } as unknown as CanvasRenderingContext2D);
  Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
    configurable: true,
    value: (callback: BlobCallback) => callback(new Blob(['decoded'], { type: 'image/png' })),
  });
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: () => 'blob:decoded-tiff' });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: () => {} });
}

type StubIfd = { width?: number; height?: number; [key: string]: unknown };
type StubDecompressor = (
  image: StubIfd,
  ifds: unknown,
  data: Uint8Array,
  sourceOffset: number,
  compressedLength: number,
  compression: number,
  target: Uint8Array,
  targetOffset: number,
  fillOrder: number
) => void;
type DecodeWithDecompressor = typeof decode & { _decompress?: StubDecompressor };
const decodeWithDecompressor = decode as DecodeWithDecompressor;

type DeflateSegment = { sourceOffset: number; compressedLength: number; targetOffset: number };

function installDeflateDecodeHarness(input: Uint8Array, width: number, height: number, segments: DeflateSegment[]) {
  void input;
  const target = new Uint8Array(width * height * 4);
  const page: StubIfd = {
    t256: [width],
    t257: [height],
    t258: [8, 8, 8, 8],
    t259: [8],
    t262: [2],
    t338: [2],
    t273: segments.map((segment) => segment.sourceOffset),
    t277: [4],
    t278: [segments.length === height ? 1 : height],
    t279: segments.map((segment) => segment.compressedLength),
  };
  decode.mockReturnValue([page]);
  toRGBA8.mockImplementation((decodedPage: StubIfd) => decodedPage.data as Uint8Array);
  decodeImage.mockImplementation((buffer: ArrayBuffer, decodedPage: StubIfd) => {
    decodedPage.width = width;
    decodedPage.height = height;
    decodedPage.data = target;
    const data = new Uint8Array(buffer);
    for (const segment of segments) {
      decodeWithDecompressor._decompress!(
        decodedPage,
        undefined,
        data,
        segment.sourceOffset,
        segment.compressedLength,
        8,
        target,
        segment.targetOffset,
        1
      );
    }
  });

  const originalDecompress = vi.fn<StubDecompressor>(
    (_image, _ifds, data, sourceOffset, length, compression, target, targetOffset) => {
      if (compression === 1 || (length === target.length && compression !== 32767)) {
        for (let i = 0; i < length; i += 1) {
          target[targetOffset + i] = data[sourceOffset + i];
        }
      }
    }
  );
  decodeWithDecompressor._decompress = originalDecompress;
  return { page, target, originalDecompress };
}

// UTIF calls its hidden decompressor only while decodeImage runs. The production wrapper must
// restore it even when a malformed Deflate stream throws.
afterEach(() => {
  delete decodeWithDecompressor._decompress;
  if (originalCanvasToBlobDescriptor) {
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', originalCanvasToBlobDescriptor);
  } else {
    delete (HTMLCanvasElement.prototype as unknown as { toBlob?: unknown }).toBlob;
  }
  if (originalCreateObjectURLDescriptor) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURLDescriptor);
  } else {
    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
  }
  if (originalRevokeObjectURLDescriptor) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURLDescriptor);
  } else {
    delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
  }
});

describe('TIFF encoding and decoding', () => {
  beforeEach(() => {
    decode.mockReset();
    decodeImage.mockReset();
    encodeImage.mockReset();
    toRGBA8.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('decodes the first TIFF page into a browser image', async () => {
    installImageHarness();
    const page = {
      width: 2,
      height: 1,
      t256: [2],
      t257: [1],
      t258: [8, 8, 8, 8],
      t259: [1],
      t262: [2],
      t338: [2],
      t273: [0],
      t277: [4],
    };
    const rgba = new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]);
    decode.mockReturnValue([page]);
    toRGBA8.mockReturnValue(rgba);

    const pending = loadTiffFile(new Blob([new Uint8Array(8)]));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));

    await expect(pending).resolves.toBe(imageStub);
    expect(decode).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer));
    expect(decodeImage).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer), page);
    expect(toRGBA8).toHaveBeenCalledExactlyOnceWith(page);
    const image = putImageData.mock.calls[0][0];
    expect([image.width, image.height]).toEqual([2, 1]);
    expect(Array.from(image.data)).toEqual(Array.from(rgba));
  });

  it.each([false, true])('stops after the held TIFF payload settles (read fails=%s)', async (fails) => {
    installImageHarness();
    const file = new Blob(['tiff']);
    let finish!: () => void;
    const pending = new Promise<ArrayBuffer>((resolve, reject) => {
      finish = () => (fails ? reject(new Error('read failed')) : resolve(new ArrayBuffer(8)));
    });
    const read = vi.spyOn(file, 'arrayBuffer').mockReturnValue(pending);
    const superseded = new Error('superseded');
    let wanted = true;
    const checkWanted = () => {
      if (!wanted) throw superseded;
    };
    const load = loadTiffFile(file, checkWanted);
    expect(read).toHaveBeenCalledOnce();
    wanted = false;
    finish();
    await expect(load).rejects.toBe(superseded);
    expect(decode).not.toHaveBeenCalled();
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
    expect(putImageData).not.toHaveBeenCalled();
    expect(imageStub).toBeNull();
  });

  it('preserves a wanted payload error without starting the decoder', async () => {
    const file = new Blob(['tiff']);
    const failure = new Error('read failed');
    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(failure);
    await expect(loadTiffFile(file, () => undefined)).rejects.toBe(failure);
    expect(decode).not.toHaveBeenCalled();
  });

  it('never begins the payload read if already superseded', async () => {
    const file = new Blob(['tiff']);
    const read = vi.spyOn(file, 'arrayBuffer');
    const superseded = new Error('superseded');
    await expect(
      loadTiffFile(file, () => {
        throw superseded;
      })
    ).rejects.toBe(superseded);
    expect(read).not.toHaveBeenCalled();
  });

  it('drains PNG encoding without opening a native image when the request ends', async () => {
    installImageHarness();
    decode.mockReturnValue([
      {
        width: 1,
        height: 1,
        t256: [1],
        t257: [1],
        t258: [8],
        t259: [1],
        t262: [1],
        t273: [0],
        t277: [1],
      },
    ]);
    toRGBA8.mockReturnValue(new Uint8Array([1, 2, 3, 255]));
    let finish!: BlobCallback;
    Object.defineProperty(HTMLCanvasElement.prototype, 'toBlob', {
      configurable: true,
      value: (callback: BlobCallback) => {
        finish = callback;
      },
    });
    let wanted = true;
    const superseded = new Error('superseded');
    const load = loadTiffFile(new Blob(['tiff']), () => {
      if (!wanted) throw superseded;
    });
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    wanted = false;
    finish(new Blob(['png']));
    await expect(load).rejects.toBe(superseded);
    expect(imageStub).toBeNull();
  });

  it('unpremultiplies associated RGB alpha before displaying pixels', async () => {
    installImageHarness();
    const page = {
      t256: [1],
      t257: [1],
      t258: [8, 8, 8, 8],
      t259: [1],
      t262: [2],
      t273: [0],
      t277: [4],
      t278: [1],
      t279: [4],
      t338: [1],
    };
    decode.mockReturnValue([page]);
    toRGBA8.mockReturnValue(new Uint8Array([64, 32, 0, 64]));

    const pending = loadTiffFile(new Blob([new Uint8Array(4)]));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual([255, 128, 0, 64]);
  });

  // UTIF normalizes decoded 16-bit samples to little-endian for both source byte orders.
  it.each([
    {
      littleEndian: true,
      samples: new Uint8Array([0xff, 0x00, 0, 0, 0, 0, 0, 0x10]),
    },
    {
      littleEndian: false,
      samples: new Uint8Array([0xff, 0x00, 0, 0, 0, 0, 0, 0x10]),
    },
  ])(
    'unpremultiplies associated RGBA16 samples before conversion (little-endian: $littleEndian)',
    async ({ littleEndian, samples }) => {
      installImageHarness();
      const page = {
        isLE: littleEndian,
        t256: [1],
        t257: [1],
        t258: [16, 16, 16, 16],
        t259: [1],
        t262: [2],
        t273: [0],
        t277: [4],
        t278: [1],
        t279: [samples.length],
        t338: [1],
      };
      decode.mockReturnValue([page]);
      toRGBA8.mockReset();

      const pending = loadTiffFile(blobFromBytes(samples));
      await vi.waitFor(() => expect(imageStub).not.toBeNull());
      imageStub!.onload!.call(imageStub!, new Event('load'));
      await expect(pending).resolves.toBe(imageStub);

      expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual([16, 0, 0, 16]);
      expect(toRGBA8).not.toHaveBeenCalled();
    }
  );

  it('ignores unspecified fourth RGB samples instead of treating them as alpha', async () => {
    installImageHarness();
    const page = {
      t256: [1],
      t257: [1],
      t258: [8, 8, 8, 8],
      t259: [1],
      t262: [2],
      t273: [0],
      t277: [4],
      t278: [1],
      t279: [4],
      t338: [0],
    };
    decode.mockReturnValue([page]);
    toRGBA8.mockReturnValue(new Uint8Array([64, 32, 16, 0]));

    const pending = loadTiffFile(new Blob([new Uint8Array(4)]));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual([64, 32, 16, 255]);
  });

  it('passes the raw file bytes to the decoder rather than a re-wrapped buffer', async () => {
    installImageHarness();
    const payload = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00]);
    const page = {
      width: 1,
      height: 1,
      t256: [1],
      t257: [1],
      t258: [8],
      t259: [1],
      t262: [1],
      t273: [0],
      t277: [1],
    };
    decode.mockReturnValue([page]);
    toRGBA8.mockReturnValue(new Uint8Array([0, 0, 0, 255]));

    const pending = loadTiffFile(blobFromBytes(payload, { type: 'image/tiff' }));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await pending;

    const [buffer] = decode.mock.calls[0] as [ArrayBuffer];
    expect(Array.from(new Uint8Array(buffer))).toEqual(Array.from(payload));
  });

  it('always decodes and converts only the first page of a multi-page TIFF', async () => {
    installImageHarness();
    const first = {
      width: 1,
      height: 1,
      t256: [1],
      t257: [1],
      t258: [8],
      t259: [1],
      t262: [1],
      t273: [0],
      t277: [1],
    };
    const second = { width: 4, height: 4, t256: [4], t257: [4] };
    decode.mockReturnValue([first, second]);
    toRGBA8.mockReturnValue(new Uint8Array([7, 7, 7, 255]));

    const pending = loadTiffFile(new Blob(['tiff']));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(decodeImage).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer), first);
    expect(toRGBA8).toHaveBeenCalledExactlyOnceWith(first);
    expect(putImageData.mock.calls[0][0]).toMatchObject({ width: 1, height: 1 });
  });

  it('uses IFD geometry before decoding the page', async () => {
    installImageHarness();
    // UTIF sets `width`/`height` during `decodeImage`; the IFD dimensions still let us
    // validate the budget before that call.
    const page: { width?: number; height?: number; [key: string]: unknown } = {
      t256: [3],
      t257: [2],
      t258: [8],
      t259: [1],
      t262: [1],
      t273: [0],
      t277: [1],
    };
    decode.mockReturnValue([page]);
    decodeImage.mockImplementation((buffer: ArrayBuffer) => consumeStubSegments(buffer, page));
    toRGBA8.mockReturnValue(new Uint8Array(24));

    const pending = loadTiffFile(new Blob([new Uint8Array(6)]));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(decodeImage.mock.invocationCallOrder[0]).toBeLessThan(toRGBA8.mock.invocationCallOrder[0]);
    expect(putImageData.mock.calls[0][0]).toMatchObject({ width: 3, height: 2 });
  });

  it('rejects when the browser cannot decode the rasterised TIFF', async () => {
    installImageHarness();
    decode.mockReturnValue([
      {
        width: 1,
        height: 1,
        t256: [1],
        t257: [1],
        t258: [8],
        t259: [1],
        t262: [1],
        t273: [0],
        t277: [1],
      },
    ]);
    toRGBA8.mockReturnValue(new Uint8Array([1, 2, 3, 255]));

    const pending = loadTiffFile(new Blob(['tiff']));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onerror!.call(imageStub!, new Event('error'));

    await expect(pending).rejects.toThrow('Failed to decode TIFF image');
  });

  it('revokes the PNG object URL when image construction throws', async () => {
    installImageHarness();
    decode.mockReturnValue([
      {
        t256: [1],
        t257: [1],
        t258: [8],
        t259: [1],
        t262: [1],
        t273: [0],
        t277: [1],
      },
    ]);
    toRGBA8.mockReturnValue(new Uint8Array([1, 2, 3, 255]));
    const createObjectURL = vi.fn(() => 'blob:constructor-failure');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createObjectURL });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeObjectURL });
    vi.stubGlobal(
      'Image',
      class {
        constructor() {
          throw new Error('image constructor failure');
        }
      }
    );

    await expect(loadTiffFile(new Blob(['tiff']))).rejects.toThrow('image constructor failure');
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:constructor-failure');
  });

  it('encodes canvas RGBA pixels as a TIFF blob', async () => {
    const pixels = new Uint8ClampedArray([255, 0, 0, 255]);
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      getImageData: vi.fn(() => ({ data: pixels })),
    } as unknown as CanvasRenderingContext2D);
    const buffer = new ArrayBuffer(4);
    encodeImage.mockReturnValue(buffer);

    const blob = await encodeTiff(canvas);

    expect(encodeImage).toHaveBeenCalledExactlyOnceWith(pixels, 1, 1, { t338: [2] });
    expect(blob.type).toBe('image/tiff');
    expect(blob.size).toBe(4);
  });

  it('requests the whole canvas rectangle from getImageData', async () => {
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(48) }));
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 3;
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);
    encodeImage.mockReturnValue(new ArrayBuffer(48));

    const blob = await encodeTiff(canvas);

    expect(getImageData).toHaveBeenCalledExactlyOnceWith(0, 0, 4, 3);
    expect(encodeImage).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8ClampedArray), 4, 3, { t338: [2] });
    expect(new Uint8Array(await blob.arrayBuffer())).toHaveLength(48);
  });

  it('declares the straight alpha it is given as unassociated, never premultiplied', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([255, 0, 0, 128]) })),
    } as unknown as CanvasRenderingContext2D);
    encodeImage.mockReturnValue(new ArrayBuffer(4));

    await encodeTiff(canvas);

    // UTIF's default IFD sets ExtraSamples (tag 338) to 1 = associated, which tells every
    // reader that multiplies by alpha to do it a second time. `getImageData` is straight
    // alpha, so the file must say 2. The pixels are handed over untouched: it is the
    // declaration that was wrong, not the data.
    const [pixels, , , metadata] = encodeImage.mock.calls[0] as [Uint8ClampedArray, number, number, { t338: number[] }];
    expect(metadata).toEqual({ t338: [2] });
    expect(metadata.t338).not.toEqual([1]);
    expect(Array.from(pixels)).toEqual([255, 0, 0, 128]);
  });

  it('wraps the encoder output verbatim', async () => {
    const buffer = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0xff, 0x00]).buffer;
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
    } as unknown as CanvasRenderingContext2D);
    encodeImage.mockReturnValue(buffer);

    expect(new Uint8Array(await (await encodeTiff(canvas)).arrayBuffer())).toEqual(
      new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0xff, 0x00])
    );
  });

  it('propagates an encoder rejection', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
    } as unknown as CanvasRenderingContext2D);
    encodeImage.mockImplementation(() => {
      throw new Error('tiff encoder rejected the raster');
    });

    await expect(encodeTiff(canvas)).rejects.toThrow('tiff encoder rejected the raster');
  });
});

describe('TIFF Deflate output budget', () => {
  beforeEach(() => {
    decode.mockReset();
    decodeImage.mockReset();
    toRGBA8.mockReset();
  });

  it('streams valid Deflate output into the target and preserves UTIF postprocessing', async () => {
    installImageHarness();
    const pixels = new Uint8Array([10, 20, 30, 40]);
    const stream = deflate(pixels);
    const { originalDecompress } = installDeflateDecodeHarness(stream, 1, 1, [
      { sourceOffset: 0, compressedLength: stream.length, targetOffset: 0 },
    ]);

    const pending = loadTiffFile(blobFromBytes(stream, { type: 'image/tiff' }));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual(Array.from(pixels));
    expect(originalDecompress).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      undefined,
      expect.any(Uint8Array),
      0,
      0,
      1,
      expect.any(Uint8Array),
      0,
      1
    );
  });

  it('rejects gzip-wrapped data for TIFF Deflate', async () => {
    const stream = gzip(new Uint8Array([1, 2, 3, 4]));
    const { target, originalDecompress } = installDeflateDecodeHarness(stream, 1, 1, [
      { sourceOffset: 0, compressedLength: stream.length, targetOffset: 0 },
    ]);

    await expect(loadTiffFile(blobFromBytes(stream, { type: 'image/tiff' }))).rejects.toThrow(
      'Failed to decode TIFF Deflate stream'
    );
    expect(Array.from(target)).toEqual([0, 0, 0, 0]);
    expect(originalDecompress).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('accepts more than 1024 individually bounded Deflate strips', async () => {
    installImageHarness();
    const row = new Uint8Array([1, 2, 3, 4]);
    const stream = deflate(row);
    const rowCount = 1025;
    const input = new Uint8Array(stream.length * rowCount);
    const segments = Array.from({ length: rowCount }, (_, index) => {
      const sourceOffset = index * stream.length;
      input.set(stream, sourceOffset);
      return { sourceOffset, compressedLength: stream.length, targetOffset: index * row.length };
    });
    const { target } = installDeflateDecodeHarness(input, 1, rowCount, segments);

    const pending = loadTiffFile(blobFromBytes(input, { type: 'image/tiff' }));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(Array.from(target.slice(0, 8))).toEqual([1, 2, 3, 4, 1, 2, 3, 4]);
    expect(Array.from(target.slice(-4))).toEqual([1, 2, 3, 4]);
  });

  it('stops an expanding stream before any chunk can exceed its target', async () => {
    const stream = deflate(new Uint8Array([1, 2, 3, 4, 5]));
    const { target, originalDecompress } = installDeflateDecodeHarness(stream, 1, 1, [
      { sourceOffset: 0, compressedLength: stream.length, targetOffset: 0 },
    ]);

    await expect(loadTiffFile(blobFromBytes(stream, { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF Deflate output exceeds its target buffer.'
    );
    expect(Array.from(target)).toEqual([1, 2, 3, 4]);
    expect(originalDecompress).not.toHaveBeenCalled();
    expect(decodeWithDecompressor._decompress).toBe(originalDecompress);
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('rejects equal-length bytes that are not a Deflate stream', async () => {
    const raw = new Uint8Array([9, 8, 7, 6]);
    const { originalDecompress } = installDeflateDecodeHarness(raw, 1, 1, [
      { sourceOffset: 0, compressedLength: raw.length, targetOffset: 0 },
    ]);

    await expect(loadTiffFile(blobFromBytes(raw, { type: 'image/tiff' }))).rejects.toThrow(
      'Failed to decode TIFF Deflate stream'
    );
    expect(originalDecompress).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('rejects a complete Deflate stream that produces too few strip bytes', async () => {
    const shortStream = deflate(new Uint8Array([1, 2, 3]));
    const { originalDecompress } = installDeflateDecodeHarness(shortStream, 1, 1, [
      { sourceOffset: 0, compressedLength: shortStream.length, targetOffset: 0 },
    ]);

    await expect(loadTiffFile(blobFromBytes(shortStream, { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF Deflate output does not match its strip geometry.'
    );
    expect(originalDecompress).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('rejects a truncated stream even when Pako reports no inflate error', async () => {
    const expected = new Uint8Array(100_000).fill(7);
    const completeStream = deflate(expected);
    const truncated = completeStream.subarray(0, completeStream.length - 1);
    const { originalDecompress } = installDeflateDecodeHarness(truncated, 50, 500, [
      { sourceOffset: 0, compressedLength: truncated.length, targetOffset: 0 },
    ]);

    await expect(loadTiffFile(blobFromBytes(truncated, { type: 'image/tiff' }))).rejects.toThrow(
      'Failed to decode TIFF Deflate stream.'
    );
    expect(originalDecompress).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('decodes separately bounded strips into their own remaining target regions', async () => {
    installImageHarness();
    const firstPixels = new Uint8Array([1, 2, 3, 4]);
    const secondPixels = new Uint8Array([5, 6, 7, 8]);
    const firstStream = deflate(firstPixels);
    const secondStream = deflate(secondPixels);
    const input = new Uint8Array(firstStream.length + secondStream.length);
    input.set(firstStream);
    input.set(secondStream, firstStream.length);
    const { originalDecompress } = installDeflateDecodeHarness(input, 1, 2, [
      { sourceOffset: 0, compressedLength: firstStream.length, targetOffset: 0 },
      { sourceOffset: firstStream.length, compressedLength: secondStream.length, targetOffset: 4 },
    ]);

    const pending = loadTiffFile(blobFromBytes(input, { type: 'image/tiff' }));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await expect(pending).resolves.toBe(imageStub);

    expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(originalDecompress).toHaveBeenCalledTimes(2);
    expect(originalDecompress.mock.calls.map((call) => [call[5], call[7]])).toEqual([
      [1, 0],
      [1, 4],
    ]);
  });
});

describe('TIFF error paths', () => {
  beforeEach(() => {
    decode.mockReset();
    decodeImage.mockReset();
    // Reset here too, so the `not.toHaveBeenCalled()` assertions below do not depend on
    // which tests in this describe happened to reach the converter first.
    toRGBA8.mockReset();
  });

  it('rejects files whose first decoded page is missing', async () => {
    decode.mockReturnValue([]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF file contains no image pages'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('rejects files whose first decoded page lacks IFD dimension tags (t256/t257)', async () => {
    // UTIF.decode may return a page object without t256/t257 if the IFD is malformed
    decode.mockReturnValue([{ t258: [8, 8, 8, 8], t277: [4] }]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF image has invalid dimensions'
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty page', {}],
    ['a zero width', { width: 0, height: 1 }],
    ['a zero height', { width: 1, height: 0 }],
  ])('rejects %s', async (_label, page) => {
    decode.mockReturnValue([page]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF image has invalid dimensions'
    );
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('propagates a decoder failure for a malformed TIFF', async () => {
    decode.mockImplementation(() => {
      throw new Error('unknown Dtype');
    });

    await expect(loadTiffFile(new Blob(['not a tiff'], { type: 'image/tiff' }))).rejects.toThrow('unknown Dtype');
  });

  it('rejects encoding when the canvas has no 2d context', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);

    await expect(encodeTiff(canvas)).rejects.toThrow('Unable to read canvas pixels for TIFF encoding');
    expect(encodeImage).not.toHaveBeenCalled();
  });
});

/**
 * A TIFF is a 4-byte signature plus one IFD, so a ~200-byte file can declare 65535×65535.
 * `UTIF.decodeImage` then allocates `height * bytesPerRow`, where a row is
 * `ceil(width * bipp / 8) * 8` bytes and `bipp` is `Math.min(32, t258[0]) * t258.length` —
 * a product the file itself controls, entry by entry. `UTIF.toRGBA8` then allocates
 * `width * height * 4`. Nothing in the path bounds any of it, and a byte budget is the only
 * one of the three that can: a page's pixel count is independent of its bit depth.
 *
 * These pin that the budget is consulted before each allocation, that it bounds bytes and
 * sample counts as well as pixels, that it sits above the largest document the New Image
 * dialog can create, that the encoder obeys the same one, and that it rejects rather than
 * silently downscaling.
 */
describe('TIFF raster byte budget', () => {
  beforeEach(() => {
    decode.mockReset();
    decodeImage.mockReset();
    toRGBA8.mockReset();
    encodeImage.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('rejects negative dimensions before UTIF converts a negative row width to an unsigned allocation', async () => {
    decode.mockReturnValue([{ t256: [-100], t257: [1], t258: [8], t277: [1] }]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF file is malformed: tag t256 values must be safe integers greater than or equal to 1.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'negative BitsPerSample', width: 1000, tags: { t258: [-1, -1, -1, -1], t277: [4] } },
    { label: 'zero BitsPerSample', width: 1000, tags: { t258: [0, 0, 0, 0], t277: [4] } },
    { label: 'negative SamplesPerPixel', width: 1000, tags: { t277: [-1] } },
    {
      label: 'negative CFA strip byte count',
      width: 1,
      tags: { t258: [8, 8, 8, 8], t277: [4], t262: [2], t338: [2], t278: [1], t279: [-1] },
    },
  ])('rejects $label before UTIF can derive an unsigned row allocation', async ({ width, tags }) => {
    decode.mockReturnValue([{ t256: [width], t257: [1], t259: [1], t262: [2], t338: [2], ...tags }]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      /must be (safe integers greater than or equal to 1|positive integers)/
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it('refuses a 65535×65535 header before decodeImage reaches its own allocation', async () => {
    decode.mockReturnValue([{ t256: [65535], t257: [65535] }]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF image is too large to open (65535×65535). Maximum is 200000000 pixels.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('refuses a header whose dimensions only materialise after decodeImage', async () => {
    // utif leaves `width`/`height` unset until `decodeImage` copies them off the IFD, so the
    // IFD is the only place a budget can catch this before the allocation.
    const page: { width?: number; height?: number; [key: string]: unknown } = {
      t256: [40000],
      t257: [40000],
    };
    decode.mockReturnValue([page]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF image is too large to open (40000×40000). Maximum is 200000000 pixels.'
    );
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it.each([
    ['one pixel over the cap', 10000, 20001],
    ['a single absurdly wide page', 1_000_000, 1000],
    ['a square the New Image dialog cannot create', 20000, 20000],
  ])('rejects %s rather than clamping it to fit', async (_label, width, height) => {
    decode.mockReturnValue([{ t256: [width], t257: [height] }]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      /TIFF image is too large to open/
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('requires byte counts for uncompressed images split across multiple strips', async () => {
    decode.mockReturnValue([
      {
        t256: [1],
        t257: [2],
        t258: [8],
        t259: [1],
        t262: [1],
        t273: [0, 1],
        t277: [1],
        t278: [1],
      },
    ]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF file is malformed: multiple strips need byte counts.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  it.each([
    [
      'the largest 8-bit RGBA document the New Image dialog can create',
      {
        width: 10000,
        height: 10000,
        t256: [10000],
        t257: [10000],
        t258: [8, 8, 8, 8],
        t277: [4],
        t259: [8],
        t262: [2],
        t338: [2],
        t273: [0],
        t279: [1],
      },
    ],
    [
      'a 16-bit RGBA page at those dimensions',
      {
        width: 10000,
        height: 10000,
        t256: [10000],
        t257: [10000],
        t258: [16, 16, 16, 16],
        t277: [4],
        t259: [8],
        t262: [2],
        t338: [2],
        t273: [0],
        t279: [1],
      },
    ],
  ])('admits %s through raster preflight without allocating the full test raster', async (_label, ifd) => {
    installImageHarness();
    const page = { ...ifd };
    decode.mockReturnValue([page]);
    decodeImage.mockImplementation(() => {
      throw new Error('reached bounded raster decoder');
    });

    await expect(loadTiffFile(new Blob(['tiff']))).rejects.toThrow('reached bounded raster decoder');
    expect(decodeImage).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer), page);
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('refuses a page at the pixel ceiling when its display pipeline exceeds the TIFF byte budget', async () => {
    decode.mockReturnValue([
      {
        t256: [10000],
        t257: [20000],
        t258: [8],
        t277: [1],
        t259: [1],
        t262: [1],
        t273: [0],
      },
    ]);

    await expect(loadTiffFile(new Blob(['tiff']))).rejects.toThrow(/Decoding it would need more than 1600 MB/);
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('refuses a small page whose bits-per-sample list is the allocation lever', async () => {
    // 1000×1000 is 1/200th of the pixel cap and its decode buffer is 800 MB, a quarter of the
    // byte ceiling, so neither budget refuses it on size. What refuses it is the format: 200
    // BitsPerSample values against 4 samples per pixel is the factor UTIF multiplies the row
    // by at `UTIF.js:116`, and a 510-byte file gets to choose it.
    decode.mockReturnValue([
      { t256: [1000], t257: [1000], t258: new Array(200).fill(32), t277: [4], t259: [1], t262: [2] },
    ]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF file is malformed: it declares 200 bits-per-sample values for 4 samples per pixel.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('refuses a 200M-pixel 16-bit RGBA page whose full decode pipeline exceeds the byte budget', async () => {
    decode.mockReturnValue([
      {
        t256: [10000],
        t257: [20000],
        t258: [16, 16, 16, 16],
        t277: [4],
        t259: [1],
        t262: [2],
        t338: [2],
      },
    ]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF image is too large to open (10000×20000). ' +
        'Decoding it would need more than 1600 MB, over the TIFF budget.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('rejects unsupported CFA photometric data before UTIF enters its camera decoder', async () => {
    decode.mockReturnValue([
      {
        t256: [1000],
        t257: [1000],
        t258: [8],
        t277: [1],
        t259: [1],
        t262: [32803],
        t273: [0],
        t278: [1],
        t279: [2_000_000_000],
      },
    ]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF PhotometricInterpretation 32803 is not supported.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('admits a valid RGB16 page near the byte ceiling without allocating the full test raster', async () => {
    installImageHarness();
    const page = {
      width: 10000,
      height: 12700,
      t256: [10000],
      t257: [12700],
      t258: [16, 16, 16, 16],
      t277: [4],
      t259: [8],
      t262: [2],
      t338: [2],
      t273: [0],
      t279: [1],
    };
    decode.mockReturnValue([page]);
    decodeImage.mockImplementation(() => {
      throw new Error('reached bounded raster decoder');
    });

    await expect(loadTiffFile(new Blob(['tiff']))).rejects.toThrow('reached bounded raster decoder');
    expect(decodeImage).toHaveBeenCalledOnce();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('rejects a valid RGB16 page above the TIFF byte ceiling', async () => {
    decode.mockReturnValue([
      {
        t256: [10000],
        t257: [12800],
        t258: [16, 16, 16, 16],
        t277: [4],
        t259: [1],
        t262: [2],
        t338: [2],
      },
    ]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      /Decoding it would need more than 1600 MB/
    );
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  it('rejects a header whose bit depth is unreadable rather than assuming it is small', async () => {
    // `NaN > ceiling` is false, so an unparseable bit depth has to be refused on its own:
    // a budget that cannot read the value is not evidence of a small image.
    decode.mockReturnValue([
      { t256: [1000], t257: [1000], t258: [NaN, NaN, NaN, NaN], t277: [4], t259: [1], t262: [2] },
    ]);

    await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
      'TIFF file is malformed: tag t258 values must be safe integers greater than or equal to 1.'
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  /**
   * A tiled page is the one shape `predictDecodeBytes` used to miss entirely. `UTIF.decodeImage`
   * allocates the page-sized buffer first and then, in its `t322 != null` branch, a SECOND buffer
   * sized by the *tile* (`Math.ceil(tw*th*bipp/8)`) and copies tile by tile with both live. So the
   * tile buffer is added to the page buffer, not an alternative to it — and a tile is a tag pair,
   * so a ~200-byte file gets to choose its size independently of the page's geometry.
   */
  it('accounts for PNG and browser image buffers before raster decoding', async () => {
    decode.mockReturnValue([
      {
        t256: [20000],
        t257: [10000],
        t258: [1],
        t277: [1],
        t259: [1],
        t262: [1],
        t273: [0],
        t279: [1],
      },
    ]);

    await expect(loadTiffFile(new Blob([new Uint8Array(8)]))).rejects.toThrow(
      /Decoding it would need more than 1600 MB/
    );
    expect(decodeImage).not.toHaveBeenCalled();
  });

  describe('the tile buffer of a tiled page', () => {
    it('refuses a tiled page whose tile buffer alone runs past the byte budget', async () => {
      // 1000×1000 is 1/200th of the pixel cap and its page buffer is 4 MB, so neither the pixel
      // budget nor the page-size prediction touches this. The tile is `ceil(23168² × 4)` =
      // 2,147,024,896 bytes against a 1.6 GB ceiling, and 23168 is the largest legal tile that
      // reaches it. Nothing downstream of the allocation reports an over-budget buffer; UTIF
      // attempts it.
      decode.mockReturnValue([
        {
          t256: [1000],
          t257: [1000],
          t258: [8, 8, 8, 8],
          t277: [4],
          t259: [1],
          t262: [2],
          t338: [2],
          t322: [23168],
          t323: [23168],
        },
      ]);

      await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
        'TIFF image is too large to open (1000×1000). ' +
          'Decoding it would need more than 1600 MB, over the TIFF budget.'
      );
      expect(decodeImage).not.toHaveBeenCalled();
      expect(toRGBA8).not.toHaveBeenCalled();
    });

    it('counts the tile buffer on top of the page buffer rather than against it', async () => {
      // 10000×8000 8-bit RGBA is 320 MB as a page buffer, and an 18000×18000 tile is 1.296 GB as
      // a tile buffer. Either one alone is inside the 1.6 GB ceiling; together they are 1.616 GB.
      // A rule that returned the larger of the two would admit this file.
      decode.mockReturnValue([
        {
          t256: [10000],
          t257: [8000],
          t258: [8, 8, 8, 8],
          t277: [4],
          t259: [1],
          t262: [2],
          t338: [2],
          t322: [18000],
          t323: [18000],
        },
      ]);

      await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
        /Decoding it would need more than 1600 MB/
      );
      expect(decodeImage).not.toHaveBeenCalled();
    });

    it('decodes an ordinary tiled page, because tiles are usually small', async () => {
      // The control for the two cases above: 256×256 tiles over a full-size document is the shape
      // a real tiled TIFF has, and it must not be refused by a rule built for the pathological one.
      installImageHarness();
      const page = {
        width: 16,
        height: 16,
        t256: [16],
        t257: [16],
        t258: [8],
        t277: [1],
        t259: [1],
        t262: [1],
        t322: [16],
        t323: [16],
        t324: [0],
        t325: [256],
      };
      decode.mockReturnValue([page]);
      toRGBA8.mockReturnValue(new Uint8Array(16 * 16 * 4));

      const pending = loadTiffFile(new Blob([new Uint8Array(256)]));
      await vi.waitFor(() => expect(imageStub).not.toBeNull());
      imageStub!.onload!.call(imageStub!, new Event('load'));

      await expect(pending).resolves.toBe(imageStub);
      expect(decodeImage).toHaveBeenCalledExactlyOnceWith(expect.any(ArrayBuffer), page);
    });

    it('refuses a tiled page that declares only half its tile geometry', async () => {
      // `t322` with no `t323` makes `UTIF.decodeImage` read `img["t323"][0]` off `undefined` and
      // throw a TypeError with no mention of TIFF geometry. It has to be refused as an undecidable
      // size instead — which is the same `null` an unreadable bit depth produces, and equally not
      // evidence of a small image. Paired with the 256×256-tile case above, which has both tags.
      decode.mockReturnValue([
        { t256: [1000], t257: [1000], t258: [8, 8, 8, 8], t277: [4], t259: [1], t262: [2], t338: [2], t322: [256] },
      ]);

      await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
        'TIFF file is malformed: TileWidth and TileLength must be declared together.'
      );
      expect(decodeImage).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'a zero tile width', t322: [0], t323: [256] },
      { label: 'a zero tile length', t322: [256], t323: [0] },
      { label: 'both tile axes zero', t322: [0], t323: [0] },
      { label: 'a negative tile width', t322: [-256], t323: [256] },
      { label: 'a negative tile length', t322: [256], t323: [-256] },
    ])('refuses $label, because UTIF divides by it', async ({ t322, t323 }) => {
      decode.mockReturnValue([
        { t256: [1000], t257: [1000], t258: [8, 8, 8, 8], t277: [4], t259: [1], t262: [2], t338: [2], t322, t323 },
      ]);

      const invalidTag = t322[0]! <= 0 ? 't322' : 't323';
      await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
        'TIFF file is malformed: tag ' + invalidTag + ' values must be safe integers greater than or equal to 1.'
      );
      expect(decodeImage).not.toHaveBeenCalled();
      expect(toRGBA8).not.toHaveBeenCalled();
    });

    it.each([
      { label: 'a 1×1 tile', t322: [1], t323: [1] },
      { label: 'a 15×16 tile', t322: [15], t323: [16] },
      { label: 'a 16×15 tile', t322: [16], t323: [15] },
    ])('refuses $label, whose loop count the byte budget cannot see', async ({ t322, t323 }) => {
      // This is the other half of the tiled cost, and it is not bytes. `UTIF.decodeImage`'s loop
      // bound is `ceil(width / tw) × ceil(height / th)`, driven by the page geometry rather than by
      // how many tile offsets the file supplies — so a 10000×10000 page with 1×1 tiles runs it 10⁸
      // times out of a ~200-byte IFD, where 16×16 tiles over the same page run it 3.9 × 10⁵ times.
      // Per-tile work is proportional to the tile area, so the count dominates and the *cheapest*
      // tile to cost is the one that costs the most time. No buffer ceiling can see that.
      decode.mockReturnValue([
        { t256: [10000], t257: [10000], t258: [8, 8, 8, 8], t277: [4], t259: [1], t262: [2], t338: [2], t322, t323 },
      ]);

      await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(/multiples of 16/);
      expect(decodeImage).not.toHaveBeenCalled();
    });

    it('rejects unsupported CFA photometric data before allocating a tile buffer', async () => {
      decode.mockReturnValue([
        {
          t256: [10000],
          t257: [9600],
          t258: [8, 8, 8, 8],
          t277: [4],
          t259: [1],
          t262: [32803],
          t278: [1],
          t279: [125000],
          t322: [8656],
          t323: [8656],
        },
      ]);

      await expect(loadTiffFile(new Blob(['tiff'], { type: 'image/tiff' }))).rejects.toThrow(
        'TIFF PhotometricInterpretation 32803 is not supported.'
      );
      expect(decodeImage).not.toHaveBeenCalled();
      expect(toRGBA8).not.toHaveBeenCalled();
    });
  });

  it('rejects an IFD without geometry tags before decoding the page', async () => {
    decode.mockReturnValue([{ width: 2, height: 1 }]);

    await expect(loadTiffFile(new Blob(['tiff']))).rejects.toThrow('TIFF image has invalid dimensions');
    expect(decodeImage).not.toHaveBeenCalled();
    expect(toRGBA8).not.toHaveBeenCalled();
  });

  describe('the encoder obeys the same budget', () => {
    const canvasOf = (width: number, height: number) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      vi.spyOn(canvas, 'getContext').mockReturnValue({
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width, height })),
      } as unknown as CanvasRenderingContext2D);
      return canvas;
    };

    it('encodes the largest document the New Image dialog can create', async () => {
      encodeImage.mockReturnValue(new ArrayBuffer(4));

      const blob = await encodeTiff(canvasOf(10000, 10000));

      expect(encodeImage).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8ClampedArray), 10000, 10000, {
        t338: [2],
      });
      expect(blob.type).toBe('image/tiff');
    });

    it.each([
      ['one pixel over the cap', 10000, 20001],
      ['a square well past it', 30000, 30000],
    ])('refuses to write %s into a file this build would then refuse to read', async (_label, width, height) => {
      await expect(encodeTiff(canvasOf(width, height))).rejects.toThrow(
        `TIFF image is too large to save (${width}×${height}). Maximum is 200000000 pixels.`
      );
      expect(encodeImage).not.toHaveBeenCalled();
    });

    it('refuses zero-sized canvas dimensions before reading pixels', async () => {
      const getContext = vi.fn();
      const canvas = { width: 0, height: 1, getContext } as unknown as HTMLCanvasElement;

      await expect(encodeTiff(canvas)).rejects.toThrow('TIFF image has invalid dimensions');
      expect(getContext).not.toHaveBeenCalled();
    });

    it('refuses a canvas whose saved TIFF would exceed the decoder reopen budget', async () => {
      const getContext = vi.fn();
      const canvas = { width: 20000, height: 10000, getContext } as unknown as HTMLCanvasElement;

      await expect(encodeTiff(canvas)).rejects.toThrow(
        'TIFF image is too large to save (20000×10000). Saving it would exceed the 1600 MB TIFF reopen budget.'
      );
      expect(getContext).not.toHaveBeenCalled();
      expect(encodeImage).not.toHaveBeenCalled();
    });
  });
});

describe('loadTiffFile raster staging (PEWORK-1280)', () => {
  // A 2x1 raster that starts 4 bytes into a larger buffer, with sentinel bytes on both sides.
  const backing = () => {
    const whole = new Uint8Array([9, 9, 9, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 9]);
    return { whole, rgba: whole.subarray(4, 12) };
  };

  class ImageDataStub {
    readonly data: Uint8ClampedArray;
    readonly width: number;
    readonly height: number;
    constructor(data: Uint8ClampedArray, width: number, height: number) {
      this.data = data;
      this.width = width;
      this.height = height;
    }
  }

  async function open(rgba: Uint8Array, orientation?: number) {
    installImageHarness();
    const page = {
      width: 2,
      height: 1,
      t256: [2],
      t257: [1],
      t258: [8, 8, 8, 8],
      t259: [1],
      t262: [2],
      t273: [0],
      t277: [4],
      t338: [2],
      ...(orientation ? { t274: [orientation] } : {}),
    };
    decode.mockReturnValue([page] as never);
    toRGBA8.mockReturnValue(rgba);
    const createImageData = vi.spyOn(
      HTMLCanvasElement.prototype.getContext('2d') as CanvasRenderingContext2D,
      'createImageData'
    );
    const pending = loadTiffFile(new Blob([new Uint8Array(8)]));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    await pending;
    return { createImageData, put: putImageData.mock.calls[0][0] };
  }

  it('hands an unrotated raster to the canvas without a second JavaScript copy', async () => {
    vi.stubGlobal('ImageData', ImageDataStub);
    const { whole, rgba } = backing();
    const { createImageData, put } = await open(rgba);
    expect(createImageData).not.toHaveBeenCalled();
    expect(put.data.buffer).toBe(whole.buffer);
    expect([put.data.byteOffset, put.data.byteLength, put.width, put.height]).toEqual([4, 8, 2, 1]);
    expect(Array.from(put.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Array.from(whole)).toEqual([9, 9, 9, 9, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9, 9]);
  });

  it('still copies when the platform refuses to wrap the decoded buffer', async () => {
    vi.stubGlobal(
      'ImageData',
      class {
        constructor() {
          throw new TypeError('unsupported');
        }
      }
    );
    const { whole, rgba } = backing();
    const { createImageData, put } = await open(rgba);
    expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
    expect(put.data.buffer).not.toBe(whole.buffer);
    expect(Array.from(put.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('still builds a separate oriented raster for a rotated page', async () => {
    vi.stubGlobal('ImageData', ImageDataStub);
    const { whole, rgba } = backing();
    const { createImageData, put } = await open(rgba, 2);
    expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
    expect(put.data.buffer).not.toBe(whole.buffer);
    expect(Array.from(put.data)).toEqual([5, 6, 7, 8, 1, 2, 3, 4]);
  });

  describe('guards around the staging', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    const stagePage = (rgba: Uint8Array) => {
      installImageHarness();
      // A stub that finishes on its own, so a case that wrongly resolves fails its assertion instead of hanging.
      vi.stubGlobal(
        'Image',
        class {
          onload: (() => void) | null = null;
          onerror: (() => void) | null = null;
          set src(_value: string) {
            queueMicrotask(() => this.onload?.());
          }
        }
      );
      const page: Record<string, unknown> = {
        width: 2,
        height: 1,
        t256: [2],
        t257: [1],
        t258: [8, 8, 8, 8],
        t259: [1],
        t262: [2],
        t273: [0],
        t277: [4],
        t338: [2],
      };
      decode.mockReturnValue([page] as never);
      toRGBA8.mockReturnValue(rgba);
      const createImageData = vi.spyOn(
        HTMLCanvasElement.prototype.getContext('2d') as CanvasRenderingContext2D,
        'createImageData'
      );
      return { page, createImageData };
    };

    it.each([4, 7, 9, 16])('refuses a %i byte raster for a 2x1 page before it is wrapped or copied', async (length) => {
      vi.stubGlobal('ImageData', ImageDataStub);
      const { createImageData } = stagePage(new Uint8Array(length));
      await expect(loadTiffFile(new Blob([new Uint8Array(8)]))).rejects.toThrow(
        'TIFF image conversion produced an invalid RGBA buffer.'
      );
      expect(putImageData).not.toHaveBeenCalled();
      expect(createImageData).not.toHaveBeenCalled();
    });

    it('has released the decoder raster by the time the pixels are handed to the canvas', async () => {
      vi.stubGlobal('ImageData', ImageDataStub);
      const { page } = stagePage(backing().rgba);
      let decoderRasterAtPut: unknown = 'not reached';
      putImageData.mockImplementation(() => {
        decoderRasterAtPut = page.data;
      });
      await loadTiffFile(new Blob([new Uint8Array(8)]));
      expect(decoderRasterAtPut).toBeUndefined();
    });

    it.each([
      ['a wrapped raster', ImageDataStub],
      [
        'a copied raster',
        class {
          constructor() {
            throw new TypeError('unsupported');
          }
        },
      ],
    ])('puts %s at the canvas origin', async (_name, imageData) => {
      vi.stubGlobal('ImageData', imageData);
      stagePage(backing().rgba);
      await loadTiffFile(new Blob([new Uint8Array(8)]));
      expect(putImageData).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ width: 2, height: 1 }), 0, 0);
    });

    it('copies when the platform has no ImageData constructor at all', async () => {
      vi.stubGlobal('ImageData', undefined);
      const { createImageData } = stagePage(backing().rgba);
      await loadTiffFile(new Blob([new Uint8Array(8)]));
      expect(createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
      expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });
  });
});
