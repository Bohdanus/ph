import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/**
 * Mouse-and-desktop overflow policy for the options bar (UI-POLISH epic): when a tool's controls do not fit
 * one row, the trailing controls move into a "More" panel instead of scrolling. Touch uses the PRIMARY
 * pointer (`pointer: coarse`), while the 768-1023px tablet band scrolls to match ToolbarHorizontal's layout.
 * Outside that band, a fine primary pointer uses More even when another device input is touch; an iPad Pro
 * of any size is coarse and scrolls.
 *
 * The tool panels own their DOM, so nothing is moved or removed: overflowing children are tagged with a
 * `data-bar-overflow` attribute (hidden by CSS until the panel is open) and the row with `data-bar-row`.
 */
export const BAR_FINE_POINTER_QUERY = '(pointer: fine) and (hover: hover)';
const BAR_TABLET_SCROLL_QUERY = '(min-width: 768px) and (max-width: 1023px)';

/** Width reserved for the More button, and the gap between it and the controls. */
const MORE_BUTTON_RESERVE = 72;

const PINNED_BUTTON = /^(Commit|Cancel|Apply|Done|Copy|Paste|Deselect|Clear)$/i;

const rowOf = (wrapper: HTMLElement): HTMLElement | null => {
  let element: Element | null = wrapper.firstElementChild;
  while (element && element.children.length === 1 && element.firstElementChild) {
    element = element.firstElementChild;
  }
  return element instanceof HTMLElement ? element : null;
};

const cssPixels = (value: string): number | null => {
  const match = /^(-?(?:\d+(?:\.\d*)?|\.\d+))px$/i.exec(value.trim());
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
};

const horizontalBoxExtras = (style: CSSStyleDeclaration): number =>
  (cssPixels(style.paddingLeft) ?? 0) +
  (cssPixels(style.paddingRight) ?? 0) +
  (cssPixels(style.borderLeftWidth) ?? 0) +
  (cssPixels(style.borderRightWidth) ?? 0);

const outerMinimumWidth = (style: CSSStyleDeclaration, fallback = 0): number => {
  const minimum = cssPixels(style.minWidth);
  if (minimum === null) return fallback;
  return minimum + (style.boxSizing === 'border-box' ? 0 : horizontalBoxExtras(style));
};

/** Help boxes (the blue hint) get their full text in `data-help` for the hover popover and a `title`. */
const tagHelp = (row: HTMLElement) => {
  for (const box of Array.from(row.querySelectorAll<HTMLElement>('.bg-blue-50'))) {
    const text = Array.from(box.children)
      .map((line) => line.textContent?.trim() ?? '')
      .filter(Boolean)
      .join('\n');
    box.setAttribute('data-bar-help', '');
    box.setAttribute('data-help', text || (box.textContent?.trim() ?? ''));
  }
};

