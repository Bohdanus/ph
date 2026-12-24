// Reviewer proposal for PEWORK-628 (commits f0615d482, 883857987, 1c64aeb8b, 6b9798da2). Goes at
// src/contexts/__tests__/WorkspaceContext.lifecycle.test.tsx. Passes at HEAD.
// Kills mutants: M48 and M49 (a capture-phase composition listener is never removed), M52 (an open document gesture no longer
// blocks a transition), M54 (pending text no longer blocks), M56 (an open selection draft no longer blocks), M30 (closePhoto asks
// the user while the store is busy), M31 (no busy re-check after the user decided), M37 (a parked target that became active
// while the user decided is reported stale-target, not closed or 'closed').
// Also pins, as CHARACTERIZATION (flip it if syncActive is ever wired to commits), that the mounted provider's ACTIVE session
// slice is not refreshed by edits and so keeps the superseded `layers` record alive (PEWORK-628 board note PH-TRANSITION-48H-1223).
import { StrictMode, type ReactNode } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { documentFrameFromSize } from '../document-frame.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../hooks/document-gesture.ts';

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
const plain = ({ children }: { children: ReactNode }) => (
  <StoreProvider>
    <WorkspaceProvider>{children}</WorkspaceProvider>
  </StoreProvider>
);
const strict = ({ children }: { children: ReactNode }) => <StrictMode>{plain({ children })}</StrictMode>;
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, workspace: useEditorWorkspace() };
}
const compose = (type: 'compositionstart' | 'compositionend') =>
  document.dispatchEvent(new Event(type, { bubbles: true }));

