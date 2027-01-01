/**
 * PEWORK-1672: Add Photo and Open share ONE custody, the Open lane's, across the provider boundary (FileProvider sits above the
 * store; SecondPhotoProvider below it). Whichever command asks first wins; the other is refused with nothing else changed, even
 * with bytes to spare.
 *
 * First slice: the custody is taken before the chooser and ends only when the photo is published or refused, or the picker is
 * dismissed, never because a command was cancelled while its decode was still running.
 * Second slice: (a) it ends only when the work is PHYSICALLY over: the staged canvases and the decoder scratch confirmed freed,
 * which a layout effect may do after the photo is already published; with a failed drain or cleanup it stays, and the user is
 * told, without the accepted photo being rolled back. (b) Every chooser is its own element and request: a stale or repeated
 * cancel/change of an old one finds nothing to do, and no file reaches the add except through a chooser that asked for it.
 * (c) The loader is asked, before each step that reads or starts a native decode, whether the add is still the live one.
 *
 * The real FileProvider, StoreProvider, WorkspaceProvider, SecondPhotoProvider and ledger are mounted in the app's own order.
 * Only the admission module is stood in for, the chooser is a stub (its click is counted, its events are dispatched by hand),
 * and decodes are held by hand, which is the one thing a test can do to a native decode. These are mounted controlled ports:
 * a real two-photo run in a browser with a native chooser stays PEWORK-1432. No flag is enabled: the stand-in for the
 * admission module is the qualified test-only profile.
 *
 * Fails if: Add takes no hold, or takes it after the chooser or a notice; Open or Add proceeds while the other holds; a refused
 * command changes the picker, the busy flag or the hold; the hold is given back when the command is cancelled but its decode has
 * not settled, or when the loader returns but the layout drain has not; a stale or old-mount release ends a newer owner's hold;
 * a drain that failed gives the custody back; a late event of an old chooser consumes the hold, starts a decode or frees the busy
 * flag; or an add that is no longer wanted still starts a native image.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { asDecodingOwner } from '../../__tests__/fixtures/foreground-owner.ts';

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
// The exact custody's own lifetime (PEMSG-7473): a test ends it alone, as the lane being torn down would, while everything else
// the real FileProvider, lane and workspace do stays as it is. Off, the wrapper is transparent.
const custodyPort = vi.hoisted(() => ({ lapsed: false }));
vi.mock('../useFile.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../useFile.tsx')>();
  const wrapped = new WeakMap<object, ReturnType<typeof actual.useOptionalFile>>();
  return {
    ...actual,
    useOptionalFile: () => {
      const api = actual.useOptionalFile();
      if (!api) return api;
      let view = wrapped.get(api);
      if (!view) {
        view = {
          ...api,
          beginOpen: (reservation, name) => {
            const real = api.beginOpen(reservation, name);
            if (!real) return real;
            return Object.assign(() => real(), {
              isLive: () => !custodyPort.lapsed && real.isLive(),
              runAsOwner: real.runAsOwner,
            });
          },
        };
        wrapped.set(api, view);
      }
      return view;
    },
  };
});
const display = vi.hoisted(() => ({ failRetry: false }));
// The reads an add makes before it asks for any memory: one of them can be made to throw, once.
const earlyRead = vi.hoisted(() => ({ failOnce: false }));
vi.mock('../../hooks/useApp.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/useApp.ts')>();
  return {
    ...actual,
    documentImportRevision: () => {
      if (earlyRead.failOnce) {
        earlyRead.failOnce = false;
        throw new Error('the import revision could not be read');
      }
      return actual.documentImportRevision();
    },
  };
});
vi.mock('../display-backing.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../display-backing.ts')>();
  return {
    ...actual,
    retryDisplayBacking: () => {
      if (display.failRetry) throw new Error('display retry failed');
      actual.retryDisplayBacking();
    },
  };
});
// The staged canvases settle by hand when asked to: a layout effect drains them after the photo is already published.
const staging = vi.hoisted(() => ({
  hold: false,
  fail: false,
  unfreed: false,
  /** The held settlement ends in doubt (a canvas that could not be confirmed freed), as `document-surfaces` reports it. */
  doubt: false,
  /** Asking to be told when the canvases settle throws, as if the staged surfaces could not take the callback. */
  throwOnRegister: false,
  /** Classifying a failure throws: the first thing the refusal path does, so its cleanup never runs. */
  throwOnClassify: false,
  waiting: [] as Array<() => void>,
  runs: [] as Array<() => void>,
  /** Called once the canvases are staged and before the add goes on: something that happens during staging. */
  afterStaged: null as null | (() => void),
}));
vi.mock('../../util/document-surfaces.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/document-surfaces.ts')>();
  return {
    ...actual,
    leftSurfacesUnfreed: (error: unknown) => {
      if (staging.throwOnClassify) throw new Error('could not classify the failure');
      return staging.unfreed || actual.leftSurfacesUnfreed(error);
    },
    prepareDocumentSurfaces: (...args: Parameters<typeof actual.prepareDocumentSurfaces>) => {
      if (staging.fail) throw new Error('no second canvas');
      const staged = actual.prepareDocumentSurfaces(...args);
      staging.afterStaged?.();
      if (!staging.hold) return staged;
      return {
        ...staged,
        whenSettled: (run: () => void, onUnfreed?: () => void) => {
          if (staging.throwOnRegister) throw new Error('cannot register for settlement');
          staging.runs.push(run);
          staging.waiting.push(() => (staging.doubt ? onUnfreed?.() : staged.whenSettled(run, onUnfreed)));
        },
      };
    },
  };
});

import {
  type HolderCapability,
  Reservation,
  WorkspaceMemoryLedger,
} from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import {
  acquireHolder,
  reserveForHolder,
  reserveForHolderWithScratch,
} from '../../engine/memory/workspace-holder-lease.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { noteDocumentRequest } from '../../hooks/document-requests.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { disposeDisplayBacking } from '../display-backing.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { pageView } from '../open-physical-scope.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { stubChooser } from './second-photo-chooser.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';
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
  dispatch: ReturnType<typeof useStore>[1];
  owner: ReturnType<typeof useEditorWorkspace>;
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
  const owner = useEditorWorkspace();
  Object.assign(handle, { open, add, store, dispatch, owner });
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('custody-a') })}>Seed A</button>
      <button onClick={add.openPicker}>Add Photo</button>
      <span data-testid="add-busy">{String(add.busy)}</span>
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

/** Whether the admission still holds: a test lapses it to say the user's situation changed while the file was being read. */
const admission = { current: true };
/** Every reservation the stand-in admission granted: one a refused add had to keep charged is failed at the end of the test. */
const granted: Array<{ state: string; fail: () => void }> = [];

