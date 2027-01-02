import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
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
const applyCurves = vi.hoisted(() => vi.fn((): Promise<unknown> => Promise.resolve({ ok: true })));
vi.mock('../../../../hooks/useApplyCurves.ts', () => ({
  useApplyCurves: () => ({
    applyCurves,
    refusal: null,
    status: null,
    fence: 'fence',
  }),
}));

const dispatch = (type: string, x: number, y: number, pointerId = 1) => {
  screen.getByTestId('curve-editor').dispatchEvent(
    new PointerEvent(type, {
      bubbles: true,
      pointerId,
      isPrimary: true,
      pointerType: 'mouse',
      button: 0,
      clientX: x,
      clientY: y,
    })
  );
};
const fire = (type: string, x: number, y: number, pointerId = 1) => act(() => dispatch(type, x, y, pointerId));

/** The RGB knots in whole plot percent, x to the right and y upwards. */
const drawn = () =>
  normalizeCurvesAdjustment((store.holder.args as { curves?: unknown }).curves).rgb.map((knot) =>
    knot.map((value) => Math.round(value * 100))
  );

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

describe('Curves knot release', () => {
  const ends = [
    [0, 0],
    [100, 100],
  ];

  it('applies the release position when it differs from the last move', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    fire('pointermove', 60, 40);
    fire('pointerup', 75, 25);
    expect(drawn()).toEqual([ends[0], [75, 75], ends[1]]);
  });

  it('applies the release position when no move was reported at all', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    fire('pointerup', 75, 25);
    expect(drawn()).toEqual([ends[0], [75, 75], ends[1]]);
  });

  it('does not pull a knot to a click beside it', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    fire('pointerup', 50, 50);
    fire('pointerdown', 52, 52);
    fire('pointerup', 52, 52);
    expect(drawn()).toEqual([ends[0], [50, 50], ends[1]]);
  });

  it('moves an end knot on release, vertically only, and clamps a release outside the plot', () => {
    render(<Curves />);
    fire('pointerdown', 0, 100);
    fire('pointerup', 40, 80);
    expect(drawn()).toEqual([[0, 20], ends[1]]);
    fire('pointerdown', 0, 80);
    fire('pointerup', -30, 400);
    expect(drawn()).toEqual(ends);
  });

  it('takes no position from a cancel or from another pointer', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    fire('pointermove', 60, 40);
    fire('pointerup', 90, 10, 2);
    fire('pointercancel', 75, 25);
    fire('pointerup', 75, 25);
    expect(drawn()).toEqual([ends[0], [60, 60], ends[1]]);
  });

  it('moves the added knot when the move and release arrive before a re-render', () => {
    render(<Curves />);
    act(() => {
      dispatch('pointerdown', 50, 50);
      dispatch('pointermove', 60, 40);
      dispatch('pointerup', 75, 25);
    });
    expect(drawn()).toEqual([ends[0], [75, 75], ends[1]]);
  });

  it('holds no drag when the pointer cannot be captured, and the next press starts one', () => {
    render(<Curves />);
    const editor = screen.getByTestId('curve-editor');
    editor.setPointerCapture = () => {
      throw new DOMException('no active pointer', 'NotFoundError');
    };
    fire('pointerdown', 50, 50);
    fire('pointermove', 60, 40);
    expect(drawn()).toEqual([ends[0], [50, 50], ends[1]]);
    editor.setPointerCapture = () => {};
    fire('pointerdown', 20, 70, 2);
    fire('pointerup', 25, 65, 2);
    expect(drawn()).toEqual([ends[0], [25, 35], [50, 50], ends[1]]);
  });
});

describe('Curves knot drag across a replaced draft', () => {
  it.each(['curves-reset', 'curves-apply'])('ends at %s, so its release edits nothing', async (button) => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    // Off the diagonal: a curve that is still the identity leaves both buttons disabled.
    fire('pointermove', 60, 20);
    await act(async () => {
      fireEvent.click(screen.getByTestId(button));
    });
    expect(drawn()).toHaveLength(2);
    fire('pointermove', 70, 30);
    fire('pointerup', 80, 20);
    expect(drawn()).toEqual([
      [0, 0],
      [100, 100],
    ]);
  });
});

