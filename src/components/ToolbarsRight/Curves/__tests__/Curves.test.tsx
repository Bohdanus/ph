import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Curves from '../Curves.tsx';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../../../util/curves-adjust.ts';
import {
  rasterCommandFailure,
  type RasterCommandRefusal,
  type RasterCommandResult,
} from '../../../../hooks/raster-command-refusal.ts';

const state = vi.hoisted(() => ({
  toolArgs: { toolName: 'curves' } as Record<string, unknown>,
  refusal: null as RasterCommandRefusal | null,
  status: null as RasterCommandRefusal | null,
  fence: '["doc-1","layer-1"]',
}));
const mockSetToolArgs = vi.hoisted(() => vi.fn());
const mockApplyCurves = vi.hoisted(() =>
  vi.fn(async (_curves: unknown): Promise<RasterCommandResult> => ({ ok: true }))
);

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: state.toolArgs, setToolArgs: mockSetToolArgs }),
}));
vi.mock('../../../../hooks/useApplyCurves.ts', () => ({
  useApplyCurves: () => ({
    applyCurves: mockApplyCurves,
    refusal: state.refusal,
    status: state.status,
    fence: state.fence,
  }),
}));

const lifted: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.7],
    [1, 1],
  ],
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  mockApplyCurves.mockResolvedValue({ ok: true });
  state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
  state.refusal = null;
  state.status = null;
  state.fence = '["doc-1","layer-1"]';
});

