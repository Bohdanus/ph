/**
 * PEWORK-1642 (PEMSG-7147): a file whose sniff, loader import or payload read is still running when the Open lane's provider is
 * torn down spends nothing more on it. `loadDocumentFile` asks its `isWanted` after each wait that comes before an expensive step
 * (the bounded sniff, the dynamic loader import, the full payload read, the decoded raster before its density read), and hands
 * the same predicate to the PSD decoder. A read or decode that has already started is not stopped.
 *
 * Fails if: a loader, decoder or payload read runs for a load that is no longer wanted, the PSD decoder is not given the
 * predicate, a decoded raster that nobody will take is not freed, or a load with no predicate behaves differently.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { loadDocumentFile as LoadDocumentFile } from '../image-load-save-utils.ts';
import type { createOpenDecodeLane as CreateOpenDecodeLane } from '../open-decode-lane.ts';

const { loadAvifFile, loadBmpFile, loadIcoFile, loadPsd, loadTiffFile, validatePsdHeader, imports } = vi.hoisted(
  () => ({
    loadAvifFile: vi.fn(),
    loadBmpFile: vi.fn(),
    loadIcoFile: vi.fn(),
    loadPsd: vi.fn(),
    loadTiffFile: vi.fn(),
    validatePsdHeader: vi.fn(),
    /** How many times each codec module was loaded: its factory runs once per fresh module registry. */
    imports: { psd: 0, tiff: 0, bmp: 0, avif: 0, ico: 0 },
  })
);

// A fresh module registry for each test, so that "no loader was imported" is an observation and not an assumption.
let loadDocumentFile: typeof LoadDocumentFile;
let createOpenDecodeLane: typeof CreateOpenDecodeLane;

const SUPERSEDED = 'The file load was superseded before it was decoded';

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** A file whose bounded sniff and full payload reads the test settles by hand. */
function heldFile(name: string, type = '') {
  const sniff = deferred<ArrayBuffer>();
  const payload = deferred<ArrayBuffer>();
  const file = new File(['x'], name, { type });
  const sliced = vi.spyOn(file, 'slice').mockImplementation(
    () =>
      ({
        arrayBuffer: () => sniff.promise,
      }) as unknown as Blob
  );
  const read = vi.spyOn(file, 'arrayBuffer').mockImplementation(() => payload.promise);
  return { file, sniff, payload, sliced, read };
}

/** True for the first `checks` questions and false from then on: the load is torn down at that wait. */
const wantedFor = (checks: number) => {
  let asked = 0;
  return vi.fn(() => ++asked <= checks);
};

const header = (...values: number[]) => new Uint8Array(values).buffer;
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

