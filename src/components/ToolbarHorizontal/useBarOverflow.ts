import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

/**
 * Mouse-and-desktop overflow policy for the options bar (UI-POLISH epic): when a tool's controls do not fit
 * one row, the trailing controls move into a "More" panel instead of scrolling. Touch and the tablet band
 * keep the horizontal scroll, which is the right gesture there. Touch is decided by the PRIMARY pointer
 * (`pointer: coarse`), never by width or by `any-pointer`: a small laptop and a touch laptop both have a
 * fine primary pointer and get More; an iPad Pro of any size is coarse and scrolls.
 *
 * The tool panels own their DOM, so nothing is moved or removed: overflowing children are tagged with a
 * `data-bar-overflow` attribute (hidden by CSS until the panel is open) and the row with `data-bar-row`.
 */
export const BAR_FINE_POINTER_QUERY = '(pointer: fine) and (hover: hover)';

/** Width reserved for the More button, and the gap between it and the controls. */
const MORE_BUTTON_RESERVE = 72;

const PINNED_BUTTON = /^(Commit|Cancel|Apply|Done|Copy|Paste|Deselect|Clear)$/i;
/** Marked pinned, or a live readout such as a notice saying why a tool is unavailable. */
const PINNED_MARK = '[data-bar-pin],[role="status"],[aria-live]';

const rowOf = (wrapper: HTMLElement): HTMLElement | null => {
  let element: Element | null = wrapper.firstElementChild;
  while (element && element.children.length === 1 && element.firstElementChild) {
    element = element.firstElementChild;
  }
  return element instanceof HTMLElement ? element : null;
};

/** The hint popover's widest in rem (`max-width` of its `::after` in index.scss), and the gap it keeps from an edge. */
const HELP_POPOVER_REM = 22;
const HELP_POPOVER_EDGE = 8;

/** The text of each line of a help box: an element that only groups lines is looked through. */
const linesOf = (element: Element): string[] =>
  element.querySelector(':scope > div')
    ? Array.from(element.children).flatMap(linesOf)
    : [element.textContent?.trim() ?? ''];

/** The popover opens from the hint's left edge; where that would run it off the window, it starts further left. */
const placeHelp = (event: Event) => {
  const box = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-bar-help]') : null;
  if (!box) return;
  const view = document.documentElement;
  const widest = HELP_POPOVER_REM * (Number.parseFloat(getComputedStyle(view).fontSize) || 16);
  const { left } = box.getBoundingClientRect();
  const room = view.clientWidth - HELP_POPOVER_EDGE - widest - left;
  box.style.setProperty('--bar-help-left', `${Math.max(Math.min(0, room), HELP_POPOVER_EDGE - left)}px`);
};

/** Help boxes (the blue hint) get their full text in `data-help` for the hover popover and a `title`. */
const tagHelp = (row: HTMLElement) => {
  for (const box of Array.from(row.querySelectorAll<HTMLElement>('.bg-blue-50'))) {
    const text = Array.from(box.children).flatMap(linesOf).filter(Boolean).join('\n');
    box.setAttribute('data-bar-help', '');
    box.setAttribute('data-help', text || (box.textContent?.trim() ?? ''));
  }
};

export function useBarOverflow(wrapperRef: RefObject<HTMLElement | null>, toolKey: string) {
  const [overflowing, setOverflowing] = useState(false);
  const [open, setOpen] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);

  const measure = useCallback(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    const row = rowOf(wrapper);
    if (!row) return;
    const children = Array.from(row.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
    // Help text is flexible (it shrinks to an ellipsis) and is never moved into More: it must stay visible.
    // Pinned controls are never moved into More: the action buttons that finish or undo what the bar is for
    // (Commit, Cancel, Copy, Paste...), live readouts, and anything a panel marks `data-bar-pin`. A bar that
    // cannot show them is a bar a user cannot finish a task in, and every flow test drives them.
    const isPinned = (child: HTMLElement) =>
      child.matches(PINNED_MARK) ||
      !!child.querySelector(PINNED_MARK) ||
      Array.from(child.matches('button') ? [child] : child.querySelectorAll('button')).some((button) =>
        PINNED_BUTTON.test(button.textContent?.trim() ?? '')
      );
    const isHelp = (child: HTMLElement) =>
      child.hasAttribute('data-bar-help') || !!child.querySelector('[data-bar-help]');
    for (const child of children) child.removeAttribute('data-bar-overflow');
    row.removeAttribute('data-bar-row');
    tagHelp(row);
    // A More button that is gone owns no panel: its return must not bring the panel back by itself.
    const settle = (moved: boolean) => {
      setOverflowing(moved);
      if (!moved) setOpen(false);
    };
    const fine = typeof window.matchMedia === 'function' && window.matchMedia(BAR_FINE_POINTER_QUERY).matches;
    if (!fine) {
      settle(false);
      return;
    }
    row.setAttribute('data-bar-row', '');
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    // The More button is a sibling of the wrapper. Once shown it takes width from the wrapper, so using only
    // wrapper.clientWidth would reserve the button twice on the next measurement and make membership depend on
    // which direction the viewport reached this width. Use the stable parent content width, while retaining a
    // wider intrinsic wrapper when the tool intentionally uses its natural scroll width.
    const parent = wrapper.parentElement;
    const parentStyle = parent ? getComputedStyle(parent) : null;
    const parentContentWidth = parent
      ? parent.clientWidth -
        (Number.parseFloat(parentStyle?.paddingLeft ?? '') || 0) -
        (Number.parseFloat(parentStyle?.paddingRight ?? '') || 0)
      : 0;
    const available = Math.max(wrapper.clientWidth, parentContentWidth);
    // Help boxes take room on the row like any other child, so they count here; they are only exempt from moving.
    const shown = children.filter((child) => child.offsetWidth > 0);
    // A hint shrinks to its CSS floor before a control has to move, so it counts at that floor (PEWORK-1981). Its
    // current width follows what has been moved: counting that moved every control out.
    const roomFor = (child: HTMLElement) =>
      (child.hasAttribute('data-bar-help') && Number.parseFloat(getComputedStyle(child).minWidth)) || child.offsetWidth;
    const widthOf = (items: HTMLElement[]) =>
      items.reduce((sum, child, index) => sum + roomFor(child) + (index === 0 ? 0 : gap), 0);
    if (widthOf(shown) <= available) {
      settle(false);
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
    settle(children.some((child) => child.hasAttribute('data-bar-overflow')));
  }, [wrapperRef]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    setOpen(false);
    measure();
    const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => measure()) : null;
    resize?.observe(wrapper);
    if (wrapper.parentElement) resize?.observe(wrapper.parentElement);
    const mutation = new MutationObserver(() => measure());
    mutation.observe(wrapper, { childList: true, subtree: true, characterData: true });
    window.addEventListener('resize', measure);
    wrapper.addEventListener('pointerover', placeHelp);
    return () => {
      wrapper.removeEventListener('pointerover', placeHelp);
      resize?.disconnect();
      mutation.disconnect();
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