function admit(drained: () => void = vi.fn()) {
  const reserved = reserveForHolder(ledger, SECOND.width * SECOND.height * 4);
  if (!reserved.ok) throw new Error('test reservation failed');
  granted.push(reserved.pending);
  let drainSettled = false;
  const outgoing = {
    bytes: { photo: 0, workspace: 0 },
    commit: vi.fn(() => true),
    drain: vi.fn(() => {
      if (!drainSettled) {
        drained();
        drainSettled = true;
      }
      return { ok: true as const };
    }),
    rollback: vi.fn(() => drainSettled),
  };
  return {
    ok: true,
    ...SECOND,
    finalBytes: SECOND.width * SECOND.height * 4,
    peakExtraBytes: 0,
    pending: reserved.pending,
    outgoing,
    scratch: {
      bytes: 100,
      get held() {
        return !drainSettled;
      },
      drained: () => {
        const result = outgoing.drain();
        if (!result.ok) throw new Error('test display charge failed');
      },
    },
    isCurrent: () => admission.current,
    qualifiesDecoded: () => true,
  };
}

/** Whether the custody is free right now: asks for it and gives it straight back, so asking changes nothing. */
function isFree() {
  const taken = handle.open.reserveOpen();
  taken?.release();
  return taken !== null;
}

/**
 * Add Photo makes a new element for every chooser request and takes it out of the page once it is answered or dismissed, so the
 * live one exists only while a chooser is waiting. A test that wants a stale one keeps its own reference.
 */
const liveInput = () => screen.queryByTestId('second-photo-file-input') as HTMLInputElement | null;
const addInput = () => {
  const input = liveInput();
  if (!input) throw new Error('no chooser is waiting');
  return input;
};
const choose = (
  name = 'b.png',
  input: HTMLInputElement = addInput(),
  file: File = new File(['png bytes'], name, { type: 'image/png' })
) => fireEvent.change(input, { target: { files: [file] } });
const dismiss = (input: HTMLInputElement = addInput()) => fireEvent(input, new Event('cancel'));
const addPhoto = () => fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
const settleLayout = () =>
  act(() => {
    for (const settle of staging.waiting.splice(0)) settle();
  });

function mount(element = tree) {
  const view = render(element);
  fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
  return view;
}

/** A photo the decode of which the test holds, so its native step is "running" until the test says otherwise. */
function holdDecode(image: HTMLImageElement = document.createElement('img')) {
  let finish!: (value: { fileName: string; image: HTMLImageElement }) => void;
  vi.mocked(loadDocumentFile).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  return () => act(async () => finish({ fileName: 'b.png', image }));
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

/** Past the life of a passing message, which must be on fake timers before the message is made. */
const outliveMessage = () => act(async () => void (await vi.advanceTimersByTimeAsync(8_100)));

/** Nothing is left that could give the custody back, so the warning to reload stays, with no button to put it away. */
async function expectReloadWarningToStay() {
  await outliveMessage();
  const warning = screen.getByText(/could not be confirmed freed/).parentElement!;
  expect(within(warning).queryByRole('button')).toBeNull();
}

const liveDocumentId = () => handle.store.getCurrentState().documentId;
const busy = () => screen.getByTestId('add-busy');

/** One whole add, from the click to the published photo, with the native steps held until the test lets them end. */
async function addUntilPublished(name = 'b.png', image?: HTMLImageElement) {
  const finishDecode = holdDecode(image);
  const finishBitmap = holdBitmap();
  addPhoto();
  choose(name);
  await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
  await finishDecode();
  await waitFor(() => expect(globalThis.createImageBitmap).toHaveBeenCalledOnce());
  await finishBitmap();
  await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
}

beforeEach(() => {
  ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  vi.mocked(loadDocumentFile).mockReset();
  admissionMock.reserve.mockReset();
  admissionMock.reserve.mockImplementation(async () => admit());
  admission.current = true;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async () => ({ ...SECOND, close: vi.fn() }) as unknown as ImageBitmap)
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  // A layout drain the test left waiting would leave canvases charged, and the ledger refuses to be reset over them.
  act(() => {
    for (const settle of staging.waiting.splice(0)) settle();
  });
  staging.hold = false;
  staging.fail = false;
  staging.unfreed = false;
  staging.doubt = false;
  staging.throwOnRegister = false;
  staging.throwOnClassify = false;
  staging.afterStaged = null;
  custodyPort.lapsed = false;
  display.failRetry = false;
  earlyRead.failOnce = false;
  staging.runs.length = 0;
  for (const reservation of held.splice(0)) reservation.release();
  cleanup();
  for (const pending of granted.splice(0)) if (pending.state === 'pending') pending.fail();
  disposeDisplayBacking();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('Open holds the custody when Add Photo is asked', () => {
  it('refuses the picker before the chooser, the busy flag or any other change, though the ledger has bytes to spare', () => {
    mount();
    const opening = handle.open.reserveOpen();
    expect(opening).not.toBeNull();
    held.push(opening!);
    const click = stubChooser();

    addPhoto();

    expect(click).not.toHaveBeenCalled();
    // No chooser was made: there is no element a file could arrive on.
    expect(liveInput()).toBeNull();
    expect(busy()).toHaveTextContent('false');
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 0, openReservations: 0 });
    // The refused command took nothing and ended nothing: Open's hold is still the custody.
    expect(isFree()).toBe(false);
  });

  it('serves the picker once Open has given its hold back', () => {
    mount();
    const opening = handle.open.reserveOpen()!;
    const click = stubChooser();
    addPhoto();
    expect(click).not.toHaveBeenCalled();

    opening.release();
    addPhoto();

    expect(click).toHaveBeenCalledOnce();
    expect(busy()).toHaveTextContent('true');
  });
});

describe('Add Photo holds the custody when Open is asked', () => {
  it('takes it before the chooser opens, and refuses Open outright while the picker is up', async () => {
    mount();
    let freeAtChooser: boolean | undefined;
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {
      // By the time the chooser is asked for, the custody is already Add's.
      freeAtChooser = isFree();
    });

    addPhoto();

    expect(click).toHaveBeenCalledOnce();
    expect(freeAtChooser).toBe(false);
    expect(isFree()).toBe(false);
    // A whole Open command is refused the same way: no picker, no decode, nothing asked.
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    expect(loadDocumentFile).not.toHaveBeenCalled();
  });

  it('gives the custody back when the picker is dismissed with no file, by cancel or by an empty choice', () => {
    mount();
    stubChooser();

    addPhoto();
    expect(isFree()).toBe(false);
    dismiss();
    expect(isFree()).toBe(true);
    expect(liveInput()).toBeNull();

    addPhoto();
    expect(isFree()).toBe(false);
    fireEvent.change(addInput(), { target: { files: [] } });
    expect(isFree()).toBe(true);
    expect(liveInput()).toBeNull();
    expect(busy()).toHaveTextContent('false');
  });

  it('gives the custody back when the chooser cannot be opened, and leaves no element behind', () => {
    mount();
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {
      throw new Error('no chooser');
    });

    addPhoto();

    expect(busy()).toHaveTextContent('false');
    expect(isFree()).toBe(true);
    expect(liveInput()).toBeNull();
  });
});

