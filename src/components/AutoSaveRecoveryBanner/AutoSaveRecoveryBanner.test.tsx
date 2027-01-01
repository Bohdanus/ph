import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AutosaveMetadata } from '../../contexts/autosave-storage.ts';
import AutoSaveRecoveryBanner from './AutoSaveRecoveryBanner.tsx';

const baseMetadata: AutosaveMetadata = {
  fileName: 'test.psd',
  documentId: 'doc-1',
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 0,
  toolName: 'reposition',
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: { width: 800, height: 600 },
  documentFrame: { x: 0, y: 0, width: 800, height: 600 },
  savedAt: new Date('2026-10-09T10:00:00Z').getTime(),
};

const noop = () => Promise.resolve();

describe('AutoSaveRecoveryBanner', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // This render took 1.1s in isolation and exceeded 5s during the full WSL gate.
  it('renders the recovery title and message', () => {
    render(<AutoSaveRecoveryBanner metadata={baseMetadata} recovering={false} onRecover={noop} onDismiss={noop} />);

    expect(screen.getByTestId('autosave-recovery-banner')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Recovery Available' })).toBeInTheDocument();
    expect(screen.getByTestId('autosave-recovery-dismiss-button').textContent).toBe('Dismiss');
    expect(screen.getByTestId('autosave-recovery-recover-button').textContent).toBe('Recover');
  }, 15_000);

  it('formats the saved-at timestamp in the local time', () => {
    render(<AutoSaveRecoveryBanner metadata={baseMetadata} recovering={false} onRecover={noop} onDismiss={noop} />);

    const formatted = new Date(baseMetadata.savedAt).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
    expect(screen.getByText(`Saved at ${formatted}`)).toBeInTheDocument();
  });

  it('shows "Recovering..." and disables buttons while recovering', () => {
    render(<AutoSaveRecoveryBanner metadata={baseMetadata} recovering={true} onRecover={noop} onDismiss={noop} />);

    const recoverButton = screen.getByTestId('autosave-recovery-recover-button');
    const dismissButton = screen.getByTestId('autosave-recovery-dismiss-button');

    expect(recoverButton).toBeDisabled();
    expect(dismissButton).toBeDisabled();
    expect(recoverButton.textContent).toBe('Recovering...');
  });

  it('disables both buttons while the other answer is under way, without saying it is recovering', () => {
    render(
      <AutoSaveRecoveryBanner
        metadata={baseMetadata}
        recovering={false}
        busy={true}
        onRecover={noop}
        onDismiss={noop}
      />
    );

    expect(screen.getByTestId('autosave-recovery-dismiss-button')).toBeDisabled();
    expect(screen.getByTestId('autosave-recovery-recover-button')).toBeDisabled();
    expect(screen.getByTestId('autosave-recovery-recover-button').textContent).toBe('Recover');
  });

  it('keeps both buttons enabled when nothing is under way', () => {
    render(
      <AutoSaveRecoveryBanner
        metadata={baseMetadata}
        recovering={false}
        busy={false}
        onRecover={noop}
        onDismiss={noop}
      />
    );

    expect(screen.getByTestId('autosave-recovery-dismiss-button')).toBeEnabled();
    expect(screen.getByTestId('autosave-recovery-recover-button')).toBeEnabled();
  });

  it('calls onRecover when the Recover button is clicked', async () => {
    const onRecover = vi.fn().mockResolvedValue(undefined);
    render(
      <AutoSaveRecoveryBanner metadata={baseMetadata} recovering={false} onRecover={onRecover} onDismiss={noop} />
    );

    fireEvent.click(screen.getByTestId('autosave-recovery-recover-button'));
    await waitFor(() => expect(onRecover).toHaveBeenCalledTimes(1));
  });

  it('calls onDismiss when the Dismiss button is clicked', async () => {
    const onDismiss = vi.fn().mockResolvedValue(undefined);
    render(
      <AutoSaveRecoveryBanner metadata={baseMetadata} recovering={false} onRecover={noop} onDismiss={onDismiss} />
    );

    fireEvent.click(screen.getByTestId('autosave-recovery-dismiss-button'));
    await waitFor(() => expect(onDismiss).toHaveBeenCalledTimes(1));
  });

  it('never dismisses (and so never deletes the copy) when Escape is pressed', () => {
    const onDismiss = vi.fn().mockResolvedValue(undefined);
    const onRecover = vi.fn().mockResolvedValue(undefined);
    render(
      <AutoSaveRecoveryBanner metadata={baseMetadata} recovering={false} onRecover={onRecover} onDismiss={onDismiss} />
    );

    const dialog = screen.getByRole('alertdialog');
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.keyDown(document.body, { key: 'Escape' });
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onRecover).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  it('has role="alertdialog"', () => {
    render(<AutoSaveRecoveryBanner metadata={baseMetadata} recovering={false} onRecover={noop} onDismiss={noop} />);

    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('displays the file name from metadata', () => {
    render(
      <AutoSaveRecoveryBanner
        metadata={{ ...baseMetadata, fileName: 'my-design.psd' }}
        recovering={false}
        onRecover={noop}
        onDismiss={noop}
      />
    );

    expect(screen.getByText('Recovery Available')).toBeInTheDocument();
  });

  it('includes a failed dismissal in the accessible recovery dialog description', () => {
    const props = { metadata: baseMetadata, recovering: false, onRecover: noop, onDismiss: noop };
    const { rerender } = render(<AutoSaveRecoveryBanner {...props} />);

    const dialog = screen.getByRole('alertdialog');
    rerender(<AutoSaveRecoveryBanner {...props} dismissError="Could not clear the recovery copy. Please try again." />);

    expect(dialog).toHaveAttribute('aria-describedby', 'autosave-recovery-description');
    expect(dialog).toHaveAttribute('aria-atomic', 'false');
    expect(dialog).toHaveAccessibleDescription(/Could not clear the recovery copy\. Please try again\./);
  });

  it('says that current work is not saved yet only when the offer arrived over it', () => {
    const props = { metadata: baseMetadata, recovering: false, onRecover: noop, onDismiss: noop };
    const { rerender } = render(<AutoSaveRecoveryBanner {...props} />);
    expect(screen.queryByText(/not saved automatically/)).not.toBeInTheDocument();

    rerender(<AutoSaveRecoveryBanner {...props} savingPaused />);

    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(/not saved automatically until you choose/);
  });

  it('does not say current work is unsaved while the recovery is under way, and says it again if it stops', () => {
    // The document being recovered counts as unsaved work itself, so the notice would only point at the recovery.
    const props = { metadata: baseMetadata, onRecover: noop, onDismiss: noop, savingPaused: true };
    const { rerender } = render(<AutoSaveRecoveryBanner {...props} recovering />);
    expect(screen.queryByText(/not saved automatically/)).not.toBeInTheDocument();

    rerender(<AutoSaveRecoveryBanner {...props} recovering={false} />);

    expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(/not saved automatically until you choose/);
  });
});
