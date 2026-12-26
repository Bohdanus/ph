import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Curves from '../Curves.tsx';
import { IDENTITY_CURVES, normalizeCurvesAdjustment } from '../../../../util/curves-adjust.ts';

/**
 * A knot drag whose last event never reaches the plot (the release happened outside the window with the capture lost)
 * is still held when the same pointer presses again. A pointer cannot press twice without an up or a cancel in
 * between, so that press proves the earlier gesture is over and starts its own.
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
  it('lets the same pointer start a new gesture with its next press', () => {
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

describe('a press that takes no knot after a lost release', () => {
  it('still ends the old drag, so the next move leaves that knot alone', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    // The same column, far off in y: no knot is near enough to take and none can be added there.
    fire('pointerdown', 50, 5);
    fire('pointermove', 80, 90);
    const knots = normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves).rgb;
    expect(knots.map((knot) => knot.map((value) => Math.round(value * 100)))).toEqual([
      [0, 0],
      [50, 50],
      [100, 100],
    ]);
  });
});

describe('Curves knot drag that is still held', () => {
  it('the owner of a drag moves its own knot while the drag is held', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    fire('pointermove', 60, 40);
    const knots = normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves).rgb;
    expect(knots[1]).toEqual([0.6, 0.6]);
  });
});
