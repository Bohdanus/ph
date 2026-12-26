// A refused write must not take back the offset an earlier write that is still pending lent to the same stroke
// sequence: the next stroke reads at it, and it is the offset that becomes fixed.
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { settleAfter, useAlignedOffset } from '../useAlignedOffset.ts';

const A: Point = { x: 27, y: 50 };

describe('useAlignedOffset with refused writes', () => {
  it('a stroke pressed after a refusal still reads at the offset an earlier pending write lent', () => {
    const publish = vi.fn();
    const { result } = renderHook(() =>
      useAlignedOffset({ stored: null, source: { x: 55, y: 157 }, scope: 'doc|layer', active: true, publish })
    );
    const first = result.current.hold(A);
    const second = result.current.hold(A);
    second(false);
    // The first write is still pending, with A. The next stroke should read at A, not start over.
    expect(result.current.current()).toEqual(A);
    first(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(A);
  });

  it('counts a write that throws as refused, so it cannot hold a later refused offset', async () => {
    const { result } = renderHook(() =>
      useAlignedOffset({ stored: null, source: { x: 55, y: 157 }, scope: 'doc|layer', active: true, publish: vi.fn() })
    );
    const failed = settleAfter(Promise.reject(new Error('write failed')), result.current.hold(A));
    await expect(failed).rejects.toThrow('write failed');
    expect(result.current.current()).toBeNull();
    await settleAfter(false, result.current.hold({ x: 1, y: 2 }));
    expect(result.current.current()).toBeNull();
  });
});
