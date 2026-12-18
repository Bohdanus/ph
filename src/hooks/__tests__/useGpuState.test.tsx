import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetWebGL2FilterRunnerForTests } from '../../filters/webgl2-filter-runner.ts';
import { useGpuState } from '../useGpuState.ts';

/** PEWORK-1027: the GPU lifecycle as React state, and the probe that settles `unknown`. */

const getContext = vi.fn((): unknown => null);

beforeEach(() => {
  getContext.mockClear();
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      getContext = getContext;
    }
  );
  resetWebGL2FilterRunnerForTests();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetWebGL2FilterRunnerForTests();
});

describe('useGpuState', () => {
  it('without a probe creates no context and reads unknown', () => {
    const { result } = renderHook(() => useGpuState());
    expect(result.current.state).toBe('unknown');
    expect(getContext).not.toHaveBeenCalled();
  });

  it('with a probe asks once, and re-renders with what it learned', () => {
    const { result, rerender } = renderHook(() => useGpuState(true));
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ state: 'blocked', reason: 'no-webgl2' });
    rerender();
    expect(getContext).toHaveBeenCalledTimes(1);
  });

  it('follows the lifecycle: a reset is seen', () => {
    const { result } = renderHook(() => useGpuState(true));
    expect(result.current.state).toBe('blocked');
    act(() => resetWebGL2FilterRunnerForTests());
    // The reset is seen as `unknown`, and the probe asks again.
    expect(getContext).toHaveBeenCalledTimes(2);
    expect(result.current.state).toBe('blocked');
  });
});