describe('Curves panel', () => {
  it('offers the four channels, starting on RGB with its two end knots', () => {
    render(<Curves />);

    for (const name of ['RGB', 'Red', 'Green', 'Blue']) expect(screen.getByRole('radio', { name })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'RGB' }).getAttribute('aria-checked')).toBe('true');
    expect(screen.getAllByTestId('curve-knot')).toHaveLength(2);
    expect(screen.getByRole('group', { name: 'RGB curve' })).toBeInTheDocument();
  });

  it('disables Apply and Reset while the curves are unchanged', () => {
    render(<Curves />);

    expect((screen.getByTestId('curves-apply') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('curves-reset') as HTMLButtonElement).disabled).toBe(true);
  });

  it('switches the edited curve with the channel buttons', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);
    expect(screen.getAllByTestId('curve-knot')).toHaveLength(3);

    fireEvent.click(screen.getByRole('radio', { name: 'Red' }));

    expect(screen.getByRole('group', { name: 'Red curve' })).toBeInTheDocument();
    expect(screen.getAllByTestId('curve-knot')).toHaveLength(2);
  });

  it('nudges a focused knot with the arrow keys, changing only the selected channel', () => {
    render(<Curves />);
    fireEvent.click(screen.getByRole('radio', { name: 'Green' }));

    fireEvent.keyDown(screen.getAllByTestId('curve-knot')[1]!, { key: 'ArrowDown', shiftKey: true });

    const next = mockSetToolArgs.mock.calls[0]![0] as { toolName: string; curves: CurvesAdjustment };
    expect(next.toolName).toBe('curves');
    expect(next.curves.green[1]![1]).toBeCloseTo(1 - 10 / 255, 6);
    expect(next.curves.rgb).toEqual(IDENTITY_CURVES.rgb);
    expect(next.curves.red).toEqual(IDENTITY_CURVES.red);
  });

  it('removes an interior knot with Delete and keeps the end knots', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);

    fireEvent.keyDown(screen.getAllByTestId('curve-knot')[1]!, { key: 'Delete' });
    expect((mockSetToolArgs.mock.calls[0]![0] as { curves: CurvesAdjustment }).curves.rgb).toHaveLength(2);

    mockSetToolArgs.mockClear();
    fireEvent.keyDown(screen.getAllByTestId('curve-knot')[0]!, { key: 'Delete' });
    expect((mockSetToolArgs.mock.calls[0]![0] as { curves: CurvesAdjustment }).curves.rgb).toHaveLength(3);
  });

  it('applies the edited curves once when Apply is pressed, then empties the panel', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });

    expect(mockApplyCurves).toHaveBeenCalledExactlyOnceWith(lifted);
    // One reset to the identity, and no restore: the edit was accepted.
    expect(mockSetToolArgs).toHaveBeenCalledExactlyOnceWith({ toolName: 'curves', curves: IDENTITY_CURVES });
  });

  it('puts the curve back when the commit is refused, so edits are not lost', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const view = render(<Curves />);
    // Behave like the real store: the optimistic reset is published before the commit resolves.
    mockApplyCurves.mockImplementationOnce(async () => {
      state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
      view.rerender(<Curves />);
      return { ok: false, refusal: rasterCommandFailure('curves', 'commit-refused') };
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });

    expect(mockSetToolArgs).toHaveBeenCalledTimes(2);
    expect(mockSetToolArgs.mock.calls[0]![0]).toEqual({ toolName: 'curves', curves: IDENTITY_CURVES });
    expect(mockSetToolArgs.mock.calls[1]![0]).toEqual({ toolName: 'curves', curves: lifted });
  });

  it('does not overwrite edits made while a refused commit was pending', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    let finish: (result: RasterCommandResult) => void = () => undefined;
    mockApplyCurves.mockImplementationOnce(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    const view = render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    // The user draws a new curve while the commit is in flight.
    state.toolArgs = { toolName: 'curves', curves: { ...IDENTITY_CURVES, green: lifted.rgb } };
    view.rerender(<Curves />);
    mockSetToolArgs.mockClear();
    await act(async () => finish({ ok: false, refusal: rasterCommandFailure('curves', 'commit-refused') }));

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  /** An Apply whose commit stays in flight until the test settles it, as the real store's does. */
  const holdNextApply = () => {
    const held = { finish: (_result: RasterCommandResult) => {} };
    mockApplyCurves.mockImplementationOnce(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          held.finish = resolve;
        })
    );
    return held;
  };
  const refused = () => ({ ok: false as const, refusal: rasterCommandFailure('curves', 'commit-refused') });
  const drawn: CurvesAdjustment = { ...IDENTITY_CURVES, green: lifted.rgb };

  it('does not bring the old curve back over a draft the user edited and then reset (PEWORK-224)', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const held = holdNextApply();
    const view = render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    // The user draws on the emptied panel, which publishes an edit, and then presses Reset.
    state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
    view.rerender(<Curves />);
    fireEvent.keyDown(screen.getAllByTestId('curve-knot')[0]!, { key: 'ArrowUp' });
    state.toolArgs = { toolName: 'curves', curves: drawn };
    view.rerender(<Curves />);
    fireEvent.click(screen.getByTestId('curves-reset'));
    // The panel is empty again, exactly as it was when Apply emptied it: only the revision differs.
    state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
    view.rerender(<Curves />);
    mockSetToolArgs.mockClear();

    await act(async () => held.finish(refused()));

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('puts the curve back when the refusal settles before the panel has rendered the reset', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);
    // Like the real store, every published value is what the next render shows. No rerender is
    // forced inside the commit: a refusal that needs no real wait settles in microtasks. The restore
    // relies on the emptied panel having rendered, and run its effects, before that continuation.
    mockSetToolArgs.mockImplementation((next: Record<string, unknown>) => {
      state.toolArgs = next;
    });
    mockApplyCurves.mockResolvedValueOnce(refused());

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });

    expect(mockSetToolArgs).toHaveBeenCalledTimes(2);
    expect(mockSetToolArgs.mock.calls[1]![0]).toEqual({ toolName: 'curves', curves: lifted });
  });

  it('logs a rejected commit instead of swallowing it', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockApplyCurves.mockRejectedValueOnce(new Error('store unmounted'));
    render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });

    expect(error).toHaveBeenCalledWith('Curves apply rejected', expect.any(Error));
    error.mockRestore();
  });

  it('does not bring the old curve back once the user has edited the draft back to empty', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const held = holdNextApply();
    const view = render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    // Nudge an end knot up and then down again through the panel's own editing: two edits, and the
    // draft is the empty curve once more.
    state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
    view.rerender(<Curves />);
    fireEvent.keyDown(screen.getAllByTestId('curve-knot')[0]!, { key: 'ArrowUp' });
    fireEvent.keyDown(screen.getAllByTestId('curve-knot')[0]!, { key: 'ArrowDown' });
    state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
    view.rerender(<Curves />);
    mockSetToolArgs.mockClear();

    await act(async () => held.finish(refused()));

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('does not bring the old curve back once the user has pressed Reset', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const held = holdNextApply();
    const view = render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    // The panel shows a curve (however it got there) and Reset empties it: the only revision change
    // is the Reset itself.
    state.toolArgs = { toolName: 'curves', curves: drawn };
    view.rerender(<Curves />);
    fireEvent.click(screen.getByTestId('curves-reset'));
    state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
    view.rerender(<Curves />);
    mockSetToolArgs.mockClear();

    await act(async () => held.finish(refused()));

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('does not bring the curve back into another document or onto another layer', async () => {
    for (const moved of ['["doc-2","layer-1"]', '["doc-1","layer-2"]']) {
      mockSetToolArgs.mockClear();
      state.toolArgs = { toolName: 'curves', curves: lifted };
      state.fence = '["doc-1","layer-1"]';
      const held = holdNextApply();
      const view = render(<Curves />);

      await act(async () => {
        fireEvent.click(screen.getByTestId('curves-apply'));
      });
      state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
      state.fence = moved;
      view.rerender(<Curves />);
      mockSetToolArgs.mockClear();
      await act(async () => held.finish(refused()));

      expect(mockSetToolArgs, moved).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it('disables Apply while a commit is in flight and enables it again once it settles', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const held = holdNextApply();
    const view = render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    // A new curve drawn meanwhile would enable Apply, but pressing it would do nothing and say nothing.
    state.toolArgs = { toolName: 'curves', curves: drawn };
    view.rerender(<Curves />);
    expect(screen.getByTestId('curves-apply')).toBeDisabled();

    await act(async () => held.finish({ ok: true }));

    expect(screen.getByTestId('curves-apply')).not.toBeDisabled();
  });

  it('puts the curve back when the commit rejects, and leaves no rejection unhandled', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    const view = render(<Curves />);
    mockApplyCurves.mockImplementationOnce(async () => {
      state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
      view.rerender(<Curves />);
      throw new Error('store unmounted');
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });

    expect(mockSetToolArgs).toHaveBeenCalledTimes(2);
    expect(mockSetToolArgs.mock.calls[1]![0]).toEqual({ toolName: 'curves', curves: lifted });
    // The store publishes the restored curve; the settled commit no longer holds Apply back.
    state.toolArgs = { toolName: 'curves', curves: lifted };
    view.rerender(<Curves />);
    expect(screen.getByTestId('curves-apply')).not.toBeDisabled();
  });

  it('applies once however many times Apply is pressed while the commit is in flight', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    let finish: (result: RasterCommandResult) => void = () => undefined;
    mockApplyCurves.mockImplementationOnce(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
      fireEvent.click(screen.getByTestId('curves-apply'));
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    await act(async () => finish({ ok: true }));

    expect(mockApplyCurves).toHaveBeenCalledTimes(1);
  });

  it('does not restore into a panel that has gone away', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    let finish: (result: RasterCommandResult) => void = () => undefined;
    mockApplyCurves.mockImplementationOnce(
      () =>
        new Promise<RasterCommandResult>((resolve) => {
          finish = resolve;
        })
    );
    const view = render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });
    view.unmount();
    mockSetToolArgs.mockClear();
    await act(async () => finish({ ok: false, refusal: rasterCommandFailure('curves', 'commit-refused') }));

    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('does not apply at all while a refusal is known in advance, even if the button is driven directly', async () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    state.refusal = {
      code: 'locked',
      message: 'Curves cannot change a locked layer. Unlock it in the Layers panel first.',
    };
    render(<Curves />);

    await act(async () => {
      fireEvent.click(screen.getByTestId('curves-apply'));
    });

    expect(mockApplyCurves).not.toHaveBeenCalled();
    expect(mockSetToolArgs).not.toHaveBeenCalled();
  });

  it('survives stored args whose channels are missing or corrupt', () => {
    state.toolArgs = { toolName: 'curves', curves: { rgb: 'x', red: [[0, 'a']], green: null } };

    render(<Curves />);
    fireEvent.click(screen.getByRole('radio', { name: 'Blue' }));

    expect(screen.getAllByTestId('curve-knot')).toHaveLength(2);
    expect((screen.getByTestId('curves-apply') as HTMLButtonElement).disabled).toBe(true);
  });

  it('disables Apply with the reason when the layer is refused in advance', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    state.refusal = {
      code: 'locked',
      message: 'Curves cannot change a locked layer. Unlock it in the Layers panel first.',
    };
    state.status = state.refusal;
    render(<Curves />);

    const apply = screen.getByTestId('curves-apply');
    expect(apply).toBeDisabled();
    expect(apply).toHaveAttribute('title', state.refusal.message);
    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(state.refusal.message);
    expect(notice).toHaveAttribute('data-code', 'locked');
    expect(apply).toHaveAttribute('aria-describedby', notice.id);
  });

  it('keeps Apply enabled beside the reason the last Apply was refused for', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    state.status = rasterCommandFailure('curves', 'commit-refused');
    render(<Curves />);

    const apply = screen.getByTestId('curves-apply');
    expect(apply).not.toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent(
      'Curves could not be applied to this layer. Nothing was changed.'
    );
    expect(apply).toHaveAttribute('aria-describedby', screen.getByRole('status').id);
  });

  it('shows no reason when nothing is refused', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByTestId('curves-apply')).not.toHaveAttribute('aria-describedby');
  });

  it('resets to the identity curves', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);

    fireEvent.click(screen.getByTestId('curves-reset'));

    expect(mockSetToolArgs).toHaveBeenCalledExactlyOnceWith({ toolName: 'curves', curves: IDENTITY_CURVES });
  });

  it('survives stored args with no curves at all', () => {
    state.toolArgs = { toolName: 'curves' };

    render(<Curves />);

    expect(screen.getAllByTestId('curve-knot')).toHaveLength(2);
    expect((screen.getByTestId('curves-apply') as HTMLButtonElement).disabled).toBe(true);
  });

  describe('pointer editing', () => {
    beforeEach(() => {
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

    it('ignores a right-click and a non-primary pointer', () => {
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');

      fireEvent.pointerDown(plot, { clientX: 50, clientY: 30, pointerId: 1, isPrimary: true, button: 2 });
      fireEvent.pointerDown(plot, { clientX: 50, clientY: 30, pointerId: 2, isPrimary: false, button: 0 });

      expect(mockSetToolArgs).not.toHaveBeenCalled();
    });

    it('adds a knot where the empty plot is pressed', () => {
      render(<Curves />);

      fireEvent.pointerDown(screen.getByTestId('curve-editor'), {
        clientX: 50,
        clientY: 30,
        pointerId: 1,
        isPrimary: true,
      });

      const rgb = (mockSetToolArgs.mock.calls[0]![0] as { curves: CurvesAdjustment }).curves.rgb;
      expect(rgb).toHaveLength(3);
      expect(rgb[1]![0]).toBeCloseTo(0.5, 6);
      expect(rgb[1]![1]).toBeCloseTo(0.7, 6);
    });

    it('drags an existing knot and stops when the pointer is released', () => {
      state.toolArgs = { toolName: 'curves', curves: lifted };
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');

      fireEvent.pointerDown(plot, { clientX: 50, clientY: 30, pointerId: 1, isPrimary: true });
      expect(mockSetToolArgs).not.toHaveBeenCalled();
      fireEvent.pointerMove(plot, { clientX: 55, clientY: 20, pointerId: 1, isPrimary: true });

      const moved = (mockSetToolArgs.mock.calls[0]![0] as { curves: CurvesAdjustment }).curves.rgb;
      expect(moved[1]![0]).toBeCloseTo(0.55, 6);
      expect(moved[1]![1]).toBeCloseTo(0.8, 6);

      mockSetToolArgs.mockClear();
      fireEvent.pointerUp(plot, { clientX: 55, clientY: 20, pointerId: 1 });
      fireEvent.pointerMove(plot, { clientX: 70, clientY: 10, pointerId: 1 });
      expect(mockSetToolArgs).not.toHaveBeenCalled();
    });

    it('keeps gesture ownership when another primary pointer presses, moves or releases', () => {
      state.toolArgs = { toolName: 'curves', curves: lifted };
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');

      fireEvent.pointerDown(plot, { clientX: 50, clientY: 30, pointerId: 1, isPrimary: true });
      fireEvent.pointerDown(plot, { clientX: 90, clientY: 90, pointerId: 2, isPrimary: true, button: 0 });
      fireEvent.pointerMove(plot, { clientX: 90, clientY: 90, pointerId: 2 });
      fireEvent.pointerUp(plot, { pointerId: 2 });
      expect(mockSetToolArgs).not.toHaveBeenCalled();

      fireEvent.pointerMove(plot, { clientX: 55, clientY: 20, pointerId: 1, isPrimary: true });
      expect(mockSetToolArgs).toHaveBeenCalledTimes(1);
    });

    it('clears only the matching lost capture and accepts a fresh drag', () => {
      state.toolArgs = { toolName: 'curves', curves: lifted };
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');
      const press = (pointerId: number) =>
        fireEvent.pointerDown(plot, { clientX: 50, clientY: 30, pointerId, isPrimary: true, button: 0 });
      const move = (pointerId: number) => fireEvent.pointerMove(plot, { clientX: 55, clientY: 20, pointerId });
      const lose = (pointerId: number) =>
        fireEvent(plot, new PointerEvent('lostpointercapture', { bubbles: true, pointerId }));
      press(1);
      lose(2);
      move(1);
      expect(mockSetToolArgs).toHaveBeenCalledTimes(1);

      mockSetToolArgs.mockClear();
      lose(1);
      move(1);
      expect(mockSetToolArgs).not.toHaveBeenCalled();
      press(3);
      move(3);
      expect(mockSetToolArgs).toHaveBeenCalledTimes(1);
    });

    it('does not apply a previous channel drag after switching channels', () => {
      state.toolArgs = { toolName: 'curves', curves: lifted };
      render(<Curves />);
      fireEvent.pointerDown(screen.getByTestId('curve-editor'), {
        clientX: 50,
        clientY: 30,
        pointerId: 1,
        isPrimary: true,
        button: 0,
      });
      fireEvent.click(screen.getByTestId('curves-channel-red'));
      mockSetToolArgs.mockClear();
      fireEvent.pointerMove(screen.getByTestId('curve-editor'), { clientX: 55, clientY: 20, pointerId: 1 });
      expect(mockSetToolArgs).not.toHaveBeenCalled();
    });

    // The press captures the pointer on the plot, so a browser aims `dblclick` at the plot, not at the point.
    it('removes the point under a double-click that the plot receives', () => {
      state.toolArgs = { toolName: 'curves', curves: lifted };
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');
      const at = { clientX: 50, clientY: 30, pointerId: 1, isPrimary: true };

      fireEvent.pointerDown(plot, at);
      fireEvent.pointerUp(plot, at);
      fireEvent.pointerDown(plot, at);
      fireEvent.pointerUp(plot, at);
      fireEvent.doubleClick(plot, at);

      const rgb = (mockSetToolArgs.mock.calls.at(-1)![0] as { curves: CurvesAdjustment }).curves.rgb;
      expect(rgb).toHaveLength(2);
    });

    it('keeps the point that a double-click on the empty plot adds', () => {
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');
      const at = { clientX: 50, clientY: 30, pointerId: 1, isPrimary: true };

      fireEvent.pointerDown(plot, at);
      fireEvent.pointerUp(plot, at);
      mockSetToolArgs.mockClear();
      fireEvent.pointerDown(plot, at);
      fireEvent.pointerUp(plot, at);
      mockSetToolArgs.mockClear();
      fireEvent.doubleClick(plot, at);

      expect(mockSetToolArgs).not.toHaveBeenCalled();
    });
  });
});
