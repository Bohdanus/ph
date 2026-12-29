import { fireEvent, render, screen } from '@testing-library/react';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { describe, expect, it, vi } from 'vitest';
import { canvasKey, keyboardContext, useKeyboardPopup } from '../keyboard-ownership.ts';
import { useDialogFocusContainment } from '../useDialogFocusContainment.ts';
import { KeyboardEventsProvider, useKeyDownShortcut } from '../useKeyboardEvents.tsx';
import {
  claimDocumentGesture,
  releaseDocumentOperation,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
} from '../document-gesture.ts';

function Commands({ execute }: { execute: () => void }) {
  useKeyDownShortcut({ key: 's', mod: true, scope: 'editor', preventDefault: true, onKeyDown: execute });
  useKeyDownShortcut({ key: 'o', preventDefault: true, onKeyDown: execute });
  useKeyDownShortcut({ key: 'Escape', mutatesDocument: false, onKeyDown: execute });
  return null;
}

function PopupDialog({ close }: { close: () => void }) {
  const { panelRef, handleKeyDown } = useDialogFocusContainment({ onEscape: close });
  const anchor = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(true);
  useKeyboardPopup(
    popup,
    open,
    () => {
      setOpen(false);
      anchor.current?.focus();
    },
    anchor
  );
  return (
    <div ref={panelRef} role="dialog" aria-modal="true" onKeyDown={handleKeyDown}>
      <button ref={anchor}>Menu</button>
      {open &&
        createPortal(
          <div role="menu" ref={popup}>
            <button>Item</button>
          </div>,
          document.body
        )}
    </div>
  );
}

describe('one owner for the original keydown', () => {
  it('retains the original editable subtree after React removes its role and moves focus', () => {
    const execute = vi.fn();
    const seen: ReturnType<typeof keyboardContext>[] = [];
    render(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <main data-keyboard-canvas="" tabIndex={-1} />
        <div
          contentEditable
          suppressContentEditableWarning
          onKeyDown={(e) => {
            e.currentTarget.removeAttribute('contenteditable');
            screen.getByRole('main').focus();
            seen.push(keyboardContext(e.nativeEvent));
          }}
        >
          <span>renaming</span>
        </div>
      </KeyboardEventsProvider>
    );
    window.addEventListener('keydown', (e) => seen.push(keyboardContext(e)), { once: true });
    expect(fireEvent.keyDown(screen.getByText('renaming'), { key: 's', ctrlKey: true })).toBe(true);
    expect(seen).toHaveLength(2);
    expect(seen[0]?.surface).toBe('editable');
    expect(seen[1]).toBe(seen[0]);
    expect(Object.isFrozen(seen[0])).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(document.activeElement!, { key: 's', ctrlKey: true })).toBe(false);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('restores canvas focus when a tool cancels pointerdown, and drops the owner when removed', () => {
    const execute = vi.fn();
    const { rerender } = render(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <button>Ruler</button>
        <main data-keyboard-canvas="" tabIndex={-1} onPointerDown={(event) => event.preventDefault()} />
      </KeyboardEventsProvider>
    );
    screen.getByText('Ruler').focus();
    const canvas = screen.getByRole('main');
    fireEvent(canvas, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    expect(canvas).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(execute).toHaveBeenCalledOnce();
    rerender(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <button>Ruler</button>
      </KeyboardEventsProvider>
    );
    expect(canvas).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(execute).toHaveBeenCalledOnce();
  });

  it('requires canvas ownership after focus loss, including removal and window blur', () => {
    const execute = vi.fn();
    render(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <main data-keyboard-canvas="" tabIndex={-1}>
          <div tabIndex={0}>custom control</div>
        </main>
      </KeyboardEventsProvider>
    );
    const control = screen.getByText('custom control');
    control.focus();
    expect(fireEvent.keyDown(control, { key: 'o' })).toBe(true);
    control.remove();
    fireEvent.keyDown(document.body, { key: 'o' });
    expect(execute).not.toHaveBeenCalled();
    const canvas = screen.getByRole('main');
    fireEvent.pointerDown(canvas);
    fireEvent.keyDown(document.body, { key: 'o' });
    fireEvent.blur(window);
    fireEvent.keyDown(document.body, { key: 'o' });
    expect(execute).toHaveBeenCalledOnce();
    canvas.focus();
    for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
      expect(fireEvent.keyDown(canvas, { key: 'o', ...flags })).toBe(true);
    }
    expect(execute).toHaveBeenCalledOnce();
    fireEvent.keyDown(canvas, { key: 'o' });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('routes a portalled menu above the modal, even with a body key, without closing both', () => {
    const execute = vi.fn();
    const close = vi.fn();
    render(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <PopupDialog close={close} />
      </KeyboardEventsProvider>
    );
    const item = screen.getByText('Item');
    item.focus();
    expect(item).toHaveFocus();
    fireEvent.keyDown(item, { key: 'Escape', isComposing: true });
    fireEvent.keyDown(item, { key: 'Escape', repeat: true });
    fireEvent.keyDown(item, { key: 's', ctrlKey: true });
    expect(item).toHaveFocus();
    item.remove();
    expect(document.body).toHaveFocus();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByText('Menu')).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape', repeat: true });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(close).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not execute, cancel or announce refusal for a range, and admits only explicit chords there', () => {
    const execute = vi.fn();
    const abort = vi.fn();
    const refuse = vi.fn();
    render(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <input type="range" />
      </KeyboardEventsProvider>
    );
    const range = screen.getByRole('slider');
    range.focus();
    claimDocumentGesture('paint-stroke', 1);
    const ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort })!;
    const unsubscribe = subscribeHeldOperationRefusal(refuse);
    try {
      for (const key of ['Escape', 'o', 'ArrowRight']) expect(fireEvent.keyDown(range, { key })).toBe(true);
      expect(refuse).not.toHaveBeenCalled();
      expect(abort).not.toHaveBeenCalled();
      fireEvent.keyDown(range, { key: 's', ctrlKey: true });
      expect(refuse).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      releaseDocumentOperation(ticket);
      expect(fireEvent.keyDown(range, { key: 's', ctrlKey: true })).toBe(false);
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
    }
  });

  it('does not cancel a replacement operation or fall through to a later Escape listener', () => {
    const execute = vi.fn();
    const abort = vi.fn();
    const lateListener = vi.fn();
    const begin = () => {
      claimDocumentGesture('paint-stroke', 1);
      return transferDocumentGestureToOperation('paint-stroke', 1, { abort })!;
    };
    render(
      <KeyboardEventsProvider>
        <Commands execute={execute} />
        <main data-keyboard-canvas="" tabIndex={-1} />
      </KeyboardEventsProvider>
    );
    const ticket = begin();
    const canvas = screen.getByRole('main');
    canvas.addEventListener(
      'keydown',
      () => {
        releaseDocumentOperation(ticket);
        begin();
      },
      { once: true }
    );
    const check = (event: KeyboardEvent) => {
      if (canvasKey(event)) lateListener();
    };
    window.addEventListener('keydown', check);
    try {
      fireEvent.keyDown(canvas, { key: 'Escape' });
      expect(abort).not.toHaveBeenCalled();
      fireEvent.keyDown(canvas, { key: 'Escape' });
      expect(abort).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(lateListener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', check);
    }
  });
});
