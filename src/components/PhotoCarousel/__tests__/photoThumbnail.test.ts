import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFRESH_DEBOUNCE_MS,
  THUMBNAIL_MAX_EDGE,
  renderInBrowser,
  ThumbnailCache,
  thumbnailSize,
  type ThumbnailDeps,
  type ThumbnailRequest,
  type ThumbnailSource,
} from '../photoThumbnail.ts';

describe('thumbnailSize', () => {
  it('fits the long edge inside the cap and keeps the aspect ratio', () => {
    expect(thumbnailSize(4000, 3000)).toEqual({ width: THUMBNAIL_MAX_EDGE, height: 192 });
    expect(thumbnailSize(924, 1306)).toEqual({ width: 181, height: THUMBNAIL_MAX_EDGE });
  });

  it('never enlarges a small photo', () => {
    expect(thumbnailSize(100, 50)).toEqual({ width: 100, height: 50 });
  });

  it('never rounds an extreme panorama down to nothing', () => {
    expect(thumbnailSize(20000, 10)).toEqual({ width: THUMBNAIL_MAX_EDGE, height: 1 });
  });

  it('refuses a size with no area', () => {
    for (const [w, h] of [
      [0, 10],
      [10, 0],
      [-1, 5],
      [Number.NaN, 5],
      [5, Number.POSITIVE_INFINITY],
    ]) {
      expect(thumbnailSize(w, h)).toBeNull();
    }
  });
});

/** Deferred renders so a test decides when each finishes. */
function fakeDeps() {
  let n = 0;
  const live = new Set<string>();
  const renders: { source: ThumbnailSource; width: number; height: number; finish: () => void; fail: () => void }[] =
    [];
  const deps: ThumbnailDeps = {
    render: (source, width, height) =>
      new Promise<Blob>((resolve, reject) => {
        renders.push({
          source,
          width,
          height,
          finish: () => resolve(new Blob(['x'])),
          fail: () => reject(new Error('bad')),
        });
      }),
    createObjectURL: () => {
      const url = `blob:t${++n}`;
      live.add(url);
      return url;
    },
    revokeObjectURL: (url) => void live.delete(url),
  };
  return { deps, renders, live };
}

const blobOf = (id: string) => new Blob([id]);
const req = (id: string, version: number | string = 1, width = 4000, height = 3000): ThumbnailRequest => ({
  id,
  source: blobOf(id),
  width,
  height,
  version,
});
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('ThumbnailCache', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('renders one photo at a time, at thumbnail size', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a'), req('b'), req('c')]);
    expect(renders).toHaveLength(1);
    expect(renders[0]).toMatchObject({ width: 256, height: 192 });
    renders[0].finish();
    await flush();
    expect(renders).toHaveLength(2);
    expect([...cache.getSnapshot().keys()]).toEqual(['a']);
    renders[1].finish();
    await flush();
    renders[2].finish();
    await flush();
    expect([...cache.getSnapshot().keys()]).toEqual(['a', 'b', 'c']);
    cache.dispose();
  });

  it('does not re-render a photo whose version has not changed', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    const requests = [req('a')];
    cache.sync(requests);
    renders[0].finish();
    await flush();
    cache.sync(requests);
    cache.sync([req('a')]);
    await flush();
    expect(renders).toHaveLength(1);
    cache.dispose();
  });

  it('revokes the URL of a closed photo at once', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a'), req('b')]);
    renders[0].finish();
    await flush();
    renders[1].finish();
    await flush();
    expect(live.size).toBe(2);
    cache.sync([req('b')]);
    expect(live.size).toBe(1);
    expect([...cache.getSnapshot().keys()]).toEqual(['b']);
    cache.dispose();
    expect(live.size).toBe(0);
  });

  it('throws away a result that arrives after the photo closed', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')]);
    cache.sync([]);
    renders[0].finish();
    await flush();
    expect(live.size).toBe(0);
    expect(cache.getSnapshot().size).toBe(0);
    cache.dispose();
  });

  it('starts nothing while paused, and resumes afterwards', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')], true);
    expect(renders).toHaveLength(0);
    cache.sync([req('a')], false);
    expect(renders).toHaveLength(1);
    cache.dispose();
  });

  it('keeps the old thumbnail while an edited photo waits to be redrawn, then redraws once', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a', 1)]);
    renders[0].finish();
    await flush();
    const first = cache.getSnapshot().get('a');
    cache.sync([req('a', 2)]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS - 1);
    cache.sync([req('a', 3)]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS - 1);
    expect(renders).toHaveLength(1);
    expect(cache.getSnapshot().get('a')).toBe(first);
    vi.advanceTimersByTime(1);
    expect(renders).toHaveLength(2);
    renders[1].finish();
    await flush();
    expect(cache.getSnapshot().get('a')).not.toBe(first);
    expect(live.size).toBe(1);
    cache.dispose();
  });

  it('discards a render that finishes after newer pixels were requested', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a', 1)]);
    cache.sync([req('a', 2)]);
    renders[0].finish();
    await flush();
    expect(live.size).toBe(0);
    expect(renders).toHaveLength(2);
    renders[1].finish();
    await flush();
    expect(live.size).toBe(1);
    cache.dispose();
  });

  it('does not retry a version that failed, and tries again for a new version', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a', 1)]);
    renders[0].fail();
    await flush();
    cache.sync([req('a', 1)]);
    await flush();
    expect(renders).toHaveLength(1);
    expect(cache.getSnapshot().size).toBe(0);
    cache.sync([req('a', 2)]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    expect(renders).toHaveLength(2);
    cache.dispose();
  });

  it('skips a photo of no size without stopping the others', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('bad', 1, 0, 0), req('b')]);
    await flush();
    expect(renders).toHaveLength(1);
    cache.dispose();
  });

  it('notifies subscribers when a thumbnail appears and gives each snapshot once', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    const listener = vi.fn();
    const stop = cache.subscribe(listener);
    const before = cache.getSnapshot();
    cache.sync([req('a')]);
    renders[0].finish();
    await flush();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(cache.getSnapshot()).not.toBe(before);
    expect(cache.getSnapshot()).toBe(cache.getSnapshot());
    stop();
    cache.dispose();
  });

  it('can be reused after dispose, as a remounting effect does', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')]);
    cache.dispose();
    renders[0].finish();
    await flush();
    expect(cache.getSnapshot().size).toBe(0);
    cache.sync([req('a')]);
    expect(renders).toHaveLength(2);
    renders[1].finish();
    await flush();
    expect(cache.getSnapshot().size).toBe(1);
    cache.dispose();
  });
});