describe('every chooser is its own request', () => {
  it('offers no element outside a request, and takes it away when the photo is chosen', async () => {
    mount();
    stubChooser();
    expect(liveInput()).toBeNull();

    addPhoto();
    expect(liveInput()).not.toBeNull();
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();
    choose();
    // Taken out of service at once, before anything is decoded.
    expect(liveInput()).toBeNull();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();
    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    expect(liveInput()).toBeNull();
  });

  it('lets a late cancel of a chooser that already produced its photo end nothing: the add, the busy flag and the custody stay', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();
    addPhoto();
    const answered = addInput();
    choose('b.png', answered);
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());

    dismiss(answered);

    expect(busy()).toHaveTextContent('true');
    expect(isFree()).toBe(false);
    // The refusal names the photo being decoded, which the hold became when its file was chosen.
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    expect(await screen.findByText(/"b\.png" is still being opened/)).toBeInTheDocument();
    expect(loadDocumentFile).toHaveBeenCalledOnce();

    await finishDecode();
    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    await waitFor(() => expect(isFree()).toBe(true));
    expect(busy()).toHaveTextContent('false');
  });

  it('starts no second decode when the same chooser answers twice, and says nothing about it', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();
    addPhoto();
    const answered = addInput();
    choose('b.png', answered);
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());

    choose('c.png', answered);

    expect(loadDocumentFile).toHaveBeenCalledOnce();
    expect(admissionMock.reserve).toHaveBeenCalledOnce();
    expect(screen.queryByRole('status')).toBeNull();
    expect(busy()).toHaveTextContent('true');
    await finishDecode();
    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    await waitFor(() => expect(isFree()).toBe(true));
    // Exactly one photo was added: the repeated answer never reached the admission.
    expect(admissionMock.reserve).toHaveBeenCalledOnce();
  });

  it('cannot let a dismissed chooser consume the hold of the next request, by change or by cancel', async () => {
    mount();
    stubChooser();
    addPhoto();
    const old = addInput();
    dismiss(old);
    expect(isFree()).toBe(true);

    addPhoto();
    const fresh = addInput();
    expect(fresh).not.toBe(old);
    expect(isFree()).toBe(false);

    // The old chooser's late events: neither a file nor a cancel is the new request's.
    choose('late.png', old);
    dismiss(old);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    expect(isFree()).toBe(false);
    expect(busy()).toHaveTextContent('true');
    expect(liveInput()).toBe(fresh);

    // The new request is still answerable, and starts its own decode.
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();
    choose('b.png', fresh);
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();
    await finishBitmap();
    await waitFor(() => expect(liveDocumentId()).not.toBe('custody-a'));
    await waitFor(() => expect(isFree()).toBe(true));
  });
});

describe('the custody is physical: it ends when the decode has settled, not when the command is cancelled', () => {
  it('ends the custody only after the native bitmap step and the publication, not when the loader returns', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();
    const finishBitmap = holdBitmap();

    addPhoto();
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
    await waitFor(() => expect(busy()).toHaveTextContent('false'));
    expect(isFree()).toBe(true);
  });

  it('gives the custody back when the decode fails, and the photo that was open stays', async () => {
    mount();
    stubChooser();
    vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('cannot decode that file'));

    addPhoto();
    expect(isFree()).toBe(false);
    choose();

    expect(await screen.findByText(/cannot decode that file/)).toBeInTheDocument();
    expect(liveDocumentId()).toBe('custody-a');
    expect(isFree()).toBe(true);
  });

  it('gives the custody back when the admission refuses the file', async () => {
    mount();
    stubChooser();
    admissionMock.reserve.mockResolvedValueOnce({ ok: false, message: 'over the reviewed envelope' });

    addPhoto();
    expect(isFree()).toBe(false);
    choose();

    expect(await screen.findByText(/over the reviewed envelope/)).toBeInTheDocument();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(isFree()).toBe(true);
  });

  it.each([
    [
      'throws',
      () => {
        throw new Error('injected outgoing commit fault');
      },
    ],
    ['returns false', () => false],
  ])('keeps accepted B adopted and holds memory custody when A accounting commit %s', async (_outcome, commit) => {
    mount();
    stubChooser();
    const drained = vi.fn();
    const adopt = vi.spyOn(handle.store, 'adoptLayerBitmaps');
    admissionMock.reserve.mockImplementationOnce(async () => {
      const grant = admit(drained);
      return {
        ...grant,
        outgoing: {
          ...grant.outgoing,
          commit: vi.fn(commit),
        },
      };
    });

    await addUntilPublished();

    expect(await screen.findByRole('status')).toHaveTextContent(/memory accounting could not be committed/);
    expect(adopt).toHaveBeenCalledOnce();
    expect(liveDocumentId()).not.toBe('custody-a');
    expect(drained).not.toHaveBeenCalled();
    expect(isFree()).toBe(false);
  });

  it('keeps open custody when outgoing commit and staged-surface settlement are both uncertain', async () => {
    mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubChooser();
    staging.hold = true;
    staging.doubt = true;
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => {
      const grant = admit(drained);
      return {
        ...grant,
        outgoing: { ...grant.outgoing, commit: vi.fn(() => false) },
      };
    });

    await addUntilPublished();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));
    vi.spyOn(pageView(), 'hasUnsettledMemory').mockReturnValue(true);
    await settleLayout();

    expect(await screen.findByRole('status')).toHaveTextContent(/memory accounting could not be committed/);
    expect(screen.getByRole('status')).toHaveTextContent(/could not be confirmed freed/);
    expect(drained).not.toHaveBeenCalled();
    expect(liveDocumentId()).not.toBe('custody-a');
    expect(isFree()).toBe(false);
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    addPhoto();
    expect(liveInput()).toBeNull();
    await expectReloadWarningToStay();
  });
});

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

