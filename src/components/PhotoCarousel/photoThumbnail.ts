/**
 * PEWORK-1024: small, bounded thumbnails for the photo carousel, and the cache that makes them.
 *
 * WHY NOT THE ORIGINAL. Putting the original file in an <img> and letting the browser shrink it does not shrink the
 * work: the browser still decodes the full image for every cell. A 12 MP photo is about 48 MB of pixels once decoded,
 * so thirty open photos are over a gigabyte of decoded pixels just to draw 88 px squares, on top of the documents
 * themselves, and the browser may re-decode when it evicts them. The editor already treats memory as the scarce thing
 * (a photo is closed under pressure rather than allocating another canvas), so the carousel must not add to it.
 *
 * WHAT IT COSTS INSTEAD. The carousel's source is a canvas of at most `THUMBNAIL_MAX_EDGE` px copied from the live
 * photo's document canvas (`useWorkspaceThumbnails.ts`), so no file is decoded for it. Each copy is at most 256 KB of
 * pixels (its encoded WebP is kept beside it), so thirty photos add under ten megabytes of pixels. Only the active photo
 * can change. A new copy of it is taken on every committed paint, not debounced, also while it is the only photo and the
 * feature is on; only the encode is debounced.
 *
 * A Blob source is also accepted and decoded with resize options. That bounds what is kept, not what the decoder may
 * allocate on the way: a browser is free to decode in full and then scale.
 *
 * RULES (the carousel contract): thumbnails are bounded derived data; nothing is allocated for a photo that was closed;
 * a result that arrives after a close or after newer pixels is thrown away; nothing new is started while `paused`
 * (a pressure close is running); work is serial, never a burst; every object URL is revoked.
 *
 * SERIAL COUNTS DECODES, NOT A FLAG (PEWORK-1128). `dispose` retires a generation, and a decode that already started
 * cannot be cancelled: it keeps running and settles later. So "one at a time" is counted on the decodes themselves
 * (`inFlight`), across the generations of one cache, and not on a flag that `dispose` could clear. A cache reused after
 * `dispose` (an effect cleanup and its re-run: a development double mount, a hidden and shown subtree) waits for the
 * retired decode to settle before it starts the next one, and the retired decode never publishes. The guarantee is per
 * cache instance: two separate caches, such as a fresh one made by a real unmount and mount, do not coordinate.
 *
 * THE PAGE (PEWORK-2228). A thumbnail is optional work: the copy and the encode start only if the shared page admission
 * grants them at that moment (`pageStart`). A refusal is not a failure: the last thumbnail stays, the request stays due,
 * and it is asked again once what held the page lets go. The hold covers the synchronous start only. Kept until the
 * encoder answers, it would refuse a switch, a close and an Open.
 *
 * WHAT THE ENCODER OWES (PEWORK-2381). Its canvas and decoded bitmap are retired through the page: a reset or close that
 * does not take stays owed, and `pageStart` starts nothing more until a retry confirms it. A Blob is decoded after the
 * start's hold has gone, so the page is asked again before the canvas is made; a deferred request stays due.
 *
 * TURNS (PEWORK-1471). The encoder takes the due photo that has waited longest. A photo joins the back of the line when
 * it is opened and again when its own encode settles (published, stale or failed), so one that is edited faster than it
 * encodes cannot hold the others back. THE BOUND: with N photos open, a photo that is due and stays due starts after at
 * most N - 1 other encodes, the one already running included. A pause adds time, not turns. It costs one number per
 * open photo.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { retireScratch } from '../../contexts/retire-scratch.ts';

export { releaseCanvas } from '../../util/release-canvas.ts';

/** Longest edge of a thumbnail. A 88 px cell magnified 1.5x on a 2x display needs 264 device px; 256 is enough. */
export const THUMBNAIL_MAX_EDGE = 256;
/** How long edits must stop before the active photo's thumbnail is redrawn. */
export const REFRESH_DEBOUNCE_MS = 800;

export type ThumbnailSource = Blob | ImageBitmap | HTMLCanvasElement | OffscreenCanvas;

