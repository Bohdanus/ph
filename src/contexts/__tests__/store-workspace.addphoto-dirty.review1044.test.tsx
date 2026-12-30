/**
 * WHERE: src/contexts/__tests__/store-workspace.addphoto-dirty.review1044.test.tsx (new file; pure jsdom, real
 * StoreProvider, real UnsavedChangesProvider, real createStoreWorkspace; touches no git, no hooks, no files).
 *
 * PEWORK-1044 independent review. These tests pass at HEAD 77b23dff8 and each pin a behaviour of the changed
 * addPhoto line (`hasUnsavedChanges: request.payload.updates.hasUnsavedChanges ?? false`) that the landed tests
 * leave unpinned:
 *  - the payload flag matrix (true, false, omitted, explicit undefined) over BOTH a dirty and a clean outgoing
 *    photo, each checked in the live store, in the new session and after a round trip A -> B -> A -> B
 *    (landed tests: omitted over dirty only, true over dirty/clean, false over dirty; omitted over CLEAN and
 *    explicit `undefined` are not pinned, so `?? (before.hasUnsavedChanges ? false : undefined)` and
 *    `{ hasUnsavedChanges: ..., ...request.payload.updates }` (spread last) both survive);
 *  - three photos in a chain: a later photo's flag never leaks back into an earlier parked one;
 *  - the prompt and unload guard against the real provider when the payload OMITS the flag (the landed 948
 *    tests give every payload an explicit `hasUnsavedChanges: false`, so none of them exercises the default).
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges } from '../UnsavedChangesContext.tsx';
import { createStoreWorkspace, type StoreWorkspaceHost } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function photoLayers(tag: string): LayersRecord {
  const make = (id: string, order: number, isBedrock: boolean): Layer =>
    ({
      ...createMockLayer({ id, name: `${tag}-${id}`, order, isBedrock, pos: { x: 0, y: 0, width: 800, height: 600 } }),
      source: {
        kind: 'blank',
        color: '#ffffff',
        opacity: 1,
        isBedrock,
        ...(isBedrock ? { size: { width: 800, height: 600 } } : { pos: { x: 0, y: 0, width: 800, height: 600 } }),
      },
    }) as Layer;
  return { base: make('base', 0, true), target: make('target', 1, false) };
}

type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
type Flag = boolean | 'omit' | 'undefined';

/** A REPLACE_DOCUMENT payload whose `hasUnsavedChanges` is true, false, absent, or present-but-undefined. */
function payloadWith(documentId: string, tag: string, flag: Flag): Payload {
  const layers = photoLayers(tag);
  const base = { layers, totalSize: size, documentFrame: frame, hasImage: true, fileName: 'photo.jpg' };
  const updates =
    flag === 'omit'
      ? base
      : { ...base, hasUnsavedChanges: flag === 'undefined' ? (undefined as boolean | undefined) : flag };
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
    updates,
  };
}

function useHarness() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, layers: useLayers() };
}

function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const host: StoreWorkspaceHost = {
    getCurrentState: () => result.current.store.getCurrentState(),
    dispatch: (action: Action) => result.current.dispatch(action),
  };
  return { result, binding: createStoreWorkspace(host) };
}

type Env = ReturnType<typeof setup>;
const live = (env: Env) => env.result.current.store.getCurrentState();
const sessionFlag = (env: Env, sessionId: string) =>
  env.binding.workspace.getSnapshot().sessions.find((s) => s.id === sessionId)!.data.hasUnsavedChanges;

/** Photo A is open (the payload's flag is explicit) and, when `dirty`, has a real committed edit. */
function openA(dirty: boolean): Env & { a: string } {
  const env = setup();
  act(() => {
    env.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadWith('photo-a', 'A', false) });
  });
  const a = env.binding.adoptLive('photo.jpg')!;
  if (dirty) {
    act(() => {
      env.result.current.layers.removeLayer('target');
    });
  }
  expect(live(env).hasUnsavedChanges).toBe(dirty);
  return { ...env, a };
}

