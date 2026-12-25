// Goes to: src/hooks/__tests__/useAlignedOffset.test.ts
// Registration: none (src/ test, not scripts/__tests__).
//
// The hook that keeps the Aligned source-to-cursor offset, tested on its own: the tool areas reach it only
// through pointer gestures, which cannot tell most of its guards apart.
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { useAlignedOffset } from '../useAlignedOffset.ts';

const A: Point = { x: 130, y: 70 };
const B: Point = { x: -40, y: 5 };
const SOURCE: Point = { x: 150, y: 90 };

type Props = Parameters<typeof useAlignedOffset>[0];

function setup(overrides: Partial<Props> = {}) {
  const publish = vi.fn();
  const initial: Props = { stored: null, source: SOURCE, scope: 'doc|layer', active: true, publish, ...overrides };
  const view = renderHook((props: Props) => useAlignedOffset(props), { initialProps: initial });
  return { ...view, publish, initial };
}

describe('useAlignedOffset', () => {
  it('starts from the offset the tool arguments hold, and from none', () => {
    expect(setup().result.current.current()).toBeNull();
    expect(setup({ stored: undefined }).result.current.current()).toBeNull();
    expect(setup({ stored: A }).result.current.current()).toEqual(A);
  });

  it('lends the offset of a write that is pending, and fixes and publishes it only when the write is accepted', () => {
    const { result, publish } = setup();
    const settle = result.current.hold(A);
    expect(result.current.current()).toEqual(A);
    expect(publish).not.toHaveBeenCalled();
    settle(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(A);
    expect(result.current.current()).toEqual(A);
  });

  it('forgets the offset of a refused write, and returns to the fixed one when there is one', () => {
    const none = setup();
    none.result.current.hold(A)(false);
    expect(none.result.current.current()).toBeNull();
    expect(none.publish).not.toHaveBeenCalled();

    const fixed = setup({ stored: B });
    fixed.result.current.hold(A)(false);
    expect(fixed.result.current.current()).toEqual(B);
    expect(fixed.publish).not.toHaveBeenCalled();
  });

  it('keeps the first fixed offset when a later write is accepted', () => {
    const { result, publish } = setup();
    result.current.hold(A)(true);
    result.current.hold(B)(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(A);
  });

  it('reads at the fixed offset at once when the write that fixes it is accepted after another was refused', () => {
    const { result } = setup();
    const first = result.current.hold(A);
    const second = result.current.hold(A);
    first(false);
    second(true);
    // Before the tool arguments come back with the published offset.
    expect(result.current.current()).toEqual(A);
  });

  it('takes the offset of a pending write away with a new Alt-click, and the fixed one too', () => {
    const { result, publish } = setup({ stored: B });
    result.current.reset();
    expect(result.current.current()).toBeNull();
    const settle = result.current.hold(A);
    result.current.reset();
    settle(true);
    expect(publish).not.toHaveBeenCalled();
    expect(result.current.current()).toBeNull();
    // After a reset nothing is fixed any more, so the next accepted write fixes its own offset.
    result.current.hold(A)(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(A);
  });

  it.each([
    ['document or layer', { scope: 'other|layer' }],
    ['source', { source: { x: 1, y: 1 } }],
  ])('does not let a write pending across a change of %s fix anything', (_label, change) => {
    const { result, rerender, publish, initial } = setup();
    const settle = result.current.hold(A);
    rerender({ ...initial, ...change });
    settle(true);
    expect(publish).not.toHaveBeenCalled();
    expect(result.current.current()).toBeNull();
  });

  it('returns to the stored offset when the scope changes', () => {
    const { result, rerender, initial } = setup({ stored: B });
    result.current.hold(A);
    expect(result.current.current()).toEqual(A);
    rerender({ ...initial, stored: B, scope: 'other|layer' });
    expect(result.current.current()).toEqual(B);
  });

  it('follows the stored offset when the tool arguments change it, and then treats it as fixed', () => {
    const { result, rerender, initial, publish } = setup();
    rerender({ ...initial, stored: B });
    expect(result.current.current()).toEqual(B);
    result.current.hold(A)(true);
    expect(publish).not.toHaveBeenCalled();
    rerender({ ...initial, stored: null });
    expect(result.current.current()).toBeNull();
  });

  it('ignores a write that settles after the tool was left, or after the hook is gone', () => {
    const left = setup();
    const settle = left.result.current.hold(A);
    left.rerender({ ...left.initial, active: false });
    settle(true);
    expect(left.publish).not.toHaveBeenCalled();

    const gone = setup();
    const settleGone = gone.result.current.hold(A);
    gone.unmount();
    settleGone(true);
    expect(gone.publish).not.toHaveBeenCalled();
  });

  it('publishes through the latest callback', () => {
    const { result, rerender, initial, publish } = setup();
    const settle = result.current.hold(A);
    const newer = vi.fn();
    act(() => rerender({ ...initial, publish: newer }));
    settle(true);
    expect(publish).not.toHaveBeenCalled();
    expect(newer).toHaveBeenCalledExactlyOnceWith(A);
  });
});
