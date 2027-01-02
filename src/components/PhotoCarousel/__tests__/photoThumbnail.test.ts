import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import {
  REFRESH_DEBOUNCE_MS,
  THUMBNAIL_MAX_EDGE,
  releaseCanvas,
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
describe('releaseCanvas', () => {
  it('never throws, so it cannot replace the fault it is cleaning up after', () => {
    const hostile = {} as HTMLCanvasElement;
    for (const side of ['width', 'height']) {
      Object.defineProperty(hostile, side, {
        set() {
          throw new Error('cannot resize');
        },
      });
    }
    expect(() => releaseCanvas(hostile)).not.toThrow();
  });

  it('gives back both sides of an ordinary canvas', () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 32;
    releaseCanvas(canvas);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });
});

function fakeDeps() {
  let n = 0;
  const live = new Set<string>();
  const created: string[] = [];
  const revoked: string[] = [];
  // Counted on the decoder itself, independently of the cache's own bookkeeping: a decode is in flight from the
  // moment `render` is entered until its promise settles, and `peak` is the most that were ever in flight at once.
  const decoders = { inFlight: 0, peak: 0, started: 0 };
  const renders: { source: ThumbnailSource; width: number; height: number; finish: () => void; fail: () => void }[] =
    [];
  const deps: ThumbnailDeps = {
    render: (source, width, height) =>
      new Promise<Blob>((resolve, reject) => {
        // A render settles once: a second finish or fail must not drive the in-flight count negative and hide overlap.
        let settled = false;
        decoders.started += 1;
        decoders.inFlight += 1;
        decoders.peak = Math.max(decoders.peak, decoders.inFlight);
        renders.push({
          source,
          width,
          height,
          finish: () => {
            if (settled) return;
            settled = true;
            decoders.inFlight -= 1;
            resolve(new Blob(['x']));
          },
          fail: () => {
            if (settled) return;
            settled = true;
            decoders.inFlight -= 1;
            reject(new Error('bad'));
          },
        });
      }),
    createObjectURL: () => {
      const url = `blob:t${++n}`;
      live.add(url);
      created.push(url);
      return url;
    },
    revokeObjectURL: (url) => {
      live.delete(url);
      revoked.push(url);
    },
  };
  return { deps, renders, live, created, revoked, decoders };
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

  it('lets no failed URL release escape a close or a dispose', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, renders } = fakeDeps();
    const revoke = vi.fn(() => {
      throw new Error('cannot revoke');
    });
    const cache = new ThumbnailCache({ ...deps, revokeObjectURL: revoke });
    cache.sync([req('a'), req('b')]);
    renders[0].finish();
    await flush();
    renders[1].finish();
    await flush();
    expect(() => cache.sync([req('b')])).not.toThrow();
    expect(() => cache.dispose()).not.toThrow();
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(cache.getSnapshot().size).toBe(0);
    logged.mockRestore();
  });

  it('says so when a thumbnail URL cannot be released, and still closes the photo', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache({
      ...deps,
      revokeObjectURL: () => {
        throw new Error('cannot revoke');
      },
    });
    cache.sync([req('a')]);
    renders[0].finish();
    await flush();
    cache.sync([]);
    expect(logged).toHaveBeenCalledOnce();
    expect(logged).toHaveBeenCalledWith(
      'Unable to release a thumbnail URL',
      expect.objectContaining({ message: 'cannot revoke' })
    );
    expect(cache.getSnapshot().size).toBe(0);
    logged.mockRestore();
  });

  it('still shows the new picture when the URL of the old one cannot be released', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, renders, created } = fakeDeps();
    let refuse = false;
    const cache = new ThumbnailCache({
      ...deps,
      revokeObjectURL: (url) => {
        if (refuse) throw new Error('cannot revoke');
        deps.revokeObjectURL(url);
      },
    });
    cache.sync([req('a', 1)]);
    renders[0].finish();
    await flush();
    expect(cache.getSnapshot().get('a')).toBe(created[0]);
    refuse = true;
    cache.sync([req('a', 2)]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    renders[1].finish();
    await flush();
    expect(cache.getSnapshot().get('a')).toBe(created[1]);
    // The failed release is no reason to draw this version again.
    cache.sync([req('a', 2)]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    expect(renders).toHaveLength(2);
    expect(logged).toHaveBeenCalledOnce();
    cache.dispose();
    logged.mockRestore();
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

  it.each([
    ['settles during the pause', true],
    ['is still held when the pause ends', false],
  ])('renders a photo that became ready during a pause once, when the encode before it %s', async (_name, early) => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a', 7)]);
    cache.sync([req('a', 7), req('b', 7)], true);
    if (early) renders[0].finish();
    await flush();
    expect(renders).toHaveLength(1);
    const resumed = [req('a', 7), req('b', 7)];
    cache.sync(resumed);
    renders[0].finish();
    await flush();
    expect(renders).toHaveLength(2);
    renders[1].finish();
    await flush();
    cache.sync(resumed);
    expect(renders).toHaveLength(2);
    expect([...cache.getSnapshot().keys()]).toEqual(['a', 'b']);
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

describe('ThumbnailCache keeps one decode in flight across dispose and reuse (PEWORK-1128)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('does not start B or C while the disposed A is still decoding, never publishes A, then runs B and C one at a time', async () => {
    const { deps, renders, live, created, revoked, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')]);
    expect(renders).toHaveLength(1);

    // The remount: the cache is disposed and reused while A's decode is still running.
    cache.dispose();
    cache.sync([req('b')]);
    cache.sync([req('b'), req('c')]);
    await flush();
    expect(renders, 'B and C wait for the decode that is still running').toHaveLength(1);
    expect(decoders.peak).toBe(1);

    renders[0].finish();
    await flush();
    // A settled: it published nothing, gave back the URL it made, and exactly B started.
    expect(renders).toHaveLength(2);
    expect(renders[1].source).toEqual(blobOf('b'));
    expect(cache.getSnapshot().size).toBe(0);
    expect(created).toEqual(['blob:t1']);
    expect(revoked).toEqual(['blob:t1']);
    expect(decoders.peak).toBe(1);

    renders[1].finish();
    await flush();
    expect(renders).toHaveLength(3);
    expect(renders[2].source).toEqual(blobOf('c'));
    renders[2].finish();
    await flush();

    expect(renders).toHaveLength(3);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 3 });
    expect([...cache.getSnapshot().keys()]).toEqual(['b', 'c']);
    // Only the published URLs are alive: the retired A's cleanup revoked its own URL and nothing else.
    expect([...live].sort()).toEqual([...cache.getSnapshot().values()].sort());
    expect(revoked).toEqual(['blob:t1']);
    cache.dispose();
  });

  it('keeps the retired decode of a photo out of the new entry for the same photo, as a double mount needs', async () => {
    const { deps, renders, live, created, revoked, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    // The development double mount: sync, cleanup, sync again with the very same request.
    cache.sync([req('a')]);
    cache.dispose();
    cache.sync([req('a')]);
    await flush();
    expect(renders, 'the second mount waits for the decode the first one started').toHaveLength(1);

    renders[0].finish();
    await flush();
    // The retired decode's result belongs to the retired entry: nothing is published from it, its URL is
    // revoked, and the new entry for the same id gets one fresh decode of its own.
    expect(cache.getSnapshot().size).toBe(0);
    expect(created).toEqual(['blob:t1']);
    expect(revoked).toEqual(['blob:t1']);
    expect(renders).toHaveLength(2);

    renders[1].finish();
    await flush();
    expect(renders).toHaveLength(2);
    expect([...cache.getSnapshot().entries()]).toEqual([['a', 'blob:t2']]);
    expect([...live]).toEqual(['blob:t2']);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 2 });
    cache.dispose();
  });

  it('starts B exactly once when the retired A fails instead, and the cache stays usable', async () => {
    const { deps, renders, live, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')]);
    cache.dispose();
    cache.sync([req('b')]);
    expect(renders).toHaveLength(1);

    renders[0].fail();
    await flush();
    expect(renders).toHaveLength(2);
    expect(renders[1].source).toEqual(blobOf('b'));
    renders[1].finish();
    await flush();
    expect([...cache.getSnapshot().keys()]).toEqual(['b']);
    expect(live.size).toBe(1);

    // No stranded flag: a photo opened afterwards still renders, and the retired failure was not held against B.
    cache.sync([req('b'), req('d')]);
    expect(renders).toHaveLength(3);
    renders[2].finish();
    await flush();
    expect([...cache.getSnapshot().keys()]).toEqual(['b', 'd']);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 3 });
    cache.dispose();
  });

  it('does not start anything on a paused reattachment until the retired decode settles and the pause ends', async () => {
    const { deps, renders, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')]);
    cache.dispose();
    cache.sync([req('b')], true);

    renders[0].finish();
    await flush();
    expect(renders, 'settling A does not start B while a pressure close is running').toHaveLength(1);

    cache.sync([req('b')], false);
    expect(renders).toHaveLength(2);
    renders[1].finish();
    await flush();
    expect([...cache.getSnapshot().keys()]).toEqual(['b']);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 2 });
    cache.dispose();
  });

  it('keeps one decode in flight through repeated dispose and resync, and runs only the latest request afterwards', async () => {
    const { deps, renders, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a')]);
    for (const id of ['b1', 'b2', 'b3']) {
      cache.dispose();
      cache.sync([req(id)]);
      await flush();
    }
    expect(renders).toHaveLength(1);
    expect(decoders.peak).toBe(1);

    renders[0].finish();
    await flush();
    expect(renders, 'each earlier request was dropped by its dispose; only the latest runs').toHaveLength(2);
    expect(renders[1].source).toEqual(blobOf('b3'));
    renders[1].finish();
    await flush();
    expect([...cache.getSnapshot().keys()]).toEqual(['b3']);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 2 });
    cache.dispose();
  });

  it('lets a disposed cache that is never reused settle quietly, starting nothing', async () => {
    const { deps, renders, live, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([req('a'), req('b')]);
    cache.dispose();

    renders[0].finish();
    await flush();

    expect(renders).toHaveLength(1);
    expect(cache.getSnapshot().size).toBe(0);
    expect(live.size).toBe(0);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 1 });
  });
});

