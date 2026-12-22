import { StrictMode, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { documentFrameFromSize } from '../document-frame.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
function payload(id: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layer = createMockLayer({ id: 'base', name: id, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } });
  const layers = { base: layer };
  return {
    documentId: id,
    history: [
      { id: `open-${id}`, actionName: OPEN_DOCUMENT_ACTION, layerId: 'base', documentSource: { layers, size, frame } },
    ],
    updates: { layers, totalSize: size, documentFrame: frame, fileName: id, hasImage: true },
  };
}
function Wrapper({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </StrictMode>
  );
}
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, workspace: useEditorWorkspace() };
}

describe('editor workspace owner', () => {
  it('keeps one binding through renders and Strict Mode replay', () => {
    const { result, rerender } = renderHook(useHarness, { wrapper: Wrapper });
    const owner = result.current.workspace;
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    expect(result.current.workspace).toBe(owner);
    expect(owner.adoptLive('a')).toBeTruthy();
    rerender();
    expect(result.current.workspace).toBe(owner);
    expect(owner.workspace.getSnapshot().sessions).toHaveLength(1);
  });

  it('invalidates an outstanding close decision on owner unmount', async () => {
    const { result, unmount } = renderHook(useHarness, { wrapper: Wrapper });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    const owner = result.current.workspace;
    const id = owner.adoptLive('a')!;
    let answer!: (answer: 'discard') => void;
    const pending = owner.closePhoto(
      id,
      () =>
        new Promise((resolve) => {
          answer = resolve;
        })
    );
    unmount();
    answer('discard');
    await expect(pending).resolves.toEqual({ ok: false, reason: 'cancelled' });
    expect(owner.workspace.getSnapshot().sessions).toHaveLength(1);
  });
  it('refuses opening a second photo while composition, preview, or a filter draft is active', () => {
    const { result } = renderHook(useHarness, { wrapper: Wrapper });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    const owner = result.current.workspace;
    owner.adoptLive('a');
    const attempt = () => owner.addPhoto({ label: 'b', payload: payload('b') });
    document.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    expect(attempt()).toEqual({ ok: false, reason: 'busy' });
    document.dispatchEvent(new Event('compositionend', { bubbles: true }));
    const previews = result.current.store.getCurrentState().previewLayers.current;
    previews.test = {} as (typeof previews)[string];
    expect(attempt()).toEqual({ ok: false, reason: 'busy' });
    delete previews.test;
    const unregister = registerFilterGalleryDraftOwner({ discard() {}, preview: () => null });
    expect(attempt()).toEqual({ ok: false, reason: 'busy' });
    unregister();
    act(() => expect(attempt().ok).toBe(true));
    expect(result.current.store.getCurrentState().documentId).toBe('b');
  });
});