function addPhoto(env: Env, documentId: string, tag: string, flag: Flag): string {
  let sessionId = '';
  act(() => {
    const outcome = env.binding.addPhoto({ label: 'photo.jpg', payload: payloadWith(documentId, tag, flag) });
    if (outcome.ok) sessionId = outcome.sessionId;
  });
  expect(sessionId).not.toBe('');
  return sessionId;
}

const switchTo = (env: Env, id: string) => act(async () => void (await env.binding.workspace.switchTo(id)));

afterEach(() => vi.restoreAllMocks());

describe('addPhoto dirty flag: payload flag x outgoing flag, real store (PEWORK-1044 review)', () => {
  const flags: Flag[] = [true, false, 'omit', 'undefined'];
  const cases = [true, false].flatMap((dirtyOutgoing) =>
    flags.map((flag) => ({ dirtyOutgoing, flag, expected: flag === true }))
  );

  it.each(cases)(
    'outgoing dirty=$dirtyOutgoing, payload flag=$flag: the new photo is dirty=$expected, the parked one keeps dirty=$dirtyOutgoing',
    async ({ dirtyOutgoing, flag, expected }) => {
      const env = openA(dirtyOutgoing);
      const b = addPhoto(env, 'photo-b', 'B', flag);

      // Strict equality: `undefined` (a key that overrode the state with nothing) is not `false`.
      expect(live(env).documentId).toBe('photo-b');
      expect(live(env).hasUnsavedChanges).toBe(expected);
      expect(sessionFlag(env, b)).toBe(expected);
      expect(sessionFlag(env, env.a)).toBe(dirtyOutgoing);

      // Round trip: each photo comes back with the flag it left with.
      await switchTo(env, env.a);
      expect(live(env).documentId).toBe('photo-a');
      expect(live(env).hasUnsavedChanges).toBe(dirtyOutgoing);
      expect(sessionFlag(env, b)).toBe(expected);
      await switchTo(env, b);
      expect(live(env).documentId).toBe('photo-b');
      expect(live(env).hasUnsavedChanges).toBe(expected);
      expect(sessionFlag(env, env.a)).toBe(dirtyOutgoing);
    }
  );

  it('three photos: a later photo flag never leaks back into a parked one, and each returns with its own', async () => {
    const env = openA(true); // A dirty
    const b = addPhoto(env, 'photo-b', 'B', 'omit'); // B clean (default)
    const c = addPhoto(env, 'photo-c', 'C', true); // C dirty (explicit), added over CLEAN B

    expect(live(env).hasUnsavedChanges).toBe(true);
    expect([sessionFlag(env, env.a), sessionFlag(env, b), sessionFlag(env, c)]).toEqual([true, false, true]);

    await switchTo(env, b);
    expect(live(env).hasUnsavedChanges).toBe(false);
    await switchTo(env, env.a);
    expect(live(env).hasUnsavedChanges).toBe(true);
    await switchTo(env, c);
    expect(live(env).hasUnsavedChanges).toBe(true);
    expect([sessionFlag(env, env.a), sessionFlag(env, b)]).toEqual([true, false]);

    // And the reverse: clean D added over dirty C leaves C dirty and A dirty, B clean.
    const d = addPhoto(env, 'photo-d', 'D', 'omit');
    expect(live(env).hasUnsavedChanges).toBe(false);
    expect([sessionFlag(env, env.a), sessionFlag(env, b), sessionFlag(env, c), sessionFlag(env, d)]).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });

  it('a refused add (a document id already registered) leaves the outgoing flag exactly as it was', () => {
    const env = openA(true);
    let outcome: unknown;
    act(() => {
      outcome = env.binding.addPhoto({ label: 'photo.jpg', payload: payloadWith('photo-a', 'A2', 'omit') });
    });
    expect(outcome).toEqual({ ok: false, reason: 'duplicate-document' });
    expect(live(env).documentId).toBe('photo-a');
    expect(live(env).hasUnsavedChanges).toBe(true);
    // (The ACTIVE photo's saved slice lags the live store until a sync, so the session flag is deliberately not read here.)
    expect(env.binding.workspace.getSnapshot().sessions.map((s) => s.id)).toEqual([env.a]);
  });
});

