/**
 * PEWORK-313: the PNG importer admits a file on the size its IHDR header declares (checked, capped at
 * MAX_CREATABLE_DOCUMENT_PIXELS = 100,000,000), then hands the bytes to the browser decoder. After the decode it checks
 * only the GENERIC limits on whatever the decoder reports (`naturalWidth || width`, finite, positive, under the cap). It
 * never compares the decoded size with the size that was admitted, and it falls back to the CSS/layout `width`/`height`
 * when the intrinsic size is 0. So an image whose decoded size differs from its admitted header, or whose intrinsic size
 * is missing, is accepted as long as the number it reports passes the generic cap.
 *
 * Passing tests are controls that hold today (matching sizes open; refusals before decode; generic over-cap and zero
 * refusals; a JPEG is not subject to a PNG comparison; decode error; a PNG carrying an eXIf chunk that decodes with
 * swapped axes, or at its header size, still opens). The `it.fails` tripwires pin the missing comparison; they pass
 * while the gap exists and fail the day it is closed. When the comparison is added: flip the tripwires to `it`; invert
 * or delete the two `CURRENT:` controls (they pin the gap); re-point the generic-limits control (below); and update the
 * existing tests whose Image stubs set only `width`/`height` (a PNG now needs `naturalWidth`/`naturalHeight`). A
 * candidate patch is in the PEWORK-313 evidence. No production file is edited here.
 *
 * ERROR PRECEDENCE, pinned without being obvious: the generic-limits control feeds a 7x5 header with decodes of
 * 10001x10000 and of 0x0. Both are also header/decode mismatches (a matching over-cap decode cannot exist, because the
 * header cap equals the generic cap), and the control asserts the GENERIC messages. So it holds only while the generic
 * check runs before any header comparison; a comparison placed first turns it into a third failing test, and it needs
 * its expected messages changed (or the comparison moved after the generic check).
 *
 * MEASURED, not in this file: headless Chromium reports swapped `naturalWidth/naturalHeight` for a PNG whose `eXIf`
 * Orientation is 5-8, and unchanged sizes for pHYs at 72 and 300 dpi. A comparison must therefore tolerate swapped axes
 * for PNGs that carry an eXIf chunk, and ONLY swapped axes: a tolerance that skips the comparison for any eXIf chunk
 * would let a sender-controlled chunk waive the check, so the tripwires below include an eXIf PNG whose decode is
 * neither the header size nor its swap. Not claimed: WebKit or Firefox behaviour,
 * the flattened-SVG route (excluded by scope), or that this check prevents the decoder's transient allocation: it
 * detects a mismatch AFTER the decode has already allocated.
 */
import { crc32 as nodeCrc32 } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadImageFile } from '../image-load-save-utils.ts';

