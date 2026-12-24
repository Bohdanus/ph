// The workspace transition guard must read the refs the tools write (`store.currentArgs`, `store.previewLayers`), not
// the placeholders on getCurrentState(): otherwise a switch or close silently drops unplaced text or a live preview.
import { type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { documentFrameFromSize } from '../document-frame.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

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
const wrapper = ({ children }: { children: ReactNode }) => (
  <StoreProvider>
    <WorkspaceProvider>{children}</WorkspaceProvider>
  </StoreProvider>
);
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, workspace: useEditorWorkspace() };
}
function openA() {
  const env = renderHook(useHarness, { wrapper });
  act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  return env;
}

describe('the transition guard reads the refs the tools write', () => {
  it('refuses a transition while a tool preview sits in the STORE preview ref (the one tools write)', () => {
    const { result } = openA();
    const previews = result.current.store.previewLayers.current;
    previews.levels = {} as (typeof previews)[string];
    expect(result.current.workspace.addPhoto({ label: 'b', payload: payload('b') })).toEqual({
      ok: false,
      reason: 'busy',
    });
  });

  it('refuses a transition while unplaced text sits in the STORE currentArgs ref (the one tools write)', () => {
    const { result } = openA();
    (result.current.store.currentArgs as { current: unknown }).current = {
      toolName: 'text',
      text: 'hello',
      rect: { x: 0, y: 0, width: 4, height: 4 },
    };
    expect(result.current.workspace.addPhoto({ label: 'b', payload: payload('b') })).toEqual({
      ok: false,
      reason: 'busy',
    });
  });

  it('allows the transition once the preview and the text are gone', () => {
    const { result } = openA();
    const previews = result.current.store.previewLayers.current;
    previews.levels = {} as (typeof previews)[string];
    delete previews.levels;
    (result.current.store.currentArgs as { current: unknown }).current = { toolName: 'text', text: '' };
    let added: unknown;
    act(() => {
      added = result.current.workspace.addPhoto({ label: 'b', payload: payload('b') });
    });
    expect(added).toMatchObject({ ok: true });
  });
});