beforeEach(async () => {
  for (const mock of [loadAvifFile, loadBmpFile, loadIcoFile, loadPsd, loadTiffFile, validatePsdHeader])
    mock.mockReset();
  for (const key of Object.keys(imports) as Array<keyof typeof imports>) imports[key] = 0;
  vi.resetModules();
  vi.doMock('../psd-utils.ts', () => {
    imports.psd++;
    return { loadPsd, validatePsdHeader };
  });
  vi.doMock('../tiff-utils.ts', () => {
    imports.tiff++;
    return { loadTiffFile };
  });
  vi.doMock('../bmp-utils.ts', () => {
    imports.bmp++;
    return { loadBmpFile };
  });
  vi.doMock('../avif-utils.ts', () => {
    imports.avif++;
    return { loadAvifFile };
  });
  vi.doMock('../ico-utils.ts', () => {
    imports.ico++;
    return { loadIcoFile };
  });
  ({ loadDocumentFile } = await import('../image-load-save-utils.ts'));
  ({ createOpenDecodeLane } = await import('../open-decode-lane.ts'));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a PSD file', () => {
  const psdName = 'design.psd';

  it('is read, validated and decoded with the predicate when it stays wanted', async () => {
    const held = heldFile(psdName);
    const isWanted = vi.fn(() => true);
    const document = { size: { width: 1, height: 1 }, layers: {}, warnings: [] };
    loadPsd.mockResolvedValue(document);

    const loading = loadDocumentFile(held.file, { isWanted });
    held.sniff.resolve(bytes('8BPS'));
    await vi.waitFor(() => expect(held.read).toHaveBeenCalled());
    const buffer = bytes('payload');
    held.payload.resolve(buffer);

    await expect(loading).resolves.toEqual({ fileName: psdName, document });
    expect(validatePsdHeader).toHaveBeenCalledOnce();
    expect(loadPsd).toHaveBeenCalledExactlyOnceWith(buffer, { isWanted });
  });

  it('starts no import, validation, payload read or decode when it is torn down during the sniff', async () => {
    const held = heldFile(psdName);
    const isWanted = vi.fn(() => true);
    const loading = loadDocumentFile(held.file, { isWanted });
    isWanted.mockReturnValue(false);
    held.sniff.resolve(bytes('8BPS'));

    await expect(loading).rejects.toThrow(SUPERSEDED);
    // Not even the loader module was asked for.
    expect(imports.psd).toBe(0);
    expect(validatePsdHeader).not.toHaveBeenCalled();
    expect(held.read).not.toHaveBeenCalled();
    expect(loadPsd).not.toHaveBeenCalled();
  });

  it('reads no payload and decodes nothing when it is torn down while the loader is imported', async () => {
    const held = heldFile(psdName);
    const isWanted = wantedFor(1);
    held.sniff.resolve(bytes('8BPS'));
    held.payload.resolve(bytes('payload'));

    await expect(loadDocumentFile(held.file, { isWanted })).rejects.toThrow(SUPERSEDED);
    expect(imports.psd).toBe(1);
    expect(validatePsdHeader).not.toHaveBeenCalled();
    expect(held.read).not.toHaveBeenCalled();
    expect(loadPsd).not.toHaveBeenCalled();
  });

  it('does not call the decoder when it is torn down while the full payload is being read', async () => {
    const held = heldFile(psdName);
    const isWanted = vi.fn(() => true);
    const loading = loadDocumentFile(held.file, { isWanted });
    held.sniff.resolve(bytes('8BPS'));
    await vi.waitFor(() => expect(held.read).toHaveBeenCalled());
    isWanted.mockReturnValue(false);
    held.payload.resolve(bytes('payload'));

    await expect(loading).rejects.toThrow(SUPERSEDED);
    expect(loadPsd).not.toHaveBeenCalled();
  });

  it('passes the very predicate the caller gave to the decoder, which stops there when it is torn down later', async () => {
    const held = heldFile(psdName);
    const isWanted = vi.fn(() => true);
    loadPsd.mockRejectedValue(new Error('The PSD load was superseded before it was decoded'));
    held.sniff.resolve(bytes('8BPS'));
    held.payload.resolve(bytes('payload'));

    await expect(loadDocumentFile(held.file, { isWanted })).rejects.toThrow('superseded');
    expect(loadPsd.mock.calls[0]![1].isWanted).toBe(isWanted);
  });

  it('behaves as before when no predicate is given: the decoder is called with the buffer alone', async () => {
    const held = heldFile(psdName);
    const buffer = bytes('payload');
    loadPsd.mockResolvedValue({ size: { width: 1, height: 1 }, layers: {}, warnings: [] });
    held.sniff.resolve(bytes('8BPS'));
    held.payload.resolve(buffer);

    await loadDocumentFile(held.file);
    expect(loadPsd).toHaveBeenCalledExactlyOnceWith(buffer);
  });
});

describe.each([
  ['TIFF', loadTiffFile, 'tiff', 'photo.tif', header(0x49, 0x49, 0x2a, 0x00)],
  ['BMP', loadBmpFile, 'bmp', 'photo.bmp', bytes('BM        ')],
  ['AVIF', loadAvifFile, 'avif', 'photo.avif', bytes('xxxxftypavifavifmif1')],
  ['ICO', loadIcoFile, 'ico', 'photo.ico', header(0, 0, 1, 0, 1, 0)],
] as const)('a %s file', (_label, loader, moduleKey, name, signature) => {
  it('passes the file to its loader when it stays wanted', async () => {
    const held = heldFile(name);
    const image = { width: 1, height: 1 } as HTMLImageElement;
    loader.mockResolvedValue(image);
    held.sniff.resolve(signature);

    await expect(loadDocumentFile(held.file, { isWanted: () => true })).resolves.toEqual({ fileName: name, image });
    // Only the ICO loader takes no lifetime check.
    if (moduleKey === 'ico') expect(loader).toHaveBeenCalledExactlyOnceWith(held.file);
    else expect(loader).toHaveBeenCalledExactlyOnceWith(held.file, expect.any(Function));
  });

  it('reaches no loader when it is torn down during the sniff', async () => {
    const held = heldFile(name);
    const isWanted = vi.fn(() => true);
    const loading = loadDocumentFile(held.file, { isWanted });
    isWanted.mockReturnValue(false);
    held.sniff.resolve(signature);

    await expect(loading).rejects.toThrow(SUPERSEDED);
    expect(imports[moduleKey]).toBe(0);
    expect(loader).not.toHaveBeenCalled();
  });

  it('reaches no loader when it is torn down while the loader is imported', async () => {
    const held = heldFile(name);
    held.sniff.resolve(signature);

    await expect(loadDocumentFile(held.file, { isWanted: wantedFor(1) })).rejects.toThrow(SUPERSEDED);
    expect(imports[moduleKey]).toBe(1);
    expect(loader).not.toHaveBeenCalled();
  });
});

