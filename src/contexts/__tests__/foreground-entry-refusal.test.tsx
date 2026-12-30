// PEWORK-1749 follow-through: while a foreground decode holds the page the input layer refuses a stroke, a drag, a mutating shortcut
// and a tool switch at their entry, the Store announces every write it refuses, and a file chosen beside an open gesture decodes
// nothing: the command admitted first owns the document and the other waits or is refused, never half-admitted.
//
// Fails if: a stroke or shortcut starts while a decode holds the page; a refusal is silent or notices re-render without end; a
// decode starts beside an open gesture; a refused command cancels or discards something on its way out; a lane keeps a refusal
// listener after it unmounted.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Profiler, useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  claimDocumentGesture,
  isDocumentGestureOpen,
  refuseWhileDocumentGestureOpen,
  releaseDocumentGesture,
  releaseDocumentOperation,
  resetDocumentGestures,
  transferDocumentGestureToOperation,
} from '../../hooks/document-gesture.ts';
import { KeyboardEventsProvider, useKeyDownShortcut, type KeyboardShortcut } from '../../hooks/useKeyboardEvents.tsx';
import { announceForegroundRefusal, foregroundAdmits } from '../foreground-authority.ts';
import { createOpenDecodeLane, type OpenClaim } from '../open-decode-lane.ts';
import { createOpenPhysicalScope, openPhysicalScope } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { FileProvider, HELD_EDIT_NOTICE, useFile, type ImageUploadResponse } from '../useFile.tsx';

// What this file's mounted providers have subscribed to in the gesture module and not yet unsubscribed from. Everything passes
// through to the real module; only the two subscriptions a provider takes are counted.
const subscriptions = vi.hoisted(() => ({ refusal: 0, gesture: 0 }));
vi.mock('../../hooks/document-gesture.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../hooks/document-gesture.ts')>();
  const counted =
    (subscribe: (listener: () => void) => () => void, kind: 'refusal' | 'gesture') => (listener: () => void) => {
      subscriptions[kind]++;
      const unsubscribe = subscribe(listener);
      let live = true;
      return () => {
        if (live) subscriptions[kind]--;
        live = false;
        return unsubscribe();
      };
    };
  return {
    ...real,
    subscribeHeldOperationRefusal: counted(real.subscribeHeldOperationRefusal, 'refusal'),
    subscribeDocumentGesture: counted(real.subscribeDocumentGesture, 'gesture'),
  };
});
const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const file = (name: string) => new File(['x'], name, { lastModified: 1 });

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.restoreAllMocks();
});

