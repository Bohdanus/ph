import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { RulerMeasurement } from '../../../tools/ruler.ts';
import {
  resetRulerMeasurementForTest,
  restoreRulerMeasurement,
  useRulerMeasurement,
} from '../../../tools/ruler-measurement-store.ts';
import { RulerToolArea } from '../RulerToolArea.tsx';

const state = vi.hoisted(() => {
  const store = {
    containerRef: { current: null as HTMLDivElement | null },
    totalSize: { width: 300, height: 200 },
    documentId: 'ruler-a',
    documentRevision: 0,
    documentFrame: { x: 0, y: 0, width: 300, height: 200 },
    getCurrentState: (): object => store,
  };
  return store;
});

vi.mock('../../../contexts/StoreContext.tsx', () => ({ useStore: () => [state, vi.fn()] }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'ruler' } }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

function Probe() {
  const measurement = useRulerMeasurement();
  return <output data-testid="readout">{JSON.stringify(measurement ?? null)}</output>;
}

function mount() {
  const frame = document.createElement('div');
  frame.getBoundingClientRect = () => ({ ...state.totalSize, top: 0, left: 0, x: 0, y: 0 }) as DOMRect;
  Object.defineProperties(frame, {
    clientWidth: { value: state.totalSize.width },
    clientHeight: { value: state.totalSize.height },
    offsetWidth: { value: state.totalSize.width },
    offsetHeight: { value: state.totalSize.height },
  });
  document.body.append(frame);
  state.containerRef.current = frame;
  const view = render(
    <>
      <RulerToolArea />
      <Probe />
    </>,
    { container: frame }
  );
  const area = frame.querySelector('div')!;
  area.setPointerCapture = vi.fn();
  area.releasePointerCapture = vi.fn();
  const measurement = (): RulerMeasurement | null => JSON.parse(view.getByTestId('readout').textContent!);
  const event = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', x: number, y: number, options?: PointerEventInit) =>
    fireEvent[type](area, {
      pointerId: 1,
      buttons: type === 'pointerUp' ? 0 : 1,
      button: 0,
      clientX: x,
      clientY: y,
      ...options,
    });
  const lose = (buttons: number, pointerId = 1) =>
    fireEvent(area, new PointerEvent('lostpointercapture', { bubbles: true, pointerId, buttons }));

  return { ...view, area, event, lose, measurement };
}

const standing = { start: { x: 30, y: 50 }, end: { x: 110, y: 50 } };

function stand(event: ReturnType<typeof mount>['event']) {
  event('pointerDown', 30, 50);
  event('pointerUp', 110, 50);
}

describe('Ruler owner capture loss through usePointerPosition', () => {
  beforeEach(() => {
    resetRulerMeasurementForTest();
  });

  it.each([
    { name: 'new measurement', down: [30, 100], move: [110, 120], init: {}, before: false },
    { name: 'endpoint', down: [110, 50], move: [150, 70], init: {}, before: true },
    { name: 'body', down: [70, 50], move: [90, 90], init: {}, before: true },
    { name: 'protractor', down: [110, 50], move: [150, 90], init: { altKey: true }, before: true },
  ])('settles the last valid preview for $name when the owner release is missing', ({ down, move, init, before }) => {
    const { event, lose, measurement, area } = mount();
    if (before) stand(event);
    event('pointerDown', down[0], down[1], init);
    event('pointerMove', move[0], move[1], init);
    const preview = measurement();
    expect(preview).not.toEqual(before ? standing : null);

    lose(0);
    expect(measurement()).toEqual(preview);
    event('pointerDown', 230, 120, { pointerId: 2 });
    expect(area.setPointerCapture).toHaveBeenLastCalledWith(2);
    lose(0, 1);
    event('pointerUp', 270, 160, { pointerId: 2 });
    expect(measurement()).toEqual({ start: { x: 230, y: 120 }, end: { x: 270, y: 160 } });
  });

  it('keeps the standing measurement when a retained drag is cancelled away from its original target', () => {
    const { event, lose, measurement, area } = mount();
    stand(event);
    event('pointerDown', 110, 50);
    event('pointerMove', 130, 80);
    lose(0, 2);
    expect(measurement()?.end).toEqual({ x: 130, y: 80 });

    lose(1);
    fireEvent(window, new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
    expect(measurement()).toEqual(standing);

    event('pointerDown', 230, 120, { pointerId: 2 });
    expect(area.setPointerCapture).toHaveBeenLastCalledWith(2);
  });

  it('ends a capture transferred while pressed using the last point rather than the window release coordinates', () => {
    const { event, lose, measurement, area } = mount();
    event('pointerDown', 30, 50);
    event('pointerMove', 85, 100, { shiftKey: true });
    const preview = measurement();
    expect(preview).not.toBeNull();
    lose(1);
    fireEvent(
      window,
      new PointerEvent('pointerup', { button: 0, buttons: 0, pointerId: 1, clientX: 900, clientY: 900 })
    );
    expect(measurement()).toEqual(preview);
    event('pointerDown', 230, 120, { pointerId: 2 });
    expect(area.setPointerCapture).toHaveBeenLastCalledWith(2);
  });

  it('applies the existing outside and collapsed rules without inferring an unseen point', () => {
    const { event, lose, measurement } = mount();
    stand(event);
    event('pointerDown', 112, 50, { altKey: true });
    lose(0);
    expect(measurement()).toEqual(standing);

    event('pointerDown', 110, 50);
    event('pointerMove', 390, 240);
    lose(0);
    expect(measurement()).toBeNull();
  });

  it('starts a repeat press from the settled line even when React has not rendered again', () => {
    const { event, measurement, area } = mount();
    stand(event);
    event('pointerDown', 110, 50);
    event('pointerMove', 390, 240);

    event('pointerDown', 230, 120);
    expect(area.setPointerCapture).toHaveBeenCalledTimes(3);
    fireEvent.pointerCancel(area, { pointerId: 1 });
    expect(measurement()).toBeNull();
  });

  it('never restores an older document when its held pointer is lost', () => {
    const { event, lose, measurement } = mount();
    stand(event);
    event('pointerDown', 110, 50);
    event('pointerMove', 130, 80);
    const other = { start: { x: 5, y: 8 }, end: { x: 15, y: 18 } };
    act(() => restoreRulerMeasurement({ measurement: other, frameKey: JSON.stringify(['ruler-b', 0, 0, 300, 200]) }));
    lose(1);
    fireEvent(window, new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 }));
    expect(measurement()).toEqual(other);
  });
});