describe.each([
  ['a GIF file', 'photo.gif', 'image/gif', 'GIF89a'],
  ['an SVG file', 'photo.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
  ['a raster file', 'photo.custom', 'image/x-custom', 'not a signature'],
])('%s that is torn down during the sniff', (_label, name, type, content) => {
  it('reads nothing more and decodes nothing', async () => {
    const image = vi.spyOn(globalThis, 'Image');
    const reader = vi.spyOn(globalThis, 'FileReader');
    const held = heldFile(name, type);
    const isWanted = vi.fn(() => true);
    const loading = loadDocumentFile(held.file, { isWanted });
    isWanted.mockReturnValue(false);
    held.sniff.resolve(bytes(content));

    await expect(loading).rejects.toThrow(SUPERSEDED);
    // The sniff was the only read: no format preflight, payload read or decode followed it.
    expect(held.sliced).toHaveBeenCalledExactlyOnceWith(0, 64);
    expect(held.read).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });
});

describe('the Open lane with the real loader', () => {
  it('spends nothing after the provider goes away during a held sniff, tells nobody, and frees the custody', async () => {
    const dropped = vi.fn();
    const idle = vi.fn();
    const lane = createOpenDecodeLane((file, isWanted) => loadDocumentFile(file, { isWanted }), {
      dropped,
      busy: vi.fn(),
      started: vi.fn(),
      idle,
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const held = heldFile('design.psd');
      const entered = lane.enter(held.file, () => true);
      await vi.waitFor(() => expect(held.sliced).toHaveBeenCalled());

      lane.unmount();
      // The sniff has been running all along: it is not stopped, and the custody stays with it.
      lane.mount();
      expect(lane.reserve()).toBeNull();
      held.sniff.resolve(bytes('8BPS'));

      await expect(entered).resolves.toBeNull();
      expect(dropped).not.toHaveBeenCalled();
      expect(imports.psd).toBe(0);
      expect(held.read).not.toHaveBeenCalled();
      expect(loadPsd).not.toHaveBeenCalled();
      // The old load has ended and nothing else holds the lane.
      const next = lane.reserve();
      expect(next).not.toBeNull();
      next?.release();
    } finally {
      logged.mockRestore();
    }
  });

  it('serves a load that stays wanted from sniff to decode', async () => {
    const lane = createOpenDecodeLane((file, isWanted) => loadDocumentFile(file, { isWanted }), {
      dropped: vi.fn(),
      busy: vi.fn(),
      started: vi.fn(),
      idle: vi.fn(),
    });
    const document = { size: { width: 1, height: 1 }, layers: {}, warnings: [] };
    loadPsd.mockResolvedValue(document);
    const held = heldFile('design.psd');
    held.sniff.resolve(bytes('8BPS'));
    held.payload.resolve(bytes('payload'));

    const claim = await lane.enter(held.file, () => true);

    expect(claim?.data).toEqual({ fileName: 'design.psd', document });
    claim?.release();
  });
});

describe('a raster file', () => {
  it('frees the decoded image, and reads no density, when it is torn down after the decode', async () => {
    let torndown = false;
    const removeAttribute = vi.fn();
    vi.spyOn(globalThis, 'FileReader').mockImplementation(
      class {
        onload: ((event: { target: { result: string } }) => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL = () => this.onload?.({ target: { result: 'data:image/x-custom;base64,test' } });
      } as unknown as typeof FileReader
    );
    vi.spyOn(globalThis, 'Image').mockImplementation(function (this: HTMLImageElement) {
      const image = this;
      image.width = 1;
      image.height = 1;
      (image as unknown as { removeAttribute: typeof removeAttribute }).removeAttribute = removeAttribute;
      Object.defineProperty(image, 'src', {
        configurable: true,
        get: () => '',
        set: () => {
          // The provider is torn down while the image decodes.
          torndown = true;
          queueMicrotask(() => image.onload?.(new Event('load')));
        },
      });
      return image;
    } as unknown as typeof Image);
    const file = new File(['not a signature'], 'photo.custom', { type: 'image/x-custom' });
    const slices: Array<[number, number | undefined]> = [];
    const slice = file.slice.bind(file);
    vi.spyOn(file, 'slice').mockImplementation((start, end, type) => {
      slices.push([start ?? 0, end]);
      return slice(start, end, type);
    });

    await expect(loadDocumentFile(file, { isWanted: () => !torndown })).rejects.toThrow(SUPERSEDED);

    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    // Nothing read the file for its density after the decode: the reads are the 64-byte sniff and the 33-byte format header.
    expect(slices).toEqual([
      [0, 64],
      [0, 33],
    ]);
  });

  it('keeps the image, and reads its density, when it stays wanted', async () => {
    vi.spyOn(globalThis, 'FileReader').mockImplementation(
      class {
        onload: ((event: { target: { result: string } }) => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL = () => this.onload?.({ target: { result: 'data:image/x-custom;base64,test' } });
      } as unknown as typeof FileReader
    );
    const removeAttribute = vi.fn();
    vi.spyOn(globalThis, 'Image').mockImplementation(function (this: HTMLImageElement) {
      const image = this;
      image.width = 1;
      image.height = 1;
      (image as unknown as { removeAttribute: typeof removeAttribute }).removeAttribute = removeAttribute;
      Object.defineProperty(image, 'src', {
        configurable: true,
        get: () => '',
        set: () => queueMicrotask(() => image.onload?.(new Event('load'))),
      });
      return image;
    } as unknown as typeof Image);
    const file = new File(['not a signature'], 'photo.custom', { type: 'image/x-custom' });

    const loaded = await loadDocumentFile(file, { isWanted: () => true });

    expect(loaded.fileName).toBe('photo.custom');
    expect('image' in loaded && loaded.image).toBeTruthy();
    expect(removeAttribute).not.toHaveBeenCalled();
  });
});

describe.each([
  ['TIFF', loadTiffFile, 'photo.tif', header(0x49, 0x49, 0x2a, 0x00)],
  ['BMP', loadBmpFile, 'photo.bmp', bytes('BM        ')],
  ['AVIF', loadAvifFile, 'photo.avif', bytes('xxxxftypavifavifmif1')],
] as const)('the lifetime check a %s loader is handed', (_label, loader, name, signature) => {
  it('passes while the load is wanted and ends it as superseded once it is not', async () => {
    const held = heldFile(name);
    let wanted = true;
    let check: (() => void) | undefined;
    loader.mockImplementation(async (_file: File, given: () => void) => {
      check = given;
      return { width: 1, height: 1, removeAttribute: vi.fn() } as unknown as HTMLImageElement;
    });
    held.sniff.resolve(signature);

    await loadDocumentFile(held.file, { isWanted: () => wanted });

    expect(() => check!()).not.toThrow();
    wanted = false;
    expect(() => check!()).toThrow(SUPERSEDED);
  });

  it('is not handed over by a load with no predicate: the loader gets the file alone', async () => {
    const held = heldFile(name);
    const image = { width: 1, height: 1 } as HTMLImageElement;
    loader.mockResolvedValue(image);
    held.sniff.resolve(signature);

    await expect(loadDocumentFile(held.file)).resolves.toEqual({ fileName: name, image });
    expect(loader).toHaveBeenCalledExactlyOnceWith(held.file);
  });
});

describe('a load with no predicate', () => {
  it('takes no question and routes a TIFF as before', async () => {
    const held = heldFile('photo.tif');
    const image = { width: 1, height: 1 } as HTMLImageElement;
    loadTiffFile.mockResolvedValue(image);
    held.sniff.resolve(header(0x49, 0x49, 0x2a, 0x00));

    await expect(loadDocumentFile(held.file)).resolves.toEqual({ fileName: 'photo.tif', image });
    expect(loadTiffFile).toHaveBeenCalledExactlyOnceWith(held.file);
  });
});
