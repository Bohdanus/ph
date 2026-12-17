import { type RefObject, useLayoutEffect, useRef } from 'react';
import type { Pos } from '../contexts/general-types.ts';

const usableSize = (value: number | undefined): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export function useResizeObserverRAF(ref: RefObject<HTMLElement | null>, onResize: (rect: Pos) => void) {
  const frameRef = useRef<number | null>(null);
  const onResizeRef = useRef(onResize);

  useLayoutEffect(() => {
    onResizeRef.current = onResize;
  }, [onResize]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;

    const observer = new ResizeObserver((entries) => {
      if (entries.length === 0) return;

      // Throttle to 1 per frame
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current);
      }

      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = null;

        // The LAST entry is the latest size of this one observed element.
        const entry = entries[entries.length - 1];
        // `x`/`y` are viewport-relative, and only `getBoundingClientRect()` can
        // report them, so the size has to be the BORDER box as well. Reading
        // `contentRect` here mixed the content box size with the border box
        // origin, which disagree by the border and padding of the element. The
        // entry size is in the element's own space, so a CSS transform on the
        // observed element would break the pairing; the container this hook
        // observes (`components/Main/Main.tsx`) is never transformed.
        const rect = el.getBoundingClientRect();
        // An entry without a usable border box (an engine that omits `borderBoxSize`, an empty list, a
        // non-finite or negative size) falls back to the measured rect, size by size. A size that is still
        // not finite after that is skipped: the caller keeps its last good geometry rather than receiving a
        // fabricated one (PEWORK-570). A genuine zero size is a legitimate collapse and is reported.
        const borderBox = entry?.borderBoxSize?.[0];
        const width = usableSize(borderBox?.inlineSize) ?? usableSize(rect.width);
        const height = usableSize(borderBox?.blockSize) ?? usableSize(rect.height);
        if (width === null || height === null || !Number.isFinite(rect.left) || !Number.isFinite(rect.top)) return;
        const size = { x: rect.left, y: rect.top, width, height };

        onResizeRef.current(size);
      });
    });

    // Explicitly the border box: the default is the content box, which does not notify when only the border or
    // padding changes, while the size reported below is the border box (PEWORK-570).
    observer.observe(el, { box: 'border-box' });

    return () => {
      observer.disconnect();
      if (frameRef.current != null) {
        cancelAnimationFrame(frameRef.current);
        frameRef.current = null;
      }
    };
  }, [ref]);
}
