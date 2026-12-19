// PROPOSED (review of PEWORK-1073). Paste as src/components/Mobile/__tests__/useModalA11y.ownsKeyboard.review-gaps.test.tsx
// Run: npx vitest run src/components/Mobile/__tests__/useModalA11y.ownsKeyboard.review-gaps.test.tsx
// All tests pass at HEAD a39cd608d; the mutants each one kills are listed above the test.
import { StrictMode, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { useModalA11y } from '../useModalA11y.ts';

function Drawer({
  open,
  onClose,
  onButtonClick,
  onReactKeyDown,
  owns = true,
}: {
  open: boolean;
  onClose: () => void;
  onButtonClick?: () => void;
  onReactKeyDown?: () => void;
  owns?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y(open, onClose, ref, { ownsKeyboard: owns });
  if (!open) return null;
  return (
    <div role="dialog" aria-modal="true" aria-label="drawer">
      <div ref={ref} tabIndex={-1} data-testid="panel">
        <button type="button" data-testid="first" onClick={onButtonClick} onKeyDown={onReactKeyDown}>
          first
        </button>
        <button type="button" data-testid="last">
          last
        </button>
      </div>
    </div>
  );
}

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('ownsKeyboard: review gaps (PEWORK-1073)', () => {
  let documentBubble: ReturnType<typeof vi.fn<(event: KeyboardEvent) => void>>;
  let windowBubble: ReturnType<typeof vi.fn<(event: KeyboardEvent) => void>>;

  beforeEach(() => {
    documentBubble = vi.fn<(event: KeyboardEvent) => void>();
    windowBubble = vi.fn<(event: KeyboardEvent) => void>();
    document.addEventListener('keydown', documentBubble);
    window.addEventListener('keydown', windowBubble);
  });

  afterEach(() => {
    document.removeEventListener('keydown', documentBubble);
    window.removeEventListener('keydown', windowBubble);
  });

  // Kills: skip key repeat, skip IME composition, skip modifier-only keys, skip function keys, skip arrows
  // (all five SURVIVE the card's tests, which only press j, z+meta/ctrl, Enter and Tab).
  it.each<[string, KeyboardEventInit]>([
    ['a held key (repeat)', { key: 'j', repeat: true }],
    ['an IME composition keydown', { key: 'Process', keyCode: 229, isComposing: true }],
    ['Shift on its own', { key: 'Shift', shiftKey: true }],
    ['Control on its own', { key: 'Control', ctrlKey: true }],
    ['Meta on its own', { key: 'Meta', metaKey: true }],
    ['Alt on its own', { key: 'Alt', altKey: true }],
    ['a function key', { key: 'F5' }],
    ['an arrow key', { key: 'ArrowDown' }],
    ['Backspace', { key: 'Backspace' }],
    ['Delete', { key: 'Delete' }],
    ['Space', { key: ' ', code: 'Space' }],
    ['Enter', { key: 'Enter' }],
    ['Alt+letter', { key: 'j', altKey: true }],
    ['Cmd+Shift+Z (Redo)', { key: 'z', metaKey: true, shiftKey: true }],
  ])('swallows %s, and leaves its default action alone', (_name, init) => {
    render(<Drawer open onClose={vi.fn()} />);
    const button = screen.getByTestId('first');
    button.focus();

    const event = press(button, init);

    expect(documentBubble).not.toHaveBeenCalled();
    expect(windowBubble).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
  });

  // Kills: "swallow only while the focused element is inside the panel" (focus fell to <body> when the
  // focused menu item became disabled or was removed). The card's `target fell outside` test still has
  // the panel focused (the hook focuses it on open), so it cannot tell.
  it('keeps swallowing when focus has fallen to <body> while the modal is open', () => {
    render(<Drawer open onClose={vi.fn()} />);
    screen.getByTestId('first').focus();
    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    expect(document.activeElement).toBe(document.body);

    press(document.body, { key: 'j' });
    press(document.body, { key: 'z', metaKey: true });

    expect(documentBubble).not.toHaveBeenCalled();
    expect(windowBubble).not.toHaveBeenCalled();
  });

  // Kills: stopPropagation -> stopImmediatePropagation. The doc comment says "It stops propagation only": other
  // CAPTURE listeners on the same node, registered before or after the drawer, are not starved by it.
  it('stops propagation only: other document-capture listeners, before and after it, still run', () => {
    const before = vi.fn<(event: KeyboardEvent) => void>();
    const after = vi.fn<(event: KeyboardEvent) => void>();
    document.addEventListener('keydown', before, true);
    const view = render(<Drawer open onClose={vi.fn()} />);
    document.addEventListener('keydown', after, true);

    press(screen.getByTestId('first'), { key: 'j' });

    expect(before).toHaveBeenCalledTimes(1);
    expect(after).toHaveBeenCalledTimes(1);
    expect(documentBubble).not.toHaveBeenCalled();
    view.unmount();
    document.removeEventListener('keydown', before, true);
    document.removeEventListener('keydown', after, true);
  });

  // Documents (does not endorse) the contract the hook's own comment states: React handlers inside an
  // `ownsKeyboard` drawer never fire, because the stop happens at document capture.
  it('pins: a React onKeyDown inside the drawer never fires', () => {
    const onReactKeyDown = vi.fn();
    render(<Drawer open onClose={vi.fn()} onReactKeyDown={onReactKeyDown} />);

    press(screen.getByTestId('first'), { key: 'j' });

    expect(onReactKeyDown).not.toHaveBeenCalled();
  });

  // Integration: the default action survives the document-capture stop. user-event runs the default
  // (Enter/Space -> click on a button) only when keydown was not default-prevented.
  it('Enter and Space still activate the focused button with the drawer open', async () => {
    const user = userEvent.setup();
    const onButtonClick = vi.fn();
    render(<Drawer open onClose={vi.fn()} onButtonClick={onButtonClick} />);
    screen.getByTestId('first').focus();

    await user.keyboard('{Enter}');
    expect(onButtonClick).toHaveBeenCalledTimes(1);
    await user.keyboard(' ');
    expect(onButtonClick).toHaveBeenCalledTimes(2);
    expect(documentBubble).not.toHaveBeenCalled();
  });

  // Listener accounting (the leak question): every add has a matching remove, with the same capture flag,
  // across open, close, re-open, re-render with a NEW inline onClose, option flip while open, and unmount.
  it('adds and removes exactly one matching keydown listener per open, with no leak', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const flags = (spy: typeof add | typeof remove) =>
      spy.mock.calls.filter(([type]) => type === 'keydown').map(([, , options]) => options === true);

    const view = render(<Drawer open={false} onClose={() => undefined} />);
    expect(flags(add)).toEqual([]);

    view.rerender(<Drawer open onClose={() => undefined} />);
    view.rerender(<Drawer open onClose={() => undefined} />); // a new inline onClose must not re-attach
    expect(flags(add)).toEqual([true]);
    expect(flags(remove)).toEqual([]);

    view.rerender(<Drawer open={false} onClose={() => undefined} />);
    expect(flags(remove)).toEqual([true]);

    view.rerender(<Drawer open onClose={() => undefined} />);
    view.rerender(<Drawer open onClose={() => undefined} owns={false} />); // flip while open: re-attached in the bubble phase
    expect(flags(add)).toEqual([true, true, false]);
    expect(flags(remove)).toEqual([true, true]);

    view.unmount();
    expect(flags(remove)).toEqual([true, true, false]);
    // Net: 3 adds, 3 removes, flags pairwise equal.
    expect(flags(add)).toEqual(flags(remove));

    press(document.body, { key: 'j' });
    expect(documentBubble).toHaveBeenCalledTimes(1); // nothing is left holding the keyboard
    add.mockRestore();
    remove.mockRestore();
  });

  // The e2e/commit claim "CropToolArea's WINDOW capture listener runs before the drawer's document capture listener",
  // pinned at the DOM level: a window-capture listener that stops propagation (as Crop's Enter / Escape-with-draft do)
  // starves the drawer, so Escape does not close it. This is the KNOWN, pre-existing gap the commit records.
  it('pins: a window-capture listener that stops the key runs first, so the drawer never sees it', () => {
    const onClose = vi.fn();
    const crop = vi.fn((event: KeyboardEvent) => event.stopPropagation());
    window.addEventListener('keydown', crop, true);
    render(<Drawer open onClose={onClose} />);

    press(screen.getByTestId('first'), { key: 'Escape' });

    expect(crop).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    window.removeEventListener('keydown', crop, true);
  });

  // React StrictMode runs every effect twice in development: add, remove, add. Net one live listener, none leaked.
  it('StrictMode: nets exactly one capture listener while open and none after unmount', () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const count = (spy: typeof add | typeof remove) => spy.mock.calls.filter(([type]) => type === 'keydown').length;
    const onClose = vi.fn();

    const view = render(
      <StrictMode>
        <Drawer open onClose={onClose} />
      </StrictMode>
    );
    expect(count(add) - count(remove)).toBe(1);
    press(screen.getByTestId('first'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1); // one live listener, so one close, not two

    view.unmount();
    expect(count(add) - count(remove)).toBe(0);
    add.mockRestore();
    remove.mockRestore();
  });

  it('hook-only: unmounting while open and never closing leaves no listener behind', () => {
    const panel = document.createElement('div');
    panel.tabIndex = -1;
    document.body.appendChild(panel);
    const { unmount } = renderHook(() => useModalA11y(true, vi.fn(), { current: panel }, { ownsKeyboard: true }));
    press(panel, { key: 'j' });
    expect(documentBubble).not.toHaveBeenCalled();

    unmount();
    press(panel, { key: 'j' });

    expect(documentBubble).toHaveBeenCalledTimes(1);
    panel.remove();
  });
});
