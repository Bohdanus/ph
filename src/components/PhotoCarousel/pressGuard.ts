import { useRef, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

type StartedPress = {
  key: string;
  wording: string;
  control: HTMLElement;
};

type StartedPointer = StartedPress & { pointerId: number; ambiguous?: boolean };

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
  /** Pointers that are down on a control of this guard and have not been lifted or cancelled. */
  const down = useRef(new Set<number>());
  return {
    /** Capture the authorization once per physical press. */
    begins(key: string, wording: string) {
      return {
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          // Only the main button (or a touch or pen contact) clicks: another button never does.
          if ((event.button ?? 0) !== 0) return;
          // A second pointer going down while another is still down cannot be told apart from the first at the click,
          // so the press is refused rather than guessed: the click that follows names neither.
          const crowded = [...down.current].some((id) => id !== event.pointerId);
          // Two fingers that both began the same close under the same wording agree on what they began, so they are not
          // ambiguous; one that began something else, or whose earlier press is gone, is.
          const before = pointed.current;
          const agrees =
            before !== null &&
            !before.ambiguous &&
            before.key === key &&
            before.wording === wording &&
            before.control === event.currentTarget;
          down.current.add(event.pointerId);
          pointed.current = {
            key,
            wording,
            control: event.currentTarget,
            pointerId: event.pointerId,
            ambiguous: crowded && !agrees,
          };
        },
        onPointerUp: (event: PointerEvent<HTMLElement>) => {
          down.current.delete(event.pointerId);
        },
        onPointerCancel: (event: PointerEvent<HTMLElement>) => {
          down.current.delete(event.pointerId);
          const press = pointed.current;
          // An ambiguous press stays refused: the pointer that was cancelled was only one of the two.
          if (
            press &&
            !press.ambiguous &&
            press.pointerId === event.pointerId &&
            press.control === event.currentTarget
          ) {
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
      // press that reports none. Any other click is the pointer's; a key press stands in for it only when the pointer
      // has none, so that no engine's idea of a keyboard click's detail can skip the check.
      const keyed = event.detail === 0 ? typed.current !== null : pointed.current === null && typed.current !== null;
      const press = keyed ? typed.current : pointed.current;
      const ambiguous = !keyed && pointed.current?.ambiguous === true;
      if (keyed) typed.current = null;
      else pointed.current = null;
      // A click settles the pointers: one whose lift was never seen cannot make a later press look crowded.
      down.current.clear();
      if (event.detail > 1 || ambiguous) return false;
      if (!press) return true;
      // A key press belongs to its own control: a click that lands elsewhere is refused and leaves it to be settled
      // there (focus leaving the control ends it).
      if (keyed && press.control !== event.currentTarget) {
        typed.current = press;
        return false;
      }
      return press.key === key && press.wording === wording && press.control === event.currentTarget;
    },
  };
}
