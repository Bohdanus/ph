/**
 * Save-path coverage for `src/contexts/image-load-save-utils.ts`: the failure arms of
 * `saveImageToDisk` that the Gold `image-load-save-utils.test.ts` does not reach, plus the
 * quality-clamp table. The sibling file already pins the happy-path MIME/extension mapping, so
 * these tests only assert the three rejection arms, the clamp, and the object-URL lifecycle
 * guarantee that `downloadBlob` makes even when the download itself fails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { downloadBlob, saveImageToDisk } from '../image-load-save-utils.ts';

const { encodeAvif, encodeBmp, encodeGif, encodeIco, encodeSvg, encodeTiff } = vi.hoisted(() => ({
  encodeAvif: vi.fn(),
  encodeBmp: vi.fn(),
  encodeGif: vi.fn(),
  encodeIco: vi.fn(),
  encodeSvg: vi.fn(),
  encodeTiff: vi.fn(),
}));

vi.mock('../tiff-utils.ts', () => ({ encodeTiff }));
vi.mock('../bmp-utils.ts', () => ({ encodeBmp }));
vi.mock('../gif-utils.ts', () => ({ encodeGif }));
vi.mock('../avif-utils.ts', () => ({ encodeAvif }));
vi.mock('../ico-utils.ts', () => ({ encodeIco }));
vi.mock('../svg-utils.ts', async (importOriginal) => ({ ...(await importOriginal()), encodeSvg }));

describe('saveImageToDisk failure paths', () => {
  const createObjectURL = vi.fn(() => 'blob:export');
  const revokeObjectURL = vi.fn();
  let downloads: { name: string }[];

  beforeEach(() => {
    vi.useFakeTimers();
    downloads = [];
    for (const encoder of [encodeAvif, encodeBmp, encodeGif, encodeIco, encodeSvg, encodeTiff]) {
      encoder.mockReset();
    }
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    vi.spyOn(globalThis.URL, 'createObjectURL').mockImplementation(createObjectURL);
    vi.spyOn(globalThis.URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloads.push({ name: this.download });
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['image/tiff', encodeTiff, 'async'],
    ['image/bmp', encodeBmp, 'async'],
    ['image/gif', encodeGif, 'async'],
    ['image/avif', encodeAvif, 'async'],
    ['image/x-icon', encodeIco, 'async'],
    // `encodeSvg` is synchronous, so "no blob" is an undefined return rather than a rejection.
    ['image/svg+xml', encodeSvg, 'sync'],
  ])('rejects when the %s encoder produces no blob', async (format, encoder, mode) => {
    if (mode === 'async') vi.mocked(encoder).mockResolvedValue(undefined);
    else vi.mocked(encoder).mockReturnValue(undefined);
    const canvas = document.createElement('canvas');

    await expect(saveImageToDisk(canvas, 'design', format)).rejects.toThrow(`Unsupported image format: ${format}`);

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);
  });

  it('rejects a synchronous canvas failure without downloading', async () => {
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'toBlob').mockImplementation(() => {
      throw new Error('canvas is tainted');
    });

    await expect(saveImageToDisk(canvas, 'design', 'image/png')).rejects.toThrow('canvas is tainted');

    expect(createObjectURL).not.toHaveBeenCalled();
    expect(downloads).toEqual([]);
  });

  it('rejects when the download itself throws, and still schedules object URL revocation', async () => {
    const blob = new Blob(['raster'], { type: 'image/png' });
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(blob));
    vi.mocked(HTMLAnchorElement.prototype.click).mockImplementation(() => {
      throw new Error('download blocked');
    });

    await expect(saveImageToDisk(canvas, 'design', 'image/png')).rejects.toThrow('download blocked');

    // `downloadBlob` schedules revocation even when the click fails.
    expect(createObjectURL).toHaveBeenCalledExactlyOnceWith(blob);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
    expect(document.querySelector('a[download]')).toBeNull();
  });

  it('revokes the object URL exactly once, only after the anchor has been removed', async () => {
    const blob = new Blob(['raster'], { type: 'image/png' });
    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(blob));

    await saveImageToDisk(canvas, 'design', 'image/png');

    expect(downloads).toEqual([{ name: 'design.png' }]);
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(999);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
    vi.advanceTimersByTime(10_000);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('schedules object URL revocation and preserves the error when anchor creation fails', () => {
    const failure = new Error('anchor creation failed');
    vi.spyOn(document, 'createElement').mockImplementationOnce(() => {
      throw failure;
    });

    let thrown: unknown;
    try {
      downloadBlob(new Blob(['raster']), 'design', 'png');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloads).toEqual([]);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(999);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
  });

  it('removes a partially appended anchor and schedules revocation when append fails', () => {
    const failure = new Error('append failed after insertion');
    const append = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, 'appendChild').mockImplementation((node) => {
      append(node);
      throw failure;
    });

    let thrown: unknown;
    try {
      downloadBlob(new Blob(['raster']), 'design', 'png');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(downloads).toEqual([]);
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
  });

  it('keeps a setup error primary and still schedules URL retirement', () => {
    const failure = new Error('anchor setup failed');
    const link = document.createElement('a');
    Object.defineProperty(link, 'href', {
      configurable: true,
      set() {
        throw failure;
      },
    });
    vi.spyOn(document, 'createElement').mockImplementationOnce(() => link);

    let thrown: unknown;
    try {
      downloadBlob(new Blob(['raster']), 'design', 'png');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(failure);
    expect(downloads).toEqual([]);
    expect(document.querySelector('a[download]')).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
  });

  it('preserves the click error when link removal throws but its parent can remove it', () => {
    const clickFailure = new Error('download blocked');
    vi.mocked(HTMLAnchorElement.prototype.click).mockImplementation(() => {
      throw clickFailure;
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'remove').mockImplementation(() => {
      throw new Error('remove method failed');
    });
    const cleanupDiagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});

    let thrown: unknown;
    try {
      downloadBlob(new Blob(['raster']), 'design', 'png');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(clickFailure);
    expect(downloads).toEqual([]);
    expect(document.querySelector('a[download]')).toBeNull();
    expect(cleanupDiagnostic).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
  });

  it('reports an unremovable anchor without turning a successful click into a failed save', () => {
    const removeFailure = new Error('remove failed');
    const fallbackFailure = new Error('removeChild failed');
    const nativeRemoveChild = document.body.removeChild.bind(document.body);
    vi.spyOn(HTMLAnchorElement.prototype, 'remove').mockImplementation(() => {
      throw removeFailure;
    });
    vi.spyOn(document.body, 'removeChild').mockImplementation((node) => {
      if (node instanceof HTMLAnchorElement) throw fallbackFailure;
      return nativeRemoveChild(node);
    });
    const cleanupDiagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => downloadBlob(new Blob(['raster']), 'design', 'png')).not.toThrow();

    expect(downloads).toEqual([{ name: 'design.png' }]);
    expect(cleanupDiagnostic).toHaveBeenCalledWith('downloadBlob: anchor removal failed', removeFailure);
    expect(cleanupDiagnostic).toHaveBeenCalledWith('downloadBlob: anchor removal fallback failed', fallbackFailure);
    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');

    const remainingLink = document.querySelector('a[download]');
    if (remainingLink) nativeRemoveChild(remainingLink);
  });

  it('reports a failed delayed revocation without throwing from the timer callback', () => {
    const failure = new Error('revoke failed');
    revokeObjectURL.mockImplementation(() => {
      throw failure;
    });
    const cleanupDiagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => downloadBlob(new Blob(['raster']), 'design', 'png')).not.toThrow();
    expect(revokeObjectURL).not.toHaveBeenCalled();

    expect(() => vi.advanceTimersByTime(1000)).not.toThrow();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
    expect(cleanupDiagnostic).toHaveBeenCalledWith('downloadBlob: object URL revocation failed', failure);
  });
});

describe('downloadBlob cleanup when delayed scheduling fails', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses a delayed interval fallback when the host timeout throws after a successful click', () => {
    const schedulingFailure = new Error('timer unavailable');
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    let intervalCallback: (() => void) | undefined;
    const intervalId = {} as ReturnType<typeof globalThis.setInterval>;
    const setInterval = vi.spyOn(globalThis, 'setInterval').mockImplementationOnce((callback) => {
      intervalCallback = callback as () => void;
      return intervalId;
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw schedulingFailure;
    });

    expect(() => downloadBlob(new Blob(['raster']), 'design', 'png')).not.toThrow();

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(setInterval).toHaveBeenCalledWith(expect.any(Function), 1000);
    expect(report).toHaveBeenCalledWith('downloadBlob: object URL revocation scheduling failed', schedulingFailure);

    expect(intervalCallback).toBeDefined();
    intervalCallback?.();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
    intervalCallback?.();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('keeps the URL alive when the click attempt throws and timeout scheduling also fails', () => {
    const clickFailure = new Error('click handler failed');
    const timeoutFailure = new Error('timeout unavailable');
    const intervalId = {} as ReturnType<typeof globalThis.setInterval>;
    let intervalCallback: (() => void) | undefined;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {
      throw clickFailure;
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw timeoutFailure;
    });
    vi.spyOn(globalThis, 'setInterval').mockImplementationOnce((callback) => {
      intervalCallback = callback as () => void;
      return intervalId;
    });

    let thrown: unknown;
    try {
      downloadBlob(new Blob(['raster']), 'design', 'png');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(clickFailure);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(intervalCallback).toBeDefined();
    expect(report).toHaveBeenCalledWith('downloadBlob: object URL revocation scheduling failed', timeoutFailure);
    intervalCallback?.();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
  });

  it('does not revoke early when both delayed schedulers fail after a successful click', () => {
    const timeoutFailure = new Error('timeout unavailable');
    const intervalFailure = new Error('interval unavailable');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw timeoutFailure;
    });
    vi.spyOn(globalThis, 'setInterval').mockImplementationOnce(() => {
      throw intervalFailure;
    });

    expect(() => downloadBlob(new Blob(['raster']), 'design', 'png')).not.toThrow();

    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledWith('downloadBlob: object URL revocation scheduling failed', timeoutFailure);
    expect(report).toHaveBeenCalledWith(
      'downloadBlob: object URL revocation fallback scheduling failed',
      intervalFailure
    );
  });

  it('cancels the interval through clearTimeout if clearInterval throws', () => {
    const timeoutFailure = new Error('timeout unavailable');
    const clearFailure = new Error('interval cleanup unavailable');
    const intervalId = {} as ReturnType<typeof globalThis.setInterval>;
    let intervalCallback: (() => void) | undefined;
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw timeoutFailure;
    });
    vi.spyOn(globalThis, 'setInterval').mockImplementationOnce((callback) => {
      intervalCallback = callback as () => void;
      return intervalId;
    });
    vi.spyOn(globalThis, 'clearInterval').mockImplementationOnce(() => {
      throw clearFailure;
    });
    const clearTimeout = vi.spyOn(globalThis, 'clearTimeout');

    expect(() => downloadBlob(new Blob(['raster']), 'design', 'png')).not.toThrow();
    expect(intervalCallback).toBeDefined();
    intervalCallback?.();

    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
    expect(clearTimeout).toHaveBeenCalledExactlyOnceWith(intervalId);
    expect(report).toHaveBeenCalledWith(
      'downloadBlob: object URL revocation fallback timer cleanup failed',
      clearFailure
    );
    intervalCallback?.();
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it('attempts immediate URL revocation when scheduling fails before a click', () => {
    const setupFailure = new Error('anchor creation failed');
    const schedulingFailure = new Error('timer unavailable');
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(document, 'createElement').mockImplementationOnce(() => {
      throw setupFailure;
    });
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(() => {
      throw schedulingFailure;
    });

    let thrown: unknown;
    try {
      downloadBlob(new Blob(['raster']), 'design', 'png');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(setupFailure);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:export');
    expect(report).toHaveBeenCalledWith('downloadBlob: object URL revocation scheduling failed', schedulingFailure);
  });
});

describe('saveImageToDisk quality handling', () => {
  beforeEach(() => {
    vi.spyOn(globalThis.URL, 'createObjectURL').mockImplementation(() => 'blob:export');
    vi.spyOn(globalThis.URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['a quality below zero', -2, 0],
    ['a quality above one', 4, 1],
    ['the exact lower bound', 0, 0],
    ['the exact upper bound', 1, 1],
    ['a quality in range', 0.42, 0.42],
  ])('clamps %s for JPEG', async (_label, quality, expected) => {
    const canvas = document.createElement('canvas');
    const toBlob = vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(new Blob(['jpeg'])));

    await saveImageToDisk(canvas, 'design', 'image/jpeg', quality);

    expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/jpeg', expected);
  });

  it.each([
    ['not a number', Number.NaN],
    ['infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ])('omits a quality that is %s', async (_label, quality) => {
    const canvas = document.createElement('canvas');
    const toBlob = vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(new Blob(['jpeg'])));

    await saveImageToDisk(canvas, 'design', 'image/jpeg', quality);

    expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/jpeg');
  });

  it('ignores quality for a format that does not support it', async () => {
    const canvas = document.createElement('canvas');
    const toBlob = vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(new Blob(['webp'])));

    await saveImageToDisk(canvas, 'design', 'image/webp', 0.3);

    expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/webp');
  });

  it('passes an unknown but image/* format straight to the canvas encoder', async () => {
    const canvas = document.createElement('canvas');
    const toBlob = vi.spyOn(canvas, 'toBlob').mockImplementation((callback) => callback(new Blob(['jxl'])));

    await saveImageToDisk(canvas, 'design.jpeg', 'image/jxl', 0.5);

    expect(toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/jxl');
  });
});
