import { useEffect, useSyncExternalStore } from 'react';
import { getGpuState, getWebGL2FilterRunner, subscribeGpuState } from '../filters/webgl2-filter-runner.ts';
import type { GpuLifecycleSnapshot } from '../filters/gpu-runner-lifecycle.ts';

/**
 * The GPU lifecycle as React state (PEWORK-1027): re-renders when the GPU is lost, restored or
 * blocked. With `probe`, a state nobody has asked about yet (`unknown`) is settled by asking for the
 * runner once, so a menu that opens learns whether this browser has a GPU at all; without it no
 * context is created.
 */
export function useGpuState(probe = false): GpuLifecycleSnapshot {
  const snapshot = useSyncExternalStore(subscribeGpuState, getGpuState, getGpuState);
  useEffect(() => {
    if (probe && snapshot.state === 'unknown') getWebGL2FilterRunner();
  }, [probe, snapshot.state]);
  return snapshot;
}
