/**
 * PEWORK-1672 first slice: Add Photo and Open share ONE custody, the Open lane's, across the provider boundary (FileProvider sits
 * above the store; SecondPhotoProvider below it). Whichever command asks first wins; the other is refused with nothing else
 * changed, even with bytes to spare; the custody ends only when the photo is published or refused, or the picker is dismissed,
 * and never because a command was cancelled while its decode was still running.
 *
 * The real FileProvider, StoreProvider, WorkspaceProvider, SecondPhotoProvider and ledger are mounted in the app's own order.
 * Only the admission module is stood in for, and the decode is held by hand, which is the one thing a test can do to a native
 * decode. No flag is enabled: the stand-in for the admission module is the qualified test-only profile.
 *
 * Fails if: Add takes no hold, or takes it after the chooser or a notice; Open or Add proceeds while the other holds; a refused
 * command changes the picker, the busy flag or the hold; the hold is given back when the command is cancelled but its decode has
 * not settled; a stale or old-mount release ends a newer owner's hold; or a picker that cannot open keeps the custody.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const admissionMock = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => true,
  hasSecondPhotoOpenAdmission: () => true,
  reserveSecondPhotoOpen: (...args: unknown[]) => admissionMock.reserve(...args),
}));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { disposeDisplayBacking } from '../display-backing.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import type { OpenReservation } from '../open-decode-lane.ts';

const SIZE = { width: 4, height: 3 };
const SECOND = { width: 3, height: 2 };
const BUDGET = 1024 * 1024;
/** What the Open lane tells a refused command (FileProvider's notice); Add Photo adds nothing of its own. */
const NOTICE = /still being opened/;

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = { x: 0, y: 0, ...SIZE };
  const layer = createMockLayer({ id: `${documentId}-base`, name: 'a.png', order: 0, isBedrock: true, pos: frame });
  const layers = { [layer.id]: layer };
  return {
    documentId,
    history: [
      {
        id: `${documentId}-open`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    updates: {
      fileName: 'a.png',
      totalSize: SIZE,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: false,
    },
  };
}

type Handle = {
  open: ReturnType<typeof useFile>;
  add: ReturnType<typeof useSecondPhotoOpen>;
  store: ReturnType<typeof useStore>[0];
  hide: () => void;
};
const handle = {} as Handle;

/** Reads the file context from where the app provides it, whether or not Add Photo is mounted below. */
function FileProbe() {
  Object.assign(handle, { open: useFile() });
  return null;
}

function Harness() {
  const [store, dispatch] = useStore();
  const open = useFile();
  const add = useSecondPhotoOpen();
  Object.assign(handle, { open, add, store });
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('custody-a') })}>Seed A</button>
      <button onClick={add.openPicker}>Add Photo</button>
      <output data-testid="add-busy">{String(add.busy)}</output>
    </>
  );
}

const tree = (
  <FileProvider>
    <StoreProvider>
      <WorkspaceProvider>
        <SecondPhotoProvider>
          <Harness />
        </SecondPhotoProvider>
      </WorkspaceProvider>
    </StoreProvider>
  </FileProvider>
);

let ledger: WorkspaceMemoryLedger;
const held: OpenReservation[] = [];

function admit() {
  const reserved = reserveForHolder(ledger, SECOND.width * SECOND.height * 4);
  if (!reserved.ok) throw new Error('test reservation failed');
  return {
    ok: true,
    ...SECOND,
    finalBytes: SECOND.width * SECOND.height * 4,
    peakExtraBytes: 0,
    pending: reserved.pending,
    scratch: { bytes: 100, held: true, drained: vi.fn() },
    isCurrent: () => true,
    qualifiesDecoded: () => true,
  };
}

/** Whether the custody is free right now: asks for it and gives it straight back, so asking changes nothing. */
function isFree() {
  const taken = handle.open.reserveOpen();
  taken?.release();
  return taken !== null;
}

/** The hidden input Add Photo owns; its `click` is what opens the chooser. */
const addInput = () => screen.getByTestId('second-photo-file-input') as HTMLInputElement;
const choose = (name = 'b.png') =>
  fireEvent.change(addInput(), { target: { files: [new File(['png bytes'], name, { type: 'image/png' })] } });

function mount(element = tree) {
  const view = render(element);
  fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
  return view;
}

