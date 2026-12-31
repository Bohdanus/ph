import { invalidateKeyboardPresses, keyboardContext } from '../../hooks/keyboard-ownership.ts';
import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

const getFocusable = (panel: HTMLElement) =>
  Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => !element.hasAttribute('hidden') && element.getAttribute('aria-hidden') !== 'true'
  );

/**
 * The behaviour both mobile drawers declared with `aria-modal="true"` and never
 * implemented: move focus into the panel on open, close on Escape, keep Tab
 * inside the panel, and put focus back on whatever opened it.
 *
 * `aria-modal="true"` is a promise to assistive technology that the rest of the
 * page is inert while the drawer is open. Without this hook that promise is
 * false — a keyboard user tabs straight out of the open drawer into the canvas
 * toolbar behind it, and Escape does nothing.
 *
 * `onClose` is read through a ref rather than listed as an effect dependency:
 * every caller passes an inline arrow (`() => setIsMenuOpen(false)`), so a
 * dependency on its identity would re-run the effect on every render, re-steal
 * focus into the panel and re-fire the restore. The effect must run exactly
 * when `isOpen` flips, and `panelRef` is stable for the component's lifetime.
 *
 * `ownsKeyboard` is the `useDialogFocusContainment` rule applied to a drawer: the app's
 * shortcut layer (`useKeyboardEvents`) is a document listener whose only suppression test is
 * an editable target, and a drawer's panel and buttons are not editable, so without it `j`,
 * Undo or Rotate View's Escape reset still act on the document behind an open drawer
 * (PEWORK-1073). With it the listener runs in the document CAPTURE phase — ahead of the
 * shortcut layer, which mounted first and so would otherwise run first in the bubble phase —
 * and stops every keydown there, Escape and Tab still handled as above. It stops propagation only:
 * the browser's default action (Enter or Space activating a button, Tab moving focus) is
 * left alone. Opt-in, because the Layers drawer hosts inline rename and its own key
 * handling (PEWORK-636). Because the stop happens at document CAPTURE, the event never
 * reaches its target or React's root listener: an `onKeyDown` inside an `ownsKeyboard` drawer
 * will never fire, so key handling for such a drawer has to go through this hook.
 *
 * A key from inside another `aria-modal` dialog is left alone in both modes: such a dialog is
 * stacked above the drawer (the recovery prompt can arrive while the menu is open) and owns its
 * own Escape, Tab wrap and shortcut suppression. While a prompt (`alertdialog`) is stacked over
 * the drawer, the drawer also neither closes on Escape nor moves the focus on Tab for a key from
 * anywhere else: a prompt whose buttons are disabled leaves the focus on the body (PEWORK-1496).
 */
export function useModalA11y(
  isOpen: boolean,
  onClose: () => void,
  panelRef: RefObject<HTMLElement | null>,
  { ownsKeyboard = false }: { ownsKeyboard?: boolean } = {}
) {
  const onCloseRef = useRef(onClose);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    onCloseRef.current = onClose;
  });

  useEffect(() => {
    if (!isOpen) return;
    invalidateKeyboardPresses();
    const panel = panelRef.current;
    const activeElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    restoreFocusRef.current = activeElement;
    if (!activeElement || !panel?.contains(activeElement)) panel?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      const context = keyboardContext(event);
      if (event.defaultPrevented) return;
      if (context.overlay && panel && !context.overlay.contains(panel)) return;
      const dialog = event.target instanceof Element ? event.target.closest('[aria-modal="true"]') : null;
      if (dialog && !dialog.contains(panel)) return;
      if (ownsKeyboard) event.stopPropagation();
      if (context.composing) return;

      const underPrompt = () =>
        [...document.querySelectorAll('[role="alertdialog"][aria-modal="true"]')].some(
          (alert) => !alert.contains(panel)
        );

      if (event.key === 'Escape') {
        event.preventDefault();
        if (!event.repeat && !underPrompt()) onCloseRef.current();
        return;
      }

      if (event.key !== 'Tab' || !panel) return;
      if (underPrompt()) {
        // The drawer's controls are behind the prompt: the focus must not move to them.
        event.preventDefault();
        return;
      }

      const focusable = getFocusable(panel);
      if (focusable.length === 0) {
        event.preventDefault();
        panel.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey) {
        if (active === first || active === panel || !panel.contains(active)) {
          event.preventDefault();
          last.focus();
        }
        return;
      }

      if (active === last || active === panel || !panel.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, ownsKeyboard);

    return () => {
      document.removeEventListener('keydown', handleKeyDown, ownsKeyboard);
      const restoreTo = restoreFocusRef.current;
      restoreFocusRef.current = null;
      if (panel && !panel.isConnected) restoreTo?.focus();
    };
  }, [isOpen, panelRef, ownsKeyboard]);
}