describe('addPhoto default against the real unload guard and discard prompt (PEWORK-1044 review)', () => {
  function mount() {
    const useCapture = () => {
      const [store, rawDispatch] = useStore();
      const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
      return { store, dispatch, layers: useLayers(), unsaved: useUnsavedChanges() };
    };
    const binding = createStoreWorkspace({
      getCurrentState: () => view.result.current.store.getCurrentState(),
      dispatch: (action) => view.result.current.dispatch(action),
    });
    const view = renderHook(useCapture, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreProvider>
          <UnsavedChangesProvider workspace={binding.workspace}>{children}</UnsavedChangesProvider>
        </StoreProvider>
      ),
    });
    act(() => view.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadWith('photo-a', 'A', false) }));
    const a = binding.adoptLive('photo.jpg')!;
    return {
      view,
      binding,
      a,
      liveState: () => view.result.current.store.getCurrentState(),
      confirm: (reason: 'new-document' | 'open-document') => view.result.current.unsaved.confirmDiscard(reason),
      edit: () => act(() => view.result.current.layers.removeLayer('target')),
      add: (flag: Flag) => {
        let id = '';
        act(() => {
          const outcome = binding.addPhoto({ label: 'photo.jpg', payload: payloadWith('photo-b', 'B', flag) });
          if (outcome.ok) id = outcome.sessionId;
        });
        return id;
      },
      switchTo: (id: string) => act(async () => void (await binding.workspace.switchTo(id))),
    };
  }

  const beforeUnloadPrevented = () => {
    const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
    window.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it('B added with the flag OMITTED over dirty A: no discard prompt for B, the unload guard still guards A, and editing B raises the prompt', async () => {
    const env = mount();
    env.edit();
    expect(beforeUnloadPrevented()).toBe(true);
    const b = env.add('omit');
    expect(env.liveState().documentId).toBe('photo-b');
    expect(env.liveState().hasUnsavedChanges).toBe(false);

    // The live photo is clean: File > New / Open resolve at once. (Before PEWORK-1044 this prompted for A's flag.)
    await expect(env.confirm('new-document')).resolves.toBe(true);
    await expect(env.confirm('open-document')).resolves.toBe(true);
    // But the parked dirty A is still protected at unload.
    expect(beforeUnloadPrevented()).toBe(true);

    // B gets a real edit: now the prompt for B is raised and stays pending.
    env.edit();
    let settled: boolean | undefined;
    const pending = env.confirm('new-document').then((value) => (settled = value));
    await act(async () => {});
    expect(settled).toBeUndefined();
    env.view.unmount();
    await pending;
    expect(settled).toBe(false);
    void b;
  });

  it('B added OMITTED over dirty A, then A discarded as a parked photo: nothing is left to guard', async () => {
    const env = mount();
    env.edit();
    const b = env.add('omit');
    expect(beforeUnloadPrevented()).toBe(true);
    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.closePhoto(env.a, async () => 'discard');
    });
    expect(outcome).toEqual({ ok: true, closedId: env.a, activeId: b });
    expect(env.liveState().hasUnsavedChanges).toBe(false);
    expect(beforeUnloadPrevented()).toBe(false);
  });

  it('B added OMITTED over CLEAN A: nothing is guarded until B is edited, and B parked dirty keeps guarding with A live and clean', async () => {
    const env = mount();
    const b = env.add('omit');
    expect(beforeUnloadPrevented()).toBe(false);
    await env.switchTo(env.a);
    await env.switchTo(b);
    expect(beforeUnloadPrevented()).toBe(false);
    env.edit();
    expect(beforeUnloadPrevented()).toBe(true);
    await env.switchTo(env.a);
    // B left dirty: it is parked dirty, so the guard holds with A live and clean.
    expect(env.liveState().hasUnsavedChanges).toBe(false);
    expect(beforeUnloadPrevented()).toBe(true);
  });
});
