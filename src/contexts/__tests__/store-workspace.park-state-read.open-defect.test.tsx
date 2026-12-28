/**
 * PEWORK-1535 review: the park path reads the store twice while it runs. The first read (is the live photo the one asked for)
 * comes before anything changes. The second comes right after the park dispatch, inside the registry's transaction, and decides
 * whether the store took the park. A read that throws there is not caught the way a throwing dispatch now is, so the registry is
 * rolled back over a store that already shows the shell: the registry names the closed photo, the store shows nothing, and no
 * photo can be brought back (the parked one is refused as "not the shell", the named one is not live).
 *
 * The real store's read cannot throw today, so this is INJECTED and low in severity; it is the same shape of defect that the
 * dispatch fix closed, one read further on. `it.fails` documents it; delete the wrapper when the read is covered by the same rule.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { UNINITIALIZED_DOCUMENT_ID } from '../../engine/workspace/store-session.ts';
import type { LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const overtaken = vi.hoisted(() => vi.fn());
vi.mock('../../hooks/document-import-revision.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/document-import-revision.ts')>();
  return { ...actual, overtakeDocumentImports: overtaken };
});

const size = { width: 80, height: 60 };
const frame = documentFrameFromSize(size);
const BOOM = new Error('the store could not be read');

function replacePayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers: LayersRecord = {
    base: createMockLayer({ id: 'base', name: documentId, order: 0, isBedrock: true, pos: { x: 0, y: 0, ...size } }),
  };
  return {
    documentId,
    history: [
      {
        id: `baseline-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

/** Photo A and photo B are open and B is on screen. The Nth read of the store during the next close throws. */
function twoPhotos() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return [store, withFixtureTopology(store.getCurrentState, dispatch)] as ReturnType<typeof useStore>;
    },
    { wrapper: StoreProvider }
  );
  const control = { reads: 0, throwOnRead: 0 };
  const host: StoreWorkspaceHost = {
    getCurrentState: () => {
      if (control.throwOnRead > 0 && ++control.reads === control.throwOnRead) throw BOOM;
      return result.current[0].getCurrentState();
    },
    dispatch: (action) => result.current[1](action),
    prepare: async (target) => target.data,
    afterPaint: () => Promise.resolve(),
  };
  const binding = createStoreWorkspace(host);
  setExportMemoryPolicy({
    ledger: new WorkspaceMemoryLedger(1_000_000_000),
    canvasCopies: 1,
    encoderCopies: 0,
    qualified: true,
  });
  act(() => result.current[1]({ type: 'REPLACE_DOCUMENT', payload: replacePayload('park-read-a') }));
  const a = binding.adoptLive('a.png')!;
  let b = '';
  act(() => {
    const added = binding.addPhoto({ label: 'b.png', payload: replacePayload('park-read-b') });
    if (added.ok) b = added.sessionId;
  });
  overtaken.mockClear();
  return {
    a,
    b,
    binding,
    control,
    live: () => result.current[0].getCurrentState(),
    snapshot: () => binding.workspace.getSnapshot(),
  };
}

function closeActive(env: ReturnType<typeof twoPhotos>, readThatThrows: number) {
  env.control.reads = 0;
  env.control.throwOnRead = readThatThrows;
  let thrown: unknown;
  act(() => {
    try {
      env.binding.closeActiveWithoutNeighbor(env.b);
    } catch (error) {
      thrown = error;
    }
  });
  env.control.throwOnRead = 0;
  return thrown;
}

afterEach(() => {
  cleanup();
  setExportMemoryPolicy(null);
});

describe('the park path when the store cannot be read', () => {
  it('changes nothing when the read before the park throws, and the same close works when asked again', () => {
    const env = twoPhotos();
    const before = env.snapshot();
    expect(closeActive(env, 1)).toBe(BOOM);
    expect(env.snapshot()).toBe(before);
    expect(env.live().documentId).toBe('park-read-b');
    expect(overtaken).not.toHaveBeenCalled();

    expect(closeActive(env, 0)).toBeUndefined();
    expect(env.live().documentId).toBe(UNINITIALIZED_DOCUMENT_ID);
    expect(env.snapshot().activeId).toBeNull();
  });

  it.fails('leaves the registry agreeing with the store when the read after the park throws', async () => {
    const env = twoPhotos();
    closeActive(env, 2);
    // The store took the park, so the registry may not name a photo that is not live.
    expect(env.live().documentId).toBe(UNINITIALIZED_DOCUMENT_ID);
    expect(env.snapshot().activeId).toBeNull();
    let outcome: Awaited<ReturnType<typeof env.binding.activateFromShell>> | undefined;
    await act(async () => {
      outcome = await env.binding.activateFromShell(env.a);
    });
    expect(outcome).toEqual({ ok: true });
  });
});