function twoPhotos() {
  const env = renderHook(useHarness, { wrapper: plain });
  act(() => env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
  const owner = env.result.current.workspace;
  const aId = owner.workspace.getSnapshot().activeId!;
  act(() => void owner.addPhoto({ label: 'b', payload: payload('b') }));
  const bId = owner.workspace.getSnapshot().activeId!;
  return { ...env, owner, aId, bId };
}

afterEach(() => vi.restoreAllMocks());

describe('editor workspace owner: listeners', () => {
  it.each([
    ['plain', plain],
    ['StrictMode', strict],
  ])('%s: every capture-phase composition listener that was added is removed by unmount', (_name, wrapper) => {
    const added = vi.spyOn(document, 'addEventListener');
    const removed = vi.spyOn(document, 'removeEventListener');
    const view = renderHook(useHarness, { wrapper });
    view.unmount();
    for (const type of ['compositionstart', 'compositionend']) {
      const adds = added.mock.calls.filter((call) => call[0] === type);
      const removes = removed.mock.calls.filter((call) => call[0] === type);
      expect(adds.length, `${type} adds`).toBeGreaterThan(0);
      expect(removes.length, `${type} removes`).toBe(adds.length);
      for (const add of adds) {
        expect(add[2], `${type} is a capture listener`).toBe(true);
        expect(
          removes.some((remove) => remove[1] === add[1] && remove[2] === true),
          `${type} handler removed`
        ).toBe(true);
      }
    }
  });
});

describe('editor workspace owner: what blocks a document transition', () => {
  it('refuses opening a second photo while a document gesture is open, and allows it once released', () => {
    const { result } = renderHook(useHarness, { wrapper: plain });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    const owner = result.current.workspace;
    expect(claimDocumentGesture('freehand-lasso', 1)).toBe(true);
    try {
      expect(owner.addPhoto({ label: 'b', payload: payload('b') })).toEqual({ ok: false, reason: 'busy' });
    } finally {
      releaseDocumentGesture('freehand-lasso', 1);
    }
    act(() => expect(owner.addPhoto({ label: 'b', payload: payload('b') }).ok).toBe(true));
  });

  it('refuses while a typed-but-unplaced text box exists', () => {
    const { result } = renderHook(useHarness, { wrapper: plain });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    const owner = result.current.workspace;
    // Both refs are written on purpose: tools write `store.currentArgs`, while canTransition reads the one held by
    // `getCurrentState()` (a different object, see WorkspaceContext.live-refs.open-defect.test.tsx). This test must stay
    // green before and after that defect is fixed.
    const text = { toolName: 'text', text: 'hello', rect: { x: 0, y: 0, width: 4, height: 4 } };
    const refs = [
      result.current.store.currentArgs as { current: unknown },
      result.current.store.getCurrentState().currentArgs as { current: unknown },
    ];
    const before = refs.map((ref) => ref.current);
    for (const ref of refs) ref.current = text;
    try {
      expect(owner.addPhoto({ label: 'b', payload: payload('b') })).toEqual({ ok: false, reason: 'busy' });
    } finally {
      refs.forEach((ref, index) => (ref.current = before[index]));
    }
    act(() => expect(owner.addPhoto({ label: 'b', payload: payload('b') }).ok).toBe(true));
  });

  it('refuses while a selection draft is open', () => {
    const { result } = renderHook(useHarness, { wrapper: plain });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    const owner = result.current.workspace;
    act(() => result.current.dispatch({ type: 'START_SELECTION_DRAFT', payload: { sourceTool: 'freehand-lasso' } }));
    expect(owner.addPhoto({ label: 'b', payload: payload('b') })).toEqual({ ok: false, reason: 'busy' });
    act(() => result.current.dispatch({ type: 'CANCEL_SELECTION_DRAFT' }));
    act(() => expect(owner.addPhoto({ label: 'b', payload: payload('b') }).ok).toBe(true));
  });
});

describe('editor workspace owner: closing while the store is busy', () => {
  it('does not ask the user at all when the store is already busy', async () => {
    const { owner, aId } = twoPhotos();
    const decide = vi.fn(async () => 'discard' as const);
    compose('compositionstart');
    try {
      await expect(owner.closePhoto(aId, decide)).resolves.toEqual({ ok: false, reason: 'busy' });
    } finally {
      compose('compositionend');
    }
    expect(decide).not.toHaveBeenCalled();
    expect(owner.workspace.getSnapshot().sessions).toHaveLength(2);
  });

  it('refuses a discard answered after the store became busy, and keeps the parked photo', async () => {
    const { owner, aId } = twoPhotos();
    const outcome = await owner.closePhoto(aId, async () => {
      compose('compositionstart');
      return 'discard';
    });
    compose('compositionend');
    expect(outcome).toEqual({ ok: false, reason: 'busy' });
    expect(owner.workspace.getSnapshot().sessions.map((s) => s.data.documentId)).toEqual(['a', 'b']);
  });

  it('a parked photo that became the active one while the user decided is stale-target, still open and still live', async () => {
    const { result, owner, aId } = twoPhotos();
    let answer!: (value: 'discard') => void;
    const pending = owner.closePhoto(
      aId,
      () =>
        new Promise<'discard'>((resolve) => {
          answer = resolve;
        })
    );
    await act(async () => {
      await expect(owner.workspace.switchTo(aId)).resolves.toEqual({ ok: true });
    });
    expect(result.current.store.getCurrentState().documentId).toBe('a');
    answer('discard');
    await expect(pending).resolves.toEqual({ ok: false, reason: 'stale-target' });
    expect(owner.workspace.getSnapshot().sessions.map((s) => s.data.documentId)).toEqual(['a', 'b']);
    expect(result.current.store.getCurrentState().documentId).toBe('a');
  });
});

describe('editor workspace owner: the active session slice (characterization)', () => {
  it('is adopted once and NOT refreshed by edits: the slot keeps the superseded layers record and a stale dirty flag', () => {
    const { result } = renderHook(useHarness, { wrapper: plain });
    act(() => result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('a') }));
    const owner = result.current.workspace;
    const slot = () => owner.workspace.getSnapshot().sessions[0]!;
    const adoptedLayers = slot().data.layers;
    expect(result.current.store.getCurrentState().layers).toBe(adoptedLayers);
    act(() => result.current.dispatch({ type: 'SET_LAYERS', payload: { ...adoptedLayers } }));
    act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    expect(result.current.store.getCurrentState().layers).not.toBe(adoptedLayers);
    expect(slot().data.layers).toBe(adoptedLayers);
    expect(slot().data.hasUnsavedChanges).toBe(false);
    expect(result.current.store.getCurrentState().hasUnsavedChanges).toBe(true);
  });
});
