import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeAvif, loadAvifFile } from '../avif-utils.ts';

const { decode, encode, init } = vi.hoisted(() => ({
  decode: vi.fn(),
  encode: vi.fn(),
  init: vi.fn((_options: unknown) => Promise.resolve()),
}));
vi.mock('@jsquash/avif', () => ({ decode, encode }));
vi.mock('@jsquash/avif/encode', () => ({ init }));

type StubImage = HTMLImageElement;

let imageStub: StubImage | null = null;
let putImageData: ReturnType<typeof vi.fn<(imageData: ImageData) => void>>;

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

function installImageHarness() {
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
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,decoded');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  decode.mockReset();
  encode.mockReset();
  init.mockReset().mockResolvedValue(undefined);
});

describe('AVIF encoder initialization', () => {
  it('uses the bundled WASM URLs, shares initialization, and retries after failure', async () => {
    vi.resetModules();
    const { ensureAvifEncoderReady } = await import('../avif-utils.ts');
    init.mockRejectedValueOnce(new Error('codec unavailable'));
    const first = ensureAvifEncoderReady();
    expect(ensureAvifEncoderReady()).toBe(first);
    await expect(first).rejects.toThrow('codec unavailable');
    await expect(ensureAvifEncoderReady()).resolves.toBeUndefined();
    expect(init).toHaveBeenCalledTimes(2);
    const options = init.mock.calls[0]?.[0] as unknown as { locateFile: (file: string, prefix: string) => string };
    expect(options.locateFile('avif_enc.wasm', '/wrong/')).toContain('avif_enc.wasm');
    expect(options.locateFile('avif_enc_mt.wasm', '/wrong/')).toContain('avif_enc_mt.wasm');
    expect(options.locateFile('other.data', '/prefix/')).toBe('/prefix/other.data');
  });
});

function canvasOf(width: number, height: number, data: Uint8ClampedArray) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    getImageData: vi.fn(() => ({ data, width, height })),
  } as unknown as CanvasRenderingContext2D);
  return canvas;
}

/**
 * `@jsquash/avif` loads its libavif WASM modules over `fetch`, which jsdom does not
 * implement, so a real AVIF round trip cannot run in this environment. These tests
 * therefore pin the module's public contract instead: which arguments reach the codec,
 * how the codec's return value is turned into a Blob, and how every failure mode of the
 * WASM boundary is surfaced to the caller.
 */
describe('AVIF encoding', () => {
  it('encodes canvas pixels with the AVIF codec', async () => {
    const imageData = { data: new Uint8ClampedArray([255, 0, 0, 255]), width: 1, height: 1 };
    const context = { getImageData: vi.fn(() => imageData) };
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);
    encode.mockResolvedValue(new ArrayBuffer(4));

    const blob = await encodeAvif(canvas);

    expect(encode).toHaveBeenCalledExactlyOnceWith(imageData, { quality: 80 });
    expect(blob.type).toBe('image/avif');
    expect(blob.size).toBe(4);
  });

  it('wraps the codec buffer verbatim so the blob payload equals the encoder output', async () => {
    const payload = new Uint8Array([0, 0, 0, 32, 102, 116, 121, 112, 97, 118, 105, 102]);
    const canvas = canvasOf(2, 1, new Uint8ClampedArray([1, 2, 3, 255, 4, 5, 6, 255]));
    encode.mockResolvedValue(payload.buffer);

    const blob = await encodeAvif(canvas);

    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(payload);
    expect(blob.type).toBe('image/avif');
  });

  it.each([
    { width: 1, height: 1 },
    { width: 1, height: 8 },
    { width: 8, height: 1 },
    { width: 5, height: 3 },
  ])('forwards the full $width x $height pixel buffer for each geometry', async ({ width, height }) => {
    const data = new Uint8ClampedArray(width * height * 4).fill(200);
    const canvas = canvasOf(width, height, data);
    encode.mockResolvedValue(new ArrayBuffer(1));

    await encodeAvif(canvas);

    expect(encode).toHaveBeenCalledExactlyOnceWith({ data, width, height }, { quality: 80 });
  });

  it('propagates an encoder rejection instead of wrapping it in an empty blob', async () => {
    const canvas = canvasOf(1, 1, new Uint8ClampedArray([0, 0, 0, 255]));
    encode.mockRejectedValue(new Error('avif encoder out of memory'));

    await expect(encodeAvif(canvas)).rejects.toThrow('avif encoder out of memory');
  });

  it('rejects when the canvas has no readable 2d context', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);

    await expect(encodeAvif(canvas)).rejects.toThrow('Unable to read canvas pixels');
    expect(encode).not.toHaveBeenCalled();
  });

  it('never reads a zero-sized pixel buffer through the encoder', async () => {
    const canvas = canvasOf(1, 1, new Uint8ClampedArray(0));
    encode.mockResolvedValue(new ArrayBuffer(1));

    await encodeAvif(canvas);

    expect(encode.mock.calls[0][0]).toMatchObject({ width: 1, height: 1 });
  });

  it('refuses a canvas beyond the pixel budget rather than writing a file it cannot reopen', async () => {
    const canvas = canvasOf(10000, 8001, new Uint8ClampedArray(0));

    await expect(encodeAvif(canvas)).rejects.toThrow(
      'AVIF image is too large to save (10000×8001). Maximum is 80000000 pixels.'
    );
    expect(encode).not.toHaveBeenCalled();
  });

  it('refuses an over-budget canvas before it reads a single pixel back out of it', async () => {
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(0), width: 10000, height: 8001 }));
    const canvas = document.createElement('canvas');
    canvas.width = 10000;
    canvas.height = 8001;
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);

    await expect(encodeAvif(canvas)).rejects.toThrow('AVIF image is too large to save');
    expect(getImageData).not.toHaveBeenCalled();
  });

  it('encodes a canvas sitting exactly on the pixel budget, because the check is strictly greater-than', async () => {
    const canvas = canvasOf(10000, 8000, new Uint8ClampedArray(0));
    encode.mockResolvedValue(new ArrayBuffer(1));

    await expect(encodeAvif(canvas)).resolves.toBeInstanceOf(Blob);
    expect(encode).toHaveBeenCalledExactlyOnceWith(
      { data: expect.any(Uint8ClampedArray), width: 10000, height: 8000 },
      { quality: 80 }
    );
  });
});