describe('the custody ends with the physical drain, not with the published photo', () => {
  it('holds it through a delayed layout drain with ample bytes, refusing Open and a new Add until it is confirmed', async () => {
    mount();
    const click = stubChooser();
    staging.hold = true;
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));

    await addUntilPublished();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));

    // The photo is published and the add is idle, but its staged canvases are not yet confirmed freed.
    expect(busy()).toHaveTextContent('false');
    expect(drained).not.toHaveBeenCalled();
    expect(ledger.snapshot().availableBytes).toBeGreaterThan(BUDGET / 2);
    expect(isFree()).toBe(false);
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    addPhoto();
    expect(click).toHaveBeenCalledOnce();
    expect(admissionMock.reserve).toHaveBeenCalledOnce();
    expect((await screen.findAllByText(NOTICE)).length).toBeGreaterThan(0);

    await settleLayout();

    expect(drained).toHaveBeenCalledOnce();
    expect(isFree()).toBe(true);
    // A fresh request is served now.
    addPhoto();
    expect(click).toHaveBeenCalledTimes(2);
    expect(busy()).toHaveTextContent('true');
    dismiss();
  });

  it('lets an old drain run again end nothing of a newer holder', async () => {
    mount();
    stubChooser();
    staging.hold = true;
    await addUntilPublished();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));
    await settleLayout();
    expect(isFree()).toBe(true);

    const newer = handle.open.reserveOpen();
    expect(newer).not.toBeNull();
    held.push(newer!);
    // The old add's drain callback fires again, late: its token is spent.
    act(() => staging.runs[0]());

    expect(isFree()).toBe(false);
    newer!.release();
    expect(isFree()).toBe(true);
  });

  it('keeps the custody and tells the user when the scratch cannot be handed back, without undoing the accepted photo', async () => {
    mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubChooser();
    staging.hold = true;
    admissionMock.reserve.mockImplementationOnce(async () =>
      admit(() => {
        throw new Error('release failed');
      })
    );
    await addUntilPublished();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));

    await settleLayout();

    expect(await screen.findByRole('status')).toHaveTextContent(/could not be confirmed freed/);
    expect(liveDocumentId()).not.toBe('custody-a');
    expect(isFree()).toBe(false);
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    addPhoto();
    expect(liveInput()).toBeNull();
    await expectReloadWarningToStay();
  });

  it('keeps the custody and tells the user when the staged canvases cannot be confirmed freed, without undoing the accepted photo', async () => {
    mount();
    stubChooser();
    staging.hold = true;
    staging.doubt = true;
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));
    await addUntilPublished();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));

    await settleLayout();

    expect(await screen.findByRole('status')).toHaveTextContent(/could not be confirmed freed/);
    // The scratch is not handed back over canvases that may still be charged.
    expect(drained).not.toHaveBeenCalled();
    expect(liveDocumentId()).not.toBe('custody-a');
    expect(isFree()).toBe(false);
  });

  it('lets the warning pass like any message when a later command can still free the staged canvases', async () => {
    mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubChooser();
    staging.hold = true;
    staging.doubt = true;
    // Refused once its canvases are staged, which then report themselves unfreed with their retirement still on the page.
    staging.afterStaged = () => {
      admission.current = false;
    };
    const finishDecode = holdDecode();
    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));
    vi.spyOn(pageView(), 'hasUnsettledMemory').mockReturnValue(true);
    await settleLayout();

    expect(await screen.findByRole('status')).toHaveTextContent(/could not be confirmed freed/);
    expect(isFree()).toBe(true);
    await outliveMessage();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('does not let a failed display-backing retry decide the custody: the scratch was handed back and the canvases are freed', async () => {
    mount();
    stubChooser();
    staging.hold = true;
    display.failRetry = true;
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));
    await addUntilPublished();
    await waitFor(() => expect(staging.waiting).toHaveLength(1));

    await settleLayout();

    expect(drained).toHaveBeenCalledOnce();
    expect(isFree()).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('keeps the custody when a bitmap that was never adopted will not close, and says why next to the refusal', async () => {
    mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubChooser();
    const finishDecode = holdDecode();
    vi.mocked(globalThis.createImageBitmap).mockResolvedValueOnce({
      width: 9,
      height: 9,
      close: () => {
        throw new Error('close failed');
      },
    } as unknown as ImageBitmap);

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/did not match its PNG header/);
    expect(status).toHaveTextContent(/could not be confirmed freed/);
    expect(liveDocumentId()).toBe('custody-a');
    expect(isFree()).toBe(false);
    await expectReloadWarningToStay();
  });

  it('keeps the custody when staging fails and a staged canvas cannot be freed', async () => {
    mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubChooser();
    staging.fail = true;
    staging.unfreed = true;
    const finishDecode = holdDecode();
    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/no second canvas/);
    expect(status).toHaveTextContent(/could not be confirmed freed/);
    expect(isFree()).toBe(false);
    await expectReloadWarningToStay();
  });

  it('gives the custody back when staging fails but nothing it staged is left', async () => {
    mount();
    stubChooser();
    staging.fail = true;
    const finishDecode = holdDecode();
    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();

    expect(await screen.findByRole('status')).toHaveTextContent(/no second canvas/);
    await waitFor(() => expect(isFree()).toBe(true));
    expect(screen.getByRole('status')).not.toHaveTextContent(/could not be confirmed freed/);
  });
});

