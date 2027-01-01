/**
 * PEWORK-1642 (PEMSG-7217): the Open lane's lifetime reaches below `loadDocumentFile`, into the per-format preflights of
 * `loadImageFile`. A file whose header walk, source read or decode is still going when the lane's provider is torn down starts
 * no further read, parse or decode: each preflight asks `isWanted` before its next Blob read (down to each page of a header
 * walk), the SVG source is not parsed or flattened for nobody, and a decoded image that nobody will take is freed and the load
 * ends as superseded. A read or decode that has already started is not stopped. A load with no predicate is asked nothing and
 * reads exactly what it read before.
 *
 * Fails if: a header walk keeps reading after teardown, the SVG source is parsed after teardown, a decoded image of any format
 * is kept for a torn-down load, or a load without a predicate (or one that stays wanted) reads less than before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { loadDocumentFile as LoadDocumentFile, loadImageFile as LoadImageFile } from '../image-load-save-utils.ts';

const { loadAvifFile, loadBmpFile, loadIcoFile, loadTiffFile } = vi.hoisted(() => ({
  loadAvifFile: vi.fn(),
  loadBmpFile: vi.fn(),
  loadIcoFile: vi.fn(),
  loadTiffFile: vi.fn(),
}));

let loadDocumentFile: typeof LoadDocumentFile;
let loadImageFile: typeof LoadImageFile;

const SUPERSEDED = 'The file load was superseded before it was decoded';

beforeEach(async () => {
  for (const mock of [loadAvifFile, loadBmpFile, loadIcoFile, loadTiffFile]) mock.mockReset();
  vi.resetModules();
  vi.doMock('../tiff-utils.ts', () => ({ loadTiffFile }));
  vi.doMock('../bmp-utils.ts', () => ({ loadBmpFile }));
  vi.doMock('../avif-utils.ts', () => ({ loadAvifFile }));
  vi.doMock('../ico-utils.ts', () => ({ loadIcoFile }));
  ({ loadDocumentFile, loadImageFile } = await import('../image-load-save-utils.ts'));
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const restore of restores.splice(0)) restore();
});

const u32be = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const u32le = (value: number) => [value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255];
const ascii = (text: string) => [...text].map((char) => char.charCodeAt(0));
const concat = (...parts: number[][]) => Uint8Array.from(parts.flat());

/**
 * A file whose Blob reads are counted. `onRead` runs when the Nth read starts, which is how a test tears the load down while
 * that read is in flight: the read still ends, and the next question is the one that must stop the walk.
 */
function countedFile(bytes: Uint8Array, name: string, type: string, onRead?: (count: number) => void) {
  const file = new File([bytes.slice().buffer], name, { type });
  const reads: Array<[number, number | undefined]> = [];
  vi.spyOn(file, 'slice').mockImplementation((start, end) => {
    const from = start ?? 0;
    return {
      arrayBuffer: async () => {
        reads.push([from, end]);
        onRead?.(reads.length);
        return bytes.slice(from, end).buffer;
      },
    } as unknown as Blob;
  });
  const whole = vi.fn(async () => bytes.slice().buffer);
  vi.spyOn(file, 'arrayBuffer').mockImplementation(whole);
  return { file, reads, whole };
}

/**
 * The browser's decode, stood in for: object URLs exist, a FileReader answers at once, and an Image "decodes" in a microtask
 * after its `src` is set. `onDecodeStart` runs when the decode begins: that is where a test tears the load down.
 */
