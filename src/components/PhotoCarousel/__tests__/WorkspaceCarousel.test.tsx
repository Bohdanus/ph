import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { describe, expect, it } from 'vitest';
import { StoreProvider, useStore, type Action, type StoreData } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { acceptedSave } from '../../../__tests__/fixtures/accepted-save.ts';
import { createMockLayer } from '../../../__tests__/fixtures/layer.ts';
import { useApp } from '../../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import WorkspaceCarousel from '../WorkspaceCarousel.tsx';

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

let workspaceOwner: ReturnType<typeof useEditorWorkspace>;
let acknowledgeSave: ReturnType<typeof useApp>['handleImageSave'];
let liveState: () => StoreData;
function Harness() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const { handleImageSave } = useApp();
  useLayoutEffect(() => {
    acknowledgeSave = handleImageSave;
    liveState = () => store.getCurrentState();
    workspaceOwner = owner;
  });
  return (
    <>
      <button onClick={() => dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') })}>Open A</button>
      <button onClick={() => dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true })}>Mark dirty</button>
      <button onClick={() => owner.addPhoto({ label: 'b', payload: payload('b') })}>Open B</button>
      <output data-testid="current-document">{store.getCurrentState().documentId}</output>
      <WorkspaceCarousel />
    </>
  );
}

function renderHarness() {
  return render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  );
}

async function openTwoPhotos() {
  fireEvent.click(screen.getByRole('button', { name: 'Open A' }));
  await waitFor(() => expect(screen.getByTestId('current-document')).toHaveTextContent('a'));
  fireEvent.click(screen.getByRole('button', { name: 'Open B' }));
  await waitFor(() => expect(screen.getByRole('tab', { name: 'b' })).toBeInTheDocument());
}

describe('workspace carousel', () => {
  it('switches and closes the selected session through the real workspace', async () => {
    renderHarness();
    expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull();
    await openTwoPhotos();
    fireEvent.click(screen.getByRole('tab', { name: 'a' }));
    await waitFor(() => expect(screen.getByTestId('current-document')).toHaveTextContent('a'));
    fireEvent.click(screen.getByRole('button', { name: 'Close b' }));
    await waitFor(() => expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull());
    expect(screen.getByTestId('current-document')).toHaveTextContent('a');
  });

  it('refuses switching during composition and closes the active photo after it ends', async () => {
    renderHarness();
    await openTwoPhotos();
    document.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    fireEvent.click(screen.getByRole('tab', { name: 'a' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Could not switch'));
    expect(screen.getByTestId('current-document')).toHaveTextContent('b');
    document.dispatchEvent(new Event('compositionend', { bubbles: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Close b' }));
    await waitFor(() => expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull());
    expect(screen.getByTestId('current-document')).toHaveTextContent('a');
  });

  it('labels discarding dirty active and background photos and closes only the requested one', async () => {
    renderHarness();
    fireEvent.click(screen.getByRole('button', { name: 'Open A' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark dirty' }));
    await waitFor(() => expect(screen.getByTestId('current-document')).toHaveTextContent('a'));
    fireEvent.click(screen.getByRole('button', { name: 'Open B' }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'b' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Mark dirty' }));
    expect(screen.getByRole('button', { name: 'Close a and discard unsaved changes' })).toHaveTextContent('Discard');
    expect(screen.getByRole('button', { name: 'Close b and discard unsaved changes' })).toHaveTextContent('Discard');
    fireEvent.click(screen.getByRole('button', { name: 'Close a and discard unsaved changes' }));
    await waitFor(() => expect(screen.queryByRole('tablist', { name: 'Open photos' })).toBeNull());
    expect(screen.getByTestId('current-document')).toHaveTextContent('b');
  });

  const saved = (response: Omit<Parameters<typeof acknowledgeSave>[0], 'format'>) =>
    act(() => acknowledgeSave(acceptedSave(liveState(), { format: 'image/png', ...response })));
  const captions = () =>
    screen.getAllByRole('tab').map((tab) => within(tab).getByTestId('photo-carousel-caption').textContent);
  const switchTo = async (name: string, documentId: string) => {
    fireEvent.click(screen.getByRole('tab', { name }));
    await waitFor(() => expect(screen.getByTestId('current-document')).toHaveTextContent(documentId));
  };

  it('titles the photo with the name its save was accepted under, and only that photo', async () => {
    renderHarness();
    await openTwoPhotos();
    await switchTo('a', 'a');
    saved({ fileName: 'renamed.png' });
    expect(captions()).toEqual(['renamed.png', 'b']);
    // A newer edit keeps the photo unsaved, but the name is still accepted.
    saved({ fileName: 'again.png', documentSinceSave: 'edited' });
    expect(captions()).toEqual(['again.png', 'b']);

    await switchTo('b', 'b');
    expect(captions()).toEqual(['again.png', 'b']);
    // The save of A settles after the switch: it names neither photo.
    saved({ fileName: 'stale.png', documentSinceSave: 'replaced' });
    expect(captions()).toEqual(['again.png', 'b']);

    await switchTo('again.png', 'a');
    expect(captions()).toEqual(['again.png', 'b']);
    expect(screen.getByRole('button', { name: 'Close again.png' })).toHaveAttribute('title', 'Close again.png');
    expect(screen.getByRole('button', { name: 'Close b' })).toBeInTheDocument();
  });

  it('writes a title once: unrelated changes to the live photo leave the registry alone', async () => {
    renderHarness();
    await openTwoPhotos();
    saved({ fileName: 'renamed.png' });
    const before = workspaceOwner.workspace.getSnapshot();
    fireEvent.click(screen.getByRole('button', { name: 'Mark dirty' }));
    expect(screen.getByRole('tab', { name: /^renamed\.png ?unsaved changes$/ })).toBeInTheDocument();
    expect(workspaceOwner.workspace.getSnapshot()).toBe(before);
  });
});
