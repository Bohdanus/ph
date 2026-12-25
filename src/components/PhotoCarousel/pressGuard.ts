import { useRef, type KeyboardEvent, type MouseEvent } from 'react';

/**
 * For a button that closes or discards. A press means what the button said when it began: if the wording has changed by
 * the click, as when a blur commits an edit in between, nothing should happen. Nor on the second click of a multi-click,
 * because whatever the first one removed may have brought another button under the pointer.
 */
export function usePressGuard() {
  const began = useRef<{ key: string; wording: string } | null>(null);
  return {
    /** The handlers that note what the button says as a press begins. */
    begins(key: string, wording: string) {
      const note = () => {
        began.current = { key, wording };
      };
      return {
        onPointerDown: note,
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === 'Enter' || event.key === ' ') note();
        },
      };
    },
    /** True when this click is one to act on. Ask once per click. */
    counts(event: MouseEvent, key: string, wording: string): boolean {
      const press = began.current;
      began.current = null;
      return !(event.detail > 1 || (press?.key === key && press.wording !== wording));
    },
  };
}
