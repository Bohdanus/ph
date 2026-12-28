/* eslint-disable react-refresh/only-export-components -- Browser test fixture exports a mount function. */
import { createRoot } from 'react-dom/client';
import { useRef } from 'react';
import { useResizeObserverRAF } from '../../src/hooks/useResizeObserver';

function ResizeHarness({ boxSizing }: { boxSizing: 'content-box' | 'border-box' }) {
  const ref = useRef<HTMLDivElement>(null);
  useResizeObserverRAF(ref, ({ width, height }) => {
    const element = ref.current;
    if (!element) return;
    element.dataset.notifications = String(Number(element.dataset.notifications ?? 0) + 1);
    element.dataset.borderWidth = String(width);
    element.dataset.borderHeight = String(height);
    element.dataset.clientWidth = String(element.clientWidth);
    element.dataset.clientHeight = String(element.clientHeight);
  });
  return (
    <div
      ref={ref}
      data-testid="resize-observer-harness"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        zIndex: 2147483647,
        boxSizing,
        width: 100,
        height: 50,
        padding: 0,
        border: '0 solid transparent',
        overflow: 'hidden',
      }}
    />
  );
}

export function mountResizeHarness(boxSizing: 'content-box' | 'border-box') {
  const host = document.createElement('div');
  document.body.append(host);
  createRoot(host).render(<ResizeHarness boxSizing={boxSizing} />);
}
