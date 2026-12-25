// Goes to: src/hooks/__tests__/useAlignedOffset.open-defect.test.ts
// Registration: none (src/ test, not scripts/__tests__).
//
// OPEN DEFECT, pinned with it.fails: it passes while the defect exists and starts failing the day it is fixed;
// then turn it into a plain it and flip the matching flag in AlignedOffset.model.test.tsx.
//
// A refused write takes back every offset it lent, including the one an earlier write that is still pending
// lent to the stroke before. A stroke pressed after the refusal then reads at its own offset, and when the
// pending write is accepted afterwards the fixed offset is a different one from the one that stroke was drawn at.
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { useAlignedOffset } from '../useAlignedOffset.ts';

const A: Point = { x: 27, y: 50 };

describe('useAlignedOffset open defect', () => {
  it.fails('a stroke pressed after a refusal still reads at the offset an earlier pending write lent', () => {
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
