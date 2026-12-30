import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { UnsavedChangesProvider, useUnsavedChanges } from '../UnsavedChangesContext.tsx';
import { createStoreWorkspace } from '../store-workspace.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { useLayers } from '../useLayer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

/**
 * PEWORK-948: the unload guard proven against the REAL provider, reducer and createStoreWorkspace binding (the sibling
 * `UnsavedChangesContext.workspace` test mocks the store and publishes by hand). Photos A and B share a file name, layer ids
 * and size; only their document ids differ. After each step a real `beforeunload` event must be cancelled exactly when some
 * photo holds unsaved work, and a File > New confirmation must keep asking about the LIVE photo only.
 */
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

function replacePayload(documentId: string, tag: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = photoLayers(tag);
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
    // Real openers state the flag explicitly; addPhoto defaults an omitted flag to clean (see the last test).
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      hasImage: true,
      fileName: 'photo.jpg',
      hasUnsavedChanges: false,
    },
  };
}

type Harness = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
};

function mount() {
  const harness: { current: Harness | null } = { current: null };
  const unsaved: { current: ReturnType<typeof useUnsavedChanges> | null } = { current: null };
  const Capture = () => {
    const [store, rawDispatch] = useStore();
    const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
    harness.current = { store, dispatch, layers: useLayers() };
    unsaved.current = useUnsavedChanges();
    return null;
  };
  const binding = createStoreWorkspace({
    getCurrentState: () => harness.current!.store.getCurrentState(),
    dispatch: (action) => harness.current!.dispatch(action),
  });
  const tree = (
    <StoreProvider>
      <UnsavedChangesProvider workspace={binding.workspace}>
        <Capture />
      </UnsavedChangesProvider>
    </StoreProvider>
  );
  const view = render(tree);
  const h = () => harness.current!;
  const liveState = () => h().store.getCurrentState();

  act(() => h().dispatch({ type: 'REPLACE_DOCUMENT', payload: replacePayload('photo-a', 'A') }));
  const a = binding.adoptLive('photo.jpg')!;
  return {
    view,
    tree,
    binding,
    h,
    liveState,
    a,
    confirm: (reason: 'new-document' | 'open-document') => unsaved.current!.confirmDiscard(reason),
    /** A real edit action: the layer removal commits a history entry, which sets the durable-dirty projection. */
    edit: () => act(() => h().layers.removeLayer('target')),
    /** The store's own save semantics: the dirty projection is cleared for the live photo. */
    save: () => act(() => h().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false })),
    addB: () => {
      let id = '';
      act(() => {
        const outcome = binding.addPhoto({ label: 'photo.jpg', payload: replacePayload('photo-b', 'B') });
        if (outcome.ok) id = outcome.sessionId;
      });
      return id;
    },
    switchTo: (id: string) => act(async () => void (await binding.workspace.switchTo(id))),
  };
}

