import { useCallback, useEffect, useState, type RefObject } from 'react';

/**
 * Mouse-and-desktop overflow policy for the options bar (UI-POLISH epic): when a tool's controls do not fit
 * one row, the trailing controls move into a "More" panel instead of scrolling. Touch and the tablet band
 * keep the horizontal scroll, which is the right gesture there, so this only runs for a fine pointer at
 * desktop width.
 *
 * The tool panels own their DOM, so nothing is moved or removed: overflowing children are tagged with a
 * `data-bar-overflow` attribute (hidden by CSS until the panel is open) and the row with `data-bar-row`.
 */
export const BAR_FINE_POINTER_QUERY = '(pointer: fine) and (min-width: 1024px)';

/** Width reserved for the More button, and the gap between it and the controls. */
const MORE_BUTTON_RESERVE = 72;

const rowOf = (wrapper: HTMLElement): HTMLElement | null => {
  let element: Element | null = wrapper.firstElementChild;
  while (element && element.children.length === 1 && element.firstElementChild) {
    element = element.firstElementChild;
  }
  return element instanceof HTMLElement ? element : null;
};

export function useBarOverflow(wrapperRef: RefObject<HTMLElement | null>, toolKey: string) {
  const [overflowing, setOverflowing] = useState(false);
  const [open, setOpen] = useState(false);

  const measure = useCallback(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const row = rowOf(wrapper);
    if (!row) return;
    const children = Array.from(row.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
    for (const child of children) child.removeAttribute('data-bar-overflow');
    row.removeAttribute('data-bar-row');
    const fine = typeof window.matchMedia === 'function' && window.matchMedia(BAR_FINE_POINTER_QUERY).matches;
    if (!fine) {
      setOverflowing(false);
      return;
    }
    row.setAttribute('data-bar-row', '');
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    const available = wrapper.clientWidth;
    let used = 0;
    let firstOverflow = -1;
    children.forEach((child, index) => {
      const width = child.offsetWidth;
      if (width === 0) return;
      used += width + (index === 0 ? 0 : gap);
      if (firstOverflow === -1 && used > available) firstOverflow = index;
    });
    if (firstOverflow === -1) {
      setOverflowing(false);
      return;
    }
    // Re-measure with room for the More button: pull back until the visible controls leave space for it.
    let visibleWidth = 0;
    let cut = children.length;
    for (let index = 0; index < children.length; index++) {
      const width = children[index].offsetWidth;
      if (width === 0) continue;
      const next = visibleWidth + width + (visibleWidth === 0 ? 0 : gap);
      if (next > available - MORE_BUTTON_RESERVE) {
        cut = index;
        break;
      }
      visibleWidth = next;
    }
    for (let index = cut; index < children.length; index++) children[index].setAttribute('data-bar-overflow', '');
    setOverflowing(true);
  }, [wrapperRef]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    setOpen(false);
    measure();
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure()) : null;
    resize?.observe(wrapper);
    const mutation = new MutationObserver(() => measure());
    mutation.observe(wrapper, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', measure);
    return () => {
      resize?.disconnect();
      mutation.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [wrapperRef, toolKey, measure]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  return { overflowing: overflowing, open: open && overflowing, setOpen };
}
