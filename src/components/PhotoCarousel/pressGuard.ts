import { useRef, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

type StartedPress = {
  key: string;
  wording: string;
  control: HTMLElement;
};

type StartedPointer = StartedPress & { pointerId: number };

/**
 * A Close or Discard click must match the photo and wording at the start of
 * its press. Following clicks in a multi-click can land on a different photo.
 *
 * A key press and a pointer press are noted apart, so a second kind of input
 * arriving while a key is held can neither replace nor erase what the key
 * began.
 */
export function usePressGuard() {
  const typed = useRef<StartedPress | null>(null);
  const pointed = useRef<StartedPointer | null>(null);
  return {
    /** Capture the authorization once per physical press. */
    begins(key: string, wording: string) {
      return {
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          // Only the main button (or a touch or pen contact) clicks: another button never does.
          if ((event.button ?? 0) !== 0) return;
          pointed.current = { key, wording, control: event.currentTarget, pointerId: event.pointerId };
        },
        onPointerCancel: (event: PointerEvent<HTMLElement>) => {
          const press = pointed.current;
          if (press && press.pointerId === event.pointerId && press.control === event.currentTarget) {
            pointed.current = null;
          }
        },
        onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          if (event.repeat) {
            // Enter can generate another native click after focus moves to
            // the next photo. Space activates on release; keep its first intent.
            if (event.key === 'Enter') event.preventDefault();
            return;
          }
          typed.current = { key, wording, control: event.currentTarget };
        },
        onBlur: (event: FocusEvent<HTMLElement>) => {
          const press = typed.current;
          if (press && press.control === event.currentTarget) typed.current = null;
        },
      };
    },
    /**
     * Consume a press once. A click without one can come from assistive
     * technology. The press must have begun on this control, for this photo,
     * under this wording.
     */
    counts(event: MouseEvent, key: string, wording: string): boolean {
      // A click with a detail of zero is the keyboard's, or assistive technology's, which can also follow a pointer
      // press that reports none. Any other click is the pointer's alone: a held key is not its press.
      const from = event.detail === 0 && typed.current ? typed : pointed;
      const press = from.current;
      from.current = null;
      if (event.detail > 1) return false;
      return !press || (press.key === key && press.wording === wording && press.control === event.currentTarget);
    },
  };
}