/** A photo the decode of which the test holds, so its native step is "running" until the test says otherwise. */
function holdDecode() {
  let finish!: (value: { fileName: string; image: HTMLImageElement }) => void;
  vi.mocked(loadDocumentFile).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  return () => act(async () => finish({ fileName: 'b.png', image: document.createElement('img') }));
}

/** The native bitmap step, held by hand: the photo is "still being decoded" until the test lets it end. */
function holdBitmap() {
  let finish!: () => void;
  const created = new Promise<ImageBitmap>((resolve) => {
    finish = () => resolve({ ...SECOND, close: vi.fn() } as unknown as ImageBitmap);
  });
  vi.mocked(globalThis.createImageBitmap).mockReturnValueOnce(created);
  return () => act(async () => finish());
}

const liveDocumentId = () => handle.store.getCurrentState().documentId;

beforeEach(() => {
  ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  vi.mocked(loadDocumentFile).mockReset();
  admissionMock.reserve.mockReset();
  admissionMock.reserve.mockImplementation(async () => admit());
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ ...SECOND, close: vi.fn() }) as unknown as ImageBitmap)
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const reservation of held.splice(0)) reservation.release();
  cleanup();
  disposeDisplayBacking();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Open holds the custody when Add Photo is asked', () => {
  it('refuses the picker before the chooser, the busy flag or any other change, though the ledger has bytes to spare', () => {
    mount();
    const opening = handle.open.reserveOpen();
    expect(opening).not.toBeNull();
    held.push(opening!);
    const click = vi.spyOn(addInput(), 'click');

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));

    expect(click).not.toHaveBeenCalled();
    expect(screen.getByTestId('add-busy')).toHaveTextContent('false');
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 0, openReservations: 0 });
    // The refused command took nothing and ended nothing: Open's hold is still the custody.
    expect(isFree()).toBe(false);
  });

  it('serves the picker once Open has given its hold back', () => {
    mount();
    const opening = handle.open.reserveOpen()!;
    const click = vi.spyOn(addInput(), 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(click).not.toHaveBeenCalled();

    opening.release();
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));

    expect(click).toHaveBeenCalledOnce();
    expect(screen.getByTestId('add-busy')).toHaveTextContent('true');
  });

  it('refuses a file that arrives without going through the picker while Open holds, and changes nothing', async () => {
    mount();
    held.push(handle.open.reserveOpen()!);

    choose();

    expect(await screen.findByText(NOTICE)).toBeInTheDocument();
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });
});

describe('Add Photo holds the custody when Open is asked', () => {
  it('takes it before the chooser opens, and refuses Open outright while the picker is up', async () => {
    mount();
    let freeAtChooser: boolean | undefined;
    const click = vi.spyOn(addInput(), 'click').mockImplementation(() => {
      // By the time the chooser is asked for, the custody is already Add's.
      freeAtChooser = isFree();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));

    expect(click).toHaveBeenCalledOnce();
    expect(freeAtChooser).toBe(false);
    expect(isFree()).toBe(false);
    // A whole Open command is refused the same way: no picker, no decode, nothing asked.
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('gives the custody back when the picker is dismissed with no file, by cancel or by an empty choice', () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);
    fireEvent(addInput(), new Event('cancel'));
    expect(isFree()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);
    fireEvent.change(addInput(), { target: { files: [] } });
    expect(isFree()).toBe(true);
  });

  it('gives the custody back when the chooser cannot be opened', () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => {
      throw new Error('no chooser');
    });

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));

    expect(screen.getByTestId('add-busy')).toHaveTextContent('false');
    expect(isFree()).toBe(true);
  });
});

