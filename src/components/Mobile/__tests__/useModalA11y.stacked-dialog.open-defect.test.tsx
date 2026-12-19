// OPEN DEFECT (independent review of PEWORK-1073): the two `ownsKeyboard: true` tests are `it.fails` tripwires. They state the
// required behaviour and fail today; when the drawer stops starving a stacked dialog, flip them to `it`. The control passes.
//
// A modal dialog that opens ABOVE the open navigation drawer (the real AutoSaveRecoveryBanner: z-[1050] over the drawer's
// z-50, built on useDialogFocusContainment) must keep its own keyboard. At HEAD the drawer's document-capture
// stopPropagation starves the dialog's React onKeyDown (its Tab wrap), and the drawer's own handler then answers the keys
// the dialog should own: Tab is preventDefault-ed so focus is stuck on the dialog's last/first button, and Escape closes
// the DRAWER behind the dialog. Reachability is narrow (an async dialog arriving while the menu is open); severity low.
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

describe('FOLLOWUP: a dialog stacked above the navigation drawer keeps its own keyboard', () => {
  it('control (passes at HEAD): without ownsKeyboard the dialog wraps Tab and the drawer ignores its Escape', () => {
    const { onClose, dismiss, recover } = mount(false);
    recover.focus();
    press(recover, { key: 'Tab' });
    expect(document.activeElement).toBe(dismiss);
    press(dismiss, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it.fails(
    "ownsKeyboard: Tab on the dialog's last button wraps to its first (FAILS AT HEAD: focus stays on Recover)",
    () => {
      const { dismiss, recover } = mount(true);
      recover.focus();
      press(recover, { key: 'Tab' });
      expect(document.activeElement).toBe(dismiss);
    }
  );

  it.fails('ownsKeyboard: Escape pressed inside the dialog does not close the drawer behind it (FAILS AT HEAD)', () => {
    const { onClose, recover } = mount(true);
    recover.focus();
    press(recover, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });
});
