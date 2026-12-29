/** Controls whose own action is Enter. Range, checkbox and text inputs are not among them. */
const ACTIVATABLE = [
  'button',
  'a[href]',
  'summary',
  'input[type="button"]',
  'input[type="submit"]',
  'input[type="reset"]',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="tab"]',
  // A focusable element that acts on Enter itself without being one of the controls above.
  '[data-enter-activates]',
].join(',');

export function isActivatableTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(ACTIVATABLE) !== null;
}

/**
 * For a canvas surface that cancels `pointerdown`, which also cancels the browser's focus change: without this the
 * toolbar button clicked earlier stays focused and takes the Enter meant for the canvas.
 */
export function blurFocusedControl(): void {
  const focused = document.activeElement;
  if (focused instanceof HTMLElement && isActivatableTarget(focused)) focused.blur();
}
