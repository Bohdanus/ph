import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Gradient from '../Gradient.tsx';
import type { GradientToolArgs } from '../../../../tools/gradient.ts';

/**
 * `patchToolArgs` lays a patch over the args of the render that created it, and the opacity slider
 * publishes one frame late. A control used inside that frame must survive the frame landing. The
 * store is modeled as the app has it: a patch replaces the args and the bar re-renders with them,
 * and the `patchToolArgs` a render hands out is bound to the args of THAT render.
 */
let current: GradientToolArgs;
const mockGetToolArgs = vi.hoisted(() => vi.fn());
const mockPatchToolArgs = vi.hoisted(() => vi.fn());

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => {
    const rendered = mockGetToolArgs() as GradientToolArgs;
    return {
      getToolArgs: mockGetToolArgs,
      patchToolArgs: (name: 'gradient', patch: Partial<GradientToolArgs>) =>
        mockPatchToolArgs({ ...rendered, ...patch, toolName: name }),
    };
  },
}));

const initial: GradientToolArgs = {
  toolName: 'gradient',
  type: 'linear',
  from: { x: 0, y: 0 },
  to: { x: 0, y: 0 },
  colorA: '#000000',
  colorB: '#ffffff',
  alpha: 1,
};

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;

type View = ReturnType<typeof render>;
const runFrame = (view: View) => {
  const due = [...frames.values()];
  frames.clear();
  act(() => due.forEach((callback) => callback(0)));
  view.rerender(<Gradient />);
};

describe('Gradient toolbar: writes that arrive before an opacity frame', () => {
  beforeEach(() => {
    current = { ...initial };
    mockGetToolArgs.mockImplementation(() => current);
    mockPatchToolArgs.mockImplementation((next: GradientToolArgs) => {
      current = { ...next };
    });
    frames.clear();
    nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('keeps a Type change made while an Opacity change waits for its frame', () => {
    const view = render(<Gradient />);
    fireEvent.change(screen.getByLabelText('Opacity'), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'radial' } });
    view.rerender(<Gradient />);
    runFrame(view);

    expect({ alpha: current.alpha, type: current.type }).toEqual({ alpha: 0.4, type: 'radial' });
  });

  it('keeps a colour change made while an Opacity change waits for its frame', () => {
    const view = render(<Gradient />);
    fireEvent.change(screen.getByLabelText('Opacity'), { target: { value: '40' } });
    fireEvent.change(screen.getByLabelText('Colour A'), { target: { value: '#ff0000' } });
    view.rerender(<Gradient />);
    runFrame(view);

    expect({ alpha: current.alpha, colorA: current.colorA }).toEqual({ alpha: 0.4, colorA: '#ff0000' });
  });

  it('writes the newest opacity of several moves within one frame, once', () => {
    const view = render(<Gradient />);
    fireEvent.change(screen.getByLabelText('Opacity'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Opacity'), { target: { value: '70' } });
    fireEvent.change(screen.getByLabelText('Opacity'), { target: { value: '90' } });
    runFrame(view);

    expect(current.alpha).toBe(0.9);
    expect(mockPatchToolArgs).toHaveBeenCalledTimes(1);
  });
});
