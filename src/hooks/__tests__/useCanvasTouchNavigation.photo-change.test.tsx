/**
 * A pinch or pan held while another photo comes on screen must end for good: the contacts of the photo that left are
 * drained (so lifting them outside the canvas still frees the next touch) and neither a further move of them nor the
 * next single touch is read as navigation of the new photo. The existing test lifts the contacts on the canvas
 * itself, where the root's own handlers would clear them even if the gesture had merely been forgotten, so it cannot
 * tell "blocked until they lift" from "forgotten with the contacts still counted".
 *
 * Fails if: the photo change forgets the contacts instead of blocking them, or does not react to a replaced document
 * of the same photo (revision change), or leaves a pan running.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ViewState } from '../../contexts/view-state.ts';
import { useCanvasTouchNavigation } from '../useCanvasTouchNavigation.ts';

const state = vi.hoisted(() => {
  const viewStateRef = {
    current: { zoom: 1, fitScaleCompensation: 1, rotation: 0, panX: 17, panY: -11, fitToScreen: true },
  };
  const setViewState = vi.fn((partial: Partial<ViewState>) => {
    viewStateRef.current = { ...viewStateRef.current, ...partial, fitToScreen: false };
  });
  return {
    containerRef: { current: null as HTMLDivElement | null },
    documentFrame: { x: 0, y: 0, width: 800, height: 600 },
    documentId: 'a',
    documentRevision: 1,
    hasImage: true,
    viewStateRef,
    setViewState,
  };
});

const toolEvents = vi.hoisted(() => ({ downs: [] as number[], ups: [] as number[] }));
const pointerCaptures = new Map<number, Element>();
const captureNames = ['setPointerCapture', 'releasePointerCapture', 'hasPointerCapture'] as const;
const originalCapture = new Map<string, PropertyDescriptor | undefined>();

vi.mock('../../contexts/StoreContext.tsx', () => ({ useStore: () => [state, vi.fn()] }));
vi.mock('../useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 0.5 }));
vi.mock('../useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../util/client-viewport.ts', () => ({
  readClientViewportRect: (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  },
}));

function Harness() {
  const handlers = useCanvasTouchNavigation();
  return (
    <div
      {...handlers}
      ref={(element) => {
        state.containerRef.current = element;
      }}
      data-testid="touch-surface"
      style={{ touchAction: 'none' }}
    >
      <div
        data-testid="tool-surface"
        onPointerDown={(event) => {
          toolEvents.downs.push(event.pointerId);
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerUp={(event) => {
          toolEvents.ups.push(event.pointerId);
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
      />
    </div>
  );
}

function mount() {
  const view = render(<Harness />);
  const surface = screen.getByTestId('touch-surface') as HTMLDivElement;
  surface.getBoundingClientRect = () =>
    ({ x: 10, y: 20, left: 10, top: 20, right: 810, bottom: 620, width: 800, height: 600 }) as DOMRect;
  return { ...view, surface, tool: screen.getByTestId('tool-surface') };
}

const down = (target: Element, pointerId: number, clientX: number, clientY: number) =>
  fireEvent.pointerDown(target, { button: 0, pointerId, pointerType: 'touch', clientX, clientY });
const move = (target: Element, pointerId: number, clientX: number, clientY: number) =>
  fireEvent.pointerMove(target, { pointerId, pointerType: 'touch', clientX, clientY });
const up = (target: Element, pointerId: number, clientX: number, clientY: number) =>
  fireEvent.pointerUp(target, { button: 0, pointerId, pointerType: 'touch', clientX, clientY });

beforeEach(() => {
  for (const name of captureNames) {
    if (!originalCapture.has(name))
      originalCapture.set(name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name));
  }
  pointerCaptures.clear();
  toolEvents.downs = [];
  toolEvents.ups = [];
  state.hasImage = true;
  state.documentId = 'a';
  state.documentRevision = 1;
  state.viewStateRef.current = {
    zoom: 1,
    fitScaleCompensation: 1,
    rotation: 0,
    panX: 17,
    panY: -11,
    fitToScreen: true,
  };
  state.setViewState.mockClear();
  Object.defineProperties(HTMLElement.prototype, {
    setPointerCapture: {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        pointerCaptures.set(pointerId, this);
      },
    },
    releasePointerCapture: {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        if (pointerCaptures.get(pointerId) === this) pointerCaptures.delete(pointerId);
      },
    },
    hasPointerCapture: {
      configurable: true,
      value(this: HTMLElement, pointerId: number) {
        return pointerCaptures.get(pointerId) === this;
      },
    },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of captureNames) {
    const descriptor = originalCapture.get(name);
    if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
    else Reflect.deleteProperty(HTMLElement.prototype, name);
  }
});

type Change = 'another photo' | 'a replaced document of the same photo';

function change(kind: Change) {
  if (kind === 'another photo') state.documentId = 'b';
  else state.documentRevision += 1;
}

describe('a pinch or pan held while the photo on screen changes', () => {
  it.each<Change>(['another photo', 'a replaced document of the same photo'])(
    'drains its contacts when they lift outside the canvas, after %s, and frees the next touch',
    (kind) => {
      const { rerender, surface, tool } = mount();
      down(tool, 1, 100, 100);
      down(tool, 2, 200, 100);
      move(surface, 2, 260, 100);
      expect(state.setViewState).toHaveBeenCalled();

      change(kind);
      rerender(<Harness />);
      state.setViewState.mockClear();
      move(surface, 1, 60, 140);
      move(surface, 2, 320, 160);
      expect(state.setViewState).not.toHaveBeenCalled();

      up(document.body, 1, 60, 140);
      up(document.body, 2, 320, 160);

      down(tool, 3, 100, 100);
      expect(toolEvents.downs).toEqual([1, 3]);
      up(tool, 3, 100, 100);
      expect(toolEvents.ups).toEqual([3]);
      expect(state.setViewState).not.toHaveBeenCalled();

      down(tool, 4, 100, 100);
      down(tool, 5, 200, 100);
      move(surface, 5, 260, 100);
      expect(state.setViewState).toHaveBeenCalled();
    }
  );

  it.each<Change>(['another photo', 'a replaced document of the same photo'])(
    'does not move the new photo with the remaining finger of a pan, after %s',
    (kind) => {
      const { rerender, surface, tool } = mount();
      down(tool, 1, 100, 100);
      down(tool, 2, 200, 100);
      move(surface, 2, 260, 100);
      up(surface, 2, 260, 100);

      change(kind);
      rerender(<Harness />);
      state.setViewState.mockClear();
      move(surface, 1, 60, 140);
      up(document.body, 1, 60, 140);
      expect(state.setViewState).not.toHaveBeenCalled();

      down(tool, 3, 100, 100);
      expect(toolEvents.downs).toEqual([1, 3]);
    }
  );
});