describe('a fault after the work began is memory not known to be gone, not "nothing started"', () => {
  /** An image whose Nth detach of its source throws: the first is the add's own, the second the one every exit makes. */
  function imageFailingOn(...calls: number[]) {
    const image = document.createElement('img');
    let count = 0;
    image.removeAttribute = vi.fn(() => {
      if (calls.includes(++count)) throw new Error('detach failed');
    });
    return image;
  }

  /** Accepted, but not known to be physically gone: the photo stays, the user is told, and nothing else may start. */
  async function expectHeldAfterAccepted(drained: ReturnType<typeof vi.fn>) {
    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/could not be confirmed freed/);
    expect(status).not.toHaveTextContent(/could not be added/);
    expect(liveDocumentId()).not.toBe('custody-a');
    // The scratch is not credited over memory that may still be charged.
    expect(drained).not.toHaveBeenCalled();
    expect(isFree()).toBe(false);
    await expect(handle.open.openLoadImageDialog()).resolves.toBeNull();
    addPhoto();
    expect(liveInput()).toBeNull();
  }

  it('keeps the custody and the accepted photo when the final detach of the decoded image throws', async () => {
    mount();
    stubChooser();
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));

    await addUntilPublished('b.png', imageFailingOn(2));

    await expectHeldAfterAccepted(drained);
  });

  it('keeps the custody and the accepted photo when asking to be told of the canvases throws', async () => {
    mount();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    stubChooser();
    staging.hold = true;
    staging.throwOnRegister = true;
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));

    await addUntilPublished();

    await expectHeldAfterAccepted(drained);
    await expectReloadWarningToStay();
  });

  it('gives the custody back when only the first detach throws, since the final one then succeeds and the refusal is complete', async () => {
    mount();
    stubChooser();
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));
    const finishDecode = holdDecode(imageFailingOn(1));

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();

    expect(await screen.findByRole('status')).toHaveTextContent(/detach failed/);
    expect(liveDocumentId()).toBe('custody-a');
    await waitFor(() => expect(isFree()).toBe(true));
    expect(drained).toHaveBeenCalledOnce();
  });

  it('keeps the custody, with the refusal and the notice together, when every detach throws', async () => {
    mount();
    stubChooser();
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));
    const finishDecode = holdDecode(imageFailingOn(1, 2));

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/detach failed/);
    expect(status).toHaveTextContent(/could not be confirmed freed/);
    expect(liveDocumentId()).toBe('custody-a');
    expect(drained).not.toHaveBeenCalled();
    expect(isFree()).toBe(false);
  });

  it('keeps the custody and says why when the document charge cannot be held back for a refused photo', async () => {
    mount();
    stubChooser();
    const hold = vi.spyOn(getAssetRegistry(), 'holdDocumentReleases').mockImplementation(() => {
      throw new Error('hold failed');
    });
    const dispose = vi.spyOn(getAssetRegistry(), 'disposeDocument');
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));
    const finishDecode = holdDecode();

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    // Text being composed makes the add decline the photo after the ledger adopted it: a refusal with a charged document.
    fireEvent.compositionStart(document.body);
    try {
      await finishDecode();
      await waitFor(() => expect(hold).toHaveBeenCalled());
      const status = await screen.findByRole('status');
      expect(status).toHaveTextContent(/could not be confirmed freed/);
      expect(liveDocumentId()).toBe('custody-a');
      // Not disposed: that would credit the document before the rest is known to be gone.
      expect(dispose).not.toHaveBeenCalled();
      expect(drained).not.toHaveBeenCalled();
      expect(isFree()).toBe(false);
    } finally {
      fireEvent.compositionEnd(document.body);
      // The charge the add kept is the test's to clear, with the registry working again.
      const charged = hold.mock.calls[0]?.[0];
      hold.mockRestore();
      if (charged) getAssetRegistry().disposeDocument(charged);
    }
  });

  it('keeps the custody when the refusal path itself throws before its cleanup ran, and does not call the add undone', async () => {
    mount();
    stubChooser();
    staging.throwOnClassify = true;
    const attach = vi.spyOn(getAssetRegistry(), 'attachDocumentRelease');
    const drained = vi.fn();
    admissionMock.reserve.mockImplementationOnce(async () => admit(drained));
    const finishDecode = holdDecode();

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    // Text being composed makes the add decline the photo after the ledger adopted it, which is what sends it down the refusal path.
    fireEvent.compositionStart(document.body);
    try {
      await finishDecode();

      const status = await screen.findByRole('status');
      expect(status).toHaveTextContent(/could not be confirmed freed/);
      expect(status).not.toHaveTextContent(/could not be added/);
      expect(drained).not.toHaveBeenCalled();
      expect(isFree()).toBe(false);
      expect(busy()).toHaveTextContent('false');
    } finally {
      fireEvent.compositionEnd(document.body);
      staging.throwOnClassify = false;
      // The charge the add kept (its cleanup never ran) is the test's to clear.
      const charged = attach.mock.calls[0]?.[0];
      attach.mockRestore();
      if (charged) getAssetRegistry().disposeDocument(charged);
    }
  });

  it('returns the slot when a read made before any memory was asked for throws, and a normal add is served after', async () => {
    mount();
    stubChooser();
    earlyRead.failOnce = true;

    addPhoto();
    choose();

    expect(await screen.findByRole('status')).toHaveTextContent(/could not be added/);
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    await waitFor(() => expect(isFree()).toBe(true));
    expect(busy()).toHaveTextContent('false');

    await addUntilPublished('c.png');
    await waitFor(() => expect(isFree()).toBe(true));
  });
});