const beforeUnload = () => {
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

const discard = async () => 'discard' as const;

afterEach(() => vi.restoreAllMocks());

describe('unload guard against the real workspace binding and reducer (PEWORK-948)', () => {
  it('a real edit makes the lone photo dirty, and the live flag is what the guard reads', () => {
    const env = mount();
    expect(beforeUnload()).toBe(false);
    env.edit();
    expect(env.liveState().hasUnsavedChanges).toBe(true);
    expect(beforeUnload()).toBe(true);
  });

  it('dirty A stays guarded as a parked photo while clean B is live, across three A<->B round trips', async () => {
    const env = mount();
    env.edit();
    const b = env.addB();
    expect(env.liveState().documentId).toBe('photo-b');
    expect(env.liveState().hasUnsavedChanges).toBe(false);
    expect(beforeUnload()).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      await env.switchTo(env.a);
      expect(env.liveState().documentId).toBe('photo-a');
      expect(beforeUnload()).toBe(true);
      await env.switchTo(b);
      expect(env.liveState().documentId).toBe('photo-b');
      expect(beforeUnload()).toBe(true);
    }
  });

  it('a clean pair is never guarded, and editing B while A is parked clean guards via the live photo', async () => {
    const env = mount();
    const b = env.addB();
    expect(beforeUnload()).toBe(false);
    await env.switchTo(env.a);
    await env.switchTo(b);
    expect(beforeUnload()).toBe(false);
    env.edit();
    expect(beforeUnload()).toBe(true);
    // B leaves dirty (captured on switch) and is then guarded as a parked photo, with A clean and live.
    await env.switchTo(env.a);
    expect(env.liveState().hasUnsavedChanges).toBe(false);
    expect(beforeUnload()).toBe(true);
    await env.switchTo(b);
    expect(beforeUnload()).toBe(true);
  });

  it('saving the live photo clears the guard, and a saved photo leaves the switch clean', async () => {
    const env = mount();
    const b = env.addB();
    env.edit();
    expect(beforeUnload()).toBe(true);
    env.save();
    // The registry still holds the pre-save slice for the ACTIVE photo; the guard must not read it.
    expect(beforeUnload()).toBe(false);
    await env.switchTo(env.a);
    expect(beforeUnload()).toBe(false);
    await env.switchTo(b);
    expect(beforeUnload()).toBe(false);
  });

  it('saving a photo whose edit was already captured in its parked slice is not undone by the stale slice', async () => {
    const env = mount();
    env.edit();
    const b = env.addB();
    await env.switchTo(env.a);
    expect(beforeUnload()).toBe(true); // A live and dirty
    env.save();
    // A is live and saved; its registry slice is stale-dirty but is the active session, so it is not read.
    expect(beforeUnload()).toBe(false);
    await env.switchTo(b);
    // Leaving captured A's latest (clean) slice.
    expect(beforeUnload()).toBe(false);
  });

  it('closing a dirty parked photo with discard stops the guard; the live photo is untouched', async () => {
    const env = mount();
    env.edit();
    const b = env.addB();
    expect(beforeUnload()).toBe(true);
    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.closePhoto(env.a, discard);
    });
    expect(outcome).toEqual({ ok: true, closedId: env.a, activeId: b });
    expect(env.liveState().documentId).toBe('photo-b');
    expect(beforeUnload()).toBe(false);
  });

  it('closing the dirty ACTIVE photo with a neighbour switches to the clean neighbour and the guard drops', async () => {
    const env = mount();
    const b = env.addB();
    env.edit();
    expect(beforeUnload()).toBe(true);
    await act(async () => void (await env.binding.closePhoto(b, discard)));
    expect(env.liveState().documentId).toBe('photo-a');
    expect(beforeUnload()).toBe(false);
  });

  it('closing the last active photo leaves an empty, unguarded shell', async () => {
    const env = mount();
    env.edit();
    expect(beforeUnload()).toBe(true);
    let outcome: unknown;
    await act(async () => {
      outcome = await env.binding.closePhoto(env.a, discard);
    });
    expect(outcome).toEqual({ ok: true, closedId: env.a, activeId: null });
    expect(env.liveState().hasImage).toBe(false);
    expect(env.binding.workspace.getSnapshot().sessions).toHaveLength(0);
    expect(beforeUnload()).toBe(false);
  });

  it('the real store never reaches an empty shell while a dirty photo is parked: closing the live document is refused', () => {
    const env = mount();
    env.edit();
    env.addB();
    // Closing the live document would strand the parked photo, so the store refuses; the guard keeps seeing A.
    act(() => env.h().dispatch({ type: 'CLOSE_LIVE_DOCUMENT' }));
    expect(env.liveState().hasImage).toBe(true);
    expect(env.liveState().documentId).toBe('photo-b');
    expect(beforeUnload()).toBe(true);
  });

  it('closing the live photo of two photos hands over to the dirty neighbour instead of leaving a shell', async () => {
    const env = mount();
    env.edit();
    const b = env.addB();
    await act(async () => void (await env.binding.closePhoto(b, discard)));
    expect(env.liveState().documentId).toBe('photo-a');
    expect(env.liveState().hasImage).toBe(true);
    expect(beforeUnload()).toBe(true);
    await act(async () => void (await env.binding.closePhoto(env.a, discard)));
    expect(env.liveState().hasImage).toBe(false);
    expect(beforeUnload()).toBe(false);
  });

  it('same file name and layer ids, distinct document ids: dirty is tracked per photo, not per name', async () => {
    const env = mount();
    const b = env.addB();
    const names = env.binding.workspace.getSnapshot().sessions.map((s) => s.label);
    expect(names).toEqual(['photo.jpg', 'photo.jpg']);
    env.edit(); // B dirty, A clean
    expect(beforeUnload()).toBe(true);
    await env.switchTo(env.a); // A live clean, B parked dirty
    expect(beforeUnload()).toBe(true);
    env.edit(); // A dirty too
    await env.switchTo(b);
    env.save(); // B saved; A parked dirty
    expect(beforeUnload()).toBe(true);
    await env.switchTo(env.a);
    env.save();
    expect(beforeUnload()).toBe(false);
  });

  it('File > New confirmation stays about the live photo only, in every state', async () => {
    const env = mount();
    expect(await env.confirm('new-document')).toBe(true);
    env.edit();
    const b = env.addB();
    // A dirty parked, B live clean: no prompt, though unload would prompt.
    expect(beforeUnload()).toBe(true);
    await expect(env.confirm('new-document')).resolves.toBe(true);
    await expect(env.confirm('open-document')).resolves.toBe(true);
    await env.switchTo(env.a);
    // A live dirty: the prompt is raised and stays pending until answered (the resolver declines on unmount).
    let settled: boolean | undefined;
    const pending = env.confirm('new-document').then((v) => (settled = v));
    await act(async () => {});
    expect(settled).toBeUndefined();
    env.view.unmount();
    await pending;
    expect(settled).toBe(false);
    void b;
  });

  it('exactly one listener survives re-renders, and unmount removes it', async () => {
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const env = mount();
    const beforeUnloadAdds = () => add.mock.calls.filter(([type]) => type === 'beforeunload').length;
    const beforeUnloadRemoves = () => remove.mock.calls.filter(([type]) => type === 'beforeunload').length;
    env.edit();
    env.addB();
    await env.switchTo(env.a);
    env.view.rerender(env.tree);
    // Live listeners = adds - removes, however often the dirty signals re-registered it.
    expect(beforeUnloadAdds() - beforeUnloadRemoves()).toBe(1);
    const prevented = vi.fn();
    const spy = vi.spyOn(Event.prototype, 'preventDefault').mockImplementation(prevented);
    beforeUnload();
    expect(prevented).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    env.view.unmount();
    expect(beforeUnloadAdds() - beforeUnloadRemoves()).toBe(0);
    expect(beforeUnload()).toBe(false);
  });

  // PEWORK-1044 (found by PEWORK-948): addPhoto used to let REPLACE_DOCUMENT inherit the OUTGOING photo's `hasUnsavedChanges`, so a
  // clean B opened over dirty A was registered dirty and prompted a spurious discard. A new photo is now clean unless stated.
  it('a payload that omits hasUnsavedChanges opens clean over a dirty photo, and the parked photo stays dirty', () => {
    const env = mount();
    env.edit();
    expect(env.liveState().hasUnsavedChanges).toBe(true);
    const payload = replacePayload('photo-b', 'B');
    const { hasUnsavedChanges: _omitted, ...updates } = payload.updates;
    void _omitted;
    act(() => void env.binding.addPhoto({ label: 'photo.jpg', payload: { ...payload, updates } }));
    expect(env.liveState().documentId).toBe('photo-b');
    expect(env.liveState().hasUnsavedChanges).toBe(false);
    const parked = env.binding.workspace.getSnapshot().sessions.find((s) => s.id === env.a)!;
    expect(parked.data.hasUnsavedChanges).toBe(true);
  });
});
