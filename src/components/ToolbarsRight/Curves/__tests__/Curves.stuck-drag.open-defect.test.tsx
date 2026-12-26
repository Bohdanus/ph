import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Curves from '../Curves.tsx';
import { IDENTITY_CURVES, normalizeCurvesAdjustment } from '../../../../util/curves-adjust.ts';

/**
 * Open defect, not fixed: a knot drag whose last event never reaches the plot (the release happened
 * outside the window with the capture lost, or the window lost focus) is still held when the same
 * pointer presses again. The press is then refused and the next move of that pointer drags the OLD
 * knot to the new position, instead of the press starting its own gesture. A pointer cannot press
 * twice without an up or a cancel in between, so a press by the owner of the drag proves that the
 * earlier gesture is over. The version before the pointer-ownership fix let any later press take
 * over, and so did not show this.
 */

const store = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const holder = { args: { toolName: 'curves' } as Record<string, unknown> };
  return {
    holder,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => holder.args,
    set: (next: Record<string, unknown>) => {
      holder.args = next;
      listeners.forEach((listener) => listener());
    },
  };
});

vi.mock('../../../../contexts/useCurrentTool.tsx', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useCurrentTool: () => ({
      toolArgs: useSyncExternalStore(store.subscribe, store.get),
      setToolArgs: store.set,
    }),
  };
});
vi.mock('../../../../hooks/useApplyCurves.ts', () => ({
  useApplyCurves: () => ({ applyCurves: vi.fn(), refusal: null, status: null, fence: 'fence' }),
}));

const fire = (type: string, x: number, y: number) => {
  act(() => {
    screen.getByTestId('curve-editor').dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        pointerId: 1,
        isPrimary: true,
        pointerType: 'mouse',
        button: 0,
        clientX: x,
        clientY: y,
      })
    );
  });
};

beforeEach(() => {
  store.holder.args = { toolName: 'curves', curves: IDENTITY_CURVES };
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 0,
    top: 0,
    width: 100,
    height: 100,
    right: 100,
    bottom: 100,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
});
afterEach(() => cleanup());

describe('Curves knot drag whose end never arrived', () => {
  it.fails('lets the same pointer start a new gesture with its next press', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    // The release of that gesture is never delivered. The same pointer presses again elsewhere.
    fire('pointerdown', 80, 20);
    fire('pointermove', 82, 22);
    const knots = normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves).rgb;
    // Expected: the new press added its own knot and dragged it, the first knot stayed where it was.
    expect(knots.map((knot) => knot.map((value) => Math.round(value * 100)))).toEqual([
      [0, 0],
      [50, 50],
      [82, 78],
      [100, 100],
    ]);
  });
});

describe('sanity for the tripwire', () => {
  it('the owner of a drag moves its own knot while the drag is held', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    fire('pointermove', 60, 40);
    const knots = normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves).rgb;
    expect(knots[1]).toEqual([0.6, 0.6]);
  });
});