describe('the loader is asked, before each step that starts native work, whether this add is still the live one', () => {
  /** A real, valid PNG (header, IEND): had the add still been wanted, the loader would go on to the native image. */
  function pngFile(name = 'b.png') {
    const bytes = new Uint8Array(45);
    const view = new DataView(bytes.buffer);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    view.setUint32(8, 13);
    bytes.set([0x49, 0x48, 0x44, 0x52], 12);
    view.setUint32(16, SECOND.width);
    view.setUint32(20, SECOND.height);
    bytes.set([8, 6, 0, 0, 0], 24);
    view.setUint32(29, crc32(bytes, 12, 29));
    view.setUint32(33, 0);
    bytes.set([0x49, 0x45, 0x4e, 0x44], 37);
    view.setUint32(41, crc32(bytes, 37, 41));
    return new File([bytes], name, { type: 'image/png' });
  }

  /** Runs the real loader on the file Add made, with its first read held, and counts everything native it could start. */
  async function heldPreflight() {
    const actual = await vi.importActual<typeof import('../image-load-save-utils.ts')>('../image-load-save-utils.ts');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const createUrl = vi.fn(() => 'blob:never');
    const originals = {
      create: Object.getOwnPropertyDescriptor(URL, 'createObjectURL'),
      revoke: Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL'),
    };
    Object.defineProperty(URL, 'createObjectURL', { value: createUrl, configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: vi.fn(), configurable: true, writable: true });
    onTestFinished(() => {
      for (const [name, original] of [
        ['createObjectURL', originals.create],
        ['revokeObjectURL', originals.revoke],
      ] as const) {
        if (original) Object.defineProperty(URL, name, original);
        else delete (URL as unknown as Record<string, unknown>)[name];
      }
    });
    const source = vi.spyOn(HTMLImageElement.prototype, 'src', 'set');
    vi.mocked(loadDocumentFile).mockImplementationOnce((file, options) => {
      const realSlice = file.slice.bind(file);
      let sniffed = false;
      vi.spyOn(file, 'slice').mockImplementation((start, end, type) => {
        const part = realSlice(start, end, type);
        if (sniffed) return part;
        sniffed = true;
        // The first read, the header sniff, does not return until the test says so.
        return { arrayBuffer: async () => (await gate, part.arrayBuffer()) } as unknown as Blob;
      });
      return actual.loadDocumentFile(file, options);
    });
    return { release: () => act(async () => release()), createUrl, source };
  }

  it('stops before any native image when the admission lapses while the file is being sniffed, and a fresh add is served', async () => {
    mount();
    const click = stubChooser();
    const { release, createUrl, source } = await heldPreflight();
    const before = ledger.snapshot();

    addPhoto();
    choose('b.png', addInput(), pngFile());
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    admission.current = false;
    await release();

    expect(await screen.findByRole('status')).toHaveTextContent(/superseded/);
    expect(createUrl).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    await waitFor(() => expect(isFree()).toBe(true));
    // The exact prior charge: whatever the refused add took, it gave back.
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: before.liveBytes,
      unmaterializedBytes: before.unmaterializedBytes,
      openReservations: before.openReservations,
    });
    expect(liveDocumentId()).toBe('custody-a');

    admission.current = true;
    addPhoto();
    expect(click).toHaveBeenCalledTimes(2);
    expect(busy()).toHaveTextContent('true');
    dismiss();
  });

  it('stops before any native image, in the loader itself, when the custody lapses while the file is being sniffed', async () => {
    mount();
    const click = stubChooser();
    const { release, createUrl, source } = await heldPreflight();
    const before = ledger.snapshot();

    addPhoto();
    choose('b.png', addInput(), pngFile());
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    custodyPort.lapsed = true;
    await release();

    // The real loader refuses at its own next question, with its own words, and starts nothing native.
    expect(await screen.findByRole('status')).toHaveTextContent(/superseded/);
    expect(createUrl).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    custodyPort.lapsed = false;
    await waitFor(() => expect(isFree()).toBe(true));
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: before.liveBytes,
      unmaterializedBytes: before.unmaterializedBytes,
      openReservations: before.openReservations,
    });
    expect(liveDocumentId()).toBe('custody-a');
    addPhoto();
    expect(click).toHaveBeenCalledTimes(2);
    dismiss();
  });

  it('stops before any native image when Add Photo is torn down while the file is being sniffed', async () => {
    render(
      <FileProvider>
        <StoreProvider>
          <WorkspaceProvider>
            <FileProbe />
            <SwitchableAdd />
          </WorkspaceProvider>
        </StoreProvider>
      </FileProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    stubChooser();
    const { release, createUrl, source } = await heldPreflight();
    const before = ledger.snapshot();

    addPhoto();
    choose('b.png', addInput(), pngFile());
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    act(() => handle.hide());
    // Teardown does not free the custody: the file is still being read.
    expect(isFree()).toBe(false);
    await release();

    await waitFor(() => expect(isFree()).toBe(true));
    expect(createUrl).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: before.liveBytes,
      unmaterializedBytes: before.unmaterializedBytes,
      openReservations: before.openReservations,
    });
  });

  it('hands the loader a predicate bound to this operation and its admission, whatever the loader does with it', async () => {
    mount();
    stubChooser();
    let wanted: (() => boolean) | undefined;
    let fail!: (error: Error) => void;
    vi.mocked(loadDocumentFile).mockImplementationOnce((_file, options) => {
      wanted = options?.isWanted;
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    });

    addPhoto();
    choose();
    await waitFor(() => expect(wanted).toBeDefined());
    expect(wanted!()).toBe(true);
    admission.current = false;
    expect(wanted!()).toBe(false);
    admission.current = true;
    expect(wanted!()).toBe(true);

    await act(async () => fail(new Error('stopped')));
    await waitFor(() => expect(isFree()).toBe(true));
  });

  it('hands it a predicate that turns false when Add Photo is torn down', async () => {
    render(
      <FileProvider>
        <StoreProvider>
          <WorkspaceProvider>
            <FileProbe />
            <SwitchableAdd />
          </WorkspaceProvider>
        </StoreProvider>
      </FileProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    stubChooser();
    let wanted: (() => boolean) | undefined;
    let fail!: (error: Error) => void;
    vi.mocked(loadDocumentFile).mockImplementationOnce((_file, options) => {
      wanted = options?.isWanted;
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    });

    addPhoto();
    choose();
    await waitFor(() => expect(wanted).toBeDefined());
    expect(wanted!()).toBe(true);
    act(() => handle.hide());
    expect(wanted!()).toBe(false);

    await act(async () => fail(new Error('stopped')));
    await waitFor(() => expect(isFree()).toBe(true));
  });
});

describe('Add Photo goes away alone, with the file provider staying', () => {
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
    stubChooser();
    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);

    act(() => handle.hide());

    expect(isFree()).toBe(true);
  });

  it('keeps the custody of a decode that is running when Add Photo goes away, until that decode has settled', async () => {
    render(alone);
    fireEvent.click(screen.getByRole('button', { name: 'Seed A' }));
    stubChooser();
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
    stubChooser();

    fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
    expect(isFree()).toBe(false);
    dismiss();

    expect(isFree()).toBe(true);
  });
});