const restores: Array<() => void> = [];
function stubNativeDecode(onDecodeStart: () => void = () => undefined) {
  const removeAttribute = vi.fn();
  const defineUrl = (name: 'createObjectURL' | 'revokeObjectURL', value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(URL, name);
    Object.defineProperty(URL, name, { configurable: true, writable: true, value });
    restores.push(() => {
      if (original) Object.defineProperty(URL, name, original);
      else Reflect.deleteProperty(URL, name);
    });
  };
  defineUrl(
    'createObjectURL',
    vi.fn(() => 'blob:x')
  );
  defineUrl('revokeObjectURL', vi.fn());
  vi.spyOn(globalThis, 'FileReader').mockImplementation(
    class {
      onload: ((event: { target: { result: string } }) => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL = () => this.onload?.({ target: { result: 'data:image/png;base64,x' } });
    } as unknown as typeof FileReader
  );
  vi.spyOn(globalThis, 'Image').mockImplementation(function (this: HTMLImageElement) {
    (this as unknown as { removeAttribute: typeof removeAttribute }).removeAttribute = removeAttribute;
    Object.defineProperty(this, 'src', {
      configurable: true,
      get: () => '',
      set: () => {
        onDecodeStart();
        this.width = 1;
        this.height = 1;
        queueMicrotask(() => this.onload?.(new Event('load')));
      },
    });
    return this;
  } as unknown as typeof Image);
  return { removeAttribute };
}

/** A predicate that turns false when the Nth read starts. */
function tornDownAtRead(count: number) {
  const state = { wanted: true };
  return {
    isWanted: vi.fn(() => state.wanted),
    onRead: (read: number) => {
      if (read === count) state.wanted = false;
    },
  };
}

function crc32(bytes: number[]): number[] {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return u32be((crc ^ 0xffffffff) >>> 0);
}

function pngWithChunks(chunks: number): Uint8Array {
  const ihdrBody = [...ascii('IHDR'), ...u32be(1), ...u32be(1), 8, 2, 0, 0, 0];
  const text = (index: number) => [...u32be(4), ...ascii('tEXt'), 65, 66, 67, 48 + (index % 10), 0, 0, 0, 0];
  return concat(
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    [...u32be(13), ...ihdrBody, ...crc32(ihdrBody)],
    ...Array.from({ length: chunks }, (_, index) => text(index)),
    [...u32be(0), ...ascii('IEND'), 0, 0, 0, 0]
  );
}

it('does not submit a native PNG decode when an earlier backing becomes unsettled during preflight', async () => {
  const { openPhysicalScope } = await import('../open-physical-scope.ts');
  const scope = openPhysicalScope();
  const receipt = {};
  let canRetire = false;
  const submitted = vi.fn();
  stubNativeDecode(submitted);
  const { file } = countedFile(pngWithChunks(3), 'photo.png', 'image/png', (read) => {
    if (read === 2) scope.retire(receipt, () => canRetire);
  });
  try {
    await expect(loadDocumentFile(file, { isWanted: () => true })).rejects.toThrow(
      'Physical memory retirement is unsettled'
    );
    expect(submitted).not.toHaveBeenCalled();
  } finally {
    canRetire = true;
    expect(scope.retryUnsettledMemory()).toBe(false);
  }
  const fresh = countedFile(pngWithChunks(3), 'fresh.png', 'image/png').file;
  await expect(loadDocumentFile(fresh, { isWanted: () => true })).resolves.toMatchObject({ fileName: 'fresh.png' });
  expect(submitted).toHaveBeenCalledOnce();
});

function jpegWithSegments(segments: number): Uint8Array {
  const body = new Array<number>(30_000 - 2).fill(0);
  return concat(
    [0xff, 0xd8],
    ...Array.from({ length: segments }, () => [0xff, 0xe1, (30_000 >> 8) & 255, 30_000 & 255, ...body]),
    // Frame header (1x1, one component) and a scan header, so a walk that is allowed to finish does.
    [0xff, 0xc0, 0x00, 0x0b, 8, 0, 1, 0, 1, 1, 1, 0x11, 0],
    [0xff, 0xda, 0x00, 0x08, 1, 1, 0, 0, 0x3f, 0, 0xff, 0xd9]
  );
}

function webpWithJunk(chunks: number): Uint8Array {
  const junk = [...ascii('JUNK'), ...u32le(30_000), ...new Array<number>(30_000).fill(0)];
  const vp8x = [...ascii('VP8X'), ...u32le(10), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  const payloadSize = 4 + vp8x.length + chunks * junk.length;
  return concat(
    [...ascii('RIFF'), ...u32le(payloadSize), ...ascii('WEBP')],
    vp8x,
    ...Array.from({ length: chunks }, () => junk)
  );
}

function gifWithComment(subBlocks: number): Uint8Array {
  const block = [255, ...new Array<number>(255).fill(0x41)];
  return concat(
    [...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0],
    [0x21, 0xfe],
    ...Array.from({ length: subBlocks }, () => block),
    [0, 0x3b]
  );
}

describe('a PNG or JPEG that is not wanted before its first read', () => {
  it.each([
    ['PNG', pngWithChunks(3), 'photo.png', 'image/png'],
    ['JPEG', jpegWithSegments(3), 'photo.jpg', 'image/jpeg'],
  ] as const)('reads nothing at all for a %s', async (_label, bytes, name, type) => {
    const held = countedFile(bytes, name, type);

    await expect(loadImageFile(held.file, undefined, () => false)).rejects.toThrow(SUPERSEDED);

    expect(held.reads).toEqual([]);
  });
});

describe('a PNG whose chunk walk is torn down', () => {
  it('reads no further chunk header once the load is not wanted', async () => {
    const torn = tornDownAtRead(3);
    const held = countedFile(pngWithChunks(60), 'photo.png', 'image/png', torn.onRead);

    await expect(loadImageFile(held.file, undefined, torn.isWanted)).rejects.toThrow(SUPERSEDED);

    // The format sniff (33 bytes), the IHDR chunk header, and one more chunk header that was in flight when the load ended.
    expect(held.reads.length).toBe(3);
  });

  it('walks every chunk when it stays wanted, and when no predicate is given', async () => {
    const wanted = countedFile(pngWithChunks(60), 'photo.png', 'image/png');
    const legacy = countedFile(pngWithChunks(60), 'photo.png', 'image/png');
    const decoded = vi.fn();
    stubNativeDecode(decoded);

    await loadImageFile(wanted.file, undefined, () => true);
    await loadImageFile(legacy.file);

    // 1 header sniff + IHDR + 60 text chunks + IEND.
    expect(wanted.reads.length).toBe(63);
    expect(legacy.reads.length).toBe(63);
    expect(decoded).toHaveBeenCalledTimes(2);
  });
});

describe('a JPEG whose marker walk is torn down', () => {
  it('reads no further page once the load is not wanted, and walks to the scan when it stays wanted', async () => {
    const control = countedFile(jpegWithSegments(30), 'photo.jpg', 'image/jpeg');
    stubNativeDecode();
    await loadImageFile(control.file, undefined, () => true);
    expect(control.reads.length).toBeGreaterThan(8);
    const legacy = countedFile(jpegWithSegments(30), 'photo.jpg', 'image/jpeg');
    await loadImageFile(legacy.file);
    expect(legacy.reads.length).toBe(control.reads.length);

    const torn = tornDownAtRead(4);
    const held = countedFile(jpegWithSegments(30), 'photo.jpg', 'image/jpeg', torn.onRead);
    await expect(loadImageFile(held.file, undefined, torn.isWanted)).rejects.toThrow(SUPERSEDED);
    expect(held.reads.length).toBe(4);
  });
});

describe('a WebP whose chunk walk is torn down', () => {
  it('reads no further page once the load is not wanted, and none at all when it is already gone', async () => {
    const control = countedFile(webpWithJunk(30), 'photo.webp', 'image/webp');
    // Walked to the end, the junk-only file is refused as incomplete, after reading every page.
    await expect(loadImageFile(control.file, undefined, () => true)).rejects.toThrow('incomplete chunk sequence');
    expect(control.reads.length).toBeGreaterThan(8);

    const torn = tornDownAtRead(4);
    const held = countedFile(webpWithJunk(30), 'photo.webp', 'image/webp', torn.onRead);
    await expect(loadImageFile(held.file, undefined, torn.isWanted)).rejects.toThrow(SUPERSEDED);
    expect(held.reads.length).toBe(4);

    // Gone before the preflight begins: after the format sniff nothing is read.
    const gone = tornDownAtRead(1);
    const sniffed = countedFile(webpWithJunk(30), 'photo.webp', 'image/webp', gone.onRead);
    await expect(loadImageFile(sniffed.file, undefined, gone.isWanted)).rejects.toThrow(SUPERSEDED);
    expect(sniffed.reads.length).toBe(1);
  });
});

describe('a GIF whose block walk is torn down', () => {
  it('reads no further page once the load is not wanted', async () => {
    stubNativeDecode();
    const control = countedFile(gifWithComment(400), 'anim.gif', 'image/gif');
    await loadImageFile(control.file, 'image/gif', () => true);
    expect(control.reads.length).toBeGreaterThan(8);
    const legacy = countedFile(gifWithComment(400), 'anim.gif', 'image/gif');
    await loadImageFile(legacy.file, 'image/gif');
    expect(legacy.reads.length).toBe(control.reads.length);

    const torn = tornDownAtRead(4);
    const held = countedFile(gifWithComment(400), 'anim.gif', 'image/gif', torn.onRead);
    await expect(loadImageFile(held.file, 'image/gif', torn.isWanted)).rejects.toThrow(SUPERSEDED);
    expect(held.reads.length).toBe(4);
  });
});

describe('a GIF torn down during its last preflight read', () => {
  it('starts no format sniff for the formats that come after it', async () => {
    const tiny = concat(
      [...ascii('GIF89a'), 1, 0, 1, 0, 0, 0, 0],
      [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0],
      [2, 2, 0x4c, 0x01, 0],
      [0x3b]
    );
    const torn = tornDownAtRead(2);
    const held = countedFile(tiny, 'one.gif', 'image/gif', torn.onRead);

    await expect(loadImageFile(held.file, 'image/gif', torn.isWanted)).rejects.toThrow(SUPERSEDED);

    // The 13-byte descriptor and then the one page that holds the whole file: the walk ends with that read, and the
    // PNG/WebP/JPEG header read must not follow.
    expect(held.reads.length).toBe(2);
  });
});

describe('an SVG whose source read is torn down', () => {
  const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');

  it('is not parsed, flattened or decoded when the load ends during the source read', async () => {
    const state = { wanted: true };
    const held = countedFile(svg, 'drawing.svg', 'image/svg+xml');
    held.whole.mockImplementation(async () => {
      state.wanted = false;
      return svg.slice().buffer;
    });
    const parser = vi.spyOn(globalThis, 'DOMParser');
    const reader = vi.spyOn(globalThis, 'FileReader');
    const image = vi.spyOn(globalThis, 'Image');

    await expect(loadImageFile(held.file, 'image/svg+xml', () => state.wanted)).rejects.toThrow(SUPERSEDED);

    expect(held.whole).toHaveBeenCalledOnce();
    expect(parser).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    expect(image).not.toHaveBeenCalled();
  });

  it('is parsed and loaded as before when it stays wanted, and when no predicate is given', async () => {
    const parser = vi.spyOn(globalThis, 'DOMParser');
    stubNativeDecode();

    await loadImageFile(countedFile(svg, 'drawing.svg', 'image/svg+xml').file, 'image/svg+xml', () => true);
    await loadImageFile(countedFile(svg, 'drawing.svg', 'image/svg+xml').file, 'image/svg+xml');

    expect(parser).toHaveBeenCalledTimes(2);
  });
});

/** A PNG with a `pHYs` chunk (300 ppi) after `chunks` text chunks, so the density scan has chunk headers to walk. */
function pngWithDensityAfter(chunks: number): Uint8Array {
  const png = pngWithChunks(chunks);
  const physBody = [...ascii('pHYs'), ...u32be(11811), ...u32be(11811), 1];
  const phys = [...u32be(9), ...physBody, ...crc32(physBody)];
  const iend = png.length - 12;
  return concat([...png.slice(0, iend)], phys, [...png.slice(iend)]);
}

/** A JPEG that names 300 ppi in its JFIF header, followed by a frame and a scan so the marker walk can finish. */
function jpegWithDensity(): Uint8Array {
  const plain = jpegWithSegments(0);
  const jfif = [0xff, 0xe0, 0, 16, ...ascii('JFIF'), 0, 1, 1, 1, 0x01, 0x2c, 0x01, 0x2c, 0, 0];
  return concat([0xff, 0xd8], jfif, [...plain.slice(2)]);
}

// The first three tests discriminate the scan's lifetime; the last two are regression guards for a load that stays wanted
// and for one with no predicate, which read and answer exactly as before.
describe('the density scan of a PNG or JPEG', () => {
  /** Tears the load down when the Nth read that follows the density scan's 18-byte head read starts (0: at the head read). */
  function densityFile(bytes: Uint8Array, name: string, type: string, tearDownAfter: number | null) {
    const state = { wanted: true };
    let scanning = false;
    let afterHead = 0;
    const held = countedFile(bytes, name, type, (count) => {
      const [from, end] = held.reads[count - 1]!;
      if (from === 0 && end === 18) {
        scanning = true;
        if (tearDownAfter === 0) state.wanted = false;
        return;
      }
      if (!scanning) return;
      afterHead += 1;
      if (afterHead === tearDownAfter) state.wanted = false;
    });
    const headReads = () => held.reads.filter(([from, end]) => from === 0 && end === 18).length;
    const chunkReads = () => held.reads.length - held.reads.findIndex(([from, end]) => from === 0 && end === 18) - 1;
    return { held, state, headReads, chunkReads };
  }

  it('reads no further chunk header once the load is not wanted, frees the image once and ends as superseded', async () => {
    const { held, state, headReads, chunkReads } = densityFile(pngWithDensityAfter(40), 'photo.png', 'image/png', 3);
    const { removeAttribute } = stubNativeDecode();

    await expect(loadDocumentFile(held.file, { isWanted: () => state.wanted })).rejects.toThrow(SUPERSEDED);

    expect(headReads()).toBe(1);
    // Three chunk headers: the one in flight when the load ended finished, and no fourth was started.
    expect(chunkReads()).toBe(3);
    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it('starts no chunk header when the load ends during the head read', async () => {
    const { held, state, chunkReads } = densityFile(pngWithDensityAfter(40), 'photo.png', 'image/png', 0);
    const { removeAttribute } = stubNativeDecode();

    await expect(loadDocumentFile(held.file, { isWanted: () => state.wanted })).rejects.toThrow(SUPERSEDED);

    expect(chunkReads()).toBe(0);
    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it('frees the image once and ends as superseded when only the JFIF head was needed and the load ended meanwhile', async () => {
    const { held, state, headReads } = densityFile(jpegWithDensity(), 'photo.jpg', 'image/jpeg', 0);
    const { removeAttribute } = stubNativeDecode();

    await expect(loadDocumentFile(held.file, { isWanted: () => state.wanted })).rejects.toThrow(SUPERSEDED);

    expect(headReads()).toBe(1);
    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it.each([
    ['PNG', pngWithDensityAfter(40), 'photo.png', 'image/png'],
    ['JPEG', jpegWithDensity(), 'photo.jpg', 'image/jpeg'],
  ] as const)(
    'reads the same and names the resolution for a %s that stays wanted, and for one with no predicate',
    async (_label, bytes, name, type) => {
      const wanted = densityFile(bytes, name, type, null);
      const legacy = densityFile(bytes, name, type, null);
      const { removeAttribute } = stubNativeDecode();

      const withPredicate = await loadDocumentFile(wanted.held.file, { isWanted: () => true });
      const without = await loadDocumentFile(legacy.held.file);

      expect(withPredicate).toMatchObject({ fileName: name, resolution: 300 });
      expect(without).toMatchObject({ fileName: name, resolution: 300 });
      expect(wanted.held.reads).toEqual(legacy.held.reads);
      expect(removeAttribute).not.toHaveBeenCalled();
    }
  );

  it('a PNG that names no density has no resolution property, with a predicate and without one', async () => {
    const held = countedFile(pngWithChunks(5), 'plain.png', 'image/png');
    const legacy = countedFile(pngWithChunks(5), 'plain.png', 'image/png');
    stubNativeDecode();

    expect(await loadDocumentFile(held.file, { isWanted: () => true })).not.toHaveProperty('resolution');
    expect(await loadDocumentFile(legacy.file)).not.toHaveProperty('resolution');
  });
});

describe('a decoded image that nobody will take any more', () => {
  const imageWithSpy = () => {
    const removeAttribute = vi.fn();
    return { removeAttribute, image: { width: 1, height: 1, removeAttribute } as unknown as HTMLImageElement };
  };

  it.each([true, false])('keeps an AVIF codec rejection only while wanted: %s', async (wanted) => {
    const { file } = countedFile(Uint8Array.from(ascii('xxxxftypavifavifmif1')), 'photo.avif', 'image/avif');
    const codecError = new Error('AVIF codec rejected');
    let interested = true;
    loadAvifFile.mockImplementation(async (_file, checkWanted: () => void) => {
      checkWanted();
      interested = wanted;
      throw codecError;
    });

    await expect(loadDocumentFile(file, { isWanted: () => interested })).rejects.toThrow(
      wanted ? codecError.message : SUPERSEDED
    );
  });

  it.each([true, false])('keeps a BMP read failure only while the caller remains current: %s', async (wanted) => {
    const { file } = countedFile(Uint8Array.from(ascii('BM        ')), 'photo.bmp', 'image/bmp');
    const readError = new Error('BMP read failed');
    let interested = true;
    loadBmpFile.mockImplementation(async (_file, checkWanted: () => void) => {
      checkWanted();
      interested = wanted;
      throw readError;
    });

    await expect(loadDocumentFile(file, { isWanted: () => interested })).rejects.toThrow(
      wanted ? readError.message : SUPERSEDED
    );
  });

  it.each([
    ['TIFF', loadTiffFile, 'photo.tif', 'image/tiff', Uint8Array.from([0x49, 0x49, 0x2a, 0x00])],
    ['BMP', loadBmpFile, 'photo.bmp', 'image/bmp', Uint8Array.from(ascii('BM        '))],
    ['AVIF', loadAvifFile, 'photo.avif', 'image/avif', Uint8Array.from(ascii('xxxxftypavifavifmif1'))],
    ['ICO', loadIcoFile, 'photo.ico', 'image/x-icon', Uint8Array.from([0, 0, 1, 0, 1, 0])],
  ] as const)(
    'is freed and the load ends as superseded for a %s loader',
    async (_label, loader, name, type, signature) => {
      const held = countedFile(signature, name, type);
      const { image, removeAttribute } = imageWithSpy();
      const state = { wanted: true };
      loader.mockImplementation(async () => {
        state.wanted = false;
        return image;
      });

      await expect(loadDocumentFile(held.file, { isWanted: () => state.wanted })).rejects.toThrow(SUPERSEDED);

      expect(loader).toHaveBeenCalledOnce();
      expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    }
  );

  it.each([
    ['GIF', 'anim.gif', 'image/gif', gifWithComment(2)],
    [
      'SVG',
      'drawing.svg',
      'image/svg+xml',
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
    ],
  ] as const)('is freed and the load ends as superseded for a %s decode', async (_label, name, type, bytes) => {
    const held = countedFile(bytes, name, type);
    const state = { wanted: true };
    // The provider is torn down while the image decodes.
    const { removeAttribute } = stubNativeDecode(() => {
      state.wanted = false;
    });

    await expect(loadDocumentFile(held.file, { isWanted: () => state.wanted })).rejects.toThrow(SUPERSEDED);

    expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
  });

  it('is kept when the load stays wanted', async () => {
    const held = countedFile(Uint8Array.from([0x49, 0x49, 0x2a, 0x00]), 'photo.tif', 'image/tiff');
    const { image, removeAttribute } = imageWithSpy();
    loadTiffFile.mockResolvedValue(image);

    await expect(loadDocumentFile(held.file, { isWanted: () => true })).resolves.toEqual({
      fileName: 'photo.tif',
      image,
    });
    expect(removeAttribute).not.toHaveBeenCalled();
  });
});

/**
 * Controls adapted from PR158 (PEWORK-1698, exact head 878e1a0d44f3abc896e430b03680f6d32380b6c1) to the density contract that
 * is on main: a stopped scan answers null and the load asks once more afterwards. They hold one density read open with a
 * deferred promise, which the immediate-toggle tests above cannot do.
 */
describe('a density read that is still in flight when the load ends', () => {
  function pngWithResolution() {
    const png = pngWithChunks(3);
    const phys = [...ascii('pHYs'), ...u32be(11811), ...u32be(11811), 1];
    return concat([...png.subarray(0, -12)], [...u32be(9), ...phys, ...crc32(phys)], [...png.subarray(-12)]);
  }

  it.each([
    { start: 0, end: 18, rejectRead: false },
    { start: 33, end: 54, rejectRead: false },
    { start: 81, end: 102, rejectRead: false },
    { start: 81, end: 102, rejectRead: true },
  ])(
    'frees nothing until that read settles, then ends as superseded and frees once (read at byte $start, reject=$rejectRead)',
    async (held) => {
      const decode = vi.fn();
      const { removeAttribute } = stubNativeDecode(decode);
      const { file, reads } = countedFile(pngWithResolution(), 'photo.png', 'image/png');
      let settle!: () => void;
      const pending = new Promise<void>((resolve) => {
        settle = resolve;
      });
      let started!: () => void;
      const reading = new Promise<void>((resolve) => {
        started = resolve;
      });
      const slice = vi.mocked(file.slice).getMockImplementation()!;
      vi.mocked(file.slice).mockImplementation((start, end) => {
        const part = slice(start, end);
        if (start !== held.start || end !== held.end) return part;
        return {
          arrayBuffer: async () => {
            started();
            await pending;
            if (held.rejectRead) throw new Error('density read failed');
            return part.arrayBuffer();
          },
        } as Blob;
      });

      let wanted = true;
      const loading = loadDocumentFile(file, { isWanted: () => wanted });
      // Race with completion so a regression that skips the density read fails instead of hanging the test.
      await Promise.race([
        reading,
        loading.then(() => {
          throw new Error('density was never read');
        }),
      ]);
      expect(decode).toHaveBeenCalledOnce();
      wanted = false;
      // The read that started cannot be stopped, so nothing is released while it is still out.
      expect(removeAttribute).not.toHaveBeenCalled();
      const readsBefore = reads.length;
      settle();
      await expect(loading).rejects.toThrow(SUPERSEDED);
      // The held read finishes (or fails) and no read starts after it.
      expect(reads.length - readsBefore).toBe(held.rejectRead ? 0 : 1);
      expect(removeAttribute).toHaveBeenCalledExactlyOnceWith('src');
    }
  );

  it.each([
    { predicate: true, rejectRead: false },
    { predicate: true, rejectRead: true },
    { predicate: false, rejectRead: false },
    { predicate: false, rejectRead: true },
  ])(
    'keeps a wanted image whether the density read succeeds or fails (predicate given: $predicate, reject: $rejectRead)',
    async ({ predicate, rejectRead }) => {
      const { removeAttribute } = stubNativeDecode();
      const { file } = countedFile(pngWithResolution(), 'photo.png', 'image/png');
      if (rejectRead) {
        const slice = vi.mocked(file.slice).getMockImplementation()!;
        vi.mocked(file.slice).mockImplementation((start, end) =>
          start === 0 && end === 18
            ? ({
                arrayBuffer: async () => {
                  throw new Error('density read failed');
                },
              } as unknown as Blob)
            : slice(start, end)
        );
      }

      const result = await loadDocumentFile(file, predicate ? { isWanted: () => true } : undefined);

      if (!('image' in result)) throw new Error('Expected a decoded raster');
      expect(result.image?.removeAttribute).toBe(removeAttribute);
      expect(result.resolution).toBe(rejectRead ? undefined : 300);
      expect(removeAttribute).not.toHaveBeenCalled();
    }
  );
});
