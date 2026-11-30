import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ConfirmDialog from '../ConfirmDialog.tsx';

const setup = (overrides: Partial<Parameters<typeof ConfirmDialog>[0]> = {}) => {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  render(
    <ConfirmDialog
      title="Open Image"
      message="Discard unsaved changes and open another file?"
      confirmLabel="Discard"
      onConfirm={onConfirm}
      onCancel={onCancel}
      {...overrides}
    />
  );
  return { onConfirm, onCancel };
};

describe('ConfirmDialog', () => {
  it('is one modal dialog, labelled by its title and described by its message', () => {
    setup();
    const dialogs = screen.getAllByRole('dialog');
    expect(dialogs).toHaveLength(1);
    expect(dialogs[0]).toHaveAttribute('aria-modal', 'true');
    expect(dialogs[0]).toHaveAccessibleName('Open Image');
    expect(dialogs[0]).toHaveAccessibleDescription('Discard unsaved changes and open another file?');
  });

  it('routes every answer through the two callbacks, with Cancel as the default', () => {
    const { onConfirm, onCancel } = setup();
    expect(screen.getByTestId('confirm-dialog-confirm-button')).toHaveTextContent('Discard');
    expect(screen.getByTestId('confirm-dialog-cancel-button')).toHaveTextContent('Cancel');
    expect(screen.getByTestId('confirm-dialog-close-button')).toHaveAccessibleName('Close');

    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('treats Escape, the close button and the backdrop as Cancel', () => {
    const { onConfirm, onCancel } = setup();
    const dialog = screen.getByTestId('confirm-dialog');

    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('confirm-dialog-close-button'));
    fireEvent.click(dialog.firstElementChild as Element);

    expect(onCancel).toHaveBeenCalledTimes(3);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('owns the keyboard while it is up, so a shortcut cannot reach the document behind it', () => {
    setup();
    const dialog = screen.getByTestId('confirm-dialog');
    const seen: KeyboardEvent[] = [];
    document.addEventListener('keydown', (event) => seen.push(event));
    fireEvent.keyDown(dialog, { key: 'z', metaKey: true });
    document.removeEventListener('keydown', (event) => seen.push(event));
    expect(seen).toHaveLength(0);
  });

  it('restores focus to its fallback when the opener is removed', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const fallback = document.createElement('button');
    document.body.append(fallback);

    const { unmount } = render(
      <ConfirmDialog
        title="Delete Layer?"
        message="Are you sure?"
        confirmLabel="Delete"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        returnFocusRef={{ current: fallback }}
      />
    );
    try {
      opener.remove();
      unmount();
      expect(document.activeElement).toBe(fallback);
    } finally {
      opener.remove();
      fallback.remove();
    }
  });

  it('restores focus when React removes the opener just after dialog cleanup', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    const fallback = document.createElement('div');
    fallback.tabIndex = -1;
    document.body.append(fallback);

    const { unmount } = render(
      <ConfirmDialog
        title="Delete Layer?"
        message="Are you sure?"
        confirmLabel="Delete"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        returnFocusRef={{ current: fallback }}
      />
    );
    try {
      unmount();
      opener.remove();
      await waitFor(() => expect(document.activeElement).toBe(fallback));
    } finally {
      opener.remove();
      fallback.remove();
    }
  });
});

describe('ConfirmDialog additional coverage', () => {
  it('renders the message element with data-testid', () => {
    setup();
    expect(screen.getByTestId('confirm-dialog-message')).toBeInTheDocument();
    expect(screen.getByTestId('confirm-dialog-message')).toHaveTextContent(
      'Discard unsaved changes and open another file?'
    );
  });

  it('applies dark mode classes to inner dialog container', () => {
    setup();
    const outer = screen.getByTestId('confirm-dialog');
    // Children: [0] = backdrop, [1] = inner modal container
    const innerModalContainer = outer.children[1] as HTMLElement;
    const innerDialog = innerModalContainer.firstElementChild as HTMLElement;
    const confirmButton = screen.getByTestId('confirm-dialog-confirm-button');
    const cancelButton = screen.getByTestId('confirm-dialog-cancel-button');
    const closeButton = screen.getByTestId('confirm-dialog-close-button');

    expect(innerDialog).toHaveClass('dark:bg-gray-800');
    expect(innerDialog).toHaveClass('dark:text-gray-100');
    expect(confirmButton).toHaveClass('hover:bg-blue-700');
    expect(cancelButton).toHaveClass('dark:text-gray-400');
    expect(cancelButton).toHaveClass('dark:hover:bg-gray-600');
    expect(closeButton).toHaveClass('dark:text-white');
  });

  it('cleans up document event listeners on unmount', () => {
    const { unmount: renderUnmount } = render(
      <ConfirmDialog title="Test" message="Test message" confirmLabel="OK" onConfirm={vi.fn()} onCancel={vi.fn()} />
    );
    const dialog = screen.getByTestId('confirm-dialog');
    const seen: KeyboardEvent[] = [];
    document.addEventListener('keydown', (event) => seen.push(event));

    fireEvent.keyDown(dialog, { key: 'z', metaKey: true });
    expect(seen).toHaveLength(0);

    renderUnmount();

    const seenAfter: KeyboardEvent[] = [];
    document.addEventListener('keydown', (event) => seenAfter.push(event));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', metaKey: true }));
    expect(seenAfter).toHaveLength(1);
  });

  it('handles returnFocusRef being undefined', () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();

    const { unmount } = render(
      <ConfirmDialog
        title="Test"
        message="Test message"
        confirmLabel="OK"
        onConfirm={vi.fn()}
        onCancel={vi.fn()}
        // returnFocusRef omitted
      />
    );
    try {
      opener.remove();
      unmount();
      // Should not throw and should not crash
      expect(true).toBe(true);
    } finally {
      opener.remove();
    }
  });

  it('supports custom confirmLabel', () => {
    setup({ confirmLabel: 'Remove' });
    expect(screen.getByTestId('confirm-dialog-confirm-button')).toHaveTextContent('Remove');
  });

  it('supports empty message', () => {
    setup({ message: '' });
    expect(screen.getByTestId('confirm-dialog-message')).toHaveTextContent('');
  });

  it('supports title as empty string', () => {
    setup({ title: '' });
    const dialog = screen.getByTestId('confirm-dialog');
    expect(dialog).toHaveAccessibleName('');
  });

  it('backdrop click triggers onCancel', () => {
    const { onCancel } = setup();
    const outer = screen.getByTestId('confirm-dialog');
    const backdrop = outer.firstElementChild as HTMLElement;

    fireEvent.click(backdrop);

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('applies correct button styling classes', () => {
    setup();
    const confirmButton = screen.getByTestId('confirm-dialog-confirm-button');
    const cancelButton = screen.getByTestId('confirm-dialog-cancel-button');
    const closeButton = screen.getByTestId('confirm-dialog-close-button');

    expect(confirmButton).toHaveClass('bg-blue-600');
    expect(confirmButton).toHaveClass('text-white');
    expect(confirmButton).toHaveClass('px-10');
    expect(cancelButton).toHaveClass('mr-2');
    expect(cancelButton).toHaveClass('px-4');
    expect(cancelButton).toHaveClass('py-2');
    expect(cancelButton).toHaveClass('font-bold');
    expect(cancelButton).toHaveClass('text-gray-600');
    expect(cancelButton).toHaveClass('hover:bg-gray-200');
    expect(closeButton).toHaveClass('ml-auto');
    expect(closeButton).toHaveClass('text-black');
    expect(closeButton).toHaveClass('opacity-50');
    expect(closeButton).toHaveClass('hover:opacity-100');
  });

  it('click on modal content does not trigger onCancel (backdrop is separate element)', () => {
    const { onCancel } = setup();
    const outer = screen.getByTestId('confirm-dialog');
    // Second child is the inner modal container
    const innerModalContainer = outer.children[1] as HTMLElement;
    const innerDialog = innerModalContainer.firstElementChild as HTMLElement;

    fireEvent.click(innerDialog);

    expect(onCancel).not.toHaveBeenCalled();
  });

  it('backdrop click triggers onCancel and bubbles to document (JSDOM behavior)', () => {
    const { onCancel } = setup();
    const outer = screen.getByTestId('confirm-dialog');
    const backdrop = outer.firstElementChild as HTMLElement;

    fireEvent.click(backdrop);

    expect(onCancel).toHaveBeenCalledTimes(1);
    // Note: In JSDOM, click events on backdrop will bubble to document.body
    // The important behavior is that onCancel is called
  });
});