describe('AVIF encoding when the canvas changes during codec startup', () => {
  /** A canvas whose pixel reads are observable, plus a codec start-up the test resolves by hand. */
  async function deferredStartup(width: number, height: number) {
    vi.resetModules();
    const fresh = await import('../avif-utils.ts');
    let release!: () => void;
    init.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(0), width: canvas.width, height: canvas.height }));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);
    return { canvas, getImageData, release, encodeAvif: fresh.encodeAvif };
  }

  it('refuses a canvas enlarged past the budget while the codec starts, before any pixel is read', async () => {
    const { canvas, getImageData, release, encodeAvif: encodeFresh } = await deferredStartup(10, 10);
    const pending = encodeFresh(canvas);
    const settled = expect(pending).rejects.toThrow(
      'AVIF image is too large to save (10000×8001). Maximum is 80000000 pixels.'
    );
    canvas.width = 10000;
    canvas.height = 8001;
    release();
    await settled;
    expect(getImageData).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  });

  it('refuses a canvas reshaped into an invalid geometry while the codec starts', async () => {
    const { canvas, getImageData, release, encodeAvif: encodeFresh } = await deferredStartup(10, 10);
    const pending = encodeFresh(canvas);
    const settled = expect(pending).rejects.toThrow('AVIF image has invalid dimensions to save (0×10).');
    canvas.width = 0;
    release();
    await settled;
    expect(getImageData).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  });

  it('still encodes a canvas that stays valid across the codec start-up', async () => {
    const { canvas, getImageData, release, encodeAvif: encodeFresh } = await deferredStartup(10, 10);
    encode.mockResolvedValue(new ArrayBuffer(3));
    const pending = encodeFresh(canvas);
    release();
    await expect(pending).resolves.toBeInstanceOf(Blob);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
  });

  it('refuses an initially oversized canvas before the codec is started at all', async () => {
    const { canvas, release, encodeAvif: encodeFresh } = await deferredStartup(10000, 8001);
    await expect(encodeFresh(canvas)).rejects.toThrow('AVIF image is too large to save');
    expect(init).not.toHaveBeenCalled();
    release();
  });
});

