let temporaryHandActive = false;

const SPACE_NATIVE_CONTROL_SELECTOR = [
  'input',
  'textarea',
  'select',
  'button',
  'a[href]',
  'summary',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="combobox"]',
  '[role="link"]',
  '[role="listbox"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="radio"]',
  '[role="searchbox"]',
  '[role="slider"]',
  '[role="spinbutton"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="textbox"]',
  '[role="treeitem"]',
].join(',');

export function isContentEditableTarget(target: Element): boolean {
  let ancestor: Element | null = target;
  while (ancestor) {
    if (ancestor.hasAttribute('contenteditable')) {
      return ancestor.getAttribute('contenteditable')?.toLowerCase() !== 'false';
    }
    ancestor = ancestor.parentElement;
  }

  return target instanceof HTMLElement && target.isContentEditable;
}

export function preservesNativeSpaceAction(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;

  return isContentEditableTarget(target) || target.closest(SPACE_NATIVE_CONTROL_SELECTOR) !== null;
}

/**
 * Whether Space belongs to the temporary Hand tool instead of the focused control.
 * Editable and interactive targets retain their normal typing or activation behavior.
 */
export function beginTemporaryHandFromSpace(event: KeyboardEvent, hasImage: boolean, toolName: string): boolean {
  if (
    event.code !== 'Space' ||
    !hasImage ||
    toolName === 'text' ||
    event.defaultPrevented ||
    event.isComposing ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    preservesNativeSpaceAction(event.target)
  ) {
    return false;
  }

  event.preventDefault();
  setTemporaryHandActive(true);
  return true;
}

/** Keep the spring-loaded modifier readable by pointer handlers without rerendering the editor. */
export function setTemporaryHandActive(active: boolean): void {
  temporaryHandActive = active;
}

/** Whether Space is currently held for a Photoshop-style temporary Hand gesture. */
export function isTemporaryHandActive(): boolean {
  return temporaryHandActive;
}