describe('renderInBrowser resource handling (stubbed browser calls)', () => {
  type FakeCtx = { imageSmoothingEnabled: boolean; imageSmoothingQuality: string; drawImage: ReturnType<typeof vi.fn> };
  const encoded = new Blob(['thumb'], { type: 'image/webp' });

  function stubBrowser(options: { ctx?: FakeCtx | null; blob?: Blob | null } = {}) {
    const ctx: FakeCtx | null =
      options.ctx === undefined
        ? { imageSmoothingEnabled: false, imageSmoothingQuality: 'low', drawImage: vi.fn() }
        : options.ctx;
    const canvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ctx),
      toBlob: vi.fn((done: (blob: Blob | null) => void) => done(options.blob === undefined ? encoded : options.blob)),
    };
    const bitmap = { close: vi.fn() };
    const createImageBitmapStub = vi.fn(async () => bitmap);
    vi.stubGlobal('createImageBitmap', createImageBitmapStub);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      if (tag !== 'canvas') throw new Error(`unexpected element ${tag}`);
      return canvas;
    }) as unknown as typeof document.createElement);
    return { ctx, canvas, bitmap, createImageBitmapStub };
  }

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('asks the decoder for the small size, draws it, encodes it and closes the bitmap', async () => {
    const { ctx, canvas, bitmap, createImageBitmapStub } = stubBrowser();
    const source = new Blob(['png'], { type: 'image/png' });
    await expect(renderInBrowser(source, 192, 128)).resolves.toBe(encoded);
    expect(createImageBitmapStub).toHaveBeenCalledExactlyOnceWith(source, {
      resizeWidth: 192,
      resizeHeight: 128,
      resizeQuality: 'medium',
    });
    expect([canvas.width, canvas.height]).toEqual([192, 128]);
    expect(ctx?.drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 192, 128);
    expect(canvas.toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/webp', 0.82);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('draws a canvas source directly: no decode, nothing to close', async () => {
    const { ctx, createImageBitmapStub } = stubBrowser();
    const source = { width: 4000, height: 3000 } as unknown as HTMLCanvasElement;
    await renderInBrowser(source, 192, 144);
    expect(createImageBitmapStub).not.toHaveBeenCalled();
    expect(ctx?.drawImage).toHaveBeenCalledExactlyOnceWith(source, 0, 0, 192, 144);
  });

  it('closes the decoded bitmap when there is no 2D context', async () => {
    const { bitmap } = stubBrowser({ ctx: null });
    await expect(renderInBrowser(new Blob(['png']), 10, 10)).rejects.toThrow('No 2D context');
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('closes the decoded bitmap when encoding fails', async () => {
    const { bitmap } = stubBrowser({ blob: null });
    await expect(renderInBrowser(new Blob(['png']), 10, 10)).rejects.toThrow('Thumbnail encoding failed');
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('closes nothing it did not open when the decoder itself fails', async () => {
    const { bitmap, createImageBitmapStub } = stubBrowser();
    createImageBitmapStub.mockRejectedValueOnce(new Error('cannot decode'));
    await expect(renderInBrowser(new Blob(['not an image']), 10, 10)).rejects.toThrow('cannot decode');
    expect(bitmap.close).not.toHaveBeenCalled();
  });
});
