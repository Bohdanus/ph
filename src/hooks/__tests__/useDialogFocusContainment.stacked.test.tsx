import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AutoSaveRecoveryBanner from '../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx';
import NewImageDialog from '../../components/NewImageDialog/NewImageDialog.tsx';
import type { AutosaveMetadata } from '../../contexts/autosave-storage.ts';

/**
 * Two modal dialogs open at once: the recovery prompt can arrive after New is already up (PEWORK-1496). Each used to
 * pull focus back into itself, so they chased each other until the stack ran out, and each swallowed the other's keys.
 * The two real components are mounted in the order the app draws them.
 */

const metadata = { fileName: 'a.psd', savedAt: new Date('2026-12-28T10:00:00Z').getTime() } as AutosaveMetadata;
const noop = () => Promise.resolve();

/** A loop between two containments never ends by itself: past this many calls `focus` stops doing anything. */
const FOCUS_CAP = 60;
let focusCalls = 0;
beforeEach(() => {
  focusCalls = 0;
  const focus = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, options?: FocusOptions) {
    focusCalls += 1;
    if (focusCalls <= FOCUS_CAP) focus.call(this, options);
  });
});
afterEach(() => vi.restoreAllMocks());

const onClose = vi.fn();
const Screen = ({ newImage, recovery }: { newImage: boolean; recovery: boolean }) => (
  <>
    {newImage && <NewImageDialog onClose={onClose} onCreate={() => {}} />}
    {recovery && <AutoSaveRecoveryBanner metadata={metadata} recovering={false} onRecover={noop} onDismiss={noop} />}
  </>
);

const prompt = () => screen.getByRole('alertdialog');
const newDialog = () => screen.getByTestId('new-image-dialog');
const focused = () => document.activeElement as HTMLElement;

/** New, then the prompt arriving over it, with the user on New's height field. */
function promptOverNew() {
  onClose.mockClear();
  const view = render(<Screen newImage recovery={false} />);
  act(() => screen.getByLabelText('Height (px)').focus());
  view.rerender(<Screen newImage recovery />);
  return view;
}

describe('useDialogFocusContainment with two dialogs open', () => {
  it('gives the focus to the one on top, and the two do not fight', () => {
    promptOverNew();

    expect(prompt().contains(focused())).toBe(true);
    expect(focusCalls).toBeLessThan(10);
  });

  it('acts on Tab and Escape for the top one only, and leaves its buttons working', () => {
    promptOverNew();

    fireEvent.keyDown(focused(), { key: 'Tab' });
    fireEvent.keyDown(focused(), { key: 'Tab', shiftKey: true });
    expect(prompt().contains(focused())).toBe(true);
    // A key from the body is the case the document listeners exist for.
    fireEvent.keyDown(document.body, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'Tab' });
    expect(onClose).not.toHaveBeenCalled();
    expect(prompt().contains(focused())).toBe(true);
    // Enter on a button must keep its default action: the dialog underneath used to cancel it.
    expect(fireEvent.keyDown(screen.getByTestId('autosave-recovery-recover-button'), { key: 'Enter' })).toBe(true);
    expect(focusCalls).toBeLessThan(20);
  });

  it('gives the focus and the keys back when the top one closes', () => {
    const view = promptOverNew();

    view.rerender(<Screen newImage recovery={false} />);

    expect(focused()).toBe(screen.getByLabelText('Height (px)'));
    fireEvent.keyDown(focused(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('returns the focus to what opened the first one when both close at once', () => {
    const both = (open: boolean, recovery: boolean) => (
      <>
        <button type="button">Menu</button>
        <Screen newImage={open} recovery={recovery} />
      </>
    );
    const view = render(both(false, false));
    act(() => screen.getByRole('button', { name: 'Menu' }).focus());
    view.rerender(both(true, false));
    view.rerender(both(true, true));

    view.rerender(both(false, false));

    expect(focused()).toBe(screen.getByRole('button', { name: 'Menu' }));
  });

  it('does not let a dialog that opens underneath take the focus, and hands it over once the top one closes', () => {
    onClose.mockClear();
    const view = render(<Screen newImage={false} recovery />);
    const onPrompt = focused();

    view.rerender(<Screen newImage recovery />);
    expect(focused()).toBe(onPrompt);

    view.rerender(<Screen newImage recovery={false} />);
    expect(newDialog().contains(focused())).toBe(true);
    expect(focused().tagName).toMatch(/^(INPUT|SELECT)$/);
    expect(focusCalls).toBeLessThan(10);
  });
});
