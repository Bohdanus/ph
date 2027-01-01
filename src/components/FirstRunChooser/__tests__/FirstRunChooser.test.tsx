import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FirstRunChooser } from '../FirstRunChooser.tsx';
import { ImageChooserOptions } from '../../ImageChooser/ImageChooser.tsx';
import { useImageChooser } from '../../ImageChooser/useImageChooser.ts';

const setBlankImage = vi.hoisted(() => vi.fn());
const setImageFromUpload = vi.hoisted(() => vi.fn());
const openLoadImageDialog = vi.hoisted(() => vi.fn());
const openNewImageDialog = vi.hoisted(() => vi.fn());
const storeState = vi.hoisted(() => ({ hasImage: false, isWorkspaceShell: () => false }));
// An admitted New moves the import revision; the chooser reports completion only for one that did (PEWORK-1748).
const importRevision = vi.hoisted(() => ({ current: 0 }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ setBlankImage, setImageFromUpload }),
  documentImportRevision: () => importRevision.current,
}));
// The one open custody (PEWORK-1642) is free: the chooser takes a hold and gives it back.
const reserveOpen = vi.hoisted(() => () => ({ isLive: () => true, release: () => undefined }));
vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({ openLoadImageDialog, openNewImageDialog, reserveOpen }),
}));

beforeEach(() => {
  storeState.hasImage = false;
  importRevision.current = 0;
  setBlankImage.mockImplementation(() => {
    importRevision.current += 1;
  });
  setImageFromUpload.mockResolvedValue(true);
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const flush = () => act(async () => undefined);
const dialog = () => screen.getByRole('dialog', { name: 'Create a new image' });
const labels = (root: HTMLElement) =>
  within(root)
    .getAllByRole('button')
    .map((button) => button.textContent);

describe('FirstRunChooser', () => {
  it('is one modal dialog named for the task, with a close control', () => {
    render(<FirstRunChooser onClose={vi.fn()} />);

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(dialog()).toHaveAttribute('aria-modal', 'true');
    expect(within(dialog()).getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });

  it('shows the same options as the empty editor', () => {
    function EmptyEditor() {
      const chooser = useImageChooser();
      return (
        <section data-testid="empty-editor">
          <ImageChooserOptions chooser={chooser} />
        </section>
      );
    }
    render(
      <>
        <EmptyEditor />
        <FirstRunChooser onClose={vi.fn()} />
      </>
    );

    const modalOptions = labels(dialog()).filter((label) => label !== '×');
    expect(modalOptions).toEqual(labels(screen.getByTestId('empty-editor')));
    expect(modalOptions).toEqual([
      expect.stringContaining('Landscape'),
      expect.stringContaining('Square'),
      expect.stringContaining('Portrait'),
      'Custom size…',
      'Open image',
    ]);
  });

  it('moves focus into the dialog, onto the primary action', () => {
    render(<FirstRunChooser onClose={vi.fn()} />);

    expect(within(dialog()).getByRole('button', { name: 'Custom size…' })).toHaveFocus();
  });

  it('closes on Escape, the close button and the backdrop, creating nothing', () => {
    const onClose = vi.fn();
    const { container } = render(<FirstRunChooser onClose={onClose} />);

    fireEvent.keyDown(within(dialog()).getByRole('button', { name: 'Custom size…' }), { key: 'Escape' });
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
    fireEvent.click(container.querySelector('[aria-hidden="true"].fixed') as HTMLElement);

    expect(onClose).toHaveBeenCalledTimes(3);
    expect(setBlankImage).not.toHaveBeenCalled();
    expect(openNewImageDialog).not.toHaveBeenCalled();
    expect(openLoadImageDialog).not.toHaveBeenCalled();
  });

  it('closes once a preset has created the document', () => {
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByTestId('main-preset-square-button'));

    expect(setBlankImage).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open, with the message, when creating from a preset fails', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    setBlankImage.mockImplementationOnce(() => {
      throw new Error('nope');
    });
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByTestId('main-preset-square-button'));

    expect(onClose).not.toHaveBeenCalled();
    expect(within(dialog()).getByRole('alert')).toBeInTheDocument();
  });

  it('steps aside for the New dialog and comes back when it is cancelled', async () => {
    let settle!: (value: unknown) => void;
    openNewImageDialog.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      })
    );
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Custom size…' }));
    // Two stacked modals would fight over focus: only the New dialog is on screen.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => settle(null));
    expect(dialog()).toBeInTheDocument();
    expect(within(dialog()).getByRole('button', { name: 'Custom size…' })).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('closes after the New dialog creates a document', async () => {
    openNewImageDialog.mockResolvedValue({ color: '#fff', opacity: 1, size: { width: 5, height: 5 }, isBedrock: true });
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Custom size…' }));
    await flush();

    expect(setBlankImage).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('stays open when the picker is cancelled', async () => {
    openLoadImageDialog.mockResolvedValue(null);
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Open image' }));
    await flush();

    expect(onClose).not.toHaveBeenCalled();
    expect(dialog()).toBeInTheDocument();
  });

  it('closes once the picked image is open', async () => {
    openLoadImageDialog.mockResolvedValue({ fileName: 'a.png' });
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Open image' }));
    await flush();

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('cannot be dismissed while the picked image is still being opened', async () => {
    openLoadImageDialog.mockResolvedValue({ fileName: 'a.png' });
    let finish!: (opened: boolean) => void;
    setImageFromUpload.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const onClose = vi.fn();
    render(<FirstRunChooser onClose={onClose} />);

    fireEvent.click(within(dialog()).getByRole('button', { name: 'Open image' }));
    await flush();
    expect(within(dialog()).getByRole('status')).toHaveTextContent('Opening image…');
    expect(within(dialog()).getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => finish(true));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  describe('the second click of a double-click on Start', () => {
    it('does not choose an option or dismiss the dialog', () => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const wallClock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
      const onClose = vi.fn();
      const { container } = render(<FirstRunChooser onClose={onClose} />);
      const square = within(dialog()).getByTestId('main-preset-square-button');

      wallClock.mockReturnValue(86_401_000);
      now.mockReturnValue(1_100);
      fireEvent.click(square, { detail: 2 });
      now.mockReturnValue(1_599);
      fireEvent.click(square, { detail: 3 });
      fireEvent.click(container.querySelector('[aria-hidden="true"].fixed') as HTMLElement, { detail: 2 });

      expect(setBlankImage).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      expect(dialog()).toBeInTheDocument();

      // The same dialog, once past its opening: a double-click chooses.
      now.mockReturnValue(1_600);
      fireEvent.click(square, { detail: 2 });
      expect(setBlankImage).toHaveBeenCalledTimes(1);
    });

    it.each([
      { elapsed: 600, detail: 2, gesture: 'a double-click at the opening window boundary' },
      { elapsed: 100, detail: 1, gesture: 'a fresh single click inside the opening window' },
    ])('allows $gesture', ({ elapsed, detail }) => {
      const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
      render(<FirstRunChooser onClose={vi.fn()} />);
      const square = within(dialog()).getByTestId('main-preset-square-button');

      now.mockReturnValue(1_000 + elapsed);
      fireEvent.click(square, { detail });
      expect(setBlankImage).toHaveBeenCalledTimes(1);
    });
  });
});
