import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KeyboardEventsProvider, useKeyDownShortcut, type KeyboardShortcut } from '../useKeyboardEvents';
import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  isDocumentOperationHeld,
  releaseDocumentGesture,
  releaseDocumentOperation,
  resetDocumentGestures,
  subscribeHeldOperationRefusal,
  transferDocumentGestureToOperation,
} from '../document-gesture';

const ShortcutProbe = ({ shortcut }: { shortcut: KeyboardShortcut }) => {
  useKeyDownShortcut(shortcut);
  return null;
};

describe('useKeyboardEvents', () => {
  it('handles mod shortcuts and supports preventDefault', () => {
    const onKeyDown = vi.fn();

    render(
      <KeyboardEventsProvider>
        <ShortcutProbe shortcut={{ key: 'z', mod: true, preventDefault: true, onKeyDown }} />
      </KeyboardEventsProvider>
    );

    const keyDownEvent = new KeyboardEvent('keydown', {
      key: 'z',
      metaKey: true,
      cancelable: true,
      bubbles: true,
    });

    document.dispatchEvent(keyDownEvent);

    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(keyDownEvent.defaultPrevented).toBe(true);
  });

  it('does not trigger shortcuts in text inputs by default', () => {
    const onKeyDown = vi.fn();

    render(
      <KeyboardEventsProvider>
        <input type="text" data-testid="input" />
        <ShortcutProbe shortcut={{ key: 'v', onKeyDown }} />
      </KeyboardEventsProvider>
    );

    const input = screen.getByTestId('input');
    input.focus();
    fireEvent.keyDown(input, { key: 'v' });

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('keeps shortcuts out of range inputs', () => {
    const onKeyDown = vi.fn();

    render(
      <KeyboardEventsProvider>
        <input type="range" data-testid="slider" />
        <ShortcutProbe shortcut={{ key: 'Escape', onKeyDown }} />
      </KeyboardEventsProvider>
    );

    const slider = screen.getByTestId('slider');
    slider.focus();
    expect(fireEvent.keyDown(slider, { key: 'Escape' })).toBe(true);

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('keeps shortcuts out of checkbox inputs', () => {
    const onKeyDown = vi.fn();

    render(
      <KeyboardEventsProvider>
        <input type="checkbox" data-testid="checkbox" />
        <ShortcutProbe shortcut={{ key: 'Enter', onKeyDown }} />
      </KeyboardEventsProvider>
    );

    const checkbox = screen.getByTestId('checkbox');
    checkbox.focus();
    expect(fireEvent.keyDown(checkbox, { key: 'Enter' })).toBe(true);

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('keeps editor chords out of text inputs', () => {
    const onKeyDown = vi.fn();

    render(
      <KeyboardEventsProvider>
        <input type="text" data-testid="input" />
        <ShortcutProbe shortcut={{ key: 's', mod: true, scope: 'editor', onKeyDown }} />
      </KeyboardEventsProvider>
    );

    const input = screen.getByTestId('input');
    input.focus();
    expect(fireEvent.keyDown(input, { key: 's', ctrlKey: true })).toBe(true);

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it('respects explicit no-modifier shortcuts', () => {
    const onKeyDown = vi.fn();

    render(
      <KeyboardEventsProvider>
        <ShortcutProbe shortcut={{ key: 'v', mod: false, onKeyDown }} />
      </KeyboardEventsProvider>
    );

    const pasteLikeKeyDown = new KeyboardEvent('keydown', {
      key: 'v',
      metaKey: true,
      bubbles: true,
    });

    document.dispatchEvent(pasteLikeKeyDown);

    expect(onKeyDown).not.toHaveBeenCalled();
  });

  describe('input type handling', () => {
    it('blocks shortcuts in text inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="text" data-testid="input" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const input = screen.getByTestId('input');
      input.focus();
      fireEvent.keyDown(input, { key: 'a' });

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks shortcuts in password inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="password" data-testid="password" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const password = screen.getByTestId('password');
      password.focus();
      fireEvent.keyDown(password, { key: 'a' });

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks shortcuts in email inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="email" data-testid="email" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const email = screen.getByTestId('email');
      email.focus();
      fireEvent.keyDown(email, { key: 'a' });

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks canvas shortcuts in range inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="range" data-testid="range" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const range = screen.getByTestId('range');
      range.focus();
      expect(fireEvent.keyDown(range, { key: 'a' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks canvas shortcuts in radio inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="radio" data-testid="radio" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const radio = screen.getByTestId('radio');
      radio.focus();
      expect(fireEvent.keyDown(radio, { key: 'a' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks canvas shortcuts in checkbox inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="checkbox" data-testid="checkbox" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const checkbox = screen.getByTestId('checkbox');
      checkbox.focus();
      expect(fireEvent.keyDown(checkbox, { key: 'a' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks canvas shortcuts in color inputs', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="color" data-testid="color" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const color = screen.getByTestId('color');
      color.focus();
      expect(fireEvent.keyDown(color, { key: 'a' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks shortcuts in textarea', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <textarea data-testid="textarea" />
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const textarea = screen.getByTestId('textarea');
      textarea.focus();
      fireEvent.keyDown(textarea, { key: 'a' });

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('blocks shortcuts in select elements', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <select data-testid="select">
            <option>Option 1</option>
          </select>
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const select = screen.getByTestId('select');
      select.focus();
      fireEvent.keyDown(select, { key: 'a' });

      expect(onKeyDown).not.toHaveBeenCalled();
    });
  });

  describe('lasso tool shortcuts', () => {
    it('leaves Escape with the range input', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="range" data-testid="slider" />
          <ShortcutProbe shortcut={{ key: 'Escape', mutatesDocument: false, preventDefault: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const slider = screen.getByTestId('slider');
      slider.focus();
      expect(fireEvent.keyDown(slider, { key: 'Escape' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('leaves Backspace with the range input', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="range" data-testid="slider" />
          <ShortcutProbe shortcut={{ key: 'Backspace', mutatesDocument: false, preventDefault: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const slider = screen.getByTestId('slider');
      slider.focus();
      expect(fireEvent.keyDown(slider, { key: 'Backspace' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('leaves Enter with the range input', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="range" data-testid="slider" />
          <ShortcutProbe shortcut={{ key: 'Enter', mutatesDocument: false, preventDefault: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const slider = screen.getByTestId('slider');
      slider.focus();
      expect(fireEvent.keyDown(slider, { key: 'Enter' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('leaves Delete with the range input', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <input type="range" data-testid="slider" />
          <ShortcutProbe shortcut={{ key: 'Delete', mutatesDocument: false, preventDefault: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      const slider = screen.getByTestId('slider');
      slider.focus();
      expect(fireEvent.keyDown(slider, { key: 'Delete' })).toBe(true);

      expect(onKeyDown).not.toHaveBeenCalled();
    });
  });

  /**
   * §47: a gesture that commits on release holds the document, and a
   * document-mutating shortcut pressed in that window corrupts it — undo/redo
   * replaces `selections` from the SAME `history` array, so `history.length`
   * never moves and the pending commit's truncate then destroys the redo tail
   * with no other symptom. The gate is the input layer, so the refusal is
   * observable here as the handler never running.
   */
  describe('document gesture gate', () => {
    // The gesture slot is module-level and outlives every mount, so a case that
    // leaks a claim would refuse every later keystroke in this file — and a
    // failure in one case would read as a failure in all of them. Torn down
    // after every case, deliberately.
    afterEach(() => {
      resetDocumentGestures();
    });

    it('refuses a document-mutating shortcut while a gesture is open', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      claimDocumentGesture('rectangular-selection', 1);
      fireEvent.keyDown(document, { key: 'z', metaKey: true });

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    describe('a pending edit holds the claim after pointer-up (PH-03)', () => {
      /** The claim moved from a pointer to a pending operation, which records its own abort. */
      const holdPendingEdit = () => {
        claimDocumentGesture('paint-stroke', 1);
        let ticket: symbol | null = null;
        const abort = vi.fn(() => releaseDocumentOperation(ticket!));
        ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort });
        return abort;
      };

      it('refuses a document-mutating shortcut that matches, said, and leaves the edit running (PEWORK-1633)', () => {
        const onKeyDown = vi.fn();
        render(
          <KeyboardEventsProvider>
            <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown }} />
          </KeyboardEventsProvider>
        );
        const abort = holdPendingEdit();
        const said = vi.fn();
        const off = subscribeHeldOperationRefusal(said);

        fireEvent.keyDown(document, { key: 'z', metaKey: true });
        off();

        expect(abort).not.toHaveBeenCalled();
        expect(isDocumentOperationHeld()).toBe(true);
        expect(said).toHaveBeenCalledTimes(1);
        expect(onKeyDown).not.toHaveBeenCalled();
        // Not replayed, and not run on a later press while the edit still runs: only a fresh press after it settles.
        fireEvent.keyDown(document, { key: 'z', metaKey: true });
        expect(onKeyDown).not.toHaveBeenCalled();
        releaseDocumentGesture('paint-stroke', 1);
        expect(isDocumentOperationHeld()).toBe(true);
      });

      it('Escape cancels the pending edit once, frees the claim, and the shortcut after it is the ordinary one again', () => {
        const onKeyDown = vi.fn();
        render(
          <KeyboardEventsProvider>
            <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown }} />
          </KeyboardEventsProvider>
        );
        const abort = holdPendingEdit();

        fireEvent.keyDown(document, { key: 'Escape' });
        fireEvent.keyDown(document, { key: 'Escape' });

        expect(abort).toHaveBeenCalledTimes(1);
        expect(isDocumentGestureOpen()).toBe(false);
        fireEvent.keyDown(document, { key: 'z', metaKey: true });
        expect(onKeyDown).toHaveBeenCalledTimes(1);
      });

      it('Escape that another control already took (default prevented) is not this edit to cancel', () => {
        render(<KeyboardEventsProvider>{null}</KeyboardEventsProvider>);
        const abort = holdPendingEdit();

        const taken = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
        taken.preventDefault();
        document.dispatchEvent(taken);

        expect(abort).not.toHaveBeenCalled();
        expect(isDocumentOperationHeld()).toBe(true);
      });

      it('Escape in a text field, or held down, cancels nothing; and never a pointer gesture', () => {
        render(
          <KeyboardEventsProvider>
            <input aria-label="name" />
          </KeyboardEventsProvider>
        );
        const abort = holdPendingEdit();

        fireEvent.keyDown(screen.getByLabelText('name'), { key: 'Escape' });
        fireEvent.keyDown(document, { key: 'Escape', repeat: true });
        expect(abort).not.toHaveBeenCalled();
        expect(isDocumentOperationHeld()).toBe(true);

        resetDocumentGestures();
        claimDocumentGesture('paint-stroke', 2);
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(isDocumentGestureOpen()).toBe(true);
      });

      it('refuses the key for every registration on that press', () => {
        const high = vi.fn();
        const low = vi.fn();
        render(
          <KeyboardEventsProvider>
            <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown: low }} />
            <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown: high }} />
          </KeyboardEventsProvider>
        );
        const abort = holdPendingEdit();

        fireEvent.keyDown(document, { key: 'z', metaKey: true });

        // Neither registration runs, and the edit is left running.
        expect(abort).not.toHaveBeenCalled();
        expect(high).not.toHaveBeenCalled();
        expect(low).not.toHaveBeenCalled();
      });

      it('leaves it running for a key that matches no shortcut, and for an auto-repeat', () => {
        const onKeyDown = vi.fn();
        render(
          <KeyboardEventsProvider>
            <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown }} />
          </KeyboardEventsProvider>
        );
        const abort = holdPendingEdit();

        fireEvent.keyDown(document, { key: 'q', metaKey: true });
        fireEvent.keyDown(document, { key: 'z', metaKey: true, repeat: true });

        expect(abort).not.toHaveBeenCalled();
        expect(isDocumentOperationHeld()).toBe(true);
      });

      it('leaves it running for a shortcut that does not mutate the document', () => {
        const onKeyDown = vi.fn();
        render(
          <KeyboardEventsProvider>
            <ShortcutProbe shortcut={{ key: 'h', mutatesDocument: false, onKeyDown }} />
          </KeyboardEventsProvider>
        );
        const abort = holdPendingEdit();

        fireEvent.keyDown(document, { key: 'h' });

        expect(onKeyDown).toHaveBeenCalledTimes(1);
        expect(abort).not.toHaveBeenCalled();
      });

      it('never cancels a pointer gesture: only a pending edit is cancellable', () => {
        const onKeyDown = vi.fn();
        render(
          <KeyboardEventsProvider>
            <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown }} />
          </KeyboardEventsProvider>
        );
        claimDocumentGesture('paint-stroke', 1);

        fireEvent.keyDown(document, { key: 'z', metaKey: true });

        expect(isDocumentGestureOpen()).toBe(true);
        expect(onKeyDown).not.toHaveBeenCalled();
      });
    });

    it.each(['initial', 'repeat'])('a refused %s cannot start or resume a held command after settlement', (phase) => {
      const onKeyDown = vi.fn();
      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'a', repeat: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );
      if (phase === 'repeat') fireEvent.keyDown(document, { key: 'a' });
      claimDocumentGesture('paint-stroke', 1);
      fireEvent.keyDown(document, { key: 'a', repeat: phase === 'repeat' });
      releaseDocumentGesture('paint-stroke', 1);
      fireEvent.keyDown(document, { key: 'a', repeat: true });
      expect(onKeyDown).toHaveBeenCalledTimes(phase === 'repeat' ? 1 : 0);
      fireEvent.keyUp(document, { key: 'a' });
      fireEvent.keyDown(document, { key: 'a' });
      expect(onKeyDown).toHaveBeenCalledTimes(phase === 'repeat' ? 2 : 1);
    });
    it('runs the same shortcut again once the gesture is released', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'z', mod: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      claimDocumentGesture('rectangular-selection', 1);
      fireEvent.keyDown(document, { key: 'z', metaKey: true });
      releaseDocumentGesture('rectangular-selection', 1);
      fireEvent.keyDown(document, { key: 'z', metaKey: true });

      // The gate is a window, not a one-way switch: with no gesture open the
      // shortcut is the ordinary registration again.
      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('refuses a registration that never mentions mutatesDocument, because the default is safe', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'v', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      claimDocumentGesture('polygon-selection', 4);
      fireEvent.keyDown(document, { key: 'v' });

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('runs a registration that opted out, so a gesture can still be ended by the keyboard', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'Escape', mutatesDocument: false, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      // The exemption is what keeps the gate from bricking a gesture: `Escape` is
      // the designed way out of the draft the gesture is drawing, and `Enter` is
      // its end. Refusing either would leave the user holding a pointer they
      // cannot finish.
      claimDocumentGesture('polygon-selection', 4);
      fireEvent.keyDown(document, { key: 'Escape' });

      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('leaves the browser default alone and falls through to a lower-priority match, exactly like a disabled shortcut', () => {
      const refused = vi.fn();
      const lowerPriority = vi.fn();

      render(
        <KeyboardEventsProvider>
          {/* Registered first, so the refused one is the later match. The
              fall-through is only observable for a registration that is not
              itself gated, which is the real shape: a component's own `Escape`
              (exempt) loses the key to a refused document-mutating match and
              then gets it back. */}
          <ShortcutProbe shortcut={{ key: 'k', mutatesDocument: false, onKeyDown: lowerPriority }} />
          <ShortcutProbe shortcut={{ key: 'k', preventDefault: true, onKeyDown: refused }} />
        </KeyboardEventsProvider>
      );

      claimDocumentGesture('layer-transform', 2);
      const keyDownEvent = new KeyboardEvent('keydown', { key: 'k', cancelable: true, bubbles: true });
      document.dispatchEvent(keyDownEvent);

      expect(refused).not.toHaveBeenCalled();
      // The gate sits NEXT TO `enabled`, not after `preventDefault`, so a refusal
      // never hands the browser a default it has not had — the app has to keep
      // cancelling it for the lifetime of a press it might legitimately claim
      // later, and `preventDefault` here would be exactly that claim.
      expect(keyDownEvent.defaultPrevented).toBe(false);
      // And it is a `continue`, not a `break`: the loop keeps looking, so a
      // registration the gesture does not gate is still reachable.
      expect(lowerPriority).toHaveBeenCalledTimes(1);
    });

    it('starts with no gesture open, so a claim leaked by a previous mount cannot gate this one', () => {
      const onKeyDown = vi.fn();

      // Leaked from a mount that is already gone — the hazard a module-level slot
      // creates, and the reason the provider clears it on mount.
      claimDocumentGesture('brush-stroke', 3);

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'v', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      fireEvent.keyDown(document, { key: 'v' });

      expect(isDocumentGestureOpen()).toBe(false);
      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('drops the claim when the provider unmounts, so a dead mount cannot leave the keyboard dead', () => {
      const onKeyDown = vi.fn();

      const { unmount } = render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'v', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      claimDocumentGesture('shape-draw', 6);
      unmount();

      expect(isDocumentGestureOpen()).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('matches mod:true when only ctrlKey is pressed (cross-platform modifier)', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'b', mod: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', ctrlKey: true, metaKey: false, bubbles: true }));

      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('does not match when shift:false is explicit and shiftKey is pressed', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'a', shift: false, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', shiftKey: true, bubbles: true }));

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('requires alt:true specifically — ctrl alone does not satisfy it', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'a', alt: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, altKey: false, bubbles: true }));

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('does not re-fire on auto-repeat keys for non-repeat shortcuts', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'a', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', repeat: true, bubbles: true }));

      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('fires safely on a non-Element target (document / null target path)', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'z', onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', bubbles: true }));

      expect(onKeyDown).toHaveBeenCalledTimes(1);
    });

    it('calls preventDefault on auto-repeat for shortcuts that opt out of repeat, to claim the key for the lifetime of the press', () => {
      const onKeyDown = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'a', preventDefault: true, repeat: false, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
      onKeyDown.mockClear();
      const repeatEvent = new KeyboardEvent('keydown', {
        key: 'a',
        repeat: true,
        cancelable: true,
        bubbles: true,
      });

      document.dispatchEvent(repeatEvent);

      // preventDefault runs before the repeat gate
      // so defaultPrevented is true even on repeat events the shortcut opts out of
      expect(repeatEvent.defaultPrevented).toBe(true);
      // but onKeyDown is not called due to the repeat gate
      expect(onKeyDown).not.toHaveBeenCalled();
    });

    it('stopPropagation stops bubbling to window but not sibling listeners on document', () => {
      const onKeyDown = vi.fn();
      const spy = vi.fn();

      render(
        <KeyboardEventsProvider>
          <ShortcutProbe shortcut={{ key: 'a', stopPropagation: true, onKeyDown }} />
        </KeyboardEventsProvider>
      );

      document.addEventListener('keydown', spy);

      try {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));

        // stopPropagation prevents bubbling to window, not sibling listeners on same target
        expect(spy).toHaveBeenCalled();
        expect(onKeyDown).toHaveBeenCalled();
      } finally {
        document.removeEventListener('keydown', spy);
      }
    });
  });
});
