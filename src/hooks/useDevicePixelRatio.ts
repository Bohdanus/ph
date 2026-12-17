import { useSyncExternalStore } from 'react';

/**
 * `window.devicePixelRatio`, guarded, and re-read when the window moves to a display with a
 * different one.
 *
 * The value is read from `window.devicePixelRatio` rather than derived from a media query because
 * that is the number the compositor actually uses, and it is the one a test can stub. The
 * `matchMedia` listener exists only as a change NOTIFICATION: a `(resolution: Ndppx)` query stops
 * matching the moment the ratio moves, so listening to the one captured at mount would fire at most
 * once and never again. The handler therefore re-subscribes against the new value.
 */
export function currentDevicePixelRatio(): number {
  if (typeof window === 'undefined') return 1;

  const ratio = window.devicePixelRatio;
  // A zero or non-finite ratio would make every backing-store size derived from it zero, and a
  // canvas with a zero dimension is 300x150 again by the spec — so the fallback is 1, the value
  // that reproduces a 1:1 canvas.
  return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
}

/**
 * Subscribes to every way the ratio can move. A `useSyncExternalStore` subscription is used because it
 * re-reads the snapshot right after subscribing: a change that landed between the render's read and
 * this subscription already matches the new query, so no event would ever announce it, and the
 * re-read is what catches it (without a synchronous `setState` in an effect).
 */
function subscribeToDevicePixelRatio(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};

  let query: MediaQueryList | null = null;
  // The ratio the live query was built from. Compared on every refresh so a notification that leaves
  // the ratio alone does not tear the subscription down and rebuild it.
  let subscribedFor = currentDevicePixelRatio();

  const subscribeQuery = () => {
    if (typeof window.matchMedia !== 'function') return;
    // Built from the same sanitised value the snapshot returns, never from the raw property: a NaN would
    // otherwise produce `(resolution: NaNdppx)`, a query that can never match or announce anything.
    query = window.matchMedia(`(resolution: ${subscribedFor}dppx)`);
    query.addEventListener('change', refresh);
  };
  const unsubscribeQuery = () => {
    query?.removeEventListener('change', refresh);
    query = null;
  };
  /**
   * Point the live query at the current ratio. The ratio is re-read after each rebuild, because it can
   * move while the query is being created (a change in that gap already matches the new query and
   * would never be announced); the pass count is bounded so a ratio that never settles cannot spin.
   */
  function syncQuery() {
    for (let pass = 0; pass < 3; pass++) {
      const next = currentDevicePixelRatio();
      if (next === subscribedFor) return;
      unsubscribeQuery();
      subscribedFor = next;
      subscribeQuery();
    }
  }
  function refresh() {
    syncQuery();
    onStoreChange();
  }

  subscribeQuery();
  syncQuery();
  // A resize is the fallback notification where the query never fires, and the way a zoom is noticed.
  window.addEventListener('resize', refresh);

  return () => {
    unsubscribeQuery();
    window.removeEventListener('resize', refresh);
  };
}

export function useDevicePixelRatio(): number {
  return useSyncExternalStore(subscribeToDevicePixelRatio, currentDevicePixelRatio, () => 1);
}
