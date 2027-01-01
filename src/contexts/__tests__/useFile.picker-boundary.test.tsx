import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { FileProvider, useFile, type FileContextType, type OpenRequest } from '../useFile.tsx';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { publishUpload, type OpenReservation } from '../open-decode-lane.ts';

// PEWORK-1642 (PEMSG-7138): the lower picker API is a boundary of its own. A request that is not the live hold of a wanted
// command touches nothing: it does not settle, cancel or replace a waiting picker, does not click, and does not change the page.

vi.mock('../image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('../psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const filesRef = { current: null as FileContextType | null };
function Consumer() {
  const files = useFile();
  useLayoutEffect(() => {
    filesRef.current = files;
  });
  return null;
}

type Imported = Awaited<ReturnType<typeof loadDocumentFile>>;
const importedFor = (name: string) => ({ fileName: name, image: new Image() }) as unknown as Imported;

describe('FileProvider picker boundary', () => {
  let click: ReturnType<typeof vi.spyOn>;
  let unmountProvider: () => void;
  let container: HTMLElement;
  const input = () => container.querySelector('input[type=file]') as HTMLInputElement;
  const files = () => filesRef.current!;
  /** Asks for the custody the way a command does; `null` when it is taken (and the lane says so). */
  const reserve = () => {
    let reservation: OpenReservation | null = null;
    act(() => {
      reservation = files().reserveOpen();
    });
    return reservation as OpenReservation | null;
  };
  const hold = () => {
    const reservation = reserve();
    if (!reservation) throw new Error('the custody was expected to be free');
    return reservation;
  };
  /** Starts a picker request and records every settlement, so "exactly once" is a count. */
  const open = (request?: OpenRequest) => {
    const settled = vi.fn();
    act(() => {
      void files().openLoadImageDialog(request).then(settled);
    });
    return settled;
  };
  const wanted = (reservation: OpenReservation | null | undefined): OpenRequest => ({
    isWanted: () => true,
    reservation,
  });
  const decodes = new Map<File, { resolve: (value: Imported) => void }>();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
    decodes.clear();
    vi.mocked(loadDocumentFile).mockImplementation(
      (file: File) =>
        new Promise<Imported>((resolve) => {
          decodes.set(file, { resolve });
        })
    );
    const rendered = render(
      <FileProvider>
        <Consumer />
      </FileProvider>
    );
    container = rendered.container;
    unmountProvider = rendered.unmount;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('while a valid picker waits', () => {
    it.each([
      [
        'an arbitrary hold',
        () => ({ isLive: () => true, release: vi.fn(), runAsOwner: <T,>(fn: () => T) => fn() }) as OpenReservation,
      ],
      [
        'a stale hold',
        () => {
          const stale = hold();
          stale.release();
          return stale;
        },
      ],
      ['no hold at all', () => undefined],
    ])('refuses a request with %s without clicking, settling or replacing it', async (_name, other) => {
      // A stale hold was taken and given back before the valid one, which holds the custody now.
      const otherHold = other();
      const own = hold();
      const first = open(wanted(own));
      const waiting = input();
      expect(click).toHaveBeenCalledTimes(1);

      const second = open(wanted(otherHold));
      await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(null));

      expect(click).toHaveBeenCalledTimes(1);
      expect(first).not.toHaveBeenCalled();
      expect(input()).toBe(waiting);

      // The waiting picker still works, and its file is the one that opens.
      const file = new File(['a'], 'a.png');
      const result = importedFor('a.png');
      fireEvent.change(waiting, { target: { files: [file] } });
      decodes.get(file)!.resolve(result);
      await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(result));
    });

    it('refuses the same hold used a second time, and leaves its own pending input in place', async () => {
      const own = hold();
      const first = open(wanted(own));
      const waiting = input();

      const again = open(wanted(own));
      await waitFor(() => expect(again).toHaveBeenCalledExactlyOnceWith(null));

      expect(click).toHaveBeenCalledTimes(1);
      expect(first).not.toHaveBeenCalled();
      expect(input()).toBe(waiting);
      fireEvent(waiting, new Event('cancel'));
      await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(null));
    });

    it('serves a valid request once the waiting one is cancelled and its hold given back, and opens the picker only once for it', async () => {
      const own = hold();
      const first = open(wanted(own));
      const firstInput = input();
      fireEvent(firstInput, new Event('cancel'));
      await waitFor(() => expect(first).toHaveBeenCalledExactlyOnceWith(null));
      own.release();

      const next = hold();
      const second = open(wanted(next));
      expect(click).toHaveBeenCalledTimes(2);
      const secondInput = input();
      expect(secondInput).not.toBe(firstInput);

      // A late event from the first picker is ignored, and the second one is served.
      fireEvent.change(firstInput, { target: { files: [new File(['x'], 'late.png')] } });
      expect(loadDocumentFile).not.toHaveBeenCalled();
      const file = new File(['b'], 'b.png');
      const result = importedFor('b.png');
      fireEvent.change(secondInput, { target: { files: [file] } });
      decodes.get(file)!.resolve(result);
      await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(result));
      expect(loadDocumentFile).toHaveBeenCalledExactlyOnceWith(file, { isWanted: expect.any(Function) });
    });

    it('refuses a legacy request with no hold while the custody is taken, and waits on nothing', async () => {
      const own = hold();
      const first = open(wanted(own));
      const waiting = input();

      const legacy = open();
      await waitFor(() => expect(legacy).toHaveBeenCalledExactlyOnceWith(null));

      expect(click).toHaveBeenCalledTimes(1);
      expect(first).not.toHaveBeenCalled();
      expect(input()).toBe(waiting);
      // The refused command is told, as one refused beside a decode is.
      expect(screen.getByTestId('file-open-notice').textContent).toContain('is still being opened');
    });
  });

  describe('a picker that cannot be attached', () => {
    it.each([
      ['a request with its own hold', () => wanted(hold())],
      ['a legacy request', () => undefined],
    ])('settles %s with null, leaves nothing waiting, and lets the next one open', async (_name, make) => {
      const request = make();
      const attach = vi.spyOn(HTMLElement.prototype, 'replaceChildren').mockImplementationOnce(() => {
        throw new Error('The page refused the picker');
      });
      const settled = open(request);
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));
      attach.mockRestore();
      // A request's own hold is its command's to give back; a legacy request took its own and has ended it already.
      if (request?.reservation) request.reservation.release();

      const next = hold();
      const second = open(wanted(next));
      expect(click).toHaveBeenCalled();
      fireEvent(input(), new Event('cancel'));
      await waitFor(() => expect(second).toHaveBeenCalledExactlyOnceWith(null));
    });
  });

  describe('a request that is not the live hold asks its command nothing', () => {
    it.each([
      [
        'an arbitrary hold',
        () => ({ isLive: () => true, release: vi.fn(), runAsOwner: <T,>(fn: () => T) => fn() }) as OpenReservation,
      ],
      [
        'a stale hold',
        () => {
          const stale = hold();
          stale.release();
          return stale;
        },
      ],
    ])('with %s, on an idle lane', async (_name, other) => {
      const reservation = other();
      const isWanted = vi.fn(() => true);
      const before = input();

      const settled = open({ isWanted, reservation });
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));

      expect(isWanted).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(input()).toBe(before);
      expect(reserve()).not.toBeNull();
    });

    it('with a hold that a file already took over, while its decode runs', async () => {
      const own = hold();
      const first = open(wanted(own));
      const file = new File(['a'], 'a.png');
      fireEvent.change(input(), { target: { files: [file] } });
      await waitFor(() => expect(decodes.has(file)).toBe(true));
      const isWanted = vi.fn(() => true);
      click.mockClear();

      const reused = open({ isWanted, reservation: own });
      await waitFor(() => expect(reused).toHaveBeenCalledExactlyOnceWith(null));
      expect(isWanted).not.toHaveBeenCalled();
      expect(click).not.toHaveBeenCalled();
      expect(first).not.toHaveBeenCalled();
    });

    it('with the same hold while its own picker waits', async () => {
      const own = hold();
      const first = open(wanted(own));
      const isWanted = vi.fn(() => true);

      const again = open({ isWanted, reservation: own });
      await waitFor(() => expect(again).toHaveBeenCalledExactlyOnceWith(null));

      expect(isWanted).not.toHaveBeenCalled();
      expect(click).toHaveBeenCalledTimes(1);
      expect(first).not.toHaveBeenCalled();
    });
  });

  describe('a request that cannot open', () => {
    it('opens no picker for a request that is no longer wanted, and leaves the hold to its command', async () => {
      const own = hold();
      const before = input();

      const settled = open({ isWanted: () => false, reservation: own });
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));

      expect(click).not.toHaveBeenCalled();
      expect(input()).toBe(before);
      // The command gives its own hold back, which frees the custody for the next one.
      expect(reserve()).toBeNull();
      own.release();
      expect(reserve()).not.toBeNull();
    });

    it('opens no picker when asking whether it is wanted gives the hold back', async () => {
      const own = hold();
      const before = input();

      const settled = open({
        isWanted: () => {
          own.release();
          return true;
        },
        reservation: own,
      });
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));

      expect(click).not.toHaveBeenCalled();
      expect(input()).toBe(before);
    });

    it('opens no picker, and keeps the custody free, when asking whether it is wanted throws', async () => {
      const before = input();

      const settled = open({
        isWanted: () => {
          throw new Error('the question failed');
        },
      });
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));

      expect(click).not.toHaveBeenCalled();
      expect(input()).toBe(before);
      expect(reserve()).not.toBeNull();
      expect(console.error).toHaveBeenCalledWith('Failed to open the file picker:', new Error('the question failed'));
    });

    it('opens no picker when asking whether it is wanted takes the provider down', async () => {
      const own = hold();
      const settled = open({
        isWanted: () => {
          unmountProvider();
          return true;
        },
        reservation: own,
      });
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));
      expect(click).not.toHaveBeenCalled();
    });

    it('opens no picker for a hold that a file already took over', async () => {
      const own = hold();
      const first = open(wanted(own));
      const file = new File(['a'], 'a.png');
      fireEvent.change(input(), { target: { files: [file] } });
      await waitFor(() => expect(decodes.has(file)).toBe(true));
      click.mockClear();

      const reused = open(wanted(own));
      await waitFor(() => expect(reused).toHaveBeenCalledExactlyOnceWith(null));
      expect(click).not.toHaveBeenCalled();
      expect(first).not.toHaveBeenCalled();
    });

    it('opens no picker once the provider is gone, and settles a waiting one with null', async () => {
      const own = hold();
      const reopen = files().openLoadImageDialog;
      const waiting = open(wanted(own));
      unmountProvider();
      await waitFor(() => expect(waiting).toHaveBeenCalledExactlyOnceWith(null));
      click.mockClear();

      await expect(reopen(wanted(own))).resolves.toBeNull();
      expect(click).not.toHaveBeenCalled();
    });
  });

  describe('the legacy request with no hold', () => {
    it('takes the custody itself while it waits, ends it when cancelled, and is refused when it is taken', async () => {
      const legacy = open();
      expect(click).toHaveBeenCalledTimes(1);
      expect(reserve()).toBeNull();
      fireEvent(input(), new Event('cancel'));
      await waitFor(() => expect(legacy).toHaveBeenCalledExactlyOnceWith(null));

      const taken = hold();
      click.mockClear();
      const refused = open();
      await waitFor(() => expect(refused).toHaveBeenCalledExactlyOnceWith(null));
      expect(click).not.toHaveBeenCalled();
      taken.release();
      expect(reserve()).not.toBeNull();
    });

    it('ends its custody with the decode it started', async () => {
      const legacy = open();
      const file = new File(['a'], 'a.png');
      const result = importedFor('a.png');
      fireEvent.change(input(), { target: { files: [file] } });
      expect(reserve()).toBeNull();
      decodes.get(file)!.resolve(result);
      await waitFor(() => expect(legacy).toHaveBeenCalledExactlyOnceWith(result));
      expect(reserve()).not.toBeNull();
    });

    it('settles the legacy request with null when the provider goes away with the picker open', async () => {
      const legacy = open();
      unmountProvider();
      await waitFor(() => expect(legacy).toHaveBeenCalledExactlyOnceWith(null));
    });
  });

  describe('a hold taken back while the picker is being opened', () => {
    it('decodes no file chosen after the hold was given back, and settles with null once', async () => {
      const own = hold();
      const settled = open(wanted(own));
      const waiting = input();
      // The hold ends after the picker opened and before a file is chosen (for example the command was torn down).
      own.release();

      const file = new File(['a'], 'a.png');
      fireEvent.change(waiting, { target: { files: [file] } });

      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(null));
      expect(loadDocumentFile).not.toHaveBeenCalled();
    });

    it('keeps a published request one decode at a time: the next picker waits for the data to be published', async () => {
      const own = hold();
      const settled = open(wanted(own));
      const file = new File(['a'], 'a.png');
      const result = importedFor('a.png');
      fireEvent.change(input(), { target: { files: [file] } });
      decodes.get(file)!.resolve(result);
      await waitFor(() => expect(settled).toHaveBeenCalledExactlyOnceWith(result));

      click.mockClear();
      const blocked = open(wanted(reserve()));
      await waitFor(() => expect(blocked).toHaveBeenCalledExactlyOnceWith(null));
      expect(click).not.toHaveBeenCalled();

      await publishUpload(result, async () => undefined);
      expect(reserve()).not.toBeNull();
    });
  });
});
