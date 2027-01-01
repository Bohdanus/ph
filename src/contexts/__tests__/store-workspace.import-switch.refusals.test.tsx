/**
 * PEWORK-1445: a switch overtakes the imports still decoding only when the photo switched to is really live. These cases drive
 * the store binding through the real provider with a host that can refuse, fail or half-apply the switch, and record the order
 * of every host call and of every `overtakeDocumentImports()`.
 */
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { documentImportRevision } from '../../hooks/useApp.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

const spy = vi.hoisted(() => ({ onOvertaken: (): unknown => undefined }));
vi.mock('../../hooks/document-import-revision.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../hooks/document-import-revision.ts')>();
  return {
    ...actual,
    overtakeDocumentImports: () => {
      spy.onOvertaken();
      actual.overtakeDocumentImports();
    },
  };
});
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 80, height: 60 };
const frame = documentFrameFromSize(size);

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const base: Layer = createMockLayer({
    id: 'base',
    name: `${documentId}-base`,
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...size },
  });
  const layers: LayersRecord = { base };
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

type Mode = 'normal' | 'refuse' | 'throw-before' | 'throw-after';

/** Photo A is parked, photo B is live and active. Every host call and every overtake lands in `calls`, in order. */
function twoPhotos() {
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return [store, withFixtureTopology(store.getCurrentState, dispatch)] as ReturnType<typeof useStore>;
    },
    { wrapper: StoreProvider }
  );
  const calls: string[] = [];
  const state = { mode: 'normal' as Mode, busy: false };
  spy.onOvertaken = () => calls.push('overtake');
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current[0].getCurrentState(),
    dispatch: (action) => {
      calls.push(action.type);
      if (action.type !== 'SWITCH_DOCUMENT' || state.mode === 'normal') return result.current[1](action);
      if (state.mode === 'refuse') return;
      if (state.mode === 'throw-before') throw new Error('boom');
      result.current[1](action);
      throw new Error('boom after the switch took effect');
    },
    canTransition: () => !state.busy,
  };
  const binding = createStoreWorkspace(host);
  act(() => result.current[1]({ type: 'REPLACE_DOCUMENT', payload: payload('photo-a') }));
  const a = binding.adoptLive('a.png')!;
  let b = '';
  act(() => {
    const outcome = binding.addPhoto({ label: 'b.png', payload: payload('photo-b') });
    if (outcome.ok) b = outcome.sessionId;
  });
  calls.length = 0;
  return { result, binding, calls, state, a, b, live: () => result.current[0].getCurrentState().documentId };
}

describe('a switch overtakes imports that are still decoding only when the photo switched to is live', () => {
  it('overtakes once, after the store has switched', async () => {
    const env = twoPhotos();
    const before = documentImportRevision();
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.a)).resolves.toEqual({ ok: true });
    });
    expect(env.live()).toBe('photo-a');
    expect(env.calls).toEqual(['SWITCH_DOCUMENT', 'overtake']);
    expect(documentImportRevision()).toBe(before + 1);
  });

  it.each([
    ['the store ignores the switch', 'refuse'],
    ['the dispatch throws before anything changed', 'throw-before'],
  ] as const)('does not overtake when %s', async (_label, mode) => {
    const env = twoPhotos();
    env.state.mode = mode;
    const before = documentImportRevision();
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.a)).resolves.toMatchObject({
        ok: false,
        reason: 'publish-failed',
      });
    });
    expect(env.live()).toBe('photo-b');
    expect(env.calls).toEqual(['SWITCH_DOCUMENT']);
    expect(documentImportRevision()).toBe(before);
  });

  it('overtakes when the dispatch throws after the photo became live, because that photo is on screen', async () => {
    const env = twoPhotos();
    env.state.mode = 'throw-after';
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {});
    const before = documentImportRevision();
    // PEWORK-1500: the store took the switch, so it succeeded; the fault is reported and the registry follows the store.
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.a)).resolves.toEqual({ ok: true });
    });
    expect(env.binding.workspace.getSnapshot().activeId).toBe(env.a);
    expect(reported).toHaveBeenCalledWith(expect.any(String), new Error('boom after the switch took effect'));
    reported.mockRestore();
    expect(env.live()).toBe('photo-a');
    expect(env.calls).toEqual(['SWITCH_DOCUMENT', 'overtake']);
    expect(documentImportRevision()).toBe(before + 1);
  });

  it('does not overtake when the transition is busy, the target is already active, or the target is unknown', async () => {
    const env = twoPhotos();
    const before = documentImportRevision();
    env.state.busy = true;
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.a)).resolves.toMatchObject({ ok: false });
    });
    env.state.busy = false;
    await act(async () => {
      await expect(env.binding.workspace.switchTo(env.b)).resolves.toMatchObject({
        ok: false,
        reason: 'already-active',
      });
      await expect(env.binding.workspace.switchTo('nobody')).resolves.toMatchObject({ ok: false });
    });
    expect(env.calls).toEqual([]);
    expect(documentImportRevision()).toBe(before);
    expect(env.live()).toBe('photo-b');
  });

  it('overtakes once for each successful switch, so an import started between two switches is overtaken by the second', async () => {
    const env = twoPhotos();
    const before = documentImportRevision();
    await act(async () => {
      await env.binding.workspace.switchTo(env.a);
    });
    const between = documentImportRevision();
    await act(async () => {
      await env.binding.workspace.switchTo(env.b);
    });
    expect(documentImportRevision()).toBe(between + 1);
    expect(between).toBe(before + 1);
    expect(env.calls.filter((call) => call === 'overtake')).toHaveLength(2);
  });
});
