import { useRef, type FocusEvent, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';

type StartedPress = {
  key: string;
  wording: string;
  control: HTMLElement;
} & ({ kind: 'pointer'; pointerId: number } | { kind: 'keyboard' });

/**
 * A Close or Discard click must match the photo and wording at the start of
 * its press. Following clicks in a multi-click can land on a different photo.
 */
export function usePressGuard() {
  const began = useRef<StartedPress | null>(null);
  return {
    /** Capture the authorization once per physical press. */
    begins(key: string, wording: string) {
      return {
        onPointerDown: (event: PointerEvent<HTMLElement>) => {
          began.current = {
            key,
            wording,
            control: event.currentTarget,
            kind: 'pointer',
            pointerId: event.pointerId,
          };
        },
        onPointerCancel: (event: PointerEvent<HTMLElement>) => {
          const press = began.current;
          if (
            press?.kind === 'pointer' &&
            press.pointerId === event.pointerId &&
            press.control === event.currentTarget
          ) {
            began.current = null;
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
          began.current = { key, wording, control: event.currentTarget, kind: 'keyboard' };
        },
        onBlur: (event: FocusEvent<HTMLElement>) => {
          const press = began.current;
          if (press?.kind === 'keyboard' && press.control === event.currentTarget) began.current = null;
        },
      };
    },
    /** Consume a press once. A click without one can come from assistive technology. */
    counts(event: MouseEvent, key: string, wording: string): boolean {
      const press = began.current;
      began.current = null;
      return event.detail <= 1 && (!press || (press.key === key && press.wording === wording));
    },
  };
}