describe('the lane and a gesture that was open first', () => {
  function lane(open: () => boolean, reports: Record<string, unknown> = {}) {
    const started: string[] = [];
    const made = createOpenDecodeLane(
      (chosen) => {
        started.push(chosen.name);
        return new Promise<ImageUploadResponse>(() => {
          // Held: the test decides when, and whether, it settles.
        });
      },
      { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), ...reports } as never,
      createOpenPhysicalScope(),
      open
    );
    return { made, started };
  }

  it('takes no hold at all while a gesture is open, says so, and asks nothing', () => {
    const gestureOpen = vi.fn();
    const { made } = lane(() => true, { gestureOpen });
    expect(made.reserve()).toBeNull();
    expect(gestureOpen).toHaveBeenCalledTimes(1);
  });

  it('decodes nothing for a file chosen after a gesture opened over its hold, says so, and gives the hold back', async () => {
    let open = false;
    const gestureOpen = vi.fn();
    const { made, started } = lane(() => open, { gestureOpen });
    const hold = made.reserve()!;
    expect(hold).not.toBeNull();
    // A chooser is showing and a stroke begins: the hold turns into nothing.
    open = true;
    expect(await made.enter(file('a.png'), () => true, hold)).toBeNull();
    expect(started).toEqual([]);
    expect(gestureOpen).toHaveBeenCalledTimes(1);
    open = false;
    const next = made.reserve();
    expect(next).not.toBeNull();
    next?.release();
  });

  it('refuses a file whose own question opened a gesture as it answered, and gives the reserved hold back', async () => {
    let open = false;
    const gestureOpen = vi.fn();
    const { made, started } = lane(() => open, { gestureOpen });
    const hold = made.reserve()!;
    const answered = vi.fn(() => {
      // The callback starts a stroke as it answers that the file is still wanted.
      open = true;
      return true;
    });
    expect(await made.enter(file('a.png'), answered, hold)).toBeNull();
    expect(answered).toHaveBeenCalledTimes(1);
    expect(started).toEqual([]);
    expect(gestureOpen).toHaveBeenCalledTimes(1);
    open = false;
    const next = made.reserve();
    expect(next).not.toBeNull();
    next?.release();
  });

  it('does not end a decode a nested command began from the same hold while the question was answering', async () => {
    let open = false;
    const gestureOpen = vi.fn();
    const { made } = lane(() => open, { gestureOpen });
    const hold = made.reserve()!;
    let nested: ReturnType<typeof made.begin> = null;
    const answered = () => {
      nested = made.begin(hold, 'nested.psd');
      open = true;
      return true;
    };
    expect(await made.enter(file('a.png'), answered, hold)).toBeNull();
    // The nested command's own decode custody is untouched, and nothing was said about a gesture for it.
    expect(nested).not.toBeNull();
    expect((nested as unknown as { isLive: () => boolean }).isLive()).toBe(true);
    expect(gestureOpen).not.toHaveBeenCalled();
    (nested as unknown as () => void)();
  });

  it('refuses a command that decodes by itself (Add Photo, Recover) the same way', () => {
    let open = false;
    const gestureOpen = vi.fn();
    const { made } = lane(() => open, { gestureOpen });
    const hold = made.reserve()!;
    open = true;
    expect(made.begin(hold, 'recover.psd')).toBeNull();
    expect(gestureOpen).toHaveBeenCalledTimes(1);
    open = false;
    expect(made.reserve()).not.toBeNull();
  });

  it('treats a question that cannot answer as an open gesture', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { made, started } = lane(() => {
      throw new Error('no answer');
    });
    expect(await made.enter(file('a.png'), () => true)).toBeNull();
    expect(started).toEqual([]);
  });

  it('is busy, not silent, when the host has no notice of its own, and decodes once the gesture ends', async () => {
    let open = true;
    const busy = vi.fn();
    const { made, started } = lane(() => open, { busy });
    await made.enter(file('a.png'), () => true);
    expect(busy).toHaveBeenCalledWith(null, false);
    expect(started).toEqual([]);
    open = false;
    void made.enter(file('a.png'), () => true);
    expect(started).toEqual(['a.png']);
  });
});

describe('the refusal channel of the page scope', () => {
  it('is registered by a mounted lane, told once per announcement, and gone after unmount', () => {
    const scope = createOpenPhysicalScope();
    const busy = vi.fn();
    const made = createOpenDecodeLane(
      () =>
        new Promise<ImageUploadResponse>(() => {
          // Held: the test decides when, and whether, it settles.
        }),
      { dropped: vi.fn(), busy, started: vi.fn(), idle: vi.fn() },
      scope
    );
    made.mount();
    expect(scope.observe().refusalWatchers).toBe(1);
    const held = Symbol('held');
    scope.hold(held);
    scope.startDecoding(held, 'held.png');
    announceForegroundRefusal(scope);
    expect(busy).toHaveBeenCalledExactlyOnceWith('held.png', false);
    made.unmount();
    expect(scope.observe().refusalWatchers).toBe(0);
    announceForegroundRefusal(scope);
    expect(busy).toHaveBeenCalledTimes(1);
  });

  it('survives a listener that throws: the others are told and the refusal stands', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const scope = createOpenPhysicalScope();
    const told = vi.fn();
    scope.watchRefusals({}, () => {
      throw new Error('a broken notice');
    });
    scope.watchRefusals({}, told);
    expect(() => announceForegroundRefusal(scope)).not.toThrow();
    expect(told).toHaveBeenCalledTimes(1);
  });
});

/** The real FileProvider and StoreProvider over the page's scope, with a decode the test holds. */
function Mounted() {
  const [, dispatch] = useStore();
  const files = useFile();
  useLayoutEffect(() => {
    Object.assign(mounted, { dispatch, files });
  });
  return null;
}
const mounted = {} as { dispatch: ReturnType<typeof useStore>[1]; files: ReturnType<typeof useFile> };

function mountApp(onCommit?: () => void) {
  return render(
    <Profiler id="page" onRender={() => onCommit?.()}>
      <FileProvider>
        <StoreProvider>
          <Mounted />
        </StoreProvider>
      </FileProvider>
    </Profiler>
  );
}

