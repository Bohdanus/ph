import React, { useState, useRef, useEffect, useCallback, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { useKeyDownShortcut } from '../../../hooks/useKeyboardEvents.tsx';
import { FONT_FAMILIES } from '../../../tools/text.ts';

const LIST_ID = 'font-family-list';
const OPTIONS_ID = 'font-family-options';
/** Matches the popup's `max-h-60`, so the flip decision uses the height it will occupy. */
const LIST_MAX_HEIGHT = 240;
const VIEWPORT_MARGIN = 8;
const GUTTER = 4;

interface FontSelectProps {
  value: string;
  onChange: (value: string, options?: { preview: boolean }) => void;
  /** Called only when the user commits a font, not for previews or dismissals. */
  onCommit?: (value: string) => void;
}

interface ListPosition {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  /** Capped to the room on the chosen side, so the list cannot run off the viewport. */
  maxHeight: number;
}

const FontSelect: React.FC<FontSelectProps> = ({ value, onChange, onCommit }) => {
  const [isOpen, setIsOpen] = useState(false);
  const [initialValue, setInitialValue] = useState(value);
  const [position, setPosition] = useState<ListPosition | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState<number | null>(null);

  // The popup mounts only once it is open AND measured, so the trigger's `aria-controls` reads the
  // same expression the render does rather than `isOpen` alone.
  //
  // Worth being precise about the reachability, because it is much narrower than the mobile and dock
  // triggers this shape also had. `updatePosition()` runs from a `useLayoutEffect` on `[isOpen]`, so
  // React resolves it in the SAME commit that sets `isOpen`, before the browser paints: there is a
  // DOM state where `isOpen` is true, the list is absent and the attribute names it, but no painted
  // frame and no settled state in which a test or a user can observe it. So this is the alignment,
  // not a visible-bug fix -- unlike a collapsed panel, which is a state the user sits in.
  // A direct boolean alias on purpose: TypeScript's aliased-condition narrowing only keeps `position`
  // non-null downstream while the alias is literally that condition. Routing it through a helper
  // would break the build for no visible reason.
  const listIsMounted = isOpen && position !== null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const hasPreviewRef = useRef(false);
  const keyboardNavigationRef = useRef(false);

  /**
   * The popup is about to unmount. If keyboard focus is inside it (the search field or an option),
   * unmounting would drop focus to `<body>`, so hand it back to the trigger first. A popup that does
   * not hold focus (an outside click moved it to the control the user clicked) is left alone.
   */
  const returnFocusToTriggerIfHeld = () => {
    const active = document.activeElement;
    if (active && listRef.current?.contains(active)) triggerRef.current?.focus();
  };

  const filteredFonts = !searchQuery
    ? FONT_FAMILIES
    : FONT_FAMILIES.filter((font) => font.toLowerCase().includes(searchQuery.toLowerCase()));

  const activeOptionId =
    highlightedIndex !== null && filteredFonts[highlightedIndex] ? `font-family-option-${highlightedIndex}` : undefined;

  useLayoutEffect(() => {
    if (activeOptionId) document.getElementById(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeOptionId]);

  // Focus search input when dropdown opens
  useLayoutEffect(() => {
    if (listIsMounted && searchInputRef.current) {
      searchInputRef.current.focus();
    }
  }, [listIsMounted]);

  // `mutatesDocument: false`: this Escape belongs to the popup, not to the
  // document. `useKeyboardEvents` refuses document-mutating shortcuts while a
  // document-committing gesture is open, and closing a popup is neither a
  // document write nor a step of that gesture — it restores the font the toolbar
  // was showing before the popup opened, which is local state.
  useKeyDownShortcut({
    key: 'Escape',
    enabled: isOpen,
    mutatesDocument: false,
    allowInInput: true,
    onKeyDown: () => {
      if (hasPreviewRef.current) onChange(initialValue, { preview: false });
      hasPreviewRef.current = false;
      returnFocusToTriggerIfHeld();
      setIsOpen(false);
      setSearchQuery('');
    },
  });

  // The popup is portalled to `document.body`, so it is no longer a descendant of the
  // toolbar and therefore no longer clipped by it. That is load-bearing: the toolbar is
  // `overflow-visible` on desktop, and a horizontal scroll container in the tablet band,
  // and a 240px list anchored `absolute` inside a 50px `overflow-hidden` box renders as an
  // 8px sliver with none of the fourteen fonts reachable.
  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;

    const rect = trigger.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - GUTTER;
    const spaceAbove = rect.top - GUTTER - VIEWPORT_MARGIN;

    // Pick the side with MORE room, then cap the list to the room that side actually has.
    //
    // The previous rule was `spaceBelow < LIST_MAX_HEIGHT + GUTTER && rect.top > spaceBelow`,
    // which compares the room above against the room below and then places a `max-h-60` list
    // there without checking it fits. In a short window it lost both ways: flipped upward
    // with only 200px above a 240px list, the first fonts and the scrollbar went off the top
    // of the viewport with no way to scroll them in; not flipped, the tail ran below the
    // fold. Capping `maxHeight` is what makes the placement safe when neither side fits.
    const openUpwards = spaceAbove > spaceBelow;
    const available = Math.max(0, openUpwards ? spaceAbove : spaceBelow);
    const maxLeft = window.innerWidth - rect.width - VIEWPORT_MARGIN;

    setPosition({
      left: Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxLeft)),
      width: rect.width,
      maxHeight: Math.min(LIST_MAX_HEIGHT, available),
      top: openUpwards ? undefined : rect.bottom + GUTTER,
      bottom: openUpwards ? window.innerHeight - rect.top + GUTTER : undefined,
    });
  }, []);

  // Measure before paint so the popup never appears at 0,0 for a frame, which is what an
  // `absolute`-anchored list did implicitly by being laid out with the toolbar.
  useLayoutEffect(() => {
    if (isOpen) updatePosition();
  }, [isOpen, updatePosition]);

  useEffect(() => {
    if (!isOpen) return;

    // The trigger is a fixed-position anchor, so the popup must follow the window. Capture
    // phase catches scrolls in any ancestor, including the document.
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);

    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [isOpen, updatePosition]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (!isOpen) return;
      const target = event.target as Node;
      // Both the trigger and the portalled list are "inside", even though only the trigger
      // is a descendant of this component's JSX.
      if (triggerRef.current?.contains(target) || listRef.current?.contains(target)) return;

      if (hasPreviewRef.current) onChange(initialValue, { preview: false });
      hasPreviewRef.current = false;
      setIsOpen(false);
      setSearchQuery('');
    };

    document.addEventListener('mousedown', handleClickOutside);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen, initialValue, onChange]);

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    const composing = event.nativeEvent.isComposing || event.keyCode === 229;
    if (event.key === 'Escape' && composing) {
      // Keep Escape out of the popup shortcut while the input method handles cancellation.
      event.stopPropagation();
      return;
    }
    if (event.key === 'Enter') {
      // The editor must never interpret a search Enter as a text commit.
      event.stopPropagation();
      if (composing) return;
      event.preventDefault();
      if (highlightedIndex !== null && filteredFonts[highlightedIndex]) handleSelect(filteredFonts[highlightedIndex]);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    if (composing) return;
    event.preventDefault();
    event.stopPropagation();
    if (!filteredFonts.length) return;
    const direction = event.key === 'ArrowDown' ? 1 : -1;
    const next =
      highlightedIndex === null
        ? direction === 1
          ? 0
          : filteredFonts.length - 1
        : Math.max(0, Math.min(filteredFonts.length - 1, highlightedIndex + direction));
    keyboardNavigationRef.current = true;
    setHighlightedIndex(next);
    handleHover(filteredFonts[next]);
  };

  const handleToggle = () => {
    setHighlightedIndex(null);
    keyboardNavigationRef.current = false;
    if (!isOpen) {
      hasPreviewRef.current = false;
      setInitialValue(value);
      // Every open starts from the full list, whatever closed the last one.
      setSearchQuery('');
    } else {
      // Hovering previews a font. Closing through the trigger is a dismissal just
      // like Escape or an outside click, so keep the preview from becoming an
      // unsaved selection.
      if (hasPreviewRef.current) onChange(initialValue, { preview: false });
      hasPreviewRef.current = false;
      // Browsers that do not focus a button on click (Safari) leave focus in the search field.
      returnFocusToTriggerIfHeld();
      setSearchQuery('');
    }
    setIsOpen(!isOpen);
  };

  const handleSelect = (font: string) => {
    setHighlightedIndex(null);
    setInitialValue(font);
    onChange(font, { preview: false });
    hasPreviewRef.current = false;
    onCommit?.(font);
    returnFocusToTriggerIfHeld();
    setIsOpen(false);
    setSearchQuery('');
  };

  const handleHover = (font: string) => {
    hasPreviewRef.current = true;
    onChange(font, { preview: true });
  };

  return (
    <div className="relative w-full">
      <button
        id="font-family-select"
        ref={triggerRef}
        type="button"
        onClick={handleToggle}
        onMouseDown={(event) => {
          // Keep focus in the popup until click handles the close. Otherwise blur
          // closes it before click, and the same click opens it again.
          if (isOpen) event.preventDefault();
        }}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={listIsMounted ? OPTIONS_ID : undefined}
        className="flex w-full items-center justify-between rounded border border-gray-300 bg-white px-2 h-7 text-xs text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
        style={{ fontFamily: value }}
      >
        <span>{value}</span>
        <svg
          className={`ml-1 h-4 w-4 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {isOpen &&
        position &&
        createPortal(
          <div
            id={LIST_ID}
            ref={listRef}
            onBlur={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              if (hasPreviewRef.current) onChange(initialValue, { preview: false });
              hasPreviewRef.current = false;
              keyboardNavigationRef.current = false;
              setHighlightedIndex(null);
              setSearchQuery('');
              setIsOpen(false);
            }}
            className="fixed z-[9999] overflow-auto rounded-md border border-gray-200 bg-white shadow-lg dark:border-gray-600 dark:bg-gray-700"
            style={{
              left: position.left,
              top: position.top,
              bottom: position.bottom,
              width: position.width,
              maxHeight: position.maxHeight,
            }}
          >
            <div className="p-2 border-b border-gray-200 dark:border-gray-600">
              <input
                ref={searchInputRef}
                type="text"
                placeholder="Search fonts..."
                value={searchQuery}
                onChange={(e) => {
                  setSearchQuery(e.target.value);
                  setHighlightedIndex(null);
                }}
                onKeyDown={handleSearchKeyDown}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded="true"
                aria-controls={OPTIONS_ID}
                aria-activedescendant={activeOptionId}
                className="w-full px-2 py-1 text-sm rounded border border-gray-300 bg-white text-gray-900 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-700 dark:text-white"
                aria-label="Search fonts"
              />
            </div>
            <div id={OPTIONS_ID} role="listbox" aria-label="Fonts">
              {filteredFonts.map((font, index) => (
                <button
                  key={font}
                  id={`font-family-option-${index}`}
                  role="option"
                  aria-selected={font === initialValue}
                  tabIndex={-1}
                  type="button"
                  className={`w-full px-3 py-2 text-left text-sm transition-colors ${
                    index === highlightedIndex || font === value
                      ? 'bg-blue-600 font-bold text-white dark:bg-blue-700 dark:text-white'
                      : 'text-gray-900 hover:bg-gray-100 dark:text-white dark:hover:bg-gray-600'
                  }`}
                  style={{ fontFamily: font }}
                  onClick={() => handleSelect(font)}
                  onMouseEnter={() => {
                    if (keyboardNavigationRef.current) return;
                    setHighlightedIndex(null);
                    handleHover(font);
                  }}
                  onMouseMove={() => {
                    if (!keyboardNavigationRef.current) return;
                    keyboardNavigationRef.current = false;
                    setHighlightedIndex(null);
                    handleHover(font);
                  }}
                >
                  {font}
                </button>
              ))}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};

export default FontSelect;
