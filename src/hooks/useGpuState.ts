import { useEffect, useState, useSyncExternalStore } from 'react';
import { pageView } from '../contexts/open-physical-scope.ts';
import { getGpuState, getWebGL2FilterRunner, subscribeGpuState } from '../filters/webgl2-filter-runner.ts';
import type { GpuLifecycleSnapshot } from '../filters/gpu-runner-lifecycle.ts';

/**
 * The GPU lifecycle as React state (PEWORK-1027): re-renders when the GPU is lost, restored or
 * blocked. With `probe`, a state nobody has asked about yet (`unknown`) is settled by asking for the
 * runner once, so a menu that opens learns whether this browser has a GPU at all; without it no
 * context is created.
 *
 * The probe creates a WebGL context (GPU memory the page cannot see), so it is asked on a page that admits a producer (PEWORK-1672): it
 * takes the page for heavy work (`holdHeavy`) for the question alone, and a page that is held (a file opening, a reservation, a
 * command, other heavy work, a running release callback, memory still owed) refuses it before anything is created. It does not poll:
 * it waits for the page's own notice that a custody ended (`watchIdle`), or for the end of a running release callback
 * (`watchReleaseEnd`), and asks again from the top when it comes, and only while `probe` stays true (the menu open, a picture to
 * filter). A refusal only for owed memory is woken by the notice that it was settled where the page gives one, and otherwise by the
 * next custody's end. Closing the menu, a change of the lifecycle and unmounting end the wait, and the notice never asks inside the
 * custody that ended: it brings the hook back through a render. While it waits the state stays `unknown`, which the callers read as
 * "not known to be unusable". */
export function useGpuState(probe = false): GpuLifecycleSnapshot {
  const snapshot = useSyncExternalStore(subscribeGpuState, getGpuState, getGpuState);
  // Bumped by the page's notice, to ask again once it is free.
  const [woken, setWoken] = useState(0);
  useEffect(() => {
    if (!probe || snapshot.state !== 'unknown') return undefined;
    const askAgain = () => setWoken((count) => count + 1);
    // A release callback is running: ask again when the page says it is over.
    if (pageView().releaseExecuting()) return pageView().watchReleaseEnd(askAgain);
    const page = pageView().holdHeavy('GPU probe');
    // Not ours to start: wait for whatever holds the page to let go, then ask again from the top.
    if (!page) return pageView().watchIdle({}, askAgain);
    try {
      // Taking the page retried what was owed, whose cleanup may have asked the runner itself: ask only what is still unknown.
      if (getGpuState().state === 'unknown') getWebGL2FilterRunner();
    } finally {
      page();
    }
    return undefined;
  }, [probe, snapshot.state, woken]);
  return snapshot;
}
