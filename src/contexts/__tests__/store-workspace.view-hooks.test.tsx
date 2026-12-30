/**
 * What the workspace asks of its host about what a photo has on screen beyond its document (the view, the samplers, the
 * ruler line): it captures that for the photo that leaves, puts it back when that photo returns, and clears it for a
 * photo that has none of its own. Through the real store and registry, with a host that only records the calls.
 *
 * Fails if: a route that makes another photo live (a switch, Add Photo, closing the live photo, leaving the workspace
 * shell) skips the capture of the leaving photo or the restore of the arriving one; the only photo or a photo closed
 * without a neighbour leaves its measurements on screen; or the Add Photo path that surfaces an error after the
 * replacement committed forgets the photo it replaced.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';

const size = { width: 8, height: 6 };
const frame = documentFrameFromSize(size);
const BOOM = new Error('the disposal failed after the replacement');

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layer = createMockLayer({
    id: 'base',
    name: documentId,
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...size },
  });
  const layers = { base: layer };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: `${documentId}.png` },
  };
}

let counter = 0;

function setup(options: { throwAfterReplace?: boolean } = {}) {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return [store, withFixtureTopology(store.getCurrentState, dispatch)] as ReturnType<typeof useStore>;
    },
    { wrapper: StoreProvider }
  );
  const events: string[] = [];
  const liveId = () => result.current[0].getCurrentState().documentId;
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current[0].getCurrentState(),
    dispatch: (action) => {
      result.current[1](action);
      if (options.throwAfterReplace && action.type === 'REPLACE_DOCUMENT' && action.payload.retainOutgoing) throw BOOM;
    },
    capturePhotoView: () => {
      const id = liveId();
      events.push(`capture:${id}`);
      return () => events.push(`restore:${id}`);
    },
    resetPhotoView: () => events.push('reset'),
  };
  const binding = createStoreWorkspace(host);
  const n = ++counter;
  const docA = `view-a-${n}`;
  const docB = `view-b-${n}`;
  act(() => result.current[1]({ type: 'REPLACE_DOCUMENT', payload: payload(docA) }));
  const a = binding.adoptLive('photo.png')!;
  const addB = () => {
    let b = '';
    act(() => {
      const outcome = binding.addPhoto({ label: 'photo.png', payload: payload(docB) });
      if (outcome.ok) b = outcome.sessionId;
    });
    return b;
  };
  const switchTo = async (id: string) => {
    await act(async () => {
      await binding.workspace.switchTo(id);
    });
  };
  const close = async (id: string) => {
    await act(async () => {
      await binding.closePhoto(id, async () => 'discard');
    });
  };
  return { binding, events, liveId, a, docA, docB, addB, switchTo, close };
}

afterEach(async () => {
  await act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
  setExportMemoryPolicy(null);
});

describe('what a photo has on screen, as the workspace hands it over', () => {
  it('a photo added beside another opens clean, and each photo comes back to what it left', async () => {
    const env = setup();
    const b = env.addB();
    expect(env.events).toEqual([`capture:${env.docA}`, 'reset']);

    env.events.length = 0;
    await env.switchTo(env.a);
    expect(env.events).toEqual([`capture:${env.docB}`, `restore:${env.docA}`]);

    env.events.length = 0;
    await env.switchTo(b);
    expect(env.events).toEqual([`capture:${env.docA}`, `restore:${env.docB}`]);
  });

  it('closing the live photo shows the one that was parked as it was left', async () => {
    const env = setup();
    const b = env.addB();
    env.events.length = 0;

    await env.close(b);

    expect(env.liveId()).toBe(env.docA);
    expect(env.events).toEqual([`capture:${env.docB}`, `restore:${env.docA}`]);
  });

  it('closing the only photo clears what it had on screen', async () => {
    const env = setup();
    env.events.length = 0;

    await env.close(env.a);

    expect(env.events).toEqual(['reset']);
  });

  it('closing the live photo without a neighbour clears it, and the shell brings the other back as it was', async () => {
    const env = setup();
    const b = env.addB();
    const ledger = new WorkspaceMemoryLedger(1_000_000_000);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
    env.events.length = 0;

    act(() => void env.binding.closeActiveWithoutNeighbor(b));
    expect(env.liveId()).toBe('uninitialized');
    expect(env.events).toEqual(['reset']);

    env.events.length = 0;
    await act(async () => {
      await env.binding.activateFromShell(env.a);
    });
    expect(env.liveId()).toBe(env.docA);
    expect(env.events).toEqual([`restore:${env.docA}`]);
  });

  it('an Add Photo whose replacement committed before an error surfaced still opens clean and keeps what it left', async () => {
    const env = setup({ throwAfterReplace: true });
    let thrown: unknown;
    act(() => {
      try {
        env.binding.addPhoto({ label: 'photo.png', payload: payload(env.docB) });
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBe(BOOM);
    expect(env.liveId()).toBe(env.docB);
    expect(env.events).toEqual([`capture:${env.docA}`, 'reset']);

    env.events.length = 0;
    await env.switchTo(env.a);
    expect(env.events).toEqual([`capture:${env.docB}`, `restore:${env.docA}`]);
  });
});