/** Fit within `maxEdge` keeping the aspect ratio, never enlarging, at least 1 px. Null for a size with no area. */
export function thumbnailSize(
  width: number,
  height: number,
  maxEdge: number = THUMBNAIL_MAX_EDGE
): { width: number; height: number } | null {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return null;
  const k = Math.min(1, maxEdge / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/**
 * One producer's way onto the page. `claim` returns the release of an optional hold, or null while the page is busy;
 * `again` is then called once, from a microtask, after a holder or a release callback has ended.
 */
export function pageStart(again: () => void): { claim: () => (() => void) | null; cancel: () => void } {
  let stop: (() => void) | null = null;
  let queued = false;
  const cancel = (): void => {
    stop?.();
    stop = null;
  };
  const wake = (): void => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!stop) return;
      cancel();
      again();
    });
  };
  const claim = (): (() => void) | null => {
    const page = pageView();
    // Owed memory is asked about first: `holdHeavy` would retry it, and the end of that retry would wake this again.
    const release =
      page.releaseExecuting() || page.hasUnsettledMemory()
        ? null
        : page.holdHeavy('photo thumbnail', { optional: true });
    if (release) {
      // Before the release is used, so that it does not wake its own producer.
      cancel();
    } else if (!stop) {
      const idle = page.watchIdle(wake, wake);
      const released = page.watchReleaseEnd(wake);
      stop = () => {
        idle();
        released();
      };
    }
    return release;
  };
  return { claim, cancel };
}

/** The browser calls the cache uses, injectable so it can be tested without a browser. */
export type ThumbnailDeps = {
  render: (source: ThumbnailSource, width: number, height: number) => Promise<Blob>;
  createObjectURL: (blob: Blob) => string;
  revokeObjectURL: (url: string) => void;
};

/** The page was taken while a Blob was being decoded. Not a failure of the picture: the request stays due. */
class ThumbnailDeferred extends Error {
  constructor() {
    super('Thumbnail deferred: the page is busy');
  }
}

/**
 * Decodes (a Blob) or draws (a canvas or bitmap) `source` at thumbnail size and encodes it. Exported so its resource
 * handling can be tested with stubbed browser calls; the cache reaches it only through `BROWSER_DEPS`.
 */
export async function renderInBrowser(source: ThumbnailSource, width: number, height: number): Promise<Blob> {
  let bitmap: ImageBitmap | null = null;
  let drawable: CanvasImageSource;
  if (typeof Blob !== 'undefined' && source instanceof Blob) {
    // Asks the decoder for the small size. This is a request, not a bound on the decoder's own peak memory.
    bitmap = await createImageBitmap(source, { resizeWidth: width, resizeHeight: height, resizeQuality: 'medium' });
    drawable = bitmap;
  } else {
    drawable = source as CanvasImageSource;
  }
  let canvas: HTMLCanvasElement | null = null;
  try {
    // A canvas source is drawn inside the caller's own hold. After a decode there is none, so the page is taken again,
    // for the synchronous start of the encoder only.
    let release: (() => void) | null = null;
    if (bitmap) {
      const page = pageView();
      release =
        page.releaseExecuting() || page.hasUnsettledMemory()
          ? null
          : page.holdHeavy('photo thumbnail', { optional: true });
      if (!release) throw new ThumbnailDeferred();
    }
    let encoding: Promise<Blob>;
    try {
      canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      if (canvas.width !== width || canvas.height !== height) throw new Error('Thumbnail surface has the wrong size');
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('No 2D context for the thumbnail');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(drawable, 0, 0, width, height);
      const surface = canvas;
      encoding = new Promise<Blob>((resolve, reject) => {
        surface.toBlob(
          (made) => (made ? resolve(made) : reject(new Error('Thumbnail encoding failed'))),
          'image/webp',
          0.82
        );
      });
    } finally {
      release?.();
    }
    return await encoding;
  } finally {
    if (canvas) retireScratch(canvas);
    // A close that throws is owed, not reported: the encode's own result or error stands.
    const decoded = bitmap;
    if (decoded) {
      pageView().retire(decoded, () => {
        decoded.close();
        return true;
      });
    }
  }
}

