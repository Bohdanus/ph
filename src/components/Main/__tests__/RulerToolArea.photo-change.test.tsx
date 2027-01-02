/**
 * A measuring gesture that is still held when another photo's line is put on screen must end on every route
 * (release, Escape, the tool unmounting), and none of them may touch the line that is now shown. The existing
 * test of this covers the pointer move only, so a release or a cancel that used the raw draft instead of the
 * fenced one would pass it.
 *
 * Fails if: the pointer-up handler reads the draft without the epoch fence (the line of the other photo is
 * replaced by the line of the gesture), or the cancel path does (the other photo's line is cleared or replaced
 * by the `before` of the gesture), or the pointer-move handler does.
 */
import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RulerMeasurement } from '../../../tools/ruler.ts';
import {
  resetRulerMeasurementForTest,
  restoreRulerMeasurement,
  useRulerMeasurement,
} from '../../../tools/ruler-measurement-store.ts';
import { RulerToolArea } from '../RulerToolArea.tsx';

const h = vi.hoisted(() => ({
  local: { x: 0, y: 0 },
  tracked: { current: null as number | null },
}));

const overlay = document.createElement('canvas');
overlay.width = 800;
overlay.height = 600;
const ctx = {
  canvas: overlay,
  globalAlpha: 1,
  lineCap: 'butt' as CanvasLineCap,
  lineWidth: 1,
  strokeStyle: '',
  clearRect: vi.fn(),
  save: vi.fn(),
  restore: vi.fn(),
  setTransform: vi.fn(),
  beginPath: vi.fn(),
  moveTo: vi.fn(),
  lineTo: vi.fn(),
  stroke: vi.fn(),
};

const storeState = {
  containerRef: { current: document.createElement('div') },
  totalSize: { width: 800, height: 600 },
  documentId: 'document-a',
  documentRevision: 0,
  getCurrentState: () => storeState,
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  viewState: { zoom: 1, fitScaleCompensation: 1, rotation: 0, panX: 0, panY: 0, fitToScreen: true },
};

vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'ruler' } }),
}));
const releasePointer = () => {
  h.tracked.current = null;
};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    pointerIdRef: h.tracked,
    dimensionsRef: { current: { offsetX: 0, offsetY: 0, scale: 1 } },
    getLocalCoords: () => h.local,
    isMouseDown: { current: false },
    releasePointer,
    isPointerDownValid: (event: { pointerId: number }) => {
      if (h.tracked.current !== null) return false;
      h.tracked.current = event.pointerId;
      return true;
    },
    isPointerMoveValid: (event: { pointerId: number }) => event.pointerId === h.tracked.current,
    isPointerUpValid: (event: { pointerId: number }) => {
      if (event.pointerId !== h.tracked.current) return false;
      h.tracked.current = null;
      return true;
    },
  }),
}));

const Probe = () => {
  const measurement = useRulerMeasurement();
  return <output data-testid="probe">{measurement ? JSON.stringify(measurement) : 'none'}</output>;
};

const OTHER: RulerMeasurement = { start: { x: 1, y: 2 }, end: { x: 3, y: 4 } };
const OTHER_FRAME = JSON.stringify(['document-b', 0, 0, 800, 600]);

function renderArea() {
  const view = render(
    <>
      <RulerToolArea className="area" overlayCtxRef={{ current: ctx as unknown as CanvasRenderingContext2D }} />
      <Probe />
    </>
  );
  const area = view.container.querySelector('div.area') as HTMLDivElement;
  const line = (): RulerMeasurement | null => {
    const text = view.container.querySelector('[data-testid="probe"]')?.textContent ?? 'none';
    return text === 'none' ? null : (JSON.parse(text) as RulerMeasurement);
  };
  return { ...view, area, line };
}

/** Presses and drags without releasing, then lets the other photo's line take the screen. */
function holdThenShowOtherPhoto(area: HTMLElement) {
  h.local = { x: 10, y: 10 };
  fireEvent.pointerDown(area, { button: 0, pointerId: 1 });
  h.local = { x: 110, y: 60 };
  fireEvent.pointerMove(area, { pointerId: 1 });
  act(() => restoreRulerMeasurement({ measurement: OTHER, frameKey: OTHER_FRAME }));
}

describe('a measuring gesture held while another photo comes on screen', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
    h.tracked.current = null;
    h.local = { x: 0, y: 0 };
    storeState.documentId = 'document-a';
  });

  it('is released without replacing the line of that photo', () => {
    const { area, line } = renderArea();
    holdThenShowOtherPhoto(area);
    expect(line()).toEqual(OTHER);

    h.local = { x: 500, y: 500 };
    fireEvent.pointerUp(area, { button: 0, pointerId: 1 });

    expect(line()).toEqual(OTHER);
  });

  it('is released outside the picture without clearing the line of that photo', () => {
    const { area, line } = renderArea();
    holdThenShowOtherPhoto(area);

    h.local = { x: 5000, y: 5000 };
    fireEvent.pointerUp(area, { button: 0, pointerId: 1 });

    expect(line()).toEqual(OTHER);
  });

  it('is cancelled by Escape without replacing or clearing the line of that photo', () => {
    const { area, line } = renderArea();
    holdThenShowOtherPhoto(area);

    fireEvent.keyDown(window, { key: 'Escape' });

    expect(line()).toEqual(OTHER);
  });

  it('is dropped when the tool is left, without replacing or clearing the line of that photo', () => {
    const { area, line, unmount } = renderArea();
    holdThenShowOtherPhoto(area);
    const published = line();

    unmount();
    const again = render(<Probe />);

    expect(published).toEqual(OTHER);
    expect(again.getByTestId('probe').textContent).toBe(JSON.stringify(OTHER));
  });

  it('does not move the line of that photo either', () => {
    const { area, line } = renderArea();
    holdThenShowOtherPhoto(area);

    h.local = { x: 400, y: 300 };
    fireEvent.pointerMove(area, { pointerId: 1 });

    expect(line()).toEqual(OTHER);
  });
});
