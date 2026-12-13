import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Tonal from '../Tonal.tsx';
import type { DodgeBurnToolArgs } from '../../../../tools/dodgeBurn.ts';

/**
 * The store replaces a tool's args wholesale, and the options bar publishes sliders one frame
 * late. Every write must therefore be built from the newest args plus the changes still waiting,
 * never from the args of the render a handler was created in. This suite models the store as the
 * app does: `setToolArgs` replaces the args and the bar re-renders with them.
 */
let current: DodgeBurnToolArgs;
const mockGetToolArgs = vi.hoisted(() => vi.fn());
const mockSetToolArgs = vi.hoisted(() => vi.fn());

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: mockGetToolArgs, setToolArgs: mockSetToolArgs }),
}));
vi.mock('../../../../contexts/StoreContext.tsx', () => ({ useStore: () => [{ toolName: 'dodge' }] }));

const initial: DodgeBurnToolArgs = {
  toolName: 'dodge',
  range: 'midtones',
  exposure: 50,
  size: 50,
  hardness: 50,
  points: [],
};

const frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;

type View = ReturnType<typeof render>;
const runFrame = (view: View) => {
  const due = [...frames.values()];
  frames.clear();
  act(() => due.forEach((callback) => callback(0)));
  view.rerender(<Tonal />);
};

describe('Tonal toolbar: writes that arrive before a slider frame', () => {
  beforeEach(() => {
    current = { ...initial };
    mockGetToolArgs.mockImplementation(() => current);
    mockSetToolArgs.mockImplementation((next: DodgeBurnToolArgs) => {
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

  it('keeps a Range change made while an Exposure change waits for its frame', () => {
    const view = render(<Tonal />);
    fireEvent.change(screen.getByLabelText('Exposure'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Range'), { target: { value: 'shadows' } });
    view.rerender(<Tonal />);
    runFrame(view);

    expect({ exposure: current.exposure, range: current.range }).toEqual({ exposure: 80, range: 'shadows' });
  });

  it('keeps a Protect Tones toggle made while an Exposure change waits for its frame', () => {
    const view = render(<Tonal />);
    fireEvent.change(screen.getByLabelText('Exposure'), { target: { value: '80' } });
    fireEvent.click(screen.getByLabelText(/Protect Tones/));
    view.rerender(<Tonal />);
    runFrame(view);

    expect({ exposure: current.exposure, protectTones: current.protectTones }).toEqual({
      exposure: 80,
      protectTones: true,
    });
  });

  it('keeps both values when two different sliders change within one frame', () => {
    const view = render(<Tonal />);
    fireEvent.change(screen.getByLabelText('Exposure'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Size'), { target: { value: '120' } });
    runFrame(view);

    expect({ exposure: current.exposure, size: current.size }).toEqual({ exposure: 80, size: 120 });
  });

  it('writes the newest value of a slider moved several times within one frame, once', () => {
    const view = render(<Tonal />);
    fireEvent.change(screen.getByLabelText('Exposure'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Exposure'), { target: { value: '70' } });
    fireEvent.change(screen.getByLabelText('Exposure'), { target: { value: '90' } });
    runFrame(view);

    expect(current.exposure).toBe(90);
    expect(mockSetToolArgs).toHaveBeenCalledTimes(1);
  });
});
