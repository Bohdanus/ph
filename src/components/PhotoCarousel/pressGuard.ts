import { useRef, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

type StartedPress = {
  key: string;
  wording: string;
  control: HTMLElement;
};

type StartedPointer = StartedPress & { pointerId: number; ambiguous: boolean };

/** Records of pointers whose click has not come are kept for this many pointers; the oldest go first. */
const MAX_POINTER_RECORDS = 8;

/**
 * A Close or Discard click must match the photo and wording at the start of
 * its press. Following clicks in a multi-click can land on a different photo.
 *
 * A key press and a pointer press are noted apart, so a second kind of input
 * arriving while a key is held can neither replace nor erase what the key
 * began; a key's click settles only the key's press.
 *
 * Each pointer keeps its own record, and a click that names its pointer is
 * judged by that pointer's record alone. A click that does not name one (an
 * engine without a pointer event for it) is judged by the latest press, and
 * refused when another pointer was down with a different press.
 */
export function usePressGuard() {
  const typed = useRef<StartedPress | null>(null);
  /** By pointer id: kept from the press until its click, cancel or the next press of that pointer. */
  const pointers = useRef(new Map<number, StartedPointer>());
  /** The most recent pointer press, for a click that names no pointer. */
  const latest = useRef<StartedPointer | null>(null);
  /** Pointers that are down on a control of this guard and have not been lifted or cancelled. */
  const down = useRef(new Set<number>());

  const forget = (pointerId: number) => {
    pointers.current.delete(pointerId);
    down.current.delete(pointerId);
    if (latest.current?.pointerId === pointerId) latest.current = null;
  };

  return {
    /** Capture the authorization once per physical press. */
    begins(key: string, wording: string) {
      return {
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          // Only the main button (or a touch or pen contact) clicks: another button never does.
          if ((event.button ?? 0) !== 0) return;
          // A second pointer going down while another is still down cannot be told apart from the first by a click that
          // names no pointer, so such a click is refused rather than guessed. Two fingers that both began the same close
          // agree on what they began, so they are not ambiguous; one that began something else is.
          const crowded = [...down.current].some((id) => id !== event.pointerId);
          const before = latest.current;
          const agrees =
            before !== null &&
            !before.ambiguous &&
            before.key === key &&
            before.wording === wording &&
            before.control === event.currentTarget;
          down.current.add(event.pointerId);
          const press: StartedPointer = {
            key,
            wording,
            control: event.currentTarget,
            pointerId: event.pointerId,
            ambiguous: crowded && !agrees,
          };
          pointers.current.delete(event.pointerId);
          pointers.current.set(event.pointerId, press);
          for (const old of pointers.current.keys()) {
            if (pointers.current.size <= MAX_POINTER_RECORDS) break;
            pointers.current.delete(old);
          }
          latest.current = press;
        },
        onPointerUp: (event: PointerEvent<HTMLElement>) => {
          down.current.delete(event.pointerId);
        },
        onPointerCancel: (event: PointerEvent<HTMLElement>) => {
          down.current.delete(event.pointerId);
          const press = pointers.current.get(event.pointerId);
          if (press && press.control === event.currentTarget) {
            pointers.current.delete(event.pointerId);
            // An ambiguous latest press stays refused: the pointer that was cancelled was only one of the two.
            if (latest.current === press && !press.ambiguous) latest.current = null;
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
      // A pointer's own click says which pointer made it; one with no detail is the keyboard's or assistive technology's.
      // It is trusted only when that pointer has a press of its own: a click whose id no press carries (an engine whose
      // click names another id than its pointerdown did) is judged like one that names none.
      const native = event.nativeEvent as { pointerId?: unknown } | undefined;
      const named =
        event.detail > 0 && typeof native?.pointerId === 'number' && pointers.current.has(native.pointerId)
          ? native.pointerId
          : null;
      // A key press whose control has left the page can never be settled by a blur, so it stops counting.
      if (typed.current && !typed.current.control.isConnected) typed.current = null;
      // A click with a detail of zero is the keyboard's, or assistive technology's, which can also follow a pointer press
      // that reports none. Any other click is the pointer's; a key press stands in for it only when the pointer has none,
      // so that no engine's idea of a keyboard click's detail can skip the check.
      const pointerHasPress = named !== null ? pointers.current.has(named) : latest.current !== null;
      const keyed = event.detail === 0 ? typed.current !== null : !pointerHasPress && typed.current !== null;
      if (keyed) {
        const press = typed.current!;
        if (event.detail > 1) {
          typed.current = null;
          return false;
        }
        // A key press belongs to its own control: a click that lands elsewhere is refused and leaves it to be settled
        // there (focus leaving the control ends it). It settles no pointer either.
        if (press.control !== event.currentTarget) return false;
        typed.current = null;
        return press.key === key && press.wording === wording;
      }

      // A click made by a pointer that names none of the presses (or no pointer at all) is judged by the latest press and,
      // when that one has been settled by another finger's own click, by the newest press that is still unsettled: the
      // click of a finger is never taken for a fresh authorization while one of its presses is outstanding. A click with no
      // detail is not a pointer's, and is judged only by a press that is still the latest.
      const press =
        named !== null
          ? pointers.current.get(named)
          : (latest.current ?? (event.detail > 0 ? ([...pointers.current.values()].at(-1) ?? null) : null));
      const ambiguous = named === null && press?.ambiguous === true;
      if (named !== null) forget(named);
      else if (event.detail === 0) {
        // A click with no detail is the keyboard's or assistive technology's, and may come while a finger is still down on
        // a control: it settles only the latest press it was judged by, and leaves every pointer's own record to be judged
        // by that pointer's click.
        if (press) {
          latest.current = null;
          down.current.delete(press.pointerId);
        }
      } else {
        // A pointer's click that names no pointer settles the latest press, which is the one it was judged by: another
        // finger's press stays, so that a second click of the same gesture is judged by it and not taken for a fresh one
        // when nothing is left to judge it by. A lift that was never seen must not make a later press look crowded.
        if (press) pointers.current.delete(press.pointerId);
        down.current.clear();
        latest.current = [...pointers.current.values()].at(-1) ?? null;
      }
      if (event.detail > 1 || ambiguous) return false;
      if (!press) return true;
      return press.key === key && press.wording === wording && press.control === event.currentTarget;
    },
  };
}
