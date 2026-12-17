import { act, render } from '@testing-library/react';
import { useEffect } from 'react';
import { describe, expect, it } from 'vitest';

import { StoreProvider, useStore, type StoreData, type StoreDispatch } from '../StoreContext.tsx';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';
import { checkDataToken, checkPresentationToken } from '../../engine/workspace/session-identity.ts';
import {
  captureStoreDataToken,
  captureStorePresentationToken,
  observeStoreSession,
} from '../../engine/workspace/store-session.ts';

const layerId = 'layer-1';
const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, width: 400, height: 300 };

const makeLayer = (): Layer =>
  ({
    id: layerId,
    name: 'Layer',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 100, height: 80 },
    presentationBounds: null,
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 100, height: 80 } },
    operations: [],
  }) satisfies Layer;

const baseline = (): HistoryItem => ({
  id: 'baseline',
  actionName: OPEN_DOCUMENT_ACTION,
  layerId,
  documentSource: { layers: { [layerId]: makeLayer() }, size, frame },
});

const edit = (id: string): HistoryItem => ({ id, actionName: TOOL_ACTION, layerId, args: { toolName: 'blur' } });

function mount() {
  const ref: { current: { store: StoreData; dispatch: StoreDispatch } | null } = { current: null };
  const Probe = () => {
    const [store, dispatch] = useStore();
    useEffect(() => {
      ref.current = { store, dispatch };
    }, [store, dispatch]);
    return null;
  };
  render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  return {
    store: () => ref.current!.store,
    open: (documentId: string) =>
      act(() => {
        ref.current!.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: { documentId, history: [baseline()], updates: { totalSize: size } },
        });
      }),
    edit: (id: string) =>
      act(() => {
        ref.current!.dispatch({ type: 'COMMIT_DOCUMENT_EDIT', payload: { historyItem: edit(id) } });
      }),
  };
}

describe('the real store read as one workspace session (PEWORK-574 slice 2)', () => {
  it('has no session before any document, so there is no target to hand out', () => {
    const app = mount();

    expect(observeStoreSession(app.store())).toBeNull();
    expect(captureStoreDataToken(app.store())).toBeNull();
    expect(captureStorePresentationToken(app.store())).toBeNull();
  });

  it('observes the opened document by its generated id, revision and branch revision', () => {
    const app = mount();
    app.open('doc-a');

    expect(observeStoreSession(app.store())).toMatchObject({
      sessionId: 'doc-a',
      revision: app.store().documentRevision,
      branchRevision: app.store().branchRevision,
      closed: false,
      active: true,
    });
  });

  it('refuses a token from document A after document B replaces it, though both share layer and row ids', () => {
    const app = mount();
    app.open('doc-a');
    const data = captureStoreDataToken(app.store())!;
    const presentation = captureStorePresentationToken(app.store())!;
    expect(checkDataToken(data, observeStoreSession(app.store()))).toEqual({ ok: true });

    app.open('doc-b');

    expect(app.store().layers).toBeDefined();
    expect(checkDataToken(data, observeStoreSession(app.store()))).toEqual({ ok: false, reason: 'other-session' });
    expect(checkPresentationToken(presentation, observeStoreSession(app.store()))).toEqual({
      ok: false,
      reason: 'other-session',
    });
  });

  it('refuses a token captured before an edit of the same document', () => {
    const app = mount();
    app.open('doc-a');
    const data = captureStoreDataToken(app.store())!;

    app.edit('blur-1');

    const verdict = checkDataToken(data, observeStoreSession(app.store()));
    expect(verdict.ok).toBe(false);
    // The edit moves one of the two counters; either way the old token is refused for that reason, not as a stranger.
    expect(['revision-changed', 'branch-changed']).toContain(!verdict.ok && verdict.reason);
  });

  it('accepts a token again for the same document when nothing changed', () => {
    const app = mount();
    app.open('doc-a');
    const first = captureStoreDataToken(app.store())!;
    const second = captureStoreDataToken(app.store())!;

    expect(second).toEqual(first);
    expect(checkDataToken(second, observeStoreSession(app.store()))).toEqual({ ok: true });
  });
});
