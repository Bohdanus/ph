import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Curves from '../Curves.tsx';
import { IDENTITY_CURVES, type CurvesAdjustment } from '../../../../util/curves-adjust.ts';
import { rasterCommandFailure, type RasterCommandRefusal } from '../../../../hooks/raster-command-refusal.ts';

const state = vi.hoisted(() => ({
  toolArgs: { toolName: 'curves' } as Record<string, unknown>,
  refusal: null as RasterCommandRefusal | null,
  status: null as RasterCommandRefusal | null,
}));
const mockSetToolArgs = vi.hoisted(() => vi.fn());
const mockApplyCurves = vi.hoisted(() => vi.fn(async () => ({ ok: true }) as const));

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: state.toolArgs, setToolArgs: mockSetToolArgs }),
}));
vi.mock('../../../../hooks/useApplyCurves.ts', () => ({
  useApplyCurves: () => ({ applyCurves: mockApplyCurves, refusal: state.refusal, status: state.status }),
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
  state.toolArgs = { toolName: 'curves', curves: IDENTITY_CURVES };
  state.refusal = null;
  state.status = null;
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

  it('applies the edited curves once when Apply is pressed', () => {
    state.toolArgs = { toolName: 'curves', curves: lifted };
    render(<Curves />);

    fireEvent.click(screen.getByTestId('curves-apply'));

    expect(mockApplyCurves).toHaveBeenCalledExactlyOnceWith(lifted);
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

    it('adds a knot where the empty plot is pressed', () => {
      render(<Curves />);

      fireEvent.pointerDown(screen.getByTestId('curve-editor'), { clientX: 50, clientY: 30, pointerId: 1 });

      const rgb = (mockSetToolArgs.mock.calls[0]![0] as { curves: CurvesAdjustment }).curves.rgb;
      expect(rgb).toHaveLength(3);
      expect(rgb[1]![0]).toBeCloseTo(0.5, 6);
      expect(rgb[1]![1]).toBeCloseTo(0.7, 6);
    });

    it('drags an existing knot and stops when the pointer is released', () => {
      state.toolArgs = { toolName: 'curves', curves: lifted };
      render(<Curves />);
      const plot = screen.getByTestId('curve-editor');

      fireEvent.pointerDown(plot, { clientX: 50, clientY: 30, pointerId: 1 });
      expect(mockSetToolArgs).not.toHaveBeenCalled();
      fireEvent.pointerMove(plot, { clientX: 55, clientY: 20, pointerId: 1 });

      const moved = (mockSetToolArgs.mock.calls[0]![0] as { curves: CurvesAdjustment }).curves.rgb;
      expect(moved[1]![0]).toBeCloseTo(0.55, 6);
      expect(moved[1]![1]).toBeCloseTo(0.8, 6);

      mockSetToolArgs.mockClear();
      fireEvent.pointerUp(plot, { pointerId: 1 });
      fireEvent.pointerMove(plot, { clientX: 70, clientY: 10, pointerId: 1 });
      expect(mockSetToolArgs).not.toHaveBeenCalled();
    });
  });
});