describe('AVIF decoding', () => {
  it('hands the file buffer to the codec and rasterises the decoded pixels', async () => {
    installImageHarness();
    const data = new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 128, 9, 9, 9, 255, 8, 8, 8, 0]);
    decode.mockResolvedValue({ data, width: 2, height: 2, colorSpace: 'srgb' });
    const file = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])], { type: 'image/avif' });

    const pending = loadAvifFile(file);
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));

    await expect(pending).resolves.toBe(imageStub);
    const [buffer] = decode.mock.calls[0] as [ArrayBuffer];
    expect(buffer).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(buffer))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const image = putImageData.mock.calls[0][0];
    expect([image.width, image.height]).toEqual([2, 2]);
    expect(Array.from(image.data)).toEqual(Array.from(data));
  });

  it('rejects with a descriptive error when the codec cannot decode the payload', async () => {
    installImageHarness();
    decode.mockResolvedValue(null);
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow('Failed to decode AVIF image');
    expect(putImageData).not.toHaveBeenCalled();
  });

  it('propagates a codec rejection for malformed AVIF data', async () => {
    installImageHarness();
    decode.mockRejectedValue(new Error('Invalid AVIF payload'));
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow('Invalid AVIF payload');
  });

  it('rejects when the codec reports a zero dimension image', async () => {
    installImageHarness();
    decode.mockResolvedValue({ data: new Uint8ClampedArray(0), width: 0, height: 4, colorSpace: 'srgb' });
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    // The budget owns the shape of the geometry as well as its size, so this is refused there
    // and the message names AVIF rather than the generic rasteriser that used to catch it.
    await expect(loadAvifFile(file)).rejects.toThrow('AVIF image has invalid dimensions to open (0×4)');
  });

  it.each([
    { label: 'a negative width', width: -5, height: -3 },
    { label: 'a negative height', width: 4, height: -3 },
    { label: 'a fractional width', width: 4.5, height: 4 },
    { label: 'a fractional height', width: 4, height: 0.5 },
    { label: 'a NaN width', width: Number.NaN, height: 4 },
    { label: 'a NaN height', width: 4, height: Number.NaN },
  ])('rejects $label rather than letting it reach createImageData', async ({ width, height }) => {
    // `width * height > 80000000` is false for every one of these, so before the shape guard the
    // budget waved them all through — and the DOM answered with an `IndexSizeError` naming
    // neither AVIF nor the file the user opened.
    installImageHarness();
    decode.mockResolvedValue({ data: new Uint8ClampedArray(0), width, height, colorSpace: 'srgb' });
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow('AVIF image has invalid dimensions to open');
    expect(putImageData).not.toHaveBeenCalled();
  });

  it('rejects a negative canvas geometry on the save path before the pixels are read', async () => {
    const canvas = document.createElement('canvas');
    // A real canvas clamps a negative assignment, so the negative geometry is injected through
    // the property the budget reads — the same shape a decoded negative takes on the open path.
    Object.defineProperty(canvas, 'width', { value: -5, configurable: true });
    Object.defineProperty(canvas, 'height', { value: -3, configurable: true });
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(0), width: -5, height: -3 }));
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);

    await expect(encodeAvif(canvas)).rejects.toThrow('AVIF image has invalid dimensions to save (-5×-3)');
    expect(getImageData).not.toHaveBeenCalled();
    expect(encode).not.toHaveBeenCalled();
  });

  it('still refuses an over-budget canvas, so the shape guard did not replace the budget', async () => {
    const canvas = canvasOf(10000, 8001, new Uint8ClampedArray(0));

    await expect(encodeAvif(canvas)).rejects.toThrow(
      'AVIF image is too large to save (10000×8001). Maximum is 80000000 pixels.'
    );
  });

  it('rejects a decoded image beyond the pixel budget rather than downscaling it', async () => {
    installImageHarness();
    decode.mockResolvedValue({
      data: new Uint8ClampedArray(0),
      width: 10000,
      height: 8001,
      colorSpace: 'srgb',
    });
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow(
      'AVIF image is too large to open (10000×8001). Maximum is 80000000 pixels.'
    );
    expect(putImageData).not.toHaveBeenCalled();
  });

  it('rejects when the canvas for the decoded image cannot be created', async () => {
    installImageHarness();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    decode.mockResolvedValue({ data: new Uint8ClampedArray(4), width: 1, height: 1, colorSpace: 'srgb' });
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow('Unable to create a canvas for image decoding');
  });

  it('rejects when the browser cannot decode the rasterised AVIF image', async () => {
    installImageHarness();
    decode.mockResolvedValue({ data: new Uint8ClampedArray([1, 2, 3, 255]), width: 1, height: 1, colorSpace: 'srgb' });
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    const pending = loadAvifFile(file);
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onerror!.call(imageStub!, new Event('error'));

    await expect(pending).rejects.toThrow('Failed to decode AVIF image');
  });

  it('rejects when the AVIF codec returns null/undefined for imageData', async () => {
    decode.mockResolvedValue(null);
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow('Failed to decode AVIF image');
  });

  it('rejects when the AVIF codec throws during decode', async () => {
    decode.mockRejectedValue(new Error('WASM module failed to load'));
    const file = new Blob([new Uint8Array([0])], { type: 'image/avif' });

    await expect(loadAvifFile(file)).rejects.toThrow('WASM module failed to load');
  });
});