function startDecode(name: string) {
  let settle!: (data: ImageUploadResponse) => void;
  loadDocumentFile.mockReturnValueOnce(
    new Promise<ImageUploadResponse>((resolve) => {
      // Held: the test decides when, and whether, it settles.
      settle = resolve;
    })
  );
  const hold = mounted.files.reserveOpen();
  if (!hold) throw new Error('the custody was not free');
  let pending!: Promise<OpenClaim | null>;
  act(() => {
    pending = mounted.files.decodeForOpen(file(name), () => true, hold);
  });
  expect(openPhysicalScope().observe().decoding).toHaveLength(1);
  return {
    /** The decode settles and its claim is given back: the custody ends, as it does for a command that has nothing to publish. */
    end: async () => {
      await act(async () => {
        settle({ fileName: name, image: document.createElement('img') });
        (await pending)?.release('refused');
      });
    },
  };
}

describe('what the page says when a write is refused for the decode that holds it', () => {
  beforeEach(() => {
    loadDocumentFile.mockReset();
  });

  it('names the file the Store refused a write for, once, however often the write is refused', () => {
    let commits = 0;
    mountApp(() => {
      commits++;
    });
    startDecode('held.png');
    act(() => mounted.dispatch({ type: 'SET_FILE_NAME', payload: 'blocked.png' }));
    const committed = commits;
    expect(screen.getByTestId('file-open-notice').textContent).toContain('"held.png" is still being opened');
    for (let i = 0; i < 25; i++) act(() => mounted.dispatch({ type: 'SET_FILE_NAME', payload: `blocked-${i}.png` }));
    // The same notice is the same state: a write refused again and again does not render the page again and again.
    // (React may render once more before it bails out of an identical state, so one more is allowed; twenty-five is a loop.)
    expect(commits - committed).toBeLessThanOrEqual(1);
    expect(screen.getByTestId('file-open-notice').textContent?.match(/is still being opened/g)).toHaveLength(1);
  });

  it('says nothing for a write that is admitted, or for one that settles', () => {
    mountApp();
    act(() => mounted.dispatch({ type: 'SET_FILE_NAME', payload: 'idle.png' }));
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
    startDecode('held.png');
    act(() => mounted.dispatch({ type: 'SET_COLOR', payload: '#112233' }));
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });
});

describe('a stroke, a drag and a shortcut while a decode holds the page', () => {
  beforeEach(() => {
    loadDocumentFile.mockReset();
  });

  it('starts no gesture, says why, and starts one once the decode has ended', async () => {
    mountApp();
    const decode = startDecode('held.png');
    let claimed = true;
    act(() => {
      claimed = claimDocumentGesture('brush-stroke', 7);
    });
    expect(claimed).toBe(false);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(screen.getByTestId('file-open-notice').textContent).toContain('"held.png" is still being opened');
    // Nothing was claimed, so there is nothing to release and a release of it is ignored.
    releaseDocumentGesture('brush-stroke', 7);
    expect(isDocumentGestureOpen()).toBe(false);

    await decode.end();
    expect(foregroundAdmits()).toBe(true);
    expect(claimDocumentGesture('brush-stroke', 7)).toBe(true);
    releaseDocumentGesture('brush-stroke', 7);
  });

  it('refuses a History control while a decode holds the page, and not otherwise', () => {
    mountApp();
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
    startDecode('held.png');
    let refused = false;
    act(() => {
      refused = refuseWhileDocumentGestureOpen();
    });
    expect(refused).toBe(true);
    expect(screen.getByTestId('file-open-notice').textContent).toContain('still being opened');
  });

  function Shortcut({ shortcut }: { shortcut: KeyboardShortcut }) {
    useKeyDownShortcut(shortcut);
    return null;
  }

  it('refuses a shortcut that would mutate the document and runs one that does not', async () => {
    mountApp();
    const mutating = vi.fn();
    const reading = vi.fn();
    render(
      <KeyboardEventsProvider>
        <Shortcut shortcut={{ key: 'z', onKeyDown: mutating }} />
        <Shortcut shortcut={{ key: 'x', onKeyDown: reading, mutatesDocument: false }} />
      </KeyboardEventsProvider>
    );
    const decode = startDecode('held.png');
    fireEvent.keyDown(document, { key: 'z' });
    fireEvent.keyDown(document, { key: 'x' });
    expect(mutating).not.toHaveBeenCalled();
    expect(reading).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('file-open-notice').textContent).toContain('still being opened');

    await decode.end();
    fireEvent.keyDown(document, { key: 'z' });
    expect(mutating).toHaveBeenCalledTimes(1);
  });

  it('does not announce a decode when the key refused was the gesture’s own', () => {
    mountApp();
    const mutating = vi.fn();
    render(
      <KeyboardEventsProvider>
        <Shortcut shortcut={{ key: 'z', onKeyDown: mutating }} />
      </KeyboardEventsProvider>
    );
    expect(claimDocumentGesture('brush-stroke', 3)).toBe(true);
    fireEvent.keyDown(document, { key: 'z' });
    expect(mutating).not.toHaveBeenCalled();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });
});

