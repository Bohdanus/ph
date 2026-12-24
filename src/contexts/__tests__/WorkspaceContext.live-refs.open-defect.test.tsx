// OPEN DEFECT (reviewer, batch W, HEAD 5c32082cd). Goes at src/contexts/__tests__/WorkspaceContext.live-refs.open-defect.test.tsx.
// The two `it.fails` tests state the behaviour the transition guard needs and FAIL at HEAD; vitest reports them as passed because
// of `.fails`. When production is fixed they start failing: flip them to plain `it` then. The control test is an ordinary `it`.
//
// WorkspaceProvider's `canTransition` reads `current.store.getCurrentState().currentArgs.current` and `.previewLayers.current`.
// getCurrentState() returns the reducer state, whose `currentArgs`, `previewLayers` and `transientToolPreview` are the MODULE-LEVEL
// objects of `initialState` in StoreContext.tsx, while every tool and panel writes the provider's own
// `useRef` objects exposed as `store.currentArgs` / `store.previewLayers` (the provider's `currentArgsRef` and `previewLayersRef`). Probe on the real
// provider: store.currentArgs === getCurrentState().currentArgs is false, store.previewLayers === ...previewLayers is false.
// So an unplaced text box and an in-flight tool preview (a half-pulled Levels slider) never make canTransition false in the app,
// and a carousel switch (SWITCH_DOCUMENT resets previewLayersRef) or close drops them without a word. The landed test
// 'refuses opening a second photo while composition, preview, or a filter draft is active' passes only because it writes the
// stale ref held by getCurrentState(), which no tool writes. Latent: nothing in production calls addPhoto and the carousel is
// hidden below two sessions, so this bites the moment a second photo can exist.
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

describe('OPEN DEFECT: the transition guard reads refs the tools do not write', () => {
  it.fails('refuses a transition while a tool preview sits in the STORE preview ref (the one tools write)', () => {
    const { result } = openA();
    const previews = result.current.store.previewLayers.current;
    previews.levels = {} as (typeof previews)[string];
    expect(result.current.workspace.addPhoto({ label: 'b', payload: payload('b') })).toEqual({
      ok: false,
      reason: 'busy',
    });
  });

  it.fails('refuses a transition while unplaced text sits in the STORE currentArgs ref (the one tools write)', () => {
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

  it('control: the same guard DOES fire for the stale ref that getCurrentState() holds (what the landed test writes)', () => {
    const { result } = openA();
    const previews = result.current.store.getCurrentState().previewLayers.current;
    previews.levels = {} as (typeof previews)[string];
    try {
      expect(result.current.workspace.addPhoto({ label: 'b', payload: payload('b') })).toEqual({
        ok: false,
        reason: 'busy',
      });
    } finally {
      delete previews.levels;
    }
  });
});
