import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { captureDocumentSlice } from '../../../contexts/document-slice.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';
import { CurrentToolProvider } from '../../../contexts/useCurrentTool.tsx';

/**
 * PEWORK-1421: parked photos with nothing active must stay reachable. FIXTURE, NOT THE MOUNTED RUNTIME TRANSITION: nothing in
 * production parks the live photo yet (PEWORK-581 S4), so `parkLive` below drives the real registry and the real store by hand.
 */
const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = {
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

type Handle = {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
};
const handle = {} as Handle;
function Harness() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return (
    <CurrentToolProvider>
      <WorkspaceCarousel />
    </CurrentToolProvider>
  );
}

const sessions = () => handle.owner.workspace.getSnapshot().sessions;

/** Opens the named photos (the last is live and dirty, the others parked dirty). */
function openPhotos(...names: string[]) {
  render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
  const [first, ...rest] = names;
  if (first === undefined) return;
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(first) }));
  act(() => handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
  for (const name of rest) {
    act(() => {
      handle.owner.addPhoto({ label: name, payload: payload(name) });
    });
    act(() => handle.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
  }
}

function parkLive() {
  act(() => {
    const id = handle.owner.workspace.getSnapshot().activeId;
    expect(handle.owner.workspace.parkActive(id, captureDocumentSlice(handle.store.getCurrentState()))).toBe(true);
    handle.dispatch({ type: 'PARK_LIVE_DOCUMENT' });
  });
  expect(handle.store.isWorkspaceShell()).toBe(true);
}

/** Closes a parked photo through the owner, so a fixture can reach "one survivor, nothing active". */
async function closeByLabel(label: string) {
  await act(async () => {
    const id = sessions().find((session) => session.label === label)!.id;
    expect((await handle.owner.closePhoto(id, async () => 'discard')).ok).toBe(true);
  });
}

/** Any decode or new raster while showing or closing in the shell would be an allocation under memory pressure. */
function watchRasters() {
  const decode = vi.fn();
  vi.stubGlobal('createImageBitmap', decode);
  const create = vi.spyOn(document, 'createElement');
  return () => {
    expect(decode).not.toHaveBeenCalled();
    expect(create.mock.calls.filter(([tag]) => tag === 'canvas' || tag === 'img')).toHaveLength(0);
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const tab = (name: string) => screen.getByRole('tab', { name: new RegExp(`^${name}`) });
const tabs = () => screen.queryAllByRole('tab');

describe('workspace carousel: parked photos with nothing active', () => {
  it('shows nothing with no photos, and nothing for the one active photo', () => {
    openPhotos();
    expect(screen.queryByRole('tablist')).toBeNull();
    act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    expect(sessions()).toHaveLength(1);
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('keeps one parked survivor visible, unsaved, closable and undecoded', async () => {
    openPhotos('a', 'b');
    parkLive();
    const check = watchRasters();
    await closeByLabel('b');
    expect(tabs()).toHaveLength(1);
    expect(tab('a')).toHaveAttribute('aria-selected', 'false');
    expect(tab('a')).toHaveAttribute('tabindex', '0');
    expect(tab('a')).toHaveTextContent('unsaved changes');
    expect(screen.getByRole('button', { name: 'Close a and discard unsaved changes' })).toHaveAttribute(
      'tabindex',
      '0'
    );
    expect(within(tab('a')).getByTestId('photo-carousel-placeholder')).toBeInTheDocument();
    expect(screen.queryByTestId('photo-carousel-thumb')).toBeNull();
    check();
  });

  it('keeps several parked survivors, and focus alone activates none', () => {
    openPhotos('a', 'b');
    parkLive();
    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    act(() => tab('a').focus());
    fireEvent.keyDown(tab('a'), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tab('b'));
    expect(tabs().map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'false']);
    expect(activate).not.toHaveBeenCalled();
  });

  it('asks the owner once for the chosen photo and, when refused, says so and keeps every photo', async () => {
    openPhotos('a', 'b', 'c');
    parkLive();
    await closeByLabel('c');
    const before = sessions();
    const target = before.find((session) => session.label === 'b')!.id;
    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    // Enter must not also run the browser's synthesized click.
    expect(fireEvent.keyDown(tab('b'), { key: 'Enter' })).toBe(false);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Could not open this photo. It is still open and unchanged.')
    );
    // jsdom resolves no colours: the classes are what keep the text readable in both themes.
    expect(screen.getByRole('alert')).toHaveClass('bg-red-50', 'text-red-800', 'dark:bg-red-950', 'dark:text-red-200');
    expect(activate.mock.calls).toEqual([[target]]);
    expect(sessions()).toEqual(before);
    expect(tabs()).toHaveLength(2);
    expect(handle.store.getCurrentState().hasImage).toBe(false);
  });

  it('closes one parked photo without activating or discarding another, then the last', async () => {
    openPhotos('a', 'b');
    parkLive();
    const survivor = sessions().find((session) => session.label === 'a');
    const activate = vi.spyOn(handle.owner, 'activateFromShell');
    const check = watchRasters();
    fireEvent.click(screen.getByRole('button', { name: 'Close b and discard unsaved changes' }));
    await waitFor(() => expect(tabs()).toHaveLength(1));
    expect(sessions()).toEqual([survivor]);
    expect(handle.owner.workspace.getSnapshot().activeId).toBeNull();
    expect(handle.store.isWorkspaceShell()).toBe(true);
    expect(activate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close a and discard unsaved changes' }));
    await waitFor(() => expect(screen.queryByRole('tablist')).toBeNull());
    expect(sessions()).toHaveLength(0);
    check();
  });
});