describe('ThumbnailCache gives every waiting photo a turn (PEWORK-1471)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  // Which photo a decode belongs to is read from the identity of the source it was given.
  const owners = new Map<ThumbnailSource, string>();
  const photo = (id: string, version = 1) => {
    const request = req(id, version);
    owners.set(request.source, id);
    return request;
  };
  const started = (renders: { source: ThumbnailSource }[]) => renders.map((r) => owners.get(r.source));

  it('starts B at the next turn although A changed before its encode settled', async () => {
    const { deps, renders, created, revoked, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 1)]);
    cache.sync([photo('a', 1), photo('b')]);
    cache.sync([photo('a', 2), photo('b')]);
    renders[0].finish();
    await flush();
    expect(started(renders)).toEqual(['a', 'b']);
    expect(revoked, 'the stale A is not published').toEqual(['blob:t1']);
    expect(cache.getSnapshot().size).toBe(0);

    cache.sync([photo('a', 3), photo('b')]);
    renders[1].finish();
    await flush();
    expect([...cache.getSnapshot()]).toEqual([['b', 'blob:t2']]);
    expect(created).toEqual(['blob:t1', 'blob:t2']);
    expect(started(renders)).toEqual(['a', 'b', 'a']);
    expect(decoders.peak).toBe(1);
    cache.dispose();
  });

  it('publishes B once while A is edited before every one of 20 settlements', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 0)]);
    cache.sync([photo('a', 0), photo('b')]);
    for (let version = 1; version <= 20; version++) {
      cache.sync([photo('a', version), photo('b')]);
      renders[version - 1].finish();
      await flush();
    }
    expect(started(renders)).toEqual(['a', 'b', ...Array<string>(19).fill('a')]);
    expect([...cache.getSnapshot()]).toEqual([['b', 'blob:t2']]);
    expect([...live]).toEqual(['blob:t2']);
    cache.dispose();
  });

  it('keeps the last preview of a busy A, and its debounce, while B takes its turn', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 1)]);
    renders[0].finish();
    await flush();
    cache.sync([photo('a', 2)]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    cache.sync([photo('a', 2), photo('b')]);
    cache.sync([photo('a', 3), photo('b')]);
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS);
    renders[1].finish();
    await flush();
    expect(started(renders)).toEqual(['a', 'a', 'b']);
    expect([...cache.getSnapshot()]).toEqual([['a', 'blob:t1']]);

    cache.sync([photo('a', 4), photo('b')]);
    renders[2].finish();
    await flush();
    vi.advanceTimersByTime(REFRESH_DEBOUNCE_MS - 1);
    expect(renders, 'A still waits for its edits to settle').toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(started(renders)).toEqual(['a', 'a', 'b', 'a']);
    expect([...cache.getSnapshot()]).toEqual([
      ['a', 'blob:t1'],
      ['b', 'blob:t3'],
    ]);
    expect([...live].sort()).toEqual(['blob:t1', 'blob:t3']);
    cache.dispose();
  });

  it('serves constantly edited photos in turn, and lets a newly opened one wait behind them', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    const open = ['a', 'b', 'c'];
    let version = 0;
    const editAll = () => {
      version += 1;
      cache.sync(open.map((id) => photo(id, version)));
    };
    const settle = async () => {
      editAll();
      renders[renders.length - 1].finish();
      await flush();
    };
    editAll();
    for (let i = 0; i < 4; i++) await settle();
    expect(started(renders)).toEqual(['a', 'b', 'c', 'a', 'b']);
    // Opened while B is encoding: C and A are already waiting, B is not yet back in the line.
    open.push('d');
    for (let i = 0; i < 4; i++) await settle();
    expect(started(renders).slice(5)).toEqual(['c', 'a', 'd', 'b']);
    cache.dispose();
  });

  it('never starts B when it closes while queued', async () => {
    const { deps, renders, live } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 1)]);
    cache.sync([photo('a', 1), photo('b')]);
    cache.sync([photo('a', 2)]);
    renders[0].finish();
    await flush();
    renders[1].finish();
    await flush();
    expect(started(renders)).toEqual(['a', 'a']);
    expect([...cache.getSnapshot()]).toEqual([['a', 'blob:t2']]);
    expect([...live]).toEqual(['blob:t2']);
    cache.dispose();
  });

  it('starts B after one turn of the new A when a retired A was still encoding at reuse', async () => {
    const { deps, renders, revoked, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 1)]);
    cache.dispose();
    cache.sync([photo('a', 1), photo('b')]);
    renders[0].finish();
    await flush();
    cache.sync([photo('a', 2), photo('b')]);
    renders[1].finish();
    await flush();
    expect(started(renders)).toEqual(['a', 'a', 'b']);
    expect(revoked).toEqual(['blob:t1', 'blob:t2']);
    renders[2].finish();
    await flush();
    expect([...cache.getSnapshot()]).toEqual([['b', 'blob:t3']]);
    expect(decoders.peak).toBe(1);
    cache.dispose();
  });

  it('starts B first when a pause ends, although A changed during the pause', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 1)]);
    cache.sync([photo('a', 1), photo('b')], true);
    cache.sync([photo('a', 2), photo('b')], true);
    renders[0].finish();
    await flush();
    expect(renders).toHaveLength(1);
    cache.sync([photo('a', 2), photo('b')]);
    expect(started(renders)).toEqual(['a', 'b']);
    cache.dispose();
  });

  it('redraws A alone once per settlement under frequent edits, then publishes the latest and goes quiet', async () => {
    const { deps, renders, live, decoders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 0)]);
    for (let version = 1; version <= 20; version++) {
      cache.sync([photo('a', version)]);
      renders[version - 1].finish();
      await flush();
      expect(renders).toHaveLength(version + 1);
    }
    renders[20].finish();
    await flush();
    expect(renders).toHaveLength(21);
    expect([...cache.getSnapshot()]).toEqual([['a', 'blob:t21']]);
    expect([...live]).toEqual(['blob:t21']);
    expect(decoders).toEqual({ inFlight: 0, peak: 1, started: 21 });
    expect(vi.getTimerCount()).toBe(0);
    cache.dispose();
  });

  it('gives B the turn after A fails, retries A only for new pixels, and does not retry a failed B', async () => {
    const { deps, renders } = fakeDeps();
    const cache = new ThumbnailCache(deps);
    cache.sync([photo('a', 1)]);
    cache.sync([photo('a', 1), photo('b')]);
    cache.sync([photo('a', 2), photo('b')]);
    renders[0].fail();
    await flush();
    expect(started(renders)).toEqual(['a', 'b']);
    renders[1].fail();
    await flush();
    expect(started(renders)).toEqual(['a', 'b', 'a']);
    renders[2].fail();
    await flush();
    cache.sync([photo('a', 2), photo('b')]);
    await flush();
    expect(renders).toHaveLength(3);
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
    resetOpenPhysicalScopeForTests();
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
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
    expect(ctx?.drawImage).toHaveBeenCalledExactlyOnceWith(bitmap, 0, 0, 192, 128);
    expect(canvas.toBlob).toHaveBeenCalledExactlyOnceWith(expect.any(Function), 'image/webp', 0.82);
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'retires encoder scratch only after the Blob settles (width reset throws: %s)',
    async (refused) => {
      let refuseWidth = refused;
      const { canvas, createImageBitmapStub } = stubBrowser();
      const source = { width: 256, height: 128, close: vi.fn() };
      const resets: string[] = [];
      for (const side of ['width', 'height'] as const) {
        let size = canvas[side];
        Object.defineProperty(canvas, side, {
          get: () => size,
          set(next: number) {
            if (next === 0) {
              resets.push(side);
              if (refuseWidth && side === 'width') throw new Error('width reset refused');
            }
            size = next;
          },
        });
      }
      canvas.toBlob.mockImplementation(() => {});
      const rendering = renderInBrowser(source as unknown as ImageBitmap, 192, 96);

      expect([canvas.width, canvas.height]).toEqual([192, 96]);
      expect(resets).toEqual([]);

      const [[finish]] = canvas.toBlob.mock.calls;
      finish(encoded);
      const blob = await rendering;
      expect(blob).toBe(encoded);
      expect(blob.type).toBe('image/webp');
      const contents = await new Promise<string | ArrayBuffer | null>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsText(blob);
      });
      expect(contents).toBe('thumb');
      expect(resets).toEqual(['width', 'height']);
      expect([canvas.width, canvas.height]).toEqual([refuseWidth ? 192 : 0, 0]);
      expect([source.width, source.height]).toEqual([256, 128]);
      expect(source.close).not.toHaveBeenCalled();
      expect(createImageBitmapStub).not.toHaveBeenCalled();
      // The refused side is owed to the page (PEWORK-2381); give it back so the next case starts clean.
      expect(pageView().hasUnsettledMemory()).toBe(refuseWidth);
      refuseWidth = false;
      expect(pageView().retryUnsettledMemory()).toBe(false);
    }
  );

  it.each([false, true])(
    'preserves the encode outcome when closing its decoded bitmap throws (encode fails: %s)',
    async (failEncode) => {
      const { bitmap, canvas } = stubBrowser();
      const failure = new Error('encoder refused');
      bitmap.close.mockImplementation(() => {
        throw new Error('close refused');
      });
      if (failEncode)
        canvas.toBlob.mockImplementation(() => {
          throw failure;
        });

      const rendering = renderInBrowser(new Blob(['source']), 192, 96);
      if (failEncode) await expect(rendering).rejects.toBe(failure);
      else await expect(rendering).resolves.toBe(encoded);

      expect(bitmap.close).toHaveBeenCalledOnce();
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      // The close that threw is owed to the page until it succeeds.
      bitmap.close.mockImplementation(() => {});
      expect(pageView().retryUnsettledMemory()).toBe(false);
    }
  );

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

  it.each(['no context', 'getContext throws', 'drawImage throws', 'toBlob throws', 'toBlob gives nothing'])(
    'releases its encode surface and leaves the source alone when %s',
    async (fault) => {
      const fail = () => {
        throw new Error('out of memory');
      };
      const { ctx, canvas } = stubBrowser({
        ...(fault === 'no context' && { ctx: null }),
        ...(fault === 'toBlob gives nothing' && { blob: null }),
      });
      if (fault === 'getContext throws') canvas.getContext.mockImplementation(fail);
      if (fault === 'drawImage throws') ctx!.drawImage.mockImplementation(fail);
      if (fault === 'toBlob throws') canvas.toBlob.mockImplementation(fail);
      const source = { width: 256, height: 128 } as unknown as HTMLCanvasElement;
      await expect(renderInBrowser(source, 192, 96)).rejects.toThrow();
      expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect([source.width, source.height]).toEqual([256, 128]);
    }
  );

  it('closes nothing it did not open when the decoder itself fails', async () => {
    const { bitmap, createImageBitmapStub } = stubBrowser();
    createImageBitmapStub.mockRejectedValueOnce(new Error('cannot decode'));
    await expect(renderInBrowser(new Blob(['not an image']), 10, 10)).rejects.toThrow('cannot decode');
    expect(bitmap.close).not.toHaveBeenCalled();
  });
});
