import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';
import type { LayersRecord } from '../../../contexts/layer-types.ts';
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
 * PEWORK-1622: a Close agrees to lose what the button said it would lose when the button was drawn. If the photo gained
 * unsaved changes after that, the close the owner is asked for must not discard them. Through the real store and
 * workspace, running the handler of the render the user saw after the state has moved on.
 */
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const size = { width: 4, height: 4 };
  const frame = documentFrameFromSize(size);
  const layers: LayersRecord = {
    base: createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
  };
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}

type Handle = { owner: EditorWorkspace; dispatch: ReturnType<typeof useStore>[1] };
const handle = {} as Handle;
function Harness() {
  const [, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, dispatch });
  });
  return <WorkspaceCarousel />;
}

const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 40);
    });
  });
afterEach(async () => {
  await settle();
  cleanup();
  vi.restoreAllMocks();
});

const dirty = (value: boolean) => act(() => handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: value }));
const labels = () => handle.owner.workspace.getSnapshot().sessions.map((session) => session.label);
const alertText = () =>
  screen
    .queryAllByRole('alert')
    .map((alert) => alert.textContent)
    .join(' | ');

/** a, then b live; a is parked dirty, b is as `liveDirty` says. */
function openAB(liveDirty: boolean, parkedDirty = true) {
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <Harness />
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  dirty(parkedDirty);
  act(() => {
    handle.owner.addPhoto({ label: 'b', payload: payload('b') });
  });
  dirty(liveDirty);
}

/** The click handler React holds for the element as it is drawn now, to be run after the screen has moved on. */
function handlerNow(element: HTMLElement) {
  const key = Object.keys(element).find((name) => name.startsWith('__reactProps$'))!;
  const props = (element as unknown as Record<string, { onClick: (event: unknown) => void }>)[key]!;
  return (detail = 1) =>
    act(async () => {
      props.onClick({ detail, currentTarget: element, stopPropagation: () => {}, preventDefault: () => {} });
    });
}

describe('a close drawn before the photo changed', () => {
  it('does not discard a photo that gained unsaved changes after a plain Close was drawn', async () => {
    openAB(false);
    const plain = screen.getByRole('button', { name: 'Close b' });
    const stale = handlerNow(plain);

    dirty(true);
    await stale();
    await settle();

    expect(labels()).toEqual(['a', 'b']);
    expect(alertText()).toContain('"b" has unsaved changes. Press Discard to close it without saving.');

    // The control was redrawn as the discard; pressing that one is the consent.
    fireEvent.click(screen.getByRole('button', { name: 'Close b and discard unsaved changes' }));
    await settle();
    expect(labels()).toEqual(['a']);
  });

  it('does not discard a photo that gained unsaved changes between the press and the owner asking', async () => {
    openAB(false);
    const plain = screen.getByRole('button', { name: 'Close b' });
    const closePhoto = handle.owner.closePhoto.bind(handle.owner);
    // The change lands after the carousel's own check and before the owner reads the photo to ask about it.
    vi.spyOn(handle.owner, 'closePhoto').mockImplementationOnce((...args) => {
      dirty(true);
      return closePhoto(...args);
    });

    fireEvent.click(plain);
    await settle();

    expect(labels()).toEqual(['a', 'b']);
    expect(alertText()).toContain('"b" has unsaved changes. Press Discard to close it without saving.');

    fireEvent.click(screen.getByRole('button', { name: 'Close b and discard unsaved changes' }));
    await settle();
    expect(labels()).toEqual(['a']);
  });

  it('does not discard a parked photo the owner reads as dirty after a plain Close was drawn for it', async () => {
    openAB(false, false);
    const plain = screen.getByRole('button', { name: 'Close a' });
    const closePhoto = handle.owner.closePhoto.bind(handle.owner);
    // The owner's record of the parked photo is dirty by the time it asks.
    vi.spyOn(handle.owner, 'closePhoto').mockImplementationOnce((id, decide) =>
      closePhoto(id, (record) => decide({ ...record, data: { ...record.data, hasUnsavedChanges: true } }))
    );

    fireEvent.click(plain);
    await settle();

    expect(labels()).toEqual(['a', 'b']);
    expect(alertText()).toContain('"a" has unsaved changes. Press Discard to close it without saving.');
  });

  it('closes a photo whose Close was drawn clean and still is', async () => {
    openAB(false);
    fireEvent.click(screen.getByRole('button', { name: 'Close b' }));
    await settle();
    expect(labels()).toEqual(['a']);
  });

  it('closes a photo whose Discard was drawn and which was saved since: nothing is lost', async () => {
    openAB(true);
    const named = screen.getByRole('button', { name: 'Close b and discard unsaved changes' });
    const stale = handlerNow(named);

    dirty(false);
    await stale();
    await settle();

    expect(labels()).toEqual(['a']);
  });

  it('closes a dirty photo through the Discard it was drawn with', async () => {
    openAB(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close b and discard unsaved changes' }));
    await settle();
    expect(labels()).toEqual(['a']);
  });
});