vi.mock('../psd-utils.ts', () => ({ loadPsd: vi.fn() }));
vi.mock('../tiff-utils.ts', () => ({ loadTiffFile: vi.fn() }));
vi.mock('../bmp-utils.ts', () => ({ loadBmpFile: vi.fn() }));
vi.mock('../avif-utils.ts', () => ({ loadAvifFile: vi.fn() }));
vi.mock('../ico-utils.ts', () => ({ loadIcoFile: vi.fn() }));

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const be32 = (n: number): number[] => [(n / 0x1000000) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const ascii = (s: string): number[] => [...s].map((c) => c.charCodeAt(0));

function chunk(type: string, data: number[]): number[] {
  const body = [...ascii(type), ...data];
  return [...be32(data.length), ...body, ...be32(nodeCrc32(Buffer.from(body)) >>> 0)];
}

/** A complete static PNG (signature, IHDR, one IDAT, IEND): what `rejectOversizedPng` walks to the end. */
function pngBytes(width: number, height: number, extra: number[][] = []): Uint8Array {
  const ihdr = chunk('IHDR', [...be32(width), ...be32(height), 8, 6, 0, 0, 0]);
  return Uint8Array.from([...SIGNATURE, ...ihdr, ...extra.flat(), ...chunk('IDAT', [0]), ...chunk('IEND', [])]);
}
const pngFile = (width: number, height: number, name = 'photo.png', extra: number[][] = []) => {
  const bytes = pngBytes(width, height, extra);
  const copy = new Uint8Array(bytes.length); // a plain ArrayBuffer-backed copy, which is what a File takes
  copy.set(bytes);
  return new File([copy], name, { type: 'image/png' });
};

type Decoded = { naturalWidth?: number; naturalHeight?: number; width?: number; height?: number };

/** A FileReader/Image pair the test drives: the decoder "reports" `decoded` once the source is assigned. */
function installDecoder(decoded: Decoded, mode: 'load' | 'error' = 'load') {
  const state = { images: 0, readerStarted: 0, objectUrls: 0 };
  vi.spyOn(globalThis.URL, 'createObjectURL').mockImplementation(() => `blob:t-${++state.objectUrls}`);
  vi.spyOn(globalThis.URL, 'revokeObjectURL').mockImplementation(() => undefined);
  vi.spyOn(globalThis, 'FileReader').mockImplementation(
    class {
      onload: ((e: { target: { result: string } }) => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL = (value: Blob) => {
        state.readerStarted++;
        this.onload?.({ target: { result: `data:${value.type};base64,test` } });
      };
    } as unknown as typeof FileReader
  );
  vi.spyOn(globalThis, 'Image').mockImplementation(function (this: HTMLImageElement) {
    state.images++;
    this.onload = null;
    this.onerror = null;
    Object.defineProperties(this, {
      naturalWidth: { value: decoded.naturalWidth ?? 0, configurable: true },
      naturalHeight: { value: decoded.naturalHeight ?? 0, configurable: true },
      width: { value: decoded.width ?? 0, configurable: true },
      height: { value: decoded.height ?? 0, configurable: true },
      src: {
        configurable: true,
        get: () => '',
        set: () => (mode === 'load' ? this.onload?.(new Event('load')) : this.onerror?.(new Event('error'))),
      },
    });
    return this;
  } as unknown as typeof Image);
  return state;
}

/** An eXIf chunk with Orientation 6, the kind Chromium reports with swapped `naturalWidth`/`naturalHeight`. */
const EXIF_ORIENTATION_6 = chunk(
  'eXIf',
  [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]
);

const outcome = async (promise: Promise<HTMLImageElement>) =>
  promise.then(
    (image) => ({ ok: true as const, image }),
    (error: unknown) => ({ ok: false as const, message: error instanceof Error ? error.message : String(error) })
  );

afterEach(() => vi.restoreAllMocks());

describe('PNG Blob URL lifetime', () => {
  it.each([
    ['success', { naturalWidth: 7, naturalHeight: 5 }, 'load', undefined],
    ['decode failure', { naturalWidth: 7, naturalHeight: 5 }, 'error', 'Failed to load image'],
    [
      'geometry refusal',
      { naturalWidth: 10_001, naturalHeight: 10_000 },
      'load',
      'Image is too large to open (10001×10000). Maximum is 100000000 pixels.',
    ],
  ] as const)('revokes exactly once after %s without a data URL', async (_label, dimensions, mode, error) => {
    const state = installDecoder(dimensions, mode);
    const file = pngFile(7, 5);
    const result = await outcome(loadImageFile(file));
    expect(state.readerStarted).toBe(0);
    expect(URL.createObjectURL).toHaveBeenCalledExactlyOnceWith(file);
    expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:t-1');
    if (error) expect(result).toMatchObject({ ok: false, message: error });
    else expect(result.ok).toBe(true);
  });

  it('creates no URL or reader when preflight refuses the header', async () => {
    const state = installDecoder({ naturalWidth: 1, naturalHeight: 1 });
    expect((await outcome(loadImageFile(pngFile(10_001, 10_000)))).ok).toBe(false);
    expect(state.images + state.readerStarted + state.objectUrls).toBe(0);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  });
});

describe('controls: what holds today', () => {
  it('a PNG whose decoded size equals its header opens', async () => {
    installDecoder({ naturalWidth: 7, naturalHeight: 5 });
    const result = await outcome(loadImageFile(pngFile(7, 5)));
    expect(result.ok).toBe(true);
  });

  it('a non-square PNG whose header and decode agree opens (so swapped axes are distinguishable)', async () => {
    installDecoder({ naturalWidth: 9, naturalHeight: 4 });
    expect((await outcome(loadImageFile(pngFile(9, 4)))).ok).toBe(true);
  });

  it('a malformed header and an over-cap header are refused before any decoder is created', async () => {
    const state = installDecoder({ naturalWidth: 1, naturalHeight: 1 });
    const bad = pngBytes(7, 5);
    bad[29] ^= 0xff; // IHDR CRC
    const copy = new Uint8Array(bad);
    expect(await outcome(loadImageFile(new File([copy], 'bad.png', { type: 'image/png' })))).toMatchObject({
      ok: false,
      message: 'PNG image has an invalid IHDR',
    });
    expect(await outcome(loadImageFile(pngFile(10_001, 10_000)))).toMatchObject({ ok: false });
    expect(state.images + state.readerStarted).toBe(0);
  });

  it('an animated PNG is refused before decode', async () => {
    const state = installDecoder({ naturalWidth: 7, naturalHeight: 5 });
    const apng = Uint8Array.from([
      ...SIGNATURE,
      ...chunk('IHDR', [...be32(7), ...be32(5), 8, 6, 0, 0, 0]),
      ...chunk('acTL', [0, 0, 0, 2, 0, 0, 0, 0]),
      ...chunk('IDAT', [0]),
      ...chunk('IEND', []),
    ]);
    expect(await outcome(loadImageFile(new File([apng], 'a.png', { type: 'image/png' })))).toMatchObject({
      ok: false,
      message: 'Animated PNG images are not supported',
    });
    expect(state.images).toBe(0);
  });

  it('a decode failure is "Failed to load image"', async () => {
    installDecoder({ naturalWidth: 7, naturalHeight: 5 }, 'error');
    expect(await outcome(loadImageFile(pngFile(7, 5)))).toMatchObject({ ok: false, message: 'Failed to load image' });
  });

  it('the generic limits still apply to the decoded size: an over-cap decode is refused, zero everywhere is refused (also pins: generic check before any header comparison)', async () => {
    installDecoder({ naturalWidth: 10_001, naturalHeight: 10_000 });
    expect(await outcome(loadImageFile(pngFile(7, 5)))).toMatchObject({
      ok: false,
      message: 'Image is too large to open (10001×10000). Maximum is 100000000 pixels.',
    });
    vi.restoreAllMocks();
    installDecoder({});
    expect(await outcome(loadImageFile(pngFile(7, 5)))).toMatchObject({
      ok: false,
      message: 'Image has invalid dimensions to open',
    });
  });

  it('CURRENT: a decoded size that differs from the header is accepted when it passes the generic limits (the gap)', async () => {
    installDecoder({ naturalWidth: 3, naturalHeight: 2 });
    const result = await outcome(loadImageFile(pngFile(7, 5)));
    expect(result.ok).toBe(true); // admitted as 7x5, opened as 3x2
    if (result.ok) expect([result.image.naturalWidth, result.image.naturalHeight]).toEqual([3, 2]);
  });

  it('CURRENT: an intrinsic size of 0 with a non-zero layout size falls back to the layout size and opens', async () => {
    installDecoder({ naturalWidth: 0, naturalHeight: 0, width: 7, height: 5 });
    expect((await outcome(loadImageFile(pngFile(7, 5)))).ok).toBe(true);
  });

  it('a PNG with an eXIf chunk whose decode reports swapped axes (Orientation 5-8, measured in Chromium) opens, and must keep opening', async () => {
    installDecoder({ naturalWidth: 4, naturalHeight: 9 });
    expect((await outcome(loadImageFile(pngFile(9, 4, 'photo.png', [EXIF_ORIENTATION_6])))).ok).toBe(true);
  });

  it('a PNG with an eXIf chunk whose decode reports the header size (Orientation 1-4) opens, and must keep opening', async () => {
    installDecoder({ naturalWidth: 9, naturalHeight: 4 });
    expect((await outcome(loadImageFile(pngFile(9, 4, 'photo.png', [EXIF_ORIENTATION_6])))).ok).toBe(true);
  });

  it('the decode comparison is for PNG only: a JPEG whose decoded size differs from its SOF header still opens', async () => {
    const state = installDecoder({ naturalWidth: 3, naturalHeight: 2 });
    const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
    const sof = [8, ...u16(5), ...u16(7), 1, 1, 0x11, 0]; // 7x5 declared
    const jpegBytes = Uint8Array.from([
      0xff,
      0xd8,
      0xff,
      0xc0,
      ...u16(sof.length + 2),
      ...sof,
      0xff,
      0xda,
      0x00,
      0x08,
      1,
      1,
      0,
      0,
      63,
      0,
      0,
      0xff,
      0xd9,
    ]);
    const result = await outcome(loadImageFile(new File([jpegBytes], 'photo.jpg', { type: 'image/jpeg' })));
    expect(result.ok).toBe(true);
    expect(state.readerStarted).toBe(0); // it took the object-URL route, not the PNG FileReader route
    expect(state.objectUrls).toBe(1);
  });
});

describe('KNOWN GAP (it.fails tripwires; flip to it when the comparison is added)', () => {
  it.fails('a decoded size that differs from the admitted header is refused', async () => {
    installDecoder({ naturalWidth: 3, naturalHeight: 2 });
    const result = await outcome(loadImageFile(pngFile(7, 5)));
    expect(result.ok).toBe(false);
  });

  it.fails('swapped axes of a non-square PNG with no eXIf chunk are refused', async () => {
    installDecoder({ naturalWidth: 4, naturalHeight: 9 });
    expect((await outcome(loadImageFile(pngFile(9, 4)))).ok).toBe(false);
  });

  it.fails(
    'an eXIf chunk tolerates swapped axes only: a decode that is neither the header size nor its swap is refused',
    async () => {
      installDecoder({ naturalWidth: 3, naturalHeight: 2 });
      const result = await outcome(loadImageFile(pngFile(9, 4, 'photo.png', [EXIF_ORIENTATION_6])));
      expect(result.ok).toBe(false);
    }
  );

  it.fails('an eXIf chunk does not waive the check for a much larger decode that still fits the cap', async () => {
    installDecoder({ naturalWidth: 5000, naturalHeight: 4000 });
    const result = await outcome(loadImageFile(pngFile(9, 4, 'photo.png', [EXIF_ORIENTATION_6])));
    expect(result.ok).toBe(false);
  });

  it.fails('a larger decoded size that still fits the cap is refused (an underestimated admission)', async () => {
    installDecoder({ naturalWidth: 5000, naturalHeight: 4000 });
    expect((await outcome(loadImageFile(pngFile(7, 5)))).ok).toBe(false);
  });

  it.fails('an intrinsic size of 0 is not rescued by the layout size for a PNG', async () => {
    installDecoder({ naturalWidth: 0, naturalHeight: 0, width: 7, height: 5 });
    expect((await outcome(loadImageFile(pngFile(7, 5)))).ok).toBe(false);
  });
});