// The custody's lapse is injected as the exact interface (`isLive`), because in a mount the lane cannot be torn down without Add
// Photo going with it, which ends the operation first; the real lane's own `isLive` is covered with the lane and with Recover.
describe('a photo is added only while its custody and its session are as they were picked (PEWORK-1672)', () => {
  /** The admission, held until the test lets it answer: the add is "waiting for memory". */
  function holdAdmission() {
    let answer!: () => void;
    admissionMock.reserve.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = () => resolve(admit());
        })
    );
    return () => act(async () => answer());
  }

  /** The native bitmap, held, with its `close` visible: a photo refused after it exists must close it. */
  function holdVisibleBitmap() {
    const bitmap = { ...SECOND, close: vi.fn() } as unknown as ImageBitmap;
    let finish!: () => void;
    vi.mocked(globalThis.createImageBitmap).mockReturnValueOnce(
      new Promise<ImageBitmap>((resolve) => {
        finish = () => resolve(bitmap);
      })
    );
    return { bitmap, finish: () => act(async () => finish()) };
  }

  const replaceDocument = () =>
    // A change that lands while the add's custody is decoding, made as that custody (PEWORK-1749: the Store refuses anyone else).
    act(() => {
      asDecodingOwner(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('custody-elsewhere') }));
    });

  /** What a refused add must leave: the ledger as it was, no photo, the custody free again and no second native step. */
  async function expectRefusedAlone(before: ReturnType<WorkspaceMemoryLedger['snapshot']>, documentId = 'custody-a') {
    await waitFor(() => expect(isFree()).toBe(true));
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: before.liveBytes,
      unmaterializedBytes: before.unmaterializedBytes,
      openReservations: before.openReservations,
    });
    expect(liveDocumentId()).toBe(documentId);
  }

  it('starts nothing at all when the custody had already lapsed by the time the file arrived', async () => {
    mount();
    stubChooser();
    const before = ledger.snapshot();

    addPhoto();
    custodyPort.lapsed = true;
    choose();

    expect(await screen.findByRole('status')).toHaveTextContent(/became unavailable/);
    expect(admissionMock.reserve).not.toHaveBeenCalled();
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    custodyPort.lapsed = false;
    await expectRefusedAlone(before);
  });

  it('starts no read and no native image when the custody lapses while the admission is answering', async () => {
    mount();
    stubChooser();
    const answer = holdAdmission();
    const before = ledger.snapshot();

    addPhoto();
    choose();
    await waitFor(() => expect(admissionMock.reserve).toHaveBeenCalledOnce());
    custodyPort.lapsed = true;
    await answer();

    expect(await screen.findByRole('status')).toHaveTextContent(/became unavailable/);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    custodyPort.lapsed = false;
    await expectRefusedAlone(before);
  });

  it('starts no native image when the custody lapses while the file is being read, and the loader is told it is not wanted from then on', async () => {
    mount();
    stubChooser();
    let wanted: (() => boolean) | undefined;
    let finish!: (value: { fileName: string; image: HTMLImageElement }) => void;
    vi.mocked(loadDocumentFile).mockImplementationOnce((_file, options) => {
      wanted = options?.isWanted;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    const before = ledger.snapshot();

    addPhoto();
    choose();
    await waitFor(() => expect(wanted).toBeDefined());
    expect(wanted!()).toBe(true);
    custodyPort.lapsed = true;
    expect(wanted!()).toBe(false);
    // It never turns true again, so a producer that was refused is not revived by a later read.
    custodyPort.lapsed = false;
    expect(wanted!()).toBe(false);
    await act(async () => finish({ fileName: 'b.png', image: document.createElement('img') }));

    expect(await screen.findByRole('status')).toHaveTextContent(/became unavailable/);
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    await expectRefusedAlone(before);
  });

  it('closes the native bitmap and publishes nothing when the custody lapses while it is being made', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();
    const { bitmap, finish } = holdVisibleBitmap();
    const before = ledger.snapshot();
    const staged = vi.fn();
    staging.afterStaged = staged;

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();
    await waitFor(() => expect(globalThis.createImageBitmap).toHaveBeenCalledOnce());
    custodyPort.lapsed = true;
    await finish();

    expect(await screen.findByRole('status')).toHaveTextContent(/became unavailable/);
    expect(bitmap.close).toHaveBeenCalledOnce();
    // Refused where the bitmap returns, before any canvas is staged for a photo nobody wants.
    expect(staged).not.toHaveBeenCalled();
    custodyPort.lapsed = false;
    await expectRefusedAlone(before);
  });

  it('refuses at the last look, closes its bitmap and gives its charge back, when the custody lapses during staging', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();
    const { bitmap, finish } = holdVisibleBitmap();
    const before = ledger.snapshot();
    staging.afterStaged = () => {
      custodyPort.lapsed = true;
    };

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    await finishDecode();
    await waitFor(() => expect(globalThis.createImageBitmap).toHaveBeenCalledOnce());
    await finish();

    expect(await screen.findByRole('status')).toHaveTextContent(/became unavailable/);
    expect(bitmap.close).toHaveBeenCalledOnce();
    custodyPort.lapsed = false;
    await expectRefusedAlone(before);
  });

  it('refuses a photo whose active document changed during the admission, before any read starts', async () => {
    mount();
    stubChooser();
    const answer = holdAdmission();
    const before = ledger.snapshot();

    addPhoto();
    choose();
    await waitFor(() => expect(admissionMock.reserve).toHaveBeenCalledOnce());
    replaceDocument();
    await answer();

    expect(await screen.findByRole('status')).toHaveTextContent(/active photo changed/);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    await waitFor(() => expect(isFree()).toBe(true));
    expect(ledger.snapshot()).toMatchObject({ openReservations: before.openReservations });
    expect(liveDocumentId()).toBe('custody-elsewhere');
  });

  it('starts no native image for a photo whose active document changed while the file was being read', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    replaceDocument();
    await finishDecode();

    expect(await screen.findByRole('status')).toHaveTextContent(/active photo changed/);
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    await waitFor(() => expect(isFree()).toBe(true));
    expect(liveDocumentId()).toBe('custody-elsewhere');
  });

  it('says another open was asked when a request was counted meanwhile, and starts no native image', async () => {
    mount();
    stubChooser();
    const finishDecode = holdDecode();

    addPhoto();
    choose();
    await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
    noteDocumentRequest();
    await finishDecode();

    expect(await screen.findByRole('status')).toHaveTextContent(/Another open or new image was started/);
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    await waitFor(() => expect(isFree()).toBe(true));
    expect(liveDocumentId()).toBe('custody-a');
  });

  it('serves a fresh add once the refused one has been physically settled', async () => {
    mount();
    stubChooser();
    const answer = holdAdmission();

    addPhoto();
    choose();
    await waitFor(() => expect(admissionMock.reserve).toHaveBeenCalledOnce());
    custodyPort.lapsed = true;
    await answer();
    await screen.findByRole('status');
    custodyPort.lapsed = false;
    await waitFor(() => expect(isFree()).toBe(true));

    await addUntilPublished();
    expect(liveDocumentId()).not.toBe('custody-a');
  });
});

