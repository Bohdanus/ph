import { useEffectEvent, useLayoutEffect, type RefObject } from 'react';
import { heldDocumentOperation, type DocumentOperationTicket } from './document-gesture.ts';
import { isDraggingChrome } from './dragCursorLock.ts';
import { isContentEditableTarget, preservesNativeSpaceAction } from './temporary-hand.ts';

// The dialog focus trap and the keyboard router must agree even when a disabled
// prompt leaves focus on body. Dialogs are painted in document order.
export const openPanels = new Map<HTMLElement, { opener: HTMLElement | null; takeFocus: () => void }>();

function visible(root: HTMLElement) {
  if (!root.isConnected || root.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  for (let node: HTMLElement | null = root; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
  }
  return true;
}

export function topDialog() {
  let top: HTMLElement | undefined;
  for (const panel of openPanels.keys()) {
    if ((!top || top.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING) && visible(panel)) top = panel;
  }
  return top;
}

type Popup = { root: HTMLElement; anchor: HTMLElement };
const popups = new Set<Popup>();

// A portal is a descendant for keyboard and focus purposes through its
// trigger. Walk the same chain for nested popups and for the dialog trap.
export function withinPanel(panel: HTMLElement, target: Node) {
  const visited = new Set<Popup>();
  let current = target;
  while (!panel.contains(current)) {
    const parent = [...popups].find(
      (p) => !visited.has(p) && p.root.contains(current) && visible(p.root) && visible(p.anchor)
    );
    if (!parent) return false;
    visited.add(parent);
    current = parent.anchor;
  }
  return true;
}

function activeModal() {
  return topDialog() ?? [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].reverse().find(visible);
}

// A popup opened from another popup (including a portal) outranks its opener.
// A modal covers every popup except one opened from inside that modal.
function activeOverlay() {
  const panel = activeModal();
  let top: Popup | undefined;
  for (const popup of popups) {
    if (!visible(popup.root) || !visible(popup.anchor)) continue;
    if (panel && !withinPanel(panel, popup.anchor)) continue;
    if (!top || !withinPanel(popup.root, top.anchor)) top = popup;
  }
  return top?.root ?? panel;
}

type Surface = 'tools' | 'view' | 'canvas' | 'editable' | 'ui' | 'unowned' | 'drag';
type KeyboardContext = Readonly<{
  surface: Surface;
  overlay?: HTMLElement;
  composing: boolean;
  blockedRepeat: boolean;
  eventId: symbol;
  repeatOwner?: symbol;
  escapeTicket: DocumentOperationTicket | null;
}>;
const contexts = new WeakMap<KeyboardEvent, KeyboardContext>();

// The WeakMap answers for one native event. The down/up pair can span
// many events and several focus changes. A missed initial keydown (including
// a key held across a window blur) cannot authorize an editor action.
type HeldKey = {
  key: string;
  modifiers: number;
  surface: Surface;
  eventId: symbol;
  owner?: symbol;
};
const heldKeys = new Map<string, HeldKey>();
const modifiers = (event: KeyboardEvent) =>
  Number(event.ctrlKey) | (Number(event.metaKey) << 1) | (Number(event.altKey) << 2) | (Number(event.shiftKey) << 3);
const physicalKey = (event: KeyboardEvent) => JSON.stringify([event.code || event.key, event.location]);

// A dialog may have no focusable control, and a document may be replaced
// without remounting its main element. Neither can inherit a held command.
export function invalidateKeyboardPresses() {
  heldKeys.clear();
}

// Only a deliberate transfer to an available workspace may move focus.
export function focusWorkspace() {
  const workspace = document.querySelector<HTMLElement>('main[data-keyboard-canvas]');
  if (workspace && !activeModal() && !workspace.closest('[inert]')) workspace.focus({ preventScroll: true });
}

function surfaceOf(path: EventTarget[]): Surface {
  for (const node of path) {
    if (!(node instanceof Element) || node === document.body || node === document.documentElement) continue;
    if (
      isContentEditableTarget(node) ||
      node.closest('textarea,select,[role="textbox"],[role="searchbox"]') ||
      (node instanceof HTMLInputElement &&
        !['range', 'checkbox', 'radio', 'button', 'reset', 'submit', 'color'].includes(node.type))
    )
      return 'editable';
    if (node.matches('[data-keyboard-tools="view"]')) return 'view';
    if (node.matches('[data-keyboard-tools="all"]')) return 'tools';
    if (node.matches('[data-keyboard-canvas]')) return 'canvas';
    if (preservesNativeSpaceAction(node) || node.matches('[tabindex],[role],[data-enter-activates],[data-chrome]'))
      return 'ui';
  }
  return 'ui';
}

// The editor receives the initial unfocused page. After interaction, only
// an actual canvas press/focus can return body keys to it. Losing a control
// (including its removal during dispatch) is never such a transfer.
let bodySurface: Element | 'initial' | null = 'initial';

function pageSurface(): Surface {
  const focused = document.activeElement;
  if (focused && focused !== document.body) return surfaceOf([focused]);
  if (bodySurface === 'initial') return 'canvas';
  return bodySurface?.isConnected && bodySurface.hasAttribute('data-keyboard-canvas') ? 'canvas' : 'unowned';
}

export function keyboardContext(event: KeyboardEvent): KeyboardContext {
  const existing = contexts.get(event);
  if (existing) return existing;
  const path = event.composedPath();
  const origin = path[0] ?? event.target;
  const page =
    origin === window || origin === document || origin === document.body || origin === document.documentElement;
  const surface: Surface = isDraggingChrome()
    ? 'drag'
    : page
      ? pageSurface()
      : surfaceOf(path.length ? path : origin ? [origin] : []);
  const overlay = activeOverlay();
  const composing = event.isComposing || event.keyCode === 229;
  const previous = event.repeat ? heldKeys.get(physicalKey(event)) : undefined;
  const blockedRepeat =
    event.repeat &&
    (!previous ||
      previous.surface !== surface ||
      previous.modifiers !== modifiers(event) ||
      previous.key !== event.key);
  const context = Object.freeze({
    surface,
    overlay,
    composing,
    blockedRepeat,
    eventId: Symbol(),
    repeatOwner: blockedRepeat ? undefined : previous?.owner,
    // Snapshot the exact ticket. Capture and bubble must agree even if an
    // earlier listener completed the edit and started a different one.
    escapeTicket: surface === 'canvas' && event.key === 'Escape' ? heldDocumentOperation() : null,
  });
  contexts.set(event, context);
  return context;
}

// The previous dispatch may authorize this one only for its own binding.
// Capture leaves the next owner empty. If a local handler takes the key,
// admission fails or the registration disappears, the sequence ends here.
export function claimShortcut(event: KeyboardEvent, binding: symbol): boolean {
  const { eventId, repeatOwner } = keyboardContext(event);
  const press = heldKeys.get(physicalKey(event));
  if (!press || press.eventId !== eventId || press.owner !== undefined) return false;
  if (event.repeat && repeatOwner !== binding) return false;
  press.owner = binding;
  return true;
}

// Direct canvas listeners latch on the initial press. An active Hand or
// zoom marquee may still need to suppress browser scrolling while held.
export function canvasKey(event: KeyboardEvent, alreadyActive = false) {
  const { surface, overlay, composing, escapeTicket, blockedRepeat } = keyboardContext(event);
  return (
    surface === 'canvas' &&
    (!event.repeat || alreadyActive) &&
    !blockedRepeat &&
    !escapeTicket &&
    !overlay &&
    !composing &&
    !event.defaultPrevented
  );
}

export function observeKeyboardOrigin() {
  invalidateKeyboardPresses();
  bodySurface = document.activeElement === document.body ? 'initial' : null;
  const remember = (event: Event) => {
    const path = event.composedPath();
    const surface = surfaceOf(path);
    for (const [id, origin] of heldKeys) {
      if (origin.surface !== surface) heldKeys.delete(id);
    }
    bodySurface =
      surface === 'canvas'
        ? (path.find((node): node is Element => node instanceof Element && node.hasAttribute('data-keyboard-canvas')) ??
          null)
        : null;
  };
  // Some tools cancel pointerdown to avoid a native drag. That also cancels
  // the browser focus transfer, leaving the last toolbar control in charge.
  // Wait for the tool and preserve any focus it deliberately moved.
  const finishPress = (event: PointerEvent) => {
    if (!event.defaultPrevented || event.button !== 0 || !(bodySurface instanceof HTMLElement)) return;
    if (!event.composedPath().includes(bodySurface) || !bodySurface.isConnected || activeOverlay()) return;
    // A refused press on locked text deliberately leaves the live draft
    // and its caret intact. The browser would not blur it on this press.
    const focused = document.activeElement;
    if (focused && bodySurface.contains(focused) && surfaceOf([focused]) === 'editable') {
      bodySurface = null;
      return;
    }
    if (focused !== document.body && focused !== bodySurface) {
      bodySurface.focus({ preventScroll: true });
    }
  };
  // A modifier can be released and pressed again between two OS repeats.
  // Once the chord changes, restoring the old flags cannot revive it.
  const dropChangedChords = (event: KeyboardEvent) => {
    const flags = modifiers(event);
    for (const [id, press] of heldKeys) {
      if (press.modifiers !== flags) heldKeys.delete(id);
    }
  };
  const observe = (event: KeyboardEvent) => {
    const { surface, overlay, composing, blockedRepeat, eventId } = keyboardContext(event);
    dropChangedChords(event);
    const id = physicalKey(event);
    if (blockedRepeat || composing || overlay || surface === 'editable' || surface === 'drag' || event.defaultPrevented)
      heldKeys.delete(id);
    else heldKeys.set(id, { key: event.key, modifiers: modifiers(event), surface, eventId });
  };
  const release = (event: KeyboardEvent) => {
    heldKeys.delete(physicalKey(event));
    dropChangedChords(event);
  };
  const clear = () => {
    invalidateKeyboardPresses();
    bodySurface = null;
  };
  window.addEventListener('keydown', observe, true);
  window.addEventListener('keyup', release, true);
  window.addEventListener('pointerdown', remember, true);
  window.addEventListener('pointerdown', finishPress);
  window.addEventListener('focusin', remember, true);
  window.addEventListener('blur', clear);
  return () => {
    clear();
    window.removeEventListener('keydown', observe, true);
    window.removeEventListener('keyup', release, true);
    window.removeEventListener('pointerdown', remember, true);
    window.removeEventListener('pointerdown', finishPress);
    window.removeEventListener('focusin', remember, true);
    window.removeEventListener('blur', clear);
  };
}

// A registration belongs to the mounted surface, not the identity of its
// callback. Re-rendering a lower popup must not move it above its child.
export function useKeyboardPopup(
  rootRef: RefObject<HTMLElement | null> | undefined,
  open: boolean,
  dismiss: () => void,
  anchorRef: RefObject<HTMLElement | null> | HTMLElement | undefined = rootRef
) {
  const close = useEffectEvent(dismiss);
  useLayoutEffect(() => {
    const root = rootRef?.current;
    const anchor = anchorRef instanceof HTMLElement ? anchorRef : anchorRef?.current;
    if (!open || !root || !anchor) return;
    const popup = { root, anchor };
    invalidateKeyboardPresses();
    popups.add(popup);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.repeat) return;
      const context = keyboardContext(event);
      if (context.overlay !== root || context.composing) return;
      event.preventDefault();
      close();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      popups.delete(popup);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, rootRef, anchorRef]);
}
