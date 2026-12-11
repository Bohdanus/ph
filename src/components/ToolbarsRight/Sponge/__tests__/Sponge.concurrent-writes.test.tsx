import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Sponge from '../Sponge.tsx';
import type { SpongeToolArgs } from '../../../../tools/sponge.ts';

/**
 * The store replaces a tool's args wholesale, and the options bar publishes sliders one frame
 * late. Every write must therefore be built from the newest args plus the changes still waiting,
 * never from the args of the render a handler was created in. This suite models the store as the
 * app does: `setToolArgs` replaces the args and the bar re-renders with them.
 */
let current: SpongeToolArgs;
const mockGetToolArgs = vi.hoisted(() => vi.fn());
const mockSetToolArgs = vi.hoisted(() => vi.fn());

vi.mock('../../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: mockGetToolArgs, setToolArgs: mockSetToolArgs }),
}));
vi.mock('../../../../contexts/StoreContext.tsx', () => ({ useStore: () => [{ toolName: 'sponge' }] }));

const initial: SpongeToolArgs = {
  toolName: 'sponge',
  mode: 'saturate',
  flow: 50,
  vibrance: false,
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
  view.rerender(<Sponge />);
};

describe('Sponge toolbar: writes that arrive before a slider frame', () => {
  beforeEach(() => {
    current = { ...initial };
    mockGetToolArgs.mockImplementation(() => current);
    mockSetToolArgs.mockImplementation((next: SpongeToolArgs) => {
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

  it('keeps a Scene-linear toggle made while a Flow change waits for its frame', () => {
    const view = render(<Sponge />);
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '80' } });
    fireEvent.click(screen.getByLabelText('Scene-linear'));
    view.rerender(<Sponge />);
    runFrame(view);

    expect({ flow: current.flow, sceneLinear: current.sceneLinear }).toEqual({ flow: 80, sceneLinear: true });
  });

  it('keeps a Mode change made while a Flow change waits for its frame', () => {
    const view = render(<Sponge />);
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'desaturate' } });
    view.rerender(<Sponge />);
    runFrame(view);

    expect({ flow: current.flow, mode: current.mode }).toEqual({ flow: 80, mode: 'desaturate' });
  });

  it('keeps both values when two different sliders change within one frame', () => {
    const view = render(<Sponge />);
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Size'), { target: { value: '120' } });
    runFrame(view);

    expect({ flow: current.flow, size: current.size }).toEqual({ flow: 80, size: 120 });
  });

  it('writes the newest value of a slider moved several times within one frame, once', () => {
    const view = render(<Sponge />);
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '70' } });
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '90' } });
    runFrame(view);

    expect(current.flow).toBe(90);
    expect(mockSetToolArgs).toHaveBeenCalledTimes(1);
  });

  it('does not write a second time for a slider change that a toggle already carried', () => {
    const view = render(<Sponge />);
    fireEvent.change(screen.getByLabelText('Flow'), { target: { value: '80' } });
    fireEvent.click(screen.getByLabelText('Vibrance'));
    view.rerender(<Sponge />);
    runFrame(view);

    expect(mockSetToolArgs).toHaveBeenCalledTimes(1);
    expect({ flow: current.flow, vibrance: current.vibrance }).toEqual({ flow: 80, vibrance: true });
  });
});