describe('a successful reservation whose grant lacks the outgoing receipt is still settled (PEWORK-2035)', () => {
  const BYTES = SECOND.width * SECOND.height * 4;
  const SIBLING = 16;

  /** A grant with real ledger reservations and no `outgoing`, which `reserveSecondPhotoOpen` never leaves out when asked. */
  function admitWithoutOutgoing(withScratch: boolean, failure?: Error) {
    const reserved = withScratch
      ? reserveForHolderWithScratch(ledger, BYTES, 100)
      : { ...reserveForHolder(ledger, BYTES), scratch: undefined };
    if (!('pending' in reserved)) throw new Error('test reservation failed');
    const { pending, scratch } = reserved;
    granted.push(pending);
    if (scratch) teardown.push(() => scratch.drained());
    const fail = vi.fn(() => {
      if (failure) throw failure;
      pending.fail();
    });
    const grant = {
      ok: true,
      ...SECOND,
      finalBytes: BYTES,
      peakExtraBytes: 0,
      pending: {
        get state() {
          return pending.state;
        },
        finalBytes: BYTES,
        peakExtraBytes: 0,
        acquire: pending.acquire,
        fail,
        cancel: pending.cancel,
        drain: pending.drain,
      },
      scratch,
      isCurrent: () => true,
      qualifiesDecoded: () => true,
    };
    admissionMock.reserve.mockResolvedValueOnce(grant);
    return { pending, scratch, fail };
  }

  /** An unrelated holder on the same ledger, which no settlement of the refused photo may give back. */
  function holdSibling() {
    const sibling = acquireHolder(ledger, {}, SIBLING);
    if (!sibling.ok) throw new Error('test sibling failed');
    teardown.push(sibling.lease.release);
    return sibling.lease;
  }
  const teardown: Array<() => void> = [];
  // Runs before the file's own teardown, which refuses to reset a ledger that still holds anything.
  afterEach(() => {
    for (const release of teardown.splice(0)) release();
  });

  it.each([
    ['with', true],
    ['without', false],
  ])('returns the reservation before any decode, %s scratch, and serves a fresh Add', async (_name, withScratch) => {
    mount();
    stubChooser();
    const sibling = holdSibling();
    const before = handle.store.getCurrentState();
    const roster = handle.owner.workspace.getSnapshot().sessions;
    const staged = vi.fn();
    staging.afterStaged = staged;
    const { pending, scratch, fail } = admitWithoutOutgoing(withScratch);

    addPhoto();
    choose();

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/could not be included in the memory reservation/);
    expect(status).not.toHaveTextContent(/could not be confirmed freed/);
    expect(pending.state).toBe('failed');
    expect(fail).toHaveBeenCalledOnce();
    expect(scratch?.held ?? false).toBe(false);
    expect(ledger.snapshot()).toMatchObject({
      liveBytes: SIBLING,
      unmaterializedBytes: 0,
      headroomBytes: 0,
      openReservations: 0,
    });
    expect(sibling.released).toBe(false);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(globalThis.createImageBitmap).not.toHaveBeenCalled();
    expect(staged).not.toHaveBeenCalled();
    expect(liveDocumentId()).toBe('custody-a');
    expect(handle.store.getCurrentState().history).toBe(before.history);
    expect(handle.store.getCurrentState().layers).toBe(before.layers);
    expect(handle.owner.workspace.getSnapshot().sessions).toEqual(roster);
    expect(isFree()).toBe(true);

    await addUntilPublished('c.png');

    expect(staged).toHaveBeenCalledOnce();
    expect(ledger.snapshot()).toMatchObject({ openReservations: 0, unmaterializedBytes: 0 });
    expect(isFree()).toBe(true);
    expect(sibling.released).toBe(false);
  });

  it('keeps the exact charge, the scratch and the custody when the reservation cannot be returned', async () => {
    mount();
    const click = stubChooser();
    const fault = new Error('injected reservation release fault');
    const { pending, scratch, fail } = admitWithoutOutgoing(true, fault);

    addPhoto();
    choose();

    const status = await screen.findByRole('status');
    // The refusal stays first; the memory notice is added after it.
    expect(status).toHaveTextContent(/could not be included in the memory reservation.*could not be confirmed freed/);
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/cleanup failed/), fault);
    expect(fail).toHaveBeenCalledOnce();
    expect(pending.state).toBe('pending');
    expect(scratch?.held).toBe(true);
    expect(ledger.snapshot()).toMatchObject({ unmaterializedBytes: BYTES, headroomBytes: 100, openReservations: 2 });
    expect(isFree()).toBe(false);

    addPhoto();
    expect(click).toHaveBeenCalledOnce();
    expect(admissionMock.reserve).toHaveBeenCalledOnce();
    expect(fail).toHaveBeenCalledOnce();
  });

  it('leaves the ledger alone when the admission refuses with nothing reserved', async () => {
    mount();
    stubChooser();
    const sibling = holdSibling();
    admissionMock.reserve.mockResolvedValueOnce({ ok: false, message: 'over the reviewed envelope' });

    addPhoto();
    choose();

    const status = await screen.findByRole('status');
    expect(status).toHaveTextContent(/over the reviewed envelope/);
    expect(status).not.toHaveTextContent(/could not be confirmed freed/);
    expect(ledger.snapshot()).toMatchObject({ liveBytes: SIBLING, unmaterializedBytes: 0, openReservations: 0 });
    expect(sibling.released).toBe(false);
    expect(isFree()).toBe(true);
  });
});

/**
 * PEWORK-1964. Add is refused after its photo was charged, and its cleanup gives the charge back. With `fault`, that release
 * throws before it reaches the ledger or after. The registry records the throw and reports nothing to Add.
 */
async function refusedAfterTheCharge(fault: 'none' | 'before' | 'after') {
  const materialize = Reservation.prototype.materialize;
  const release = vi.fn();
  let exact: HolderCapability | undefined;
  vi.spyOn(Reservation.prototype, 'materialize').mockImplementation(function (this: Reservation, identity) {
    const issued = materialize.call(this, identity);
    if ((identity as { width?: number }).width !== SECOND.width) return issued;
    exact = issued;
    // The admission lapses as the photo is charged, so Add refuses it on its next look.
    admission.current = false;
    release.mockImplementation(() => {
      if (fault !== 'before') issued.release();
      if (fault !== 'none') throw new Error('injected holder release fault');
    });
    return Object.freeze({ ...issued, release });
  });
  mount();
  stubChooser();
  const charged = ledger.snapshot().liveBytes;
  vi.mocked(loadDocumentFile).mockResolvedValueOnce({ fileName: 'b.png', image: document.createElement('img') });
  addPhoto();
  choose();
  await waitFor(() => expect(release).toHaveBeenCalledOnce());
  await waitFor(() => expect(busy()).toHaveTextContent('false'));
  const stillHeld = ledger.snapshot().liveBytes - charged;
  return { stillHeld, cleanUp: () => exact?.release() };
}

describe('a refused Add whose charge release fails (PEWORK-1964)', () => {
  it('gives the page back after a release that works, and keeps the open photo', async () => {
    const { stillHeld, cleanUp } = await refusedAfterTheCharge('none');
    try {
      expect(stillHeld).toBe(0);
      expect(liveDocumentId()).toBe('custody-a');
      expect(isFree()).toBe(true);
    } finally {
      cleanUp();
    }
  });

  // Whether a repair may give the page back here depends on it being able to tell this from the fault below.
  it('keeps the open photo when the release throws after giving the charge back', async () => {
    const { stillHeld, cleanUp } = await refusedAfterTheCharge('after');
    try {
      expect(stillHeld).toBe(0);
      expect(liveDocumentId()).toBe('custody-a');
    } finally {
      cleanUp();
    }
  });

  // OPEN DEFECT: drop `.fails` as the repair lands.
  it.fails('does not give the page back while the refused photo is still charged', async () => {
    const { stillHeld, cleanUp } = await refusedAfterTheCharge('before');
    try {
      expect(stillHeld > 0 && isFree()).toBe(false);
    } finally {
      cleanUp();
    }
  });

  it('control: the release that fails before its effect does leave the photo charged', async () => {
    const { stillHeld, cleanUp } = await refusedAfterTheCharge('before');
    try {
      expect(stillHeld).toBe(SECOND.width * SECOND.height * 4);
      expect(liveDocumentId()).toBe('custody-a');
    } finally {
      cleanUp();
    }
  });
});