describe('what the page says when a command is refused for a pending edit (PEWORK-1633)', () => {
  function holdPendingEdit() {
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    const abort = vi.fn();
    const ticket = transferDocumentGestureToOperation('paint-stroke', 1, { abort });
    if (!ticket) throw new Error('the pending edit did not take the claim');
    return { abort, ticket };
  }

  it('says that an edit is still being applied, once however often, and takes the notice back when the edit settles', async () => {
    mountApp();
    const { abort, ticket } = holdPendingEdit();

    for (let i = 0; i < 5; i++) act(() => void refuseWhileDocumentGestureOpen());

    expect(screen.getByTestId('file-open-notice').textContent?.match(/An edit is still being applied/g)).toHaveLength(
      1
    );
    expect(screen.getByTestId('file-open-notice').textContent).toContain(HELD_EDIT_NOTICE);
    expect(abort).not.toHaveBeenCalled();

    act(() => releaseDocumentOperation(ticket));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  // PEWORK-1811: claim changes are announced in one microtask, so a successor can hold the document before the page hears.
  it('neither cancels the next edit from an old notice nor leaves that notice up', async () => {
    mountApp();
    const first = holdPendingEdit();
    act(() => void refuseWhileDocumentGestureOpen());
    const cancel = screen.getByRole('button', { name: 'Cancel edit' });

    let second: ReturnType<typeof holdPendingEdit> | undefined;
    await act(async () => {
      releaseDocumentOperation(first.ticket);
      second = holdPendingEdit();
      fireEvent.click(cancel);
      await Promise.resolve();
    });

    expect(second!.abort).not.toHaveBeenCalled();
    expect(screen.queryByTestId('file-open-notice')).toBeNull();

    act(() => void refuseWhileDocumentGestureOpen());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
    expect(second!.abort).toHaveBeenCalledTimes(1);
    await act(async () => {
      await Promise.resolve();
    });
  });

  it('keeps the notice while the edit is still held when the claim is announced as changed, and takes it back once it ends', async () => {
    mountApp();
    let ticket: ReturnType<typeof holdPendingEdit>['ticket'] | undefined;
    // The claim passes to the edit and a command is refused before the change in the claim is announced to the page.
    await act(async () => {
      ticket = holdPendingEdit().ticket;
      refuseWhileDocumentGestureOpen();
    });
    expect(screen.getByTestId('file-open-notice').textContent).toContain(HELD_EDIT_NOTICE);

    act(() => releaseDocumentOperation(ticket!));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('offers a Cancel edit control in the notice that aborts the edit once, and the notice goes with it', async () => {
    mountApp();
    const { abort, ticket } = holdPendingEdit();
    abort.mockImplementation(() => releaseDocumentOperation(ticket));
    act(() => void refuseWhileDocumentGestureOpen());

    fireEvent.click(screen.getByRole('button', { name: 'Cancel edit' }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(abort).toHaveBeenCalledTimes(1);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
  });

  it('offers no Cancel edit for a refused Open, which has nothing of the user to cancel', () => {
    mountApp();
    startDecode('held.png');
    act(() => mounted.dispatch({ type: 'SET_FILE_NAME', payload: 'blocked.png' }));
    expect(screen.getByTestId('file-open-notice')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel edit' })).toBeNull();
  });

  it("says nothing for a stroke that is still the pointer's, or for a command nothing refused", async () => {
    mountApp();
    claimDocumentGesture('paint-stroke', 3);
    act(() => void refuseWhileDocumentGestureOpen());
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
    act(() => releaseDocumentGesture('paint-stroke', 3));
    expect(refuseWhileDocumentGestureOpen()).toBe(false);
    expect(screen.queryByTestId('file-open-notice')).toBeNull();
  });

  it('stops listening when the provider unmounts: a later refusal shows nothing and throws nothing', () => {
    const before = { ...subscriptions };
    const view = mountApp();
    // The provider listens to refused commands and to the claim changing hands.
    expect(subscriptions.refusal).toBe(before.refusal + 1);
    expect(subscriptions.gesture).toBeGreaterThan(before.gesture);
    view.unmount();
    expect(subscriptions).toEqual(before);
    holdPendingEdit();
    expect(() => refuseWhileDocumentGestureOpen()).not.toThrow();
    expect(refuseWhileDocumentGestureOpen()).toBe(true);
  });
});