const BROWSER_DEPS: ThumbnailDeps = {
  render: renderInBrowser,
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
};

/** One photo's wish for a thumbnail. `version` changes whenever its pixels do. */
export type ThumbnailRequest = Readonly<{
  id: string;
  source: ThumbnailSource;
  /** Pixel size of the photo, so a Blob never has to be decoded in full just to learn it. */
  width: number;
  height: number;
  version: number | string;
  /**
   * For a source that its maker frees: called before the source is read, and the returned function after the last read.
   * `null` when the source is already freed; a newer request for the photo is then on its way.
   */
  borrow?: () => (() => void) | null;
}>;

type Entry = {
  /** The version the photo wants now. */
  version: number | string;
  /** The version `url` was made from. */
  renderedVersion?: number | string;
  url: string | null;
  /** The version that last failed to render, so a bad image is not retried in a loop. */
  failedVersion?: number | string;
  timer: ReturnType<typeof setTimeout> | null;
  ready: boolean;
  /** The request whose source was found freed: any other request for the photo is due, also at the same version. */
  freed?: ThumbnailRequest;
  /** Place in the line for the encoder; the smallest due one goes next. */
  turn: number;
};

/**
 * Keeps one object URL per requested photo. Framework-free so its rules can be tested directly; `usePhotoThumbnails`
 * is the React binding.
 */
export class ThumbnailCache {
  private entries = new Map<string, Entry>();
  private requests = new Map<string, ThumbnailRequest>();
  private listeners = new Set<() => void>();
  private snapshot: ReadonlyMap<string, string> = new Map();
  /** Decodes that have started and not yet settled, whatever generation started them. At most one. */
  private inFlight = 0;
  /** The last place in line given out. */
  private turns = 0;
  private paused = false;
  private generation = 0;
  private readonly page = pageStart(() => this.pump());

  private readonly deps: ThumbnailDeps;
  private readonly debounceMs: number;

  constructor(deps: ThumbnailDeps = BROWSER_DEPS, debounceMs: number = REFRESH_DEBOUNCE_MS) {
    this.deps = deps;
    this.debounceMs = debounceMs;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ReadonlyMap<string, string> => this.snapshot;

  /** Reconciles with the photos now open. Cheap and idempotent: call it on every change. */
  sync(requests: readonly ThumbnailRequest[], paused = false): void {
    this.paused = paused;
    const next = new Map(requests.map((r) => [r.id, r]));
    let changed = false;
    // A closed photo gives its URL back at once.
    for (const [id, entry] of this.entries) {
      if (next.has(id)) continue;
      if (entry.timer !== null) clearTimeout(entry.timer);
      if (entry.url !== null) this.revoke(entry.url);
      this.entries.delete(id);
      changed = true;
    }
    this.requests = next;
    for (const request of requests) {
      const entry = this.entries.get(request.id);
      if (!entry) {
        const turn = ++this.turns;
        this.entries.set(request.id, { version: request.version, url: null, timer: null, ready: true, turn });
        continue;
      }
      if (entry.freed !== undefined && entry.freed !== request) {
        entry.freed = undefined;
        entry.ready = true;
      }
      if (entry.version !== request.version) {
        entry.version = request.version;
        // New pixels: keep showing the old thumbnail and redraw once edits have settled. A photo that never had one
        // gets it straight away.
        if (entry.timer !== null) clearTimeout(entry.timer);
        entry.ready = entry.url === null;
        if (entry.url !== null) {
          entry.timer = setTimeout(() => {
            entry.timer = null;
            entry.ready = true;
            this.pump();
          }, this.debounceMs);
        }
      }
    }
    if (changed) this.publish();
    this.pump();
  }

  dispose(): void {
    this.generation += 1;
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      if (entry.url !== null) this.revoke(entry.url);
    }
    this.entries.clear();
    this.requests.clear();
    this.page.cancel();
    // A decode already running is not cancelled and is not forgotten: `inFlight` stays up until it settles.
    this.publish();
  }

