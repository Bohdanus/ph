/**
 * A mouse chord through the real `usePointerPosition` and `usePaintStroke`, driven by DOM events
 * on mounted elements. `onCommit` is the History write, so no call means History is untouched.
 */
import { fireEvent, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { usePaintStroke, type PaintStrokeCallbacks } from '../usePaintStroke.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../document-gesture.ts';

vi.mock('../../contexts/StoreContext.tsx', () => ({
  useStore: () => [{ totalSize: { width: 200, height: 200 }, documentFrame: null }, vi.fn()],
}));

const IMAGE = { width: 200, height: 200 };
const releasePointerCapture = vi.fn();

/** jsdom has no layout and no pointer capture; a zero-sized container would refuse every press. */
const layOut = (node: HTMLDivElement | null) => {
  if (!node) return;
  Object.defineProperties(node, {
    clientWidth: { configurable: true, value: 200 },
    clientHeight: { configurable: true, value: 200 },
    offsetWidth: { configurable: true, value: 200 },
    offsetHeight: { configurable: true, value: 200 },
  });
  node.getBoundingClientRect = () => DOMRect.fromRect({ width: 200, height: 200 });
};

function Surface({ callbacks }: { callbacks: PaintStrokeCallbacks }) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const { onPointerDown, onPointerMove, onPointerUp } = usePaintStroke({ imageSize: IMAGE, containerRef }, callbacks);
  return (
    <div
      ref={(node) => {
        containerRef.current = node;
        layOut(node);
      }}
    >
      <div
        data-testid="surface"
        ref={(node) => {
          if (node) Object.assign(node, { setPointerCapture: () => {}, releasePointerCapture });
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
      />
    </div>
  );
}

function mount() {
  const callbacks = { onMove: vi.fn(), onCommit: vi.fn(), onCancel: vi.fn() };
  const surface = render(<Surface callbacks={callbacks} />).getByTestId('surface');
  const send = (type: 'pointerDown' | 'pointerMove' | 'pointerUp', init: PointerEventInit) =>
    fireEvent[type](surface, { pointerId: 1, pointerType: 'mouse', clientX: 10, clientY: 10, ...init });
  /** One ordinary primary stroke, ending at `x`. */
  const stroke = (x: number) => {
    send('pointerDown', { button: 0, buttons: 1 });
    send('pointerMove', { button: -1, buttons: 1, clientX: x });
    send('pointerUp', { button: 0, buttons: 0, clientX: x });
  };
  return { ...callbacks, send, stroke };
}

afterEach(() => {
  resetDocumentGestures();
  releasePointerCapture.mockClear();
});

describe('usePaintStroke with a mouse chord', () => {
  it('commits an ordinary primary release once', () => {
    const { stroke, onCommit, onCancel } = mount();

    stroke(40);

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it.each([
    ['middle', 1, 4],
    ['right', 2, 2],
  ])('cancels once when left is released before %s, and the next stroke commits', (_name, button, held) => {
    const { send, stroke, onMove, onCommit, onCancel } = mount();
    send('pointerDown', { button: 0, buttons: 1 });
    send('pointerMove', { button: -1, buttons: 1, clientX: 20 });
    send('pointerMove', { button, buttons: 1 | held, clientX: 20 });
    expect(onMove).toHaveBeenCalledTimes(2);

    send('pointerMove', { button: 0, buttons: held, clientX: 20 });
    send('pointerMove', { button: -1, buttons: held, clientX: 60 });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onMove).toHaveBeenCalledTimes(2);
    expect(releasePointerCapture).toHaveBeenCalledExactlyOnceWith(1);
    expect(isDocumentGestureOpen()).toBe(false);

    send('pointerUp', { button, buttons: 0, clientX: 60 });
    expect(onCommit).not.toHaveBeenCalled();

    stroke(80);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit.mock.calls[0][0]).toEqual([
      { x: 10, y: 10 },
      { x: 80, y: 10 },
    ]);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['middle', 1, 4],
    ['right', 2, 2],
  ])('starts nothing when %s is pressed first', (_name, button, held) => {
    const { send, onMove, onCommit, onCancel } = mount();

    send('pointerDown', { button, buttons: held });
    send('pointerMove', { button: 0, buttons: 1 | held });
    send('pointerMove', { button: 0, buttons: held });
    send('pointerUp', { button, buttons: 0 });

    expect(onMove).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(isDocumentGestureOpen()).toBe(false);
  });

  it('keeps the stroke through another pointer and a secondary release with primary still held', () => {
    const { send, onCommit, onCancel } = mount();
    send('pointerDown', { button: 0, buttons: 1 });
    send('pointerMove', { pointerId: 2, button: -1, buttons: 4 });
    send('pointerMove', { button: 2, buttons: 3 });
    send('pointerMove', { button: 2, buttons: 1 });
    send('pointerUp', { button: 0, buttons: 0, clientX: 40 });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it.each(['touch', 'pen'])('leaves a %s stroke as it was', (pointerType) => {
    const { send, onMove, onCommit, onCancel } = mount();
    send('pointerDown', { pointerType, button: 0, buttons: 1 });
    send('pointerMove', { pointerType, button: -1, buttons: 2, clientX: 20 });
    send('pointerUp', { pointerType, button: 0, buttons: 0, clientX: 40 });

    expect(onMove).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });
});