/**
 * PEWORK-1063: the decoded RGBA must be exactly `width * height * 4` bytes before any canvas is
 * made. The shared rasteriser copies into a zero-filled ImageData, so a short buffer used to
 * succeed with the missing pixels silently transparent black, and a long one failed later with a
 * generic `RangeError` from `TypedArray.set`.
 */
describe('AVIF decoded RGBA length', () => {
  const INVALID_RGBA = 'AVIF image decoded to an invalid RGBA buffer';

  const RASTERISED_MALFORMED = 'loader proceeded to rasterise a malformed buffer';

  /**
   * Every observable step of the rasteriser, so a refusal can be shown to have touched none. A
   * refusal test (the default) also traps the rasteriser's first step, creating the canvas: if the
   * guard regresses, the load rejects at once with RASTERISED_MALFORMED instead of waiting for an
   * Image load the test never fires, so a regression fails fast without any timing margin.
   */
  function installRasterProbe({ allowRaster = false }: { allowRaster?: boolean } = {}) {
    installImageHarness();
    const createImageData = vi.fn((width: number, height: number) => ({
      data: new Uint8ClampedArray(width * height * 4),
      width,
      height,
    }));
    const getContext = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ createImageData, putImageData } as unknown as CanvasRenderingContext2D);
    const toDataURL = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL');
    const createElementUnspied = document.createElement.bind(document);
    const createElement = vi.spyOn(document, 'createElement');
    if (!allowRaster) {
      createElement.mockImplementation(((tagName: string, options?: ElementCreationOptions) => {
        if (tagName.toLowerCase() === 'canvas') throw new Error(RASTERISED_MALFORMED);
        return createElementUnspied(tagName, options);
      }) as typeof document.createElement);
    }
    return {
      expectUntouched() {
        expect(createElement).not.toHaveBeenCalled();
        expect(getContext).not.toHaveBeenCalled();
        expect(createImageData).not.toHaveBeenCalled();
        expect(putImageData).not.toHaveBeenCalled();
        expect(toDataURL).not.toHaveBeenCalled();
        expect(imageStub).toBeNull();
      },
      createImageData,
    };
  }

  const avifFile = () => new Blob([new Uint8Array([0])], { type: 'image/avif' });

  async function resolveDecoded(pending: Promise<HTMLImageElement>) {
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));
    return pending;
  }

  it.each([
    { length: 4, expected: '(4 bytes, expected 8 for 2×1)' },
    { length: 7, expected: '(7 bytes, expected 8 for 2×1)' },
    { length: 9, expected: '(9 bytes, expected 8 for 2×1)' },
    { length: 0, expected: '(0 bytes, expected 8 for 2×1)' },
  ])('refuses a 2×1 decode of $length bytes before any canvas exists', async ({ length, expected }) => {
    const probe = installRasterProbe();
    decode.mockResolvedValue({ data: new Uint8ClampedArray(length).fill(7), width: 2, height: 1, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow(`${INVALID_RGBA} ${expected}.`);
    probe.expectUntouched();
  });

  it('refuses 8 bytes for a 1×1 image (one pixel too many)', async () => {
    const probe = installRasterProbe();
    decode.mockResolvedValue({ data: new Uint8ClampedArray(8), width: 1, height: 1, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow(`${INVALID_RGBA} (8 bytes, expected 4 for 1×1).`);
    probe.expectUntouched();
  });

  it.each([
    { label: 'a Uint8ClampedArray', make: (bytes: number[]) => new Uint8ClampedArray(bytes) },
    { label: 'a Uint8Array', make: (bytes: number[]) => new Uint8Array(bytes) },
    {
      label: 'an offset Uint8Array view into a larger buffer',
      make: (bytes: number[]) => {
        const backing = new Uint8Array(bytes.length + 6).fill(0xee);
        backing.set(bytes, 3);
        return new Uint8Array(backing.buffer, 3, bytes.length);
      },
    },
  ])('rasterises exactly 8 bytes of a 2×1 decode from $label unchanged', async ({ make }) => {
    const probe = installRasterProbe({ allowRaster: true });
    const channels = [255, 0, 1, 254, 17, 128, 64, 0];
    const data = make(channels);
    const before = Array.from(data);
    decode.mockResolvedValue({ data, width: 2, height: 1, colorSpace: 'srgb' });

    const image = await resolveDecoded(loadAvifFile(avifFile()));
    expect(image).toBe(imageStub);

    expect(probe.createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
    expect(putImageData).toHaveBeenCalledTimes(1);
    const written = putImageData.mock.calls[0][0];
    expect([written.width, written.height]).toEqual([2, 1]);
    expect(Array.from(written.data)).toEqual(channels);
    // The decoder's own buffer is not rewritten.
    expect(Array.from(data)).toEqual(before);
  });

  const spoofTag = <T extends object>(value: T, tag: string): T => {
    Object.defineProperty(value, Symbol.toStringTag, { value: tag });
    return value;
  };

  it.each([
    { label: 'an Int8Array of the right length (signed bytes would be clamped, not copied)', data: new Int8Array(8) },
    {
      label: 'a Uint16Array whose own @@toStringTag claims Uint8Array',
      data: spoofTag(new Uint16Array(8), 'Uint8Array'),
    },
    {
      label: 'a Uint16Array whose own @@toStringTag claims Uint8ClampedArray',
      data: spoofTag(new Uint16Array(8), 'Uint8ClampedArray'),
    },
    { label: 'a plain object whose @@toStringTag claims Uint8Array', data: spoofTag({ length: 8 }, 'Uint8Array') },
  ])('refuses $label before any canvas exists', async ({ data }) => {
    const probe = installRasterProbe();
    decode.mockResolvedValue({ data, width: 2, height: 1, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow(`${INVALID_RGBA} (not 8-bit RGBA).`);
    probe.expectUntouched();
  });

  it('lets a geometry error win over a length error', async () => {
    const probe = installRasterProbe();
    decode.mockResolvedValue({ data: new Uint8ClampedArray(3), width: -2, height: 1, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow('AVIF image has invalid dimensions to open (-2×1).');
    probe.expectUntouched();
  });

  it('lets the pixel budget win over a length error', async () => {
    const probe = installRasterProbe();
    decode.mockResolvedValue({ data: new Uint8ClampedArray(4), width: 10000, height: 8001, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow('AVIF image is too large to open (10000×8001).');
    probe.expectUntouched();
  });

  it.each([
    { label: 'an ArrayBuffer', data: new ArrayBuffer(8) },
    { label: 'a plain array', data: [1, 2, 3, 4, 5, 6, 7, 8] },
    { label: 'an array-like object', data: { length: 8 } },
    { label: 'a 16-bit view of the same channel count', data: new Uint16Array(8) },
    { label: 'a 16-bit view of the same byte count', data: new Uint16Array(4) },
    { label: 'a Float32Array', data: new Float32Array(8) },
    { label: 'a DataView', data: new DataView(new ArrayBuffer(8)) },
    { label: 'a Proxy around a Uint8ClampedArray', data: new Proxy(new Uint8ClampedArray(8), {}) },
    { label: 'null', data: null },
  ])('refuses $label as the decoded pixels before any canvas exists', async ({ data }) => {
    const probe = installRasterProbe();
    decode.mockResolvedValue({ data, width: 2, height: 1, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow(`${INVALID_RGBA} (not 8-bit RGBA).`);
    probe.expectUntouched();
  });

  it('measures the real length of a byte view whose length and byteLength lie', async () => {
    const probe = installRasterProbe();
    const data = new Uint8ClampedArray(4);
    Object.defineProperty(data, 'length', { value: 8 });
    Object.defineProperty(data, 'byteLength', { value: 8 });
    decode.mockResolvedValue({ data, width: 2, height: 1, colorSpace: 'srgb' });

    await expect(loadAvifFile(avifFile())).rejects.toThrow(`${INVALID_RGBA} (4 bytes, expected 8 for 2×1).`);
    probe.expectUntouched();
  });

  it('reads the decoder result once, so the geometry it validated is the geometry it rasterises', async () => {
    const probe = installRasterProbe({ allowRaster: true });
    const reads = { data: 0, width: 0, height: 0 };
    const channels = [1, 2, 3, 4, 5, 6, 7, 8];
    const decoded = {
      get data() {
        reads.data += 1;
        return reads.data === 1 ? new Uint8ClampedArray(channels) : new Uint8ClampedArray(64);
      },
      get width() {
        reads.width += 1;
        return reads.width === 1 ? 2 : 4;
      },
      get height() {
        reads.height += 1;
        return reads.height === 1 ? 1 : 4;
      },
      colorSpace: 'srgb',
    };
    decode.mockResolvedValue(decoded);

    const image = await resolveDecoded(loadAvifFile(avifFile()));
    expect(image).toBe(imageStub);

    expect(reads).toEqual({ data: 1, width: 1, height: 1 });
    expect(probe.createImageData).toHaveBeenCalledExactlyOnceWith(2, 1);
    expect(Array.from(putImageData.mock.calls[0][0].data)).toEqual(channels);
  });
});

describe('AVIF encoding error paths', () => {
  it('rejects when the canvas has no 2d context', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);

    await expect(encodeAvif(canvas)).rejects.toThrow('Unable to read canvas pixels');
  });

  it('rejects when the AVIF encoder throws', async () => {
    const canvas = canvasOf(1, 1, new Uint8ClampedArray([0, 0, 0, 255]));
    encode.mockRejectedValue(new Error('AVIF encoding failed'));

    await expect(encodeAvif(canvas)).rejects.toThrow('AVIF encoding failed');
  });
});

describe('AVIF round-trip through the public contract', () => {
  it('re-encodes decoded pixels so an AVIF save/load cycle preserves the geometry', async () => {
    const source = new Uint8ClampedArray([10, 20, 30, 255, 40, 50, 60, 128, 70, 80, 90, 255, 100, 110, 120, 0]);
    const avif = new Uint8Array([0, 0, 0, 32, 102, 116, 121, 112, 97, 118, 105, 102]);
    encode.mockResolvedValue(avif.buffer);
    const saved = await encodeAvif(canvasOf(2, 2, source));
    expect(decode).not.toHaveBeenCalled();
    // Installed after `canvasOf` so the per-canvas getContext spy cannot shadow the
    // prototype spy that `imageDataToImage` relies on.
    installImageHarness();

    decode.mockResolvedValue({ data: source, width: 2, height: 2, colorSpace: 'srgb' });
    const pending = loadAvifFile(new Blob([saved], { type: 'image/avif' }));
    await vi.waitFor(() => expect(imageStub).not.toBeNull());
    imageStub!.onload!.call(imageStub!, new Event('load'));

    await expect(pending).resolves.toBe(imageStub);
    const image = putImageData.mock.calls[0][0];
    expect([image.width, image.height]).toEqual([2, 2]);
    expect(Array.from(image.data)).toEqual(Array.from(source));
  });

  it('keeps the encode quality fixed at 80 across repeated saves', async () => {
    const canvas = canvasOf(1, 1, new Uint8ClampedArray([0, 0, 0, 255]));
    encode.mockResolvedValue(new ArrayBuffer(1));

    await encodeAvif(canvas);
    await encodeAvif(canvas);

    expect(encode).toHaveBeenCalledTimes(2);
    expect(encode.mock.calls.map(([, options]) => options)).toEqual([{ quality: 80 }, { quality: 80 }]);
  });
});

describe('AVIF load lifetime', () => {
  const decoded = { width: 1, height: 1, data: new Uint8ClampedArray([1, 2, 3, 255]) };

  it.each(['before read', 'during read', 'during decode'] as const)(
    'stops further work when superseded %s',
    async (when) => {
      let wanted = when !== 'before read';
      const stale = new Error('superseded');
      const checkWanted = () => {
        if (!wanted) throw stale;
      };
      const blob = new Blob();
      const bytes = new ArrayBuffer(4);
      const read = vi.spyOn(blob, 'arrayBuffer').mockImplementation(async () => {
        if (when === 'during read') wanted = false;
        return bytes;
      });
      decode.mockImplementation(async () => {
        if (when === 'during decode') wanted = false;
        return decoded;
      });
      const raster = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
        throw new Error('unexpected raster work');
      });

      await expect(loadAvifFile(blob, checkWanted)).rejects.toBe(stale);
      expect(read).toHaveBeenCalledTimes(when === 'before read' ? 0 : 1);
      expect(decode).toHaveBeenCalledTimes(when === 'during decode' ? 1 : 0);
      expect(raster).not.toHaveBeenCalled();
    }
  );
});