/** PEWORK-2371: a drag knows its point by index, so it ends when any other point changes under it. */
describe('Curves knot drag whose list changed under it', () => {
  const FIVE: [number, number][] = [
    [0, 0],
    [0.25, 0.25],
    [0.5, 0.5],
    [0.75, 0.75],
    [1, 1],
  ];
  const percent = (knots: [number, number][]) => knots.map((knot) => knot.map((value) => Math.round(value * 100)));
  const knotAt = (index: number) => screen.getAllByTestId('curve-knot')[index]!;
  // Shift takes the large arrow step, which shows in whole percent; Delete and Backspace ignore it.
  const key = (index: number, name: string) =>
    act(() => void fireEvent.keyDown(knotAt(index), { key: name, shiftKey: true }));

  beforeEach(() => {
    store.holder.args = { toolName: 'curves', curves: { ...IDENTITY_CURVES, rgb: FIVE } };
  });

  it.each([
    ['Delete', 1],
    ['Backspace', 2],
    ['Delete', 3],
    ['ArrowUp', 1],
    // Moves that point sideways only, so the check has to compare x as well as y.
    ['ArrowRight', 1],
  ])('edits nothing more once %s on point %i has changed the list', (name, index) => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    key(index, name);
    const afterKey = drawn();
    expect(afterKey).not.toEqual(percent(FIVE));

    fire('pointermove', 60, 70);
    fire('pointerup', 61, 71);

    expect(drawn()).toEqual(afterKey);
  });

  it('keeps the drag through a nudge of the held point itself, and the pointer places it', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    key(2, 'ArrowUp');
    fire('pointermove', 60, 40);
    fire('pointerup', 60, 40);

    expect(drawn()).toEqual([
      [0, 0],
      [25, 25],
      [60, 60],
      [75, 75],
      [100, 100],
    ]);
  });

  it('edits nothing more once a double-click from another input has removed a point', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    act(() => void fireEvent.doubleClick(screen.getByTestId('curve-editor'), { clientX: 25, clientY: 75 }));
    const afterRemoval = drawn();
    expect(afterRemoval).toHaveLength(4);

    fire('pointermove', 60, 70);
    fire('pointerup', 61, 71);

    expect(drawn()).toEqual(afterRemoval);
  });

  it('leaves the curve a refused Apply put back alone', async () => {
    let refuse!: () => void;
    applyCurves.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          refuse = () => resolve({ ok: false, refusal: 'commit-refused' });
        })
    );
    // Off the straight line, or Apply stays disabled.
    const lifted = FIVE.map((knot, index): [number, number] => (index === 2 ? [0.5, 0.6] : knot));
    store.holder.args = { toolName: 'curves', curves: { ...IDENTITY_CURVES, rgb: lifted } };
    render(<Curves />);
    fireEvent.click(screen.getByTestId('curves-apply'));
    expect(drawn()).toHaveLength(2);
    // The top end point of the emptied panel: taking it changes nothing, so the refusal still restores.
    fire('pointerdown', 100, 0);
    await act(async () => refuse());
    expect(drawn()).toEqual(percent(lifted));

    fire('pointermove', 60, 70);
    fire('pointerup', 61, 71);

    expect(drawn()).toEqual(percent(lifted));
  });

  it('starts a fresh drag with the next press', () => {
    render(<Curves />);
    fire('pointerdown', 50, 50);
    key(1, 'Delete');
    fire('pointerup', 50, 50);

    fire('pointerdown', 50, 50);
    fire('pointermove', 60, 40);
    fire('pointerup', 60, 40);

    expect(drawn()).toEqual([
      [0, 0],
      [60, 60],
      [75, 75],
      [100, 100],
    ]);
  });
});
