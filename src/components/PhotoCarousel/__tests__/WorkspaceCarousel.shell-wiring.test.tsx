import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { neighborActivationBytes, type PhotoToShow } from '../../../contexts/activation-admission.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';

// A test-only, per-consumer forwarding port for error injection and call accounting.
// The actual provider and its frozen authority remain untouched.
vi.mock('../../../contexts/WorkspaceContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/WorkspaceContext.tsx')>();
  const ports = new WeakMap<EditorWorkspace, EditorWorkspace>();
  return {
    ...actual,
    useEditorWorkspace: () => {
      const current = actual.useEditorWorkspace();
      const existing = ports.get(current);
      if (existing) return existing;
      const port = { ...current, workspace: { ...current.workspace } };
      ports.set(current, port);
      return port;
    },
  };
});

/**
 * PEWORK-581: the carousel's side of the memory limit: coming back from the shell, the offer to close without a neighbour and a
 * photo whose release failed. Through the real store, registry and workspace operations, with a test ledger.
 */
type Shape = Readonly<{ width: number; height: number; redrawn?: 'text' | 'shape' }>;

function payload(
  id: string,
  { width, height, redrawn }: Shape = { width: 4, height: 4 }
): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const size = { width, height };
  const frame = documentFrameFromSize(size);
  const pos = { x: 0, y: 0, ...size };
  const layers: LayersRecord = {
    base: createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos }),
  };
  if (redrawn) {
    const source = { kind: 'tool', args: { toolName: redrawn } } as unknown as Layer['source'];
    layers.drawn = createMockLayer({ id: 'drawn', name: 'drawn', order: 1, pos, source });
  }
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}

type Handle = {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  setToolArgs: ReturnType<typeof useCurrentTool>['setToolArgs'];
};
const handle = {} as Handle;
function Harness() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return (
    <>
      <WorkspaceCarousel />
      <main data-keyboard-canvas="" tabIndex={-1} />
      <ToolArgsHandle />
    </>
  );
}
/** A sibling, as the tool areas are in the app: a change of tool arguments must reach the carousel by itself. */
function ToolArgsHandle() {
  const { setToolArgs } = useCurrentTool();
  useLayoutEffect(() => {
    Object.assign(handle, { setToolArgs });
  });
  return null;
}

const ROOM = 1_000_000;
let ledger: WorkspaceMemoryLedger | null = null;
let held: { fail: () => void } | null = null;

function installLedger(room = ROOM) {
  ledger = new WorkspaceMemoryLedger(room);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
}
/** Leaves no room for any photo. */
function exhaustMemory() {
  const taken = ledger!.tryReserve(0, ledger!.snapshot().availableBytes);
  if (!taken.ok) throw new Error('the ledger could not be exhausted');
  held = taken.reservation;
}
function returnMemory() {
  held?.fail();
  held = null;
}

const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
  });

/**
 * A switch holds its memory until the photo has been painted. A loaded machine delivers that frame late, so wait for the
 * ledger itself and not for a length of time.
 */
const drained = () => waitFor(() => expect(ledger?.snapshot().openReservations ?? 0).toBe(0), { timeout: 5000 });

afterEach(async () => {
  returnMemory();
  await settle();
  await drained();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setExportMemoryPolicy(null);
  ledger = null;
});

const dirty = (value: boolean) => act(() => handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: value }));
const snapshot = () => handle.owner.workspace.getSnapshot();
const idOf = (label: string) => snapshot().sessions.find((session) => session.label === label)!.id;
const labels = () => snapshot().sessions.map((session) => session.label);
const activeLabel = () => snapshot().sessions.find((session) => session.id === snapshot().activeId)?.label ?? null;

/** Opens the named photos, each dirty; the last is live. */
function openPhotos(...names: string[]) {
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <Harness />
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  const [first, ...rest] = names;
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(first!) }));
  dirty(true);
  for (const name of rest) {
    act(() => {
      handle.owner.addPhoto({ label: name, payload: payload(name) });
    });
    dirty(true);
  }
}

