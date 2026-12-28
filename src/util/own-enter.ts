/**
 * A control marked `data-own-enter` keeps its Enter. Tool shortcuts listen on window and document, ahead of a button's
 * native activation, so without the mark a pending crop or lasso takes the press (PEWORK-1870). It is opt-in: the button
 * a tool was picked with can keep focus while the draft is drawn, and Enter there must still finish the draft.
 */
export function isOwnEnter(event: KeyboardEvent): boolean {
  return event.key === 'Enter' && event.target instanceof Element && event.target.closest('[data-own-enter]') !== null;
}