export function useBarOverflow(wrapperRef: RefObject<HTMLElement | null>, toolKey: string) {
  const [overflowing, setOverflowing] = useState(false);
  const [open, setOpen] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const pendingFocusRef = useRef<'more' | 'row-control' | null>(null);

  useLayoutEffect(() => {
    const pending = pendingFocusRef.current;
    if (!pending) return;
    pendingFocusRef.current = null;
    if (pending === 'more') {
      moreButtonRef.current?.focus();
      return;
    }
    wrapperRef.current
      ?.querySelector<HTMLElement>(
        'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'
      )
      ?.focus();
  }, [overflowing, wrapperRef]);

  const measure = useCallback(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const row = rowOf(wrapper);
    if (!row) return;
    const children = Array.from(row.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const focusedMore = activeElement === moreButtonRef.current;
    // Help hints keep one stable compact footprint and are never moved into More: they must stay visible.
    // Pinned controls are never moved into More: the action buttons that finish or undo what the bar is for
    // (Commit, Cancel, Copy, Paste...), live readouts, and anything a panel marks `data-bar-pin`. A bar that
    // cannot show them is a bar a user cannot finish a task in, and every flow test drives them.
    const isPinned = (child: HTMLElement) =>
      child.hasAttribute('data-bar-pin') ||
      !!child.querySelector('[data-bar-pin],[role="status"],[aria-live]') ||
      Array.from(child.matches('button') ? [child] : child.querySelectorAll('button')).some((button) =>
        PINNED_BUTTON.test(button.textContent?.trim() ?? '')
      );
    const isHelp = (child: HTMLElement) =>
      child.hasAttribute('data-bar-help') || !!child.querySelector('[data-bar-help]');
    for (const child of children) child.removeAttribute('data-bar-overflow');
    row.removeAttribute('data-bar-row');
    tagHelp(row);
    const fine = typeof window.matchMedia === 'function' && window.matchMedia(BAR_FINE_POINTER_QUERY).matches;
    if (!fine) {
      if (focusedMore) pendingFocusRef.current = 'row-control';
      setOpen(false);
      setOverflowing(false);
      return;
    }
    row.setAttribute('data-bar-row', '');
    const gap = cssPixels(getComputedStyle(row).columnGap) ?? 0;
    // The More button is a sibling of the wrapper. Once shown it takes width from the wrapper, so using only
    // wrapper.clientWidth would reserve the button twice on the next measurement and make membership depend on
    // which direction the viewport reached this width. Desktop More uses the stable parent content width. The
    // 768-1023px tablet band is intentionally horizontally scrollable and uses its wider intrinsic wrapper instead.
    const parent = wrapper.parentElement;
    const parentStyle = parent ? getComputedStyle(parent) : null;
    const parentContentWidth = parent
      ? parent.clientWidth -
        (cssPixels(parentStyle?.paddingLeft ?? '') ?? 0) -
        (cssPixels(parentStyle?.paddingRight ?? '') ?? 0)
      : 0;
    const scrollBand = typeof window.matchMedia === 'function' && window.matchMedia(BAR_TABLET_SCROLL_QUERY).matches;
    const stableParentWidth = parentContentWidth || wrapper.clientWidth;
    const available = scrollBand ? Math.max(wrapper.clientWidth, parentContentWidth) : stableParentWidth;
    // Help hints keep their fixed compact CSS width in both overflow states. Use that stable width, not the live
    // scrollWidth or offsetWidth: both can change with wrapper allocation and hover pseudo-content.
    const shown = children.filter((child) => child.offsetWidth > 0);
    const stableWidthOf = (child: HTMLElement): number => {
      if (child.hasAttribute('data-bar-help')) {
        // The global toolbar rule fixes help hints at 15rem. Computed styles normally resolve this to pixels;
        // 240px is the matching fallback for DOM test environments that return the authored rem value unchanged.
        return outerMinimumWidth(getComputedStyle(child), 240);
      }
      if (!isHelp(child)) return child.offsetWidth;

      // A child wrapper can contain help alongside fixed controls. Rebuild its minimum footprint from those
      // controls, the help floor and the wrapper box model so its current flex-shrunk width is not fed back in.
      const style = getComputedStyle(child);
      const nested = Array.from(child.children).filter((item): item is HTMLElement => item instanceof HTMLElement);
      const nestedWidths = nested.map((item) => {
        const itemStyle = getComputedStyle(item);
        return stableWidthOf(item) + (cssPixels(itemStyle.marginLeft) ?? 0) + (cssPixels(itemStyle.marginRight) ?? 0);
      });
      const horizontalLayout =
        ((style.display === 'flex' || style.display === 'inline-flex') && style.flexDirection.startsWith('row')) ||
        style.display === 'grid' ||
        style.display === 'inline-grid';
      const nestedGap = cssPixels(style.columnGap) ?? 0;
      const contentWidth = horizontalLayout
        ? nestedWidths.reduce((sum, width) => sum + width, 0) + Math.max(0, nestedWidths.length - 1) * nestedGap
        : Math.max(0, ...nestedWidths);
      return Math.max(outerMinimumWidth(style), contentWidth + horizontalBoxExtras(style));
    };
    const widthOf = (items: HTMLElement[]) =>
      items.reduce((sum, child, index) => sum + stableWidthOf(child) + (index === 0 ? 0 : gap), 0);
    if (widthOf(shown) <= available) {
      if (focusedMore) pendingFocusRef.current = 'row-control';
      setOpen(false);
      setOverflowing(false);
      return;
    }
    // Move controls into More until the rest plus the More button fits. Sliders go first (the widest and the
    // least needed at a glance), then anything else, each from the end of the bar; pinned controls and help
    // text never move.
    const isSlider = (child: HTMLElement) => !!child.querySelector('input[type="range"]');
    const candidates = shown
      .map((child, order) => ({ child, order }))
      .filter(({ child }) => !isPinned(child) && !isHelp(child))
      .sort((a, b) => Number(isSlider(b.child)) - Number(isSlider(a.child)) || b.order - a.order);
    const remaining = new Set(shown);
    for (const { child } of candidates) {
      if (widthOf(Array.from(remaining)) <= available - MORE_BUTTON_RESERVE) break;
      remaining.delete(child);
      child.setAttribute('data-bar-overflow', '');
    }
    // A More button whose panel would be empty (everything left is pinned or help text) is no use to anyone.
    const nextOverflowing = children.some((child) => child.hasAttribute('data-bar-overflow'));
    if (!nextOverflowing) {
      if (focusedMore) pendingFocusRef.current = 'row-control';
      setOpen(false);
    } else if (
      activeElement &&
      children.some((child) => child.hasAttribute('data-bar-overflow') && child.contains(activeElement)) &&
      wrapper.getAttribute('data-more-open') !== ''
    ) {
      // Keep focus out of a control that is about to be hidden in a closed More panel. Do not open the panel as
      // a side effect of resizing; moving focus to its visible button lets the user choose to open it.
      const more = moreButtonRef.current;
      if (more) {
        more.focus();
      } else {
        pendingFocusRef.current = 'more';
      }
    }
    setOverflowing(nextOverflowing);
  }, [wrapperRef]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    setOpen(false);
    measure();
    const finePointer = typeof window.matchMedia === 'function' ? window.matchMedia(BAR_FINE_POINTER_QUERY) : null;
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure()) : null;
    resize?.observe(wrapper);
    if (wrapper.parentElement) resize?.observe(wrapper.parentElement);
    const mutation = new MutationObserver(() => measure());
    mutation.observe(wrapper, { childList: true, subtree: true, characterData: true });
    if (finePointer) {
      if (typeof finePointer.addEventListener === 'function') {
        finePointer.addEventListener('change', measure);
      } else {
        // Safari < 14 and other hosts may expose MediaQueryList without EventTarget methods.
        finePointer.addListener(measure);
      }
    }
    window.addEventListener('resize', measure);
    return () => {
      resize?.disconnect();
      mutation.disconnect();
      if (finePointer) {
        if (typeof finePointer.removeEventListener === 'function') {
          finePointer.removeEventListener('change', measure);
        } else {
          finePointer.removeListener(measure);
        }
      }
      window.removeEventListener('resize', measure);
    };
  }, [wrapperRef, toolKey, measure]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const active = document.activeElement;
      if (active && wrapperRef.current?.contains(active) && active.closest('[data-bar-overflow]')) {
        moreButtonRef.current?.focus();
      }
      setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, wrapperRef]);

  return { overflowing, open: open && overflowing, setOpen, moreButtonRef };
}