  /** `sync` and `dispose` run in effects, where a throw would take the editor down. */
  private revoke(url: string): void {
    try {
      this.deps.revokeObjectURL(url);
    } catch (error) {
      console.error('Unable to release a thumbnail URL', error);
    }
  }

  private publish(): void {
    const map = new Map<string, string>();
    for (const [id, entry] of this.entries) if (entry.url !== null) map.set(id, entry.url);
    this.snapshot = map;
    for (const listener of this.listeners) listener();
  }

  /**
   * Starts the due render that has waited longest, if no decode is still in flight, whichever generation started it.
   */
  private pump(): void {
    if (this.inFlight > 0 || this.paused) return;
    let next: { id: string; entry: Entry; request: ThumbnailRequest } | null = null;
    for (const [id, entry] of this.entries) {
      const request = this.requests.get(id);
      if (!request || !entry.ready || entry.failedVersion === entry.version) continue;
      if (entry.url !== null && entry.renderedVersion === entry.version) continue;
      if (next === null || entry.turn < next.entry.turn) next = { id, entry, request };
    }
    if (next !== null) void this.render(next.id, next.entry, next.request);
  }

  private async render(id: string, entry: Entry, request: ThumbnailRequest): Promise<void> {
    const size = thumbnailSize(request.width, request.height);
    if (!size) {
      entry.failedVersion = request.version;
      return this.pump();
    }
    // Refused: the photo keeps its place in the line and stays due.
    const release = this.page.claim();
    if (!release) return;
    // The turn is taken before `borrow`, which is the maker's code and may sync this cache again.
    this.inFlight += 1;
    const generation = this.generation;
    const version = request.version;
    const wanted = () => generation === this.generation && this.entries.get(id) === entry && entry.version === version;
    let giveBack: (() => void) | null = null;
    let started = false;
    try {
      let encoding: Promise<Blob>;
      try {
        giveBack = request.borrow ? request.borrow() : () => {};
        if (!giveBack) {
          entry.ready = false;
          entry.freed = request;
          return;
        }
        if (this.paused || !wanted()) return;
        entry.ready = false;
        started = true;
        encoding = this.deps.render(request.source, size.width, size.height);
      } finally {
        release();
      }
      const blob = await encoding;
      const url = this.deps.createObjectURL(blob);
      // Thrown away if the photo closed, the cache was disposed, or newer pixels were requested meanwhile.
      if (!wanted()) {
        this.revoke(url);
      } else {
        if (entry.url !== null) this.revoke(entry.url);
        entry.url = url;
        entry.renderedVersion = version;
        entry.failedVersion = undefined;
        this.publish();
      }
    } catch (error) {
      if (generation === this.generation && this.entries.get(id) === entry) {
        if (error instanceof ThumbnailDeferred) entry.ready = true;
        else entry.failedVersion = version;
      }
    } finally {
      try {
        giveBack?.();
      } catch (error) {
        console.error('Unable to give back a thumbnail source', error);
      }
      this.inFlight -= 1;
      // To the back of the line, behind whatever started waiting while this one was encoding.
      if (started) entry.turn = ++this.turns;
      // Also for a retired generation: a cache reused after `dispose` has requests waiting for exactly this.
      this.pump();
    }
  }
}

export type PhotoThumbnailOptions = Readonly<{
  /** True while a pressure close is running: nothing new is started. */
  paused?: boolean;
}>;

/**
 * Thumbnail URLs by photo id for the photos in `requests`. Memoize `requests` (it is compared by identity); a photo
 * without an entry yet is simply absent, and the carousel draws a neutral placeholder for it.
 */
export function usePhotoThumbnails(
  requests: readonly ThumbnailRequest[],
  options: PhotoThumbnailOptions = {}
): ReadonlyMap<string, string> {
  const [cache] = useState(() => new ThumbnailCache());
  const paused = options.paused === true;
  useEffect(() => {
    cache.sync(requests, paused);
  }, [cache, requests, paused]);
  useEffect(() => () => cache.dispose(), [cache]);
  return useSyncExternalStore(cache.subscribe, cache.getSnapshot);
}
