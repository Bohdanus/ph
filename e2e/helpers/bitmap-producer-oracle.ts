export type BitmapAttempt = {
  id: number;
  expectedOutputBytes: number | null;
  outcome: 'pending' | 'resolved' | 'rejected' | 'threw';
  closed: boolean;
};

export type BitmapOracle = {
  snapshot(): { attempts: BitmapAttempt[]; pending: number; peakPending: number };
  /** A non-destructive observation boundary, not a drain or ownership receipt. */
  checkpoint(): number;
};

export type BitmapOracleWindow = Window & { __bitmapOracle: BitmapOracle };

/**
 * Test-only, page-serializable native bitmap observer. Starts are independent of
 * completion and close. A resolved but unclosed result may have been adopted;
 * this is not a workspace ownership ledger or a measurement of native RSS.
 * Attempt metadata stays visible until navigation, including close events for
 * results from an earlier observation window. No source or result is retained.
 *
 * Only this page's `window.createImageBitmap` is observed. Bitmaps from
 * `transferToImageBitmap()`, workers and other realms are not counted, so no new
 * attempt does not mean no bitmap was allocated. `peakPending` counts from
 * installation and `checkpoint()` does not reset it: judge one window by the
 * attempts with ids above its checkpoint.
 */
export function installBitmapProducerOracle(): void {
  const host = window as unknown as BitmapOracleWindow;
  if (host.__bitmapOracle) throw new Error('Bitmap oracle already installed');
  const attempts = new Map<number, BitmapAttempt>();
  const results = new WeakMap<ImageBitmap, BitmapAttempt>();
  let nextId = 0;
  let pending = 0;
  let peakPending = 0;

  // Only an unmodified, single-source call has a simple known output estimate.
  // Blob, crop and resize overloads remain explicitly unknown.
  const estimate = (args: unknown[]): number | null => {
    const source = args[0];
    if (args.length !== 1) return null;
    let width: number;
    let height: number;
    if (source instanceof HTMLImageElement) {
      width = source.naturalWidth;
      height = source.naturalHeight;
    } else if (source instanceof HTMLVideoElement) {
      width = source.videoWidth;
      height = source.videoHeight;
    } else if (
      source instanceof HTMLCanvasElement ||
      source instanceof OffscreenCanvas ||
      source instanceof ImageBitmap ||
      source instanceof ImageData
    ) {
      width = source.width;
      height = source.height;
    } else {
      return null;
    }
    const bytes = width * height * 4;
    return width > 0 && height > 0 && Number.isSafeInteger(bytes) ? bytes : null;
  };

  const create = window.createImageBitmap;
  window.createImageBitmap = function (...args: unknown[]) {
    const attempt: BitmapAttempt = {
      id: ++nextId,
      expectedOutputBytes: null,
      outcome: 'pending',
      closed: false,
    };
    attempts.set(attempt.id, attempt);
    pending += 1;
    peakPending = Math.max(peakPending, pending);
    // Observation must never replace the native call's error.
    try {
      attempt.expectedOutputBytes = estimate(args);
    } catch {
      // Unknown geometry, not a zero-byte attempt.
    }
    let promise: Promise<ImageBitmap>;
    try {
      promise = Reflect.apply(create, window, args);
    } catch (error) {
      attempt.outcome = 'threw';
      pending -= 1;
      throw error;
    }
    return promise.then(
      (bitmap) => {
        attempt.outcome = 'resolved';
        pending -= 1;
        results.set(bitmap, attempt);
        return bitmap;
      },
      (error: unknown) => {
        attempt.outcome = 'rejected';
        pending -= 1;
        throw error;
      }
    );
  };

  const close = ImageBitmap.prototype.close;
  ImageBitmap.prototype.close = function () {
    close.call(this);
    const attempt = results.get(this);
    if (attempt) attempt.closed = true;
  };

  host.__bitmapOracle = {
    snapshot: () => ({ attempts: Array.from(attempts.values(), (attempt) => ({ ...attempt })), pending, peakPending }),
    checkpoint() {
      if (pending !== 0) throw new Error('Cannot checkpoint bitmap oracle with native producers pending');
      return nextId;
    },
  };
}
