// A modal dialog that opens ABOVE the open navigation drawer (the real AutoSaveRecoveryBanner: z-[1050] over the drawer's
// z-50, built on useDialogFocusContainment) keeps its own keyboard (PEWORK-1073). The drawer's document-capture handler
// leaves alone a key from inside another `aria-modal` dialog, so the dialog wraps its own Tab and its Escape does not close
// the drawer behind it. Reachability is narrow (an async dialog arriving while the menu is open).
import { useRef } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

import { useModalA11y } from '../useModalA11y.ts';
import AutoSaveRecoveryBanner from '../../AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx';
import type { AutosaveMetadata } from '../../../contexts/autosave-storage.ts';

function Drawer({ owns, onClose }: { owns: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useModalA11y(true, onClose, ref, { ownsKeyboard: owns });
  return (
    <div role="dialog" aria-modal="true" aria-label="drawer">
      <div ref={ref} tabIndex={-1}>
        <button type="button">one</button>
        <button type="button">two</button>
      </div>
    </div>
  );
}

const metadata = { savedAt: 1 } as unknown as AutosaveMetadata;

function press(target: EventTarget, init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function mount(owns: boolean) {
  const onClose = vi.fn();
  render(
    <>
      <Drawer owns={owns} onClose={onClose} />
      <AutoSaveRecoveryBanner
        metadata={metadata}
        recovering={false}
        onRecover={async () => {}}
        onDismiss={async () => {}}
      />
    </>
  );
  return {
    onClose,
    dismiss: screen.getByTestId('autosave-recovery-dismiss-button'),
    recover: screen.getByTestId('autosave-recovery-recover-button'),
  };
}

describe('a dialog stacked above the navigation drawer keeps its own keyboard', () => {
  it('control: without ownsKeyboard the dialog wraps Tab and the drawer ignores its Escape', () => {
    const { onClose, dismiss, recover } = mount(false);
    recover.focus();
    press(recover, { key: 'Tab' });
    expect(document.activeElement).toBe(dismiss);
    press(dismiss, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('control: the drawer still answers a key from inside its own aria-modal wrapper', () => {
    const onClose = vi.fn();
    render(<Drawer owns onClose={onClose} />);
    press(screen.getByRole('button', { name: 'one' }), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ownsKeyboard: Tab on the dialog's last button wraps to its first", () => {
    const { dismiss, recover } = mount(true);
    recover.focus();
    press(recover, { key: 'Tab' });
    expect(document.activeElement).toBe(dismiss);
  });

  it('ownsKeyboard: Escape pressed inside the dialog does not close the drawer behind it', () => {
    const { onClose, recover } = mount(true);
    recover.focus();
    press(recover, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'Escape from the body does not close the drawer under a prompt that is recovering (ownsKeyboard: %s)',
    (owns) => {
      const onClose = vi.fn();
      render(
        <>
          <Drawer owns={owns} onClose={onClose} />
          <AutoSaveRecoveryBanner
            metadata={metadata}
            recovering
            onRecover={async () => {}}
            onDismiss={async () => {}}
          />
        </>
      );
      // Its buttons are disabled, so the focus a browser would have held on one of them is on the body.
      const event = press(document.body, { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(true);
    }
  );

  it('control: Escape from the body closes the drawer when nothing is stacked over it', () => {
    const onClose = vi.fn();
    render(<Drawer owns onClose={onClose} />);
    press(document.body, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

// PEWORK-1496: a prompt that is recovering has both buttons disabled, so it cannot hold the focus and Tab arrives from the
// body. The drawer behind it must not take it, whichever of the two started listening first.
describe('Tab from the body under a prompt stacked over the drawer', () => {
  const prompt = (recovering: boolean) => (
    <AutoSaveRecoveryBanner
      metadata={metadata}
      recovering={recovering}
      onRecover={async () => {}}
      onDismiss={async () => {}}
    />
  );
  const tree = (owns: boolean, banner: 'none' | 'recovering' | 'idle') => (
    <>
      <Drawer owns={owns} onClose={() => {}} />
      {banner !== 'none' && prompt(banner === 'recovering')}
    </>
  );
  const drawerButtons = () => ['one', 'two'].map((name) => screen.getByRole('button', { name }));
  const blur = () => (document.activeElement as HTMLElement).blur();

  describe.each([
    ['the prompt was up with the drawer', true],
    ['the prompt arrived over an open drawer', false],
  ])('when %s', (_how, together) => {
    it.each([
      [false, false],
      [false, true],
      [true, false],
      [true, true],
    ])('keeps the focus out of the drawer (ownsKeyboard: %s, shift: %s)', (owns, shiftKey) => {
      const view = render(tree(owns, together ? 'recovering' : 'none'));
      if (!together) view.rerender(tree(owns, 'recovering'));
      blur();

      const event = press(document.body, { key: 'Tab', shiftKey });

      for (const button of drawerButtons()) expect(document.activeElement).not.toBe(button);
      expect(event.defaultPrevented).toBe(true);
    });
  });

  it.each([false, true])(
    'gives Tab to the prompt once its buttons work again, then back to the drawer when it has gone (ownsKeyboard: %s)',
    (owns) => {
      const view = render(tree(owns, 'none'));
      view.rerender(tree(owns, 'recovering'));
      view.rerender(tree(owns, 'idle'));
      blur();

      press(document.body, { key: 'Tab' });
      expect(screen.getByRole('alertdialog')).toContainElement(document.activeElement as HTMLElement);

      view.rerender(tree(owns, 'none'));
      blur();
      press(document.body, { key: 'Tab' });
      expect(document.activeElement).toBe(drawerButtons()[0]);
    }
  );
});
