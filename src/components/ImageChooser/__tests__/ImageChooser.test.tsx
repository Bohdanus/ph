import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageChooserOptions } from '../ImageChooser.tsx';
import { useImageChooser } from '../useImageChooser.ts';

const setBlankImage = vi.hoisted(() => vi.fn());
const setImageFromUpload = vi.hoisted(() => vi.fn());
const openLoadImageDialog = vi.hoisted(() => vi.fn());
const openNewImageDialog = vi.hoisted(() => vi.fn());
const importRevision = vi.hoisted(() => ({ current: 0 }));
const storeState = vi.hoisted(() => ({ hasImage: false, isWorkspaceShell: () => false }));

vi.mock('../../../contexts/StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));
vi.mock('../../../hooks/useApp.ts', () => ({
  useApp: () => ({ setBlankImage, setImageFromUpload }),
  documentImportRevision: () => importRevision.current,
}));
// The one open custody (PEWORK-1642): a test makes it `busy`, and counts the holds the chooser gave back.
const custody = vi.hoisted(() => ({ busy: false, released: 0, retired: false }));
const reserveOpen = vi.hoisted(
  () => () =>
    custody.busy
      ? null
      : {
          // A test retires the hold (its lane was torn down and another command may hold the custody) by setting `retired`.
          isLive: () => !custody.retired,
          release: () => {
            custody.released += 1;
          },
        }
);
vi.mock('../../../contexts/useFile.tsx', () => ({
  useFile: () => ({ openLoadImageDialog, openNewImageDialog, reserveOpen }),
}));

/** The empty editor's surface: the hook and the shared options, nothing else. */
function Surface({ onComplete }: { onComplete?: () => void }) {
  const chooser = useImageChooser({ onComplete });
  return <ImageChooserOptions chooser={chooser} />;
}

beforeEach(() => {
  custody.busy = false;
  custody.released = 0;
  custody.retired = false;
  storeState.hasImage = false;
  importRevision.current = 0;
  // An admitted New moves the import revision; the chooser reports completion only for one that did (PEWORK-1748).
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

describe('the shared new-image chooser', () => {
  it('offers the three canvas sizes, Custom size and Open image', () => {
    render(<Surface />);

    expect(screen.getByRole('group', { name: 'Canvas size presets' })).toBeInTheDocument();
    expect(screen.getByTestId('main-preset-landscape-button')).toHaveTextContent('1920 × 1080 px');
    expect(screen.getByTestId('main-preset-square-button')).toHaveTextContent('1080 × 1080 px');
    expect(screen.getByTestId('main-preset-portrait-button')).toHaveTextContent('1080 × 1350 px');
    expect(screen.getByRole('button', { name: 'Custom size…' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open image' })).toBeInTheDocument();
  });

  it('creates a blank document from a preset and reports completion once', () => {
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByTestId('main-preset-portrait-button'));

    expect(setBlankImage).toHaveBeenCalledExactlyOnceWith({
      color: '#ffffff',
      opacity: 1,
      size: { width: 1080, height: 1350 },
      isBedrock: true,
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('shows the failure and does not complete when creating from a preset throws', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onComplete = vi.fn();
    setBlankImage.mockImplementationOnce(() => {
      throw new Error('over the pixel budget');
    });
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByTestId('main-preset-square-button'));

    expect(screen.getByRole('alert')).toHaveTextContent('Could not create the document');
    expect(consoleError).toHaveBeenCalledWith('Failed to create document:', expect.any(Error));
    expect(onComplete).not.toHaveBeenCalled();
    // Still usable: the next choice is accepted and clears the message.
    fireEvent.click(screen.getByTestId('main-preset-square-button'));
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('creates the document the New dialog returns and then completes', async () => {
    const size = { color: '#ffffff', opacity: 1, size: { width: 10, height: 10 }, isBedrock: true };
    openNewImageDialog.mockResolvedValue(size);
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    await flush();

    expect(setBlankImage).toHaveBeenCalledExactlyOnceWith(size);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('neither creates nor completes when the New dialog is cancelled', async () => {
    openNewImageDialog.mockResolvedValue(null);
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    await flush();

    expect(setBlankImage).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    // Cancel is not a failure: no message, and the button works again.
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    expect(openNewImageDialog).toHaveBeenCalledTimes(2);
  });

  it('drops a New dialog result when another document replacement began while it was open', async () => {
    let settle!: (value: unknown) => void;
    openNewImageDialog.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      })
    );
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    importRevision.current = 1;
    await act(async () => settle({ color: '#fff', opacity: 1, size: { width: 5, height: 5 }, isBedrock: true }));

    expect(setBlankImage).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('ignores a second activation while the New dialog is still up', async () => {
    let settle!: (value: unknown) => void;
    openNewImageDialog.mockReturnValueOnce(
      new Promise((resolve) => {
        settle = resolve;
      })
    );
    render(<Surface />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    fireEvent.click(screen.getByTestId('main-preset-landscape-button'));

    expect(openNewImageDialog).toHaveBeenCalledTimes(1);
    expect(openLoadImageDialog).not.toHaveBeenCalled();
    expect(setBlankImage).not.toHaveBeenCalled();
    await act(async () => settle(null));
  });

  describe('a custom New takes the same open custody (PEWORK-1672)', () => {
    it('is refused with no dialog while another open holds the custody', async () => {
      custody.busy = true;
      render(<Surface />);

      fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
      await flush();

      expect(openNewImageDialog).not.toHaveBeenCalled();
      expect(setBlankImage).not.toHaveBeenCalled();
      expect(custody.released).toBe(0);
    });

    it('holds it while the dialog is open and gives it back after the document is created', async () => {
      const size = { color: '#ffffff', opacity: 1, size: { width: 40, height: 30 }, isBedrock: true };
      let finish!: (value: typeof size | null) => void;
      openNewImageDialog.mockReturnValue(
        new Promise<typeof size | null>((resolve) => {
          finish = resolve;
        })
      );
      render(<Surface />);

      fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
      await flush();
      expect(openNewImageDialog).toHaveBeenCalledTimes(1);
      expect(custody.released).toBe(0);

      await act(async () => finish(size));

      expect(setBlankImage).toHaveBeenCalledExactlyOnceWith(size);
      expect(custody.released).toBe(1);
    });

    it('creates nothing when the hold was retired while the dialog was open, and gives its own hold back', async () => {
      const onComplete = vi.fn();
      const size = { color: '#ffffff', opacity: 1, size: { width: 40, height: 30 }, isBedrock: true };
      let finish!: (value: typeof size | null) => void;
      openNewImageDialog.mockReturnValue(
        new Promise<typeof size | null>((resolve) => {
          finish = resolve;
        })
      );
      render(<Surface onComplete={onComplete} />);

      fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
      await flush();
      custody.retired = true;
      await act(async () => finish(size));

      expect(setBlankImage).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      expect(custody.released).toBe(1);
    });

    it('gives it back when the dialog is cancelled or throws', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      openNewImageDialog.mockResolvedValueOnce(null);
      render(<Surface />);
      fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
      await flush();
      expect(custody.released).toBe(1);

      openNewImageDialog.mockRejectedValueOnce(new Error('dialog failed'));
      fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
      await flush();
      expect(custody.released).toBe(2);
    });
  });

  it('shows the failure and does not complete when the New dialog rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    openNewImageDialog.mockRejectedValue(new Error('boom'));
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }));
    await flush();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not create the document');
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('opens the picked file with the revision it began under and completes once it opened', async () => {
    const data = { fileName: 'photo.png' };
    openLoadImageDialog.mockResolvedValue(data);
    importRevision.current = 4;
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await flush();

    expect(setImageFromUpload).toHaveBeenCalledExactlyOnceWith(data, {
      startedAtRevision: 4,
      callerIsLive: expect.any(Function),
      runAsOwner: expect.any(Function),
    });
    // Data that no decode claim holds has no lifetime to end.
    expect(setImageFromUpload.mock.calls[0][1].callerIsLive()).toBe(true);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('does not complete when the picker is cancelled', async () => {
    openLoadImageDialog.mockResolvedValue(null);
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await flush();

    expect(setImageFromUpload).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('does not complete when the import was declined or overtaken', async () => {
    openLoadImageDialog.mockResolvedValue({ fileName: 'late.png' });
    setImageFromUpload.mockResolvedValue(false);
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await flush();

    expect(setImageFromUpload).toHaveBeenCalledTimes(1);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('shows the failure, stays usable and does not complete when opening throws', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Each choice resolves with data of its own: data is published once, so a second click cannot reuse the first's.
    openLoadImageDialog.mockResolvedValueOnce({ fileName: 'bad.png' }).mockResolvedValueOnce({ fileName: 'good.png' });
    setImageFromUpload.mockRejectedValueOnce(new Error('cannot decode'));
    const onComplete = vi.fn();
    render(<Surface onComplete={onComplete} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await flush();

    expect(screen.getByRole('alert')).toHaveTextContent('Could not open the image');
    expect(consoleError).toHaveBeenCalledWith('Failed to open file:', expect.any(Error));
    expect(onComplete).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await flush();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('reports the decode as a status while the picked file is opening', async () => {
    openLoadImageDialog.mockResolvedValue({ fileName: 'big.png' });
    let finish!: (opened: boolean) => void;
    setImageFromUpload.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    render(<Surface />);

    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await flush();
    expect(screen.getByRole('status')).toHaveTextContent('Opening image…');

    await act(async () => finish(true));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it.each([
    ['a preset', () => fireEvent.click(screen.getByTestId('main-preset-landscape-button'))],
    ['Custom size', () => fireEvent.click(screen.getByRole('button', { name: 'Custom size…' }))],
    ['Open image', () => fireEvent.click(screen.getByRole('button', { name: 'Open image' }))],
  ])('never replaces a document that is already open (%s)', async (_label, activate) => {
    storeState.hasImage = true;
    render(<Surface />);

    activate();
    await flush();

    expect(setBlankImage).not.toHaveBeenCalled();
    expect(openNewImageDialog).not.toHaveBeenCalled();
    expect(openLoadImageDialog).not.toHaveBeenCalled();
    expect(setImageFromUpload).not.toHaveBeenCalled();
  });
});