/** A is live and B, C... are parked. */
async function withActive(label: string, ...names: string[]) {
  openPhotos(...names);
  await act(async () => {
    await handle.owner.workspace.switchTo(idOf(label));
  });
  await settle();
  await drained();
}

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}`) });
const closeButton = (name: string) =>
  screen.getByRole('button', { name: new RegExp(`^Close ${name}( and discard unsaved changes)?$`) });
const cleanOffer = (name: string) =>
  screen.queryByRole('button', { name: `Close "${name}" without opening another photo` });
const discardOffer = (name: string) =>
  screen.queryByRole('button', { name: `Discard changes to "${name}" and close without opening another photo` });
const anyOffer = () => screen.queryByRole('button', { name: /without opening another photo/ });
const alertText = () =>
  screen
    .queryAllByRole('alert')
    .map((alert) => alert.textContent)
    .join(' | ');

async function press(element: HTMLElement) {
  await act(async () => {
    fireEvent.click(element);
  });
}

it('returns a refused switch to the active selection draft without stealing a later focus choice', async () => {
  openPhotos('a', 'b');
  act(() => handle.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'polygonal-lasso' } }));
  const target = tab('a');
  act(() => target.focus());
  await press(target);
  expect(alertText()).toContain('Finish the current edit');
  expect(activeLabel()).toBe('b');
  expect(screen.getByRole('main')).toHaveFocus();
  await act(async () => {
    target.focus();
    fireEvent.click(target);
    tab('b').focus();
  });
  expect(tab('b')).toHaveFocus();
  expect(activeLabel()).toBe('b');
});

/** Leaves the shell with `names` parked, by closing the extra photo X under memory pressure. */
async function intoShell(...names: string[]) {
  installLedger();
  openPhotos(...names, 'x');
  exhaustMemory();
  await press(closeButton('x'));
  await press(discardOffer('x')!);
  expect(snapshot().activeId).toBeNull();
  returnMemory();
}

describe('choosing a photo while none is active', () => {
  it('asks activateFromShell, never a plain switch, and keeps the chosen tab focused', async () => {
    await intoShell('a', 'b');
    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    const switchTo = vi.spyOn(handle.owner.workspace, 'switchTo');
    const target = idOf('b');
    act(() => tab('b').focus());
    await act(async () => {
      act(() => tab('b').focus());
      await userEvent.setup().keyboard('{Enter}');
    });
    await waitFor(() => expect(activeLabel()).toBe('b'));
    expect(activate.mock.calls).toEqual([[target]]);
    expect(switchTo).not.toHaveBeenCalled();
    expect(tab('b')).toHaveFocus();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says there is no memory, changes nothing and waits for the user', async () => {
    await intoShell('a', 'b');
    exhaustMemory();
    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    const before = snapshot();
    await press(tab('b'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Not enough memory to open "b". Close another photo or wait for an export to finish.'
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('Finish the current edit');
    expect(snapshot()).toBe(before);
    expect(labels()).toEqual(['a', 'b']);
    expect(handle.store.getCurrentState().hasImage).toBe(false);

    returnMemory();
    await settle();
    expect(activate).toHaveBeenCalledTimes(1);
    expect(activeLabel()).toBeNull();

    await press(tab('b'));
    await waitFor(() => expect(activeLabel()).toBe('b'));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the edit wording only for an edit that is really in the way', async () => {
    await intoShell('a', 'b');
    vi.spyOn(handle.owner, 'activateFromShell').mockResolvedValueOnce({ ok: false, reason: 'busy' });
    await press(tab('b'));
    expect(screen.getByRole('alert')).toHaveTextContent('Finish the current edit and try again.');
    vi.spyOn(handle.owner, 'activateFromShell').mockResolvedValueOnce({ ok: false, reason: 'no-active-session' });
    await press(tab('b'));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not open this photo. It is still open and unchanged.');
  });

  it('ignores a second choice while the first is still opening', async () => {
    await intoShell('a', 'b');
    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    await act(async () => {
      fireEvent.click(tab('a'));
      fireEvent.click(tab('b'));
    });
    await waitFor(() => expect(activeLabel()).toBe('a'));
    expect(activate).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('closing the active photo when its neighbour cannot be admitted', () => {
  async function refused(cleanA: boolean) {
    installLedger();
    await withActive('a', 'a', 'b');
    if (cleanA) dirty(false);
    exhaustMemory();
    await press(closeButton('a'));
  }

  it('discards nothing and offers to close the clean photo alone', async () => {
    await refused(true);
    expect(alertText()).toContain('Not enough memory to open "b". "a" is still open.');
    expect(alertText()).not.toContain('Finish the current edit');
    expect(cleanOffer('a')).toBeInTheDocument();
    expect(labels()).toEqual(['a', 'b']);
    expect(activeLabel()).toBe('a');
    expect(handle.store.getCurrentState().hasImage).toBe(true);
  });

  it('names the discard when the photo has unsaved changes, and only that button discards', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    const alone = vi.spyOn(handle.owner, 'closeActiveWithoutNeighbor');
    exhaustMemory();
    await press(closeButton('a'));
    await press(closeButton('a'));
    expect(alone).not.toHaveBeenCalled();
    expect(labels()).toEqual(['a', 'b']);
    expect(cleanOffer('a')).toBeNull();

    await press(discardOffer('a')!);
    expect(alone.mock.calls).toEqual([[expect.any(String)]]);
    expect(labels()).toEqual(['b']);
    expect(activeLabel()).toBeNull();
    expect(anyOffer()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('rewords the offer as soon as the clean photo gets unsaved changes', async () => {
    await refused(true);
    dirty(true);
    expect(cleanOffer('a')).toBeNull();
    expect(discardOffer('a')).toBeInTheDocument();
    expect(labels()).toEqual(['a', 'b']);
  });

  it('discards nothing on a click made before the new wording was drawn', async () => {
    await refused(true);
    const button = cleanOffer('a')!;
    const alone = vi.spyOn(handle.owner, 'closeActiveWithoutNeighbor');
    await act(async () => {
      handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true });
      fireEvent.click(button);
    });
    expect(alone).not.toHaveBeenCalled();
    expect(labels()).toEqual(['a', 'b']);
    expect(discardOffer('a')).toBeInTheDocument();
  });

  it('withdraws the offer for good when another photo becomes active', async () => {
    await refused(true);
    returnMemory();
    await press(tab('b'));
    await waitFor(() => expect(activeLabel()).toBe('b'));
    expect(anyOffer()).toBeNull();
    await press(tab('a'));
    await waitFor(() => expect(activeLabel()).toBe('a'));
    expect(anyOffer()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('withdraws the offer when the live document is replaced in the same session', async () => {
    await refused(true);
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('z') }));
    expect(anyOffer()).toBeNull();
  });

  it('withdraws the offer when another close starts', async () => {
    installLedger();
    await withActive('a', 'a', 'b', 'c');
    exhaustMemory();
    await press(closeButton('a'));
    expect(anyOffer()).not.toBeNull();
    await press(closeButton('c'));
    expect(labels()).toEqual(['a', 'b']);
    expect(anyOffer()).toBeNull();
  });

  it('keeps the offer and says to finish the edit when the close alone is busy', async () => {
    await refused(false);
    vi.spyOn(handle.owner, 'closeActiveWithoutNeighbor').mockReturnValueOnce({ ok: false, reason: 'busy' });
    await press(discardOffer('a')!);
    expect(alertText()).toContain('Finish the current edit and try again.');
    expect(discardOffer('a')).toBeInTheDocument();
    expect(labels()).toEqual(['a', 'b']);
  });

  it('offers it too when the neighbour fails to prepare', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    vi.spyOn(handle.owner, 'closePhoto').mockResolvedValueOnce({ ok: false, reason: 'neighbor-failed' });
    await press(closeButton('a'));
    expect(discardOffer('a')).toBeInTheDocument();
  });

  it('changes nothing visible without a memory ledger', async () => {
    await withActive('a', 'a', 'b');
    vi.spyOn(handle.owner, 'closePhoto').mockResolvedValueOnce({ ok: false, reason: 'neighbor-failed' });
    await press(closeButton('a'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not close photo. Finish the current edit and try again.'
    );
    expect(anyOffer()).toBeNull();
  });
});

describe('a press is judged by what the button said when it began', () => {
  async function refused(cleanA: boolean) {
    installLedger();
    await withActive('a', 'a', 'b');
    if (cleanA) dirty(false);
    exhaustMemory();
    await press(closeButton('a'));
    return vi.spyOn(handle.owner, 'closeActiveWithoutNeighbor');
  }
  const begins = [
    ['a pointer', (button: HTMLElement) => fireEvent.pointerDown(button)],
    ['Space', (button: HTMLElement) => fireEvent.keyDown(button, { key: ' ' })],
    ['Enter', (button: HTMLElement) => fireEvent.keyDown(button, { key: 'Enter' })],
  ] as const;

  it.each(begins)(
    'discards nothing when the offer was reworded under %s press, and discards on a fresh one',
    async (_, begin) => {
      const alone = await refused(true);
      const button = cleanOffer('a')!;
      act(() => {
        begin(button);
      });
      dirty(true);
      await press(button);
      expect(alone).not.toHaveBeenCalled();
      expect(labels()).toEqual(['a', 'b']);

      act(() => {
        begin(button);
      });
      await press(button);
      expect(labels()).toEqual(['b']);
    }
  );

  it('does nothing either when the discard wording is gone by the click', async () => {
    const alone = await refused(false);
    const button = discardOffer('a')!;
    act(() => {
      fireEvent.pointerDown(button);
    });
    dirty(false);
    await press(button);
    expect(alone).not.toHaveBeenCalled();
    expect(cleanOffer('a')).toBeInTheDocument();
  });

  it('ignores the second click of a double click on the offer', async () => {
    const alone = await refused(false);
    await act(async () => {
      fireEvent.click(discardOffer('a')!, { detail: 2 });
    });
    expect(alone).not.toHaveBeenCalled();
    expect(labels()).toEqual(['a', 'b']);
  });
});

describe('an unfinished crop goes with the photo, and the offer says so', () => {
  const cropBox = (rect: { x1: number; y1: number; x2: number; y2: number } | null) => {
    act(() => handle.dispatch({ type: 'SET_TOOL_NAME', payload: 'crop' }));
    act(() => handle.setToolArgs({ toolName: 'crop', rect }));
  };
  const drawCrop = () => cropBox({ x1: 0, y1: 0, x2: 2, y2: 2 });
  const lost = (name: string) => `${name} without opening another photo (the unfinished crop will be lost)`;
  const cropOffer = (name: string) => screen.queryByRole('button', { name: lost(name) });

  async function refused(cleanA: boolean, crop: () => void = drawCrop) {
    installLedger();
    await withActive('a', 'a', 'b');
    if (cleanA) dirty(false);
    crop();
    exhaustMemory();
    await press(closeButton('a'));
    return vi.spyOn(handle.owner, 'closeActiveWithoutNeighbor');
  }

  it.each([
    ['a photo with unsaved changes', false, 'Discard changes to "a" and close'],
    ['a clean photo', true, 'Close "a"'],
  ])('warns on %s and closes on that button', async (_which, cleanA, action) => {
    const alone = await refused(cleanA);
    expect(cropOffer(action)).toBeInTheDocument();
    expect(cleanOffer('a') ?? discardOffer('a')).toBeNull();

    await press(cropOffer(action)!);
    expect(alone).toHaveBeenCalledTimes(1);
    expect(labels()).toEqual(['b']);
  });

  it('refuses held Space when the same pressure offer acquires a crop-loss warning', async () => {
    const alone = await refused(false, () => cropBox(null));
    const first = discardOffer('a')!;
    fireEvent.keyDown(first, { key: ' ', code: 'Space' });
    drawCrop();
    const warned = cropOffer('Discard changes to "a" and close')!;
    expect(warned).toBe(first);
    fireEvent.keyDown(warned, { key: ' ', code: 'Space', repeat: true });
    fireEvent.keyUp(warned, { key: ' ', code: 'Space' });
    await press(warned);
    expect(alone).not.toHaveBeenCalled();
    expect(labels()).toEqual(['a', 'b']);

    fireEvent.keyDown(warned, { key: ' ', code: 'Space' });
    fireEvent.keyUp(warned, { key: ' ', code: 'Space' });
    await press(warned);
    expect(alone).toHaveBeenCalledTimes(1);
    expect(labels()).toEqual(['b']);
  });

  // A real press begins before its click, so the wording noted at the start must be the one on the button.
  it('closes on a pointer press that began on the crop warning', async () => {
    const alone = await refused(false);
    const button = cropOffer('Discard changes to "a" and close')!;
    act(() => {
      fireEvent.pointerDown(button);
    });
    await press(button);
    expect(alone).toHaveBeenCalledTimes(1);
    expect(labels()).toEqual(['b']);
  });

  it('closes nothing when the crop warning is gone by the click', async () => {
    const alone = await refused(false);
    const button = cropOffer('Discard changes to "a" and close')!;
    act(() => {
      fireEvent.pointerDown(button);
    });
    act(() => handle.dispatch({ type: 'SET_TOOL_NAME', payload: 'zoom' }));
    await press(button);
    expect(alone).not.toHaveBeenCalled();
    expect(discardOffer('a')).toBeInTheDocument();
  });

  it('says nothing of a crop when the crop tool has no box drawn', async () => {
    await refused(false, () => cropBox(null));
    expect(discardOffer('a')).toBeInTheDocument();
    expect(cropOffer('Discard changes to "a" and close')).toBeNull();
  });

  it('rewords the offer as soon as a crop box is drawn under it', async () => {
    await refused(false, () => cropBox(null));
    drawCrop();
    expect(cropOffer('Discard changes to "a" and close')).toBeInTheDocument();
    expect(discardOffer('a')).toBeNull();
  });

  it('takes the warning back as soon as another tool drops the crop box', async () => {
    await refused(false);
    expect(cropOffer('Discard changes to "a" and close')).toBeInTheDocument();
    act(() => handle.dispatch({ type: 'SET_TOOL_NAME', payload: 'zoom' }));
    expect(cropOffer('Discard changes to "a" and close')).toBeNull();
    expect(discardOffer('a')).toBeInTheDocument();
  });

  it('closes nothing on a click made before the warning was drawn', async () => {
    const alone = await refused(false, () => cropBox(null));
    const button = discardOffer('a')!;
    await act(async () => {
      handle.setToolArgs({ toolName: 'crop', rect: { x1: 0, y1: 0, x2: 2, y2: 2 } });
      fireEvent.click(button);
    });
    expect(alone).not.toHaveBeenCalled();
    expect(labels()).toEqual(['a', 'b']);
    expect(cropOffer('Discard changes to "a" and close')).toBeInTheDocument();
  });
});

describe('what a notice may not do', () => {
  const failNextRelease = () =>
    vi.spyOn(getAssetRegistry(), 'disposeDocument').mockImplementationOnce(() => {
      throw new Error('boom');
    });
  const beforeStrip = (element: HTMLElement) =>
    (element.compareDocumentPosition(screen.getByTestId('photo-carousel-root')) & Node.DOCUMENT_POSITION_FOLLOWING) !==
    0;
  const lens = () => screen.queryAllByTestId('photo-carousel-lens-item');

  it('sits above the strip, which therefore does not move, and keeps the magnified cells off its buttons', async () => {
    installLedger();
    await withActive('a', 'a', 'b', 'c');
    expect(lens()).toHaveLength(3);
    failNextRelease();
    await press(closeButton('c'));
    expect(beforeStrip(screen.getByTestId('unfinished-close'))).toBe(true);
    expect(lens()).toHaveLength(0);
    await press(screen.getByRole('button', { name: 'Try closing again' }));
    expect(lens()).toHaveLength(2);

    exhaustMemory();
    await press(closeButton('a'));
    expect(beforeStrip(anyOffer()!)).toBe(true);
    expect(lens()).toHaveLength(0);
  });

  it('draws what it says, and its control, above a panel widened across it', async () => {
    installLedger();
    await withActive('a', 'a', 'b', 'c');
    failNextRelease();
    await press(closeButton('c'));
    // jsdom has no layout: e2e/pressure-close-shell.spec.ts checks what covers what.
    const above = ['relative', 'z-[6]', 'bg-red-50', 'dark:bg-red-950'];
    expect(screen.getByRole('button', { name: 'Try closing again' }).parentElement).toHaveClass(...above);
    exhaustMemory();
    await press(closeButton('a'));
    expect(anyOffer()!.parentElement).toHaveClass(...above);
    await press(tab('c'));
    expect(screen.getByRole('alert').firstElementChild).toHaveClass(...above);
  });

  it('marks every notice, so the shell can end a widened dock above it, and nothing else', async () => {
    installLedger();
    await withActive('a', 'a', 'b', 'c');
    const marked = () => document.querySelectorAll('[data-photo-notice]');
    expect(marked()).toHaveLength(0);
    failNextRelease();
    await press(closeButton('c'));
    expect(screen.getByTestId('unfinished-close')).toHaveAttribute('data-photo-notice');
    expect(marked()).toHaveLength(1);
    exhaustMemory();
    await press(closeButton('a'));
    expect(anyOffer()!.closest('[role="alert"]')).toHaveAttribute('data-photo-notice');
    expect(marked()).toHaveLength(2);
    await press(tab('c'));
    expect(screen.getByRole('alert')).toHaveAttribute('data-photo-notice');
    expect(marked()).toHaveLength(2);
    // The strip and its tiles are not notices.
    expect(screen.getByTestId('photo-carousel-root').closest('[data-photo-notice]')).toBeNull();
    expect(screen.getByTestId('photo-carousel-root').querySelector('[data-photo-notice]')).toBeNull();
  });

  it('puts an error above the strip too', async () => {
    await withActive('a', 'a', 'b');
    vi.spyOn(handle.owner, 'closePhoto').mockResolvedValueOnce({ ok: false, reason: 'neighbor-failed' });
    await press(closeButton('a'));
    expect(beforeStrip(screen.getByRole('alert'))).toBe(true);
  });

  it('does not tell the user to close another photo when the denied one is the only one', async () => {
    await intoShell('a');
    exhaustMemory();
    await press(tab('a'));
    expect(screen.getByRole('alert').textContent).toBe(
      'Not enough memory to open "a". Wait for an export to finish, then try again.'
    );
  });
});

describe('what has moved on since it was asked', () => {
  it('closes nothing when the document was replaced between the offer and the click', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    dirty(false);
    exhaustMemory();
    await press(closeButton('a'));
    const button = cleanOffer('a')!;
    const alone = vi.spyOn(handle.owner, 'closeActiveWithoutNeighbor');
    await act(async () => {
      handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('z') });
      fireEvent.click(button);
    });
    expect(alone).not.toHaveBeenCalled();
    expect(labels()).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers and says nothing when a refusal arrives after a later request', async () => {
    installLedger();
    await withActive('a', 'a', 'b', 'c');
    let settleFirst: (outcome: { ok: false; reason: 'neighbor-denied' }) => void;
    vi.spyOn(handle.owner, 'closePhoto').mockReturnValueOnce(
      new Promise((resolve) => {
        settleFirst = resolve;
      })
    );
    await press(closeButton('a'));
    await press(closeButton('c'));
    await act(async () => {
      settleFirst({ ok: false, reason: 'neighbor-denied' });
    });
    expect(anyOffer()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a photo whose release failed', () => {
  const failNextRelease = () =>
    vi.spyOn(getAssetRegistry(), 'disposeDocument').mockImplementationOnce(() => {
      throw new Error('boom');
    });
  const retry = () => screen.queryByRole('button', { name: 'Try closing again' });

  it('is listed as unfinished, cannot be opened, and can be closed again', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    failNextRelease();
    await press(closeButton('b'));
    expect(labels()).toEqual(['a', 'b']);
    expect(screen.getByTestId('unfinished-close')).toHaveTextContent('"b": Could not finish closing');
    expect(alertText()).not.toContain('Finish the current edit');
    expect(tab('b')).toHaveAttribute('aria-disabled', 'true');
    expect(tab('b')).toHaveTextContent('could not finish closing');
    expect(retry()).toHaveAccessibleDescription('"b": Could not finish closing');

    const switchTo = vi.spyOn(handle.owner.workspace, 'switchTo');
    await press(tab('b'));
    expect(switchTo).not.toHaveBeenCalled();
    expect(activeLabel()).toBe('a');
    expect(screen.getByRole('alert')).toHaveTextContent('"b" could not finish closing, so it cannot be opened.');

    await press(retry()!);
    expect(labels()).toEqual(['a']);
    expect(screen.queryByTestId('unfinished-close')).toBeNull();
  });

  it('gets a notice of its own for each unfinished photo, marked, with no clash of keys or ids', async () => {
    installLedger();
    await withActive('a', 'a', 'b', 'c');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    failNextRelease();
    await press(closeButton('b'));
    failNextRelease();
    await press(closeButton('c'));
    const notices = screen.getAllByTestId('unfinished-close');
    expect(notices.map((notice) => notice.textContent)).toEqual([
      expect.stringContaining('"b": Could not finish closing'),
      expect.stringContaining('"c": Could not finish closing'),
    ]);
    for (const notice of notices) expect(notice).toHaveAttribute('data-photo-notice');
    const named = notices.map((notice) => notice.querySelector('span')!.id);
    expect(new Set(named).size).toBe(2);
    expect(
      screen.getAllByRole('button', { name: 'Try closing again' }).map((b) => b.getAttribute('aria-describedby'))
    ).toEqual(named);
    expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);

    // One of them closing leaves the other's notice where it was.
    await press(screen.getAllByRole('button', { name: 'Try closing again' })[0]!);
    expect(labels()).toEqual(['a', 'c']);
    expect(screen.getAllByTestId('unfinished-close')).toHaveLength(1);
    expect(screen.getByTestId('unfinished-close')).toHaveTextContent('"c": Could not finish closing');
    expect(errors.mock.calls.filter(([message]) => String(message).includes('same key'))).toEqual([]);
  });

  it('left by a close without a neighbour it is not opened from the shell, and keeps the keyboard', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    exhaustMemory();
    await press(closeButton('a'));
    failNextRelease();
    await press(discardOffer('a')!);
    returnMemory();
    expect(activeLabel()).toBeNull();
    expect(screen.getByTestId('unfinished-close')).toHaveTextContent('"a": Could not finish closing');
    expect(anyOffer()).toBeNull();

    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    await press(tab('a'));
    expect(activate).not.toHaveBeenCalled();

    act(() => retry()!.focus());
    await press(retry()!);
    expect(labels()).toEqual(['b']);
    await waitFor(() => expect(tab('b')).toHaveFocus());
  });

  it('stays listed and says so when closing again fails too', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    failNextRelease();
    await press(closeButton('b'));
    failNextRelease();
    await press(retry()!);
    expect(labels()).toEqual(['a', 'b']);
    expect(screen.getByRole('alert')).toHaveTextContent('Still could not finish closing "b".');
    expect(retry()).toBeInTheDocument();
  });

  it('offers no close alone when no other photo could be opened afterwards', async () => {
    installLedger();
    await withActive('a', 'a', 'b');
    failNextRelease();
    await press(closeButton('b'));
    await press(closeButton('a'));
    expect(anyOffer()).toBeNull();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'No other photo can be opened, so "a" is still open. Finish closing the others first.'
    );
    expect(labels()).toEqual(['a', 'b']);
    expect(activeLabel()).toBe('a');
  });

  it('changes nothing visible without a memory ledger', async () => {
    await withActive('a', 'a', 'b');
    failNextRelease();
    await press(closeButton('b'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Could not close photo. Finish the current edit and try again.'
    );
    expect(screen.queryByTestId('unfinished-close')).toBeNull();
    expect(tab('b')).not.toHaveAttribute('aria-disabled');
  });
});

describe('an ordinary switch at the memory limit (PEWORK-1449)', () => {
  const denial = (name: string) =>
    `Not enough memory to open "${name}". Close another photo or wait for an export to finish.`;
  const open = () => ledger!.snapshot().openReservations;

  it('says so, changes nothing of either photo, and the same click works once memory is freed', async () => {
    installLedger();
    openPhotos('b', 'a');
    exhaustMemory();
    const before = snapshot();
    const live = handle.store.getCurrentState();
    const parked = before.sessions[0]!.data;

    await press(tab('b'));

    expect(screen.getByRole('alert').textContent).toBe(denial('b'));
    expect(snapshot()).toBe(before);
    expect(snapshot().sessions[0]!.data).toBe(parked);
    expect(parked).toMatchObject({ hasUnsavedChanges: true });
    expect(handle.store.getCurrentState()).toBe(live);
    expect(live).toMatchObject({ documentId: 'a', hasUnsavedChanges: true });

    returnMemory();
    await settle();
    expect(activeLabel()).toBe('a');

    await press(tab('b'));
    await waitFor(() => expect(activeLabel()).toBe('b'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(handle.store.getCurrentState()).toMatchObject({ documentId: 'b', hasUnsavedChanges: true });
    expect(snapshot().sessions.find((session) => session.label === 'a')!.data).toMatchObject({
      hasUnsavedChanges: true,
      live: false,
    });
    // The public parked observation cannot expose history or its backing. Reactivate A through the
    // real carousel, and verify the exact earlier accepted history and dirty flag.
    await settle();
    await press(tab('a'));
    await waitFor(() => expect(activeLabel()).toBe('a'));
    expect(handle.store.getCurrentState()).toMatchObject({
      documentId: 'a',
      hasUnsavedChanges: true,
      history: live.history,
    });
  });

  const small = { width: 40, height: 30 };
  const large = { width: 64, height: 48 };
  it.each<[string, number, Shape, Shape]>([
    ['the same size', 1, small, small],
    ['a larger size', 1, small, large],
    ['a smaller size', 1, large, small],
    ['another size at 2x', 2, small, large],
    ['a text layer at 2x', 2, small, { ...small, redrawn: 'text' }],
    ['a shape layer at 2x', 2, small, { ...small, redrawn: 'shape' }],
  ])('asks for exactly what %s takes and returns it after the paint', async (_, ratio, from, to) => {
    vi.stubGlobal('devicePixelRatio', ratio);
    const slice = (id: string, shape: Shape) => payload(id, shape).updates as PhotoToShow;
    const needed = neighborActivationBytes(slice('a', from), slice('b', to), ratio);
    render(
      <StoreProvider>
        <WorkspaceProvider>
          <CurrentToolProvider>
            <Harness />
          </CurrentToolProvider>
        </WorkspaceProvider>
      </StoreProvider>
    );
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('b', to) }));
    act(() => {
      handle.owner.addPhoto({ label: 'a', payload: payload('a', from) });
    });

    installLedger(needed - 1);
    await press(tab('b'));
    expect(screen.getByRole('alert').textContent).toBe(denial('b'));
    expect(activeLabel()).toBe('a');
    expect(open()).toBe(0);

    installLedger(needed);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    await press(tab('b'));
    await settle();
    expect(activeLabel()).toBe('b');
    expect(ledger!.snapshot().availableBytes, 'held until a frame is painted').toBe(0);
    await act(async () => {
      for (const frame of frames.splice(0)) frame(0);
    });
    await settle();
    expect(open()).toBe(0);
  });

  const needed = () => {
    const slice = handle.store.getCurrentState();
    return neighborActivationBytes(slice, slice, 1);
  };

  it('keeps the first accepted choice and allows a later fresh choice', async () => {
    openPhotos('b', 'c', 'a');
    installLedger(needed());

    await act(async () => {
      fireEvent.click(tab('b'));
      fireEvent.click(tab('c'));
    });
    await settle();

    expect(activeLabel()).toBe('b');
    expect(open()).toBe(0);
    await press(tab('c'));
    await settle();
    expect(activeLabel()).toBe('c');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(open()).toBe(0);
  });

  it('keeps an unpainted photo’s memory through a later refused choice, close and Open', async () => {
    openPhotos('b', 'c', 'a');
    installLedger(needed());
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));

    const flushFrames = async () => {
      await act(async () => {
        for (const frame of frames.splice(0)) frame(0);
      });
      await settle();
    };
    try {
      await press(tab('b'));
      await settle();
      const before = snapshot();
      const accepted = handle.store.getCurrentState();
      await press(tab('a'));
      expect(screen.getByRole('alert')).toHaveTextContent(denial('a'));
      expect(snapshot()).toBe(before);
      expect(handle.store.getCurrentState()).toBe(accepted);
      expect(activeLabel()).toBe('b');
      expect(open()).toBe(1);

      await press(closeButton('c'));
      act(() => expect(handle.owner.addPhoto({ label: 'd', payload: payload('d') })).toMatchObject({ ok: true }));
      await settle();
      expect(labels()).toEqual(['b', 'a', 'd']);
      expect(open()).toBe(1);

      await flushFrames();
      expect(open()).toBe(0);
      await press(tab('a'));
      expect(activeLabel()).toBe('a');
      await flushFrames();
      expect(open()).toBe(0);
    } finally {
      await flushFrames();
    }
  });

  it('returns the memory when the editor goes away before the photo is painted', async () => {
    openPhotos('b', 'a');
    installLedger(needed());
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => setTimeout(() => callback(0), 10));

    await act(async () => {
      fireEvent.click(tab('b'));
    });
    cleanup();

    await vi.waitFor(() => expect(open()).toBe(0));
  });
});