describe('the custody is physical: it ends when the decode has settled, not when the command is cancelled', () => {
  it('keeps refusing Open and Add after the picker is cancelled mid-decode, until the held decode drains, then serves a fresh one', async () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    const finishDecode = holdDecode();

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    expect(isFree()).toBe(false);

    // The user cancels (or another command supersedes this one): logically over, physically still decoding.
    fireEvent(addInput(), new Event('cancel'));
    expect(screen.getByTestId('add-busy')).toHaveTextContent('false');
    expect(isFree()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    // The refusal names the photo being decoded, which the hold became when its file was chosen.
    expect(screen.getByText(/"b\.png" is still being opened/)).toBeInTheDocument();
    expect(loadDocumentFile).toHaveBeenCalledOnce();

    // The decode drains. Only now may another command take the custody, and it is served.
    await finishDecode();
    await waitFor(() => expect(isFree()).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(screen.getByTestId('add-busy')).toHaveTextContent('true');
    expect(isFree()).toBe(false);
  });

  it('ends the custody only after the native bitmap step and the publication, not when the loader returns', async () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    expect(isFree()).toBe(false);

    // The loader has returned; the bitmap is still being made, so the photo is still being decoded.
    await finishDecode();
    await waitFor(() => expect(globalThis.createImageBitmap).toHaveBeenCalledOnce());
    expect(isFree()).toBe(false);
    expect(liveDocumentId()).toBe('custody-a');

    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    await waitFor(() => expect(screen.getByTestId('add-busy')).toHaveTextContent('false'));
    expect(isFree()).toBe(true);
  });

  it('gives the custody back when the decode fails, and the photo that was open stays', async () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('cannot decode that file'));

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);
    choose();

    expect(await screen.findByText(/cannot decode that file/)).toBeInTheDocument();
    expect(liveDocumentId()).toBe('custody-a');
    expect(isFree()).toBe(true);
  });

  it('takes its own custody for a file that did not come through the picker, when it is free, and ends it with the add', async () => {
    mount();
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();

    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    expect(isFree()).toBe(false);

    await finishDecode();
    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    await waitFor(() => expect(isFree()).toBe(true));
  });

  it('lets the first photo finish when a second file is chosen while it is still being decoded', async () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    choose('b.png');
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());

    // A refused file is not a request: it ends nothing of the add that holds the custody and leaves its busy flag alone.
    choose('c.png');
    expect(await screen.findByText(/"b\.png" is still being opened/)).toBeInTheDocument();
    expect(loadDocumentFile).toHaveBeenCalledOnce();
    expect(screen.getByTestId('add-busy')).toHaveTextContent('true');

    await finishDecode();
    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    await waitFor(() => expect(isFree()).toBe(true));
    // Exactly one photo was added: the refused file never reached the admission.
    expect(admissionMock.reserve).toHaveBeenCalledOnce();
  });

  it('gives the custody back when the admission refuses the file', async () => {
    mount();
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    admissionMock.reserve.mockResolvedValueOnce({ ok: false, message: 'over the reviewed envelope' });

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);
    choose();

    expect(await screen.findByText(/over the reviewed envelope/)).toBeInTheDocument();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(isFree()).toBe(true);
  });
});

describe('Add Photo goes away alone, with the file provider staying', () => {
  /** The file provider stays; only the subtree with Add Photo can be taken away. */
  function SwitchableAdd() {
    const [shown, setShown] = useState(true);
    useLayoutEffect(() => {
      handle.hide = () => setShown(false);
    });
    return shown ? (
      <SecondPhotoProvider>
        <Harness />
      </SecondPhotoProvider>
    ) : null;
  }
  const alone = (
    <FileProvider>
      <StoreProvider>
        <WorkspaceProvider>
          <FileProbe />
          <SwitchableAdd />
        </WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );

  it('releases the hold of a picker nobody answered, and ends nothing of a photo already being decoded', async () => {
    render(alone);
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);

    act(() => handle.hide());

    expect(isFree()).toBe(true);
  });

  it('keeps the custody of a decode that is running when Add Photo goes away, until that decode has settled', async () => {
    render(alone);
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);
    const finishDecode = holdDecode();
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());

    act(() => handle.hide());
    expect(isFree()).toBe(false);

    await finishDecode();
    await waitFor(() => expect(isFree()).toBe(true));
  });
});

describe('a stale hold ends nothing of a newer owner', () => {
  it('lets an old mount release only its own custody, under the real provider hierarchy', () => {
    const first = mount();
    const stale = handle.open.reserveOpen()!;
    first.unmount();

    // A new editor takes its own custody. The old mount's release, late, must not clear it.
    mount();
    const fresh = handle.open.reserveOpen()!;
    expect(fresh).not.toBeNull();
    stale.release();
    expect(isFree()).toBe(false);

    fresh.release();
    expect(isFree()).toBe(true);
  });

  it('survives the development double mount: a hold taken after it is the custody, and ends once', () => {
    render(<StrictMode>{tree}</StrictMode>);
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    vi.spyOn(addInput(), 'click').mockImplementation(() => undefined);

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);
    fireEvent(addInput(), new Event('cancel'));

    expect(isFree()).toBe(true);
  });
});
