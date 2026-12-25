// A refused write must not take back the offset an earlier write that is still pending lent to the same stroke
// sequence: the next stroke reads at it, and it is the offset that becomes fixed.
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { useAlignedOffset } from '../useAlignedOffset.ts';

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
});
