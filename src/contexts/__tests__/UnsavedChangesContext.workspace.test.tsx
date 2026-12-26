import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ReactNode } from 'react';
import {
  UnsavedChangesProvider,
  useUnsavedChanges,
  type UnsavedChangesWorkspaceSource,
} from '../UnsavedChangesContext.tsx';
import { createWorkspaceStore } from '../../engine/workspace/workspace-store.ts';
import { closeSession } from '../../engine/workspace/session-registry.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { TextToolArgs } from '../../tools/text.ts';

const storeState = vi.hoisted(() => ({
  hasImage: true,
  hasUnsavedChanges: false,
  currentArgs: { current: { toolName: 'draw' } as ToolArgs },
  previewLayers: { current: {} as Record<string, unknown> },
  isWorkspaceShell: () => false,
  // The provider reads the two booleans from the store's current state when it asks (PEWORK-1650), not from a render.
  getCurrentState: () => storeState,
}));

vi.mock('../StoreContext.tsx', () => ({ useStore: () => [storeState, vi.fn()] }));

type Slice = { hasImage: boolean; hasUnsavedChanges: boolean };

/**
 * A real workspace store whose publish step does what the store binding does: it makes the target
 * photo the live one (here, the mocked store's two booleans) and records the outgoing photo's slice.
 */
function makeWorkspace() {
  const store = createWorkspaceStore<Slice, Slice>({
    prepare: async (target) => target.data,
    publish: (incoming, _target, outgoing) => {
      store.update(outgoing.id, {
        data: { hasImage: storeState.hasImage, hasUnsavedChanges: storeState.hasUnsavedChanges },
      });
      storeState.hasImage = incoming.hasImage;
      storeState.hasUnsavedChanges = incoming.hasUnsavedChanges;
    },
  });
  return store;
}

/** A is opened first, so it is the active photo and the live store mirrors it until a switch. */
function twoPhotos(label: string, aDirty: boolean) {
  reset();
  const ws = makeWorkspace();
  storeState.hasUnsavedChanges = aDirty;
  const a = ws.open({ label, data: { hasImage: true, hasUnsavedChanges: aDirty } });
  const b = ws.open({ label, data: { hasImage: true, hasUnsavedChanges: false } });
  return { ws, a, b };
}

const fireBeforeUnload = () => {
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(event);
  return event;
};

const reset = () => {
  storeState.hasImage = true;
  storeState.hasUnsavedChanges = false;
  storeState.currentArgs.current = { toolName: 'draw' } as ToolArgs;
  storeState.previewLayers.current = {};
};

type Api = ReturnType<typeof useUnsavedChanges>;
const Probe = ({ onReady }: { onReady: (api: Api) => void }) => {
  onReady(useUnsavedChanges());
  return null;
};
const elProbe = (onReady: (api: Api) => void, workspace?: UnsavedChangesWorkspaceSource) =>
  createElement(UnsavedChangesProvider, { workspace }, createElement(Probe, { onReady }) as ReactNode);

const el = (workspace?: UnsavedChangesWorkspaceSource) =>
  createElement(UnsavedChangesProvider, { workspace }, null as ReactNode);

afterEach(() => {
  vi.restoreAllMocks();
  reset();
});

describe('UnsavedChangesProvider unload guard with a workspace (PEWORK-622)', () => {
  it('without a workspace behaves exactly as the single-document guard', () => {
    reset();
    const { rerender } = render(el());
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    storeState.hasUnsavedChanges = true;
    rerender(el());
    const event = fireBeforeUnload();
    expect(event.defaultPrevented).toBe(true);
  });

  it('prompts for a dirty parked photo while the active photo is clean, across repeated switches', async () => {
    const { ws, a, b } = twoPhotos('A', true);
    // B is live and clean, A is parked and dirty.
    await ws.switchTo(b);
    const { rerender } = render(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      await act(() => ws.switchTo(a));
      rerender(el(ws));
      expect(fireBeforeUnload().defaultPrevented).toBe(true);
      await act(() => ws.switchTo(b));
      rerender(el(ws));
      expect(fireBeforeUnload().defaultPrevented).toBe(true);
    }
  });

  it('stops prompting once the dirty photo is saved or explicitly discarded', async () => {
    const { ws, a, b } = twoPhotos('A', true);
    await ws.switchTo(b);
    const { rerender } = render(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    // Saved: A's slice becomes clean.
    ws.update(a, { data: { hasImage: true, hasUnsavedChanges: false } });
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    // Dirty again, then explicitly discarded by closing it.
    ws.update(a, { data: { hasImage: true, hasUnsavedChanges: true } });
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    ws.close(a);
    rerender(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('still prompts for a dirty parked photo in the empty-active shell after the active photo closed', async () => {
    const { ws, a, b } = twoPhotos('A', true);
    await ws.switchTo(b);
    // The workspace store refuses to close the active photo while another is open (PEWORK-578 review), so the
    // "nothing active, a parked photo left" registry is built with the pure reducer the guard may still be handed.
    expect(ws.close(b)).toBe(false);
    const emptied = closeSession(ws.getSnapshot(), b);
    if (!emptied.ok) throw new Error('close refused');
    let snapshot = emptied.registry;
    const source = { getSnapshot: () => snapshot };
    storeState.hasImage = false;
    storeState.hasUnsavedChanges = false;
    expect(snapshot.activeId).toBeNull();
    render(el(source));
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    const closedA = closeSession(snapshot, a);
    if (!closedA.ok) throw new Error('close refused');
    snapshot = closedA.registry;
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('tells photos with the same name apart by session id', async () => {
    const { ws, a, b } = twoPhotos('photo.png', true);
    await ws.switchTo(b);
    const { rerender } = render(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    ws.close(a);
    rerender(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('is clean with a workspace that has no sessions', () => {
    reset();
    render(el(makeWorkspace()));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('applies the single-document pending text and preview rules to the live photo', async () => {
    reset();
    const ws = makeWorkspace();
    ws.open({ label: 'A', data: { hasImage: true, hasUnsavedChanges: false } });
    ws.open({ label: 'B', data: { hasImage: true, hasUnsavedChanges: false } });
    render(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    storeState.previewLayers.current = { layer: {} };
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    storeState.previewLayers.current = {};
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    storeState.currentArgs.current = {
      toolName: 'text',
      text: 'typed',
      rect: { x: 0, y: 0, width: 10, height: 10 },
    } as unknown as TextToolArgs;
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
  });

  it('keeps exactly one beforeunload listener, removed on unmount, with no duplicates after re-render', async () => {
    const { ws, b } = twoPhotos('A', true);
    await ws.switchTo(b);
    const add = vi.spyOn(window, 'addEventListener');
    const remove = vi.spyOn(window, 'removeEventListener');
    const count = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === 'beforeunload').length;
    const { rerender, unmount } = render(el(ws));
    expect(count(add) - count(remove)).toBe(1);
    rerender(el(ws));
    rerender(el(ws));
    expect(count(add) - count(remove)).toBe(1);
    let prevented = 0;
    const spy = (event: Event) => {
      if (event.defaultPrevented) prevented += 1;
    };
    window.addEventListener('beforeunload', spy);
    fireBeforeUnload();
    window.removeEventListener('beforeunload', spy);
    expect(prevented).toBe(1);
    unmount();
    expect(count(add)).toBe(count(remove));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
  });

  it('keeps replacement prompts single-document: a dirty parked photo does not prompt, unload still does', async () => {
    const { ws, b } = twoPhotos('A', true);
    await ws.switchTo(b);
    let api!: Api;
    render(elProbe((value) => (api = value), ws));
    await expect(api.confirmDiscard('new-document')).resolves.toBe(true);
    expect(api.isDocumentDirty()).toBe(false);
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
  });

  it('does not prompt for open-document in the empty shell with a dirty parked photo, while unload does', async () => {
    const { ws, b } = twoPhotos('A', true);
    await ws.switchTo(b);
    ws.close(b);
    storeState.hasImage = false;
    storeState.hasUnsavedChanges = false;
    let api!: Api;
    render(elProbe((value) => (api = value), ws));
    await expect(api.confirmDiscard('open-document')).resolves.toBe(true);
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
  });

  it('prompts on unload when the registry names a dirty active photo the live store no longer shows', () => {
    const { ws, a, b } = twoPhotos('A', true);
    ws.update(a, { data: { hasImage: true, hasUnsavedChanges: true, documentId: 'doc-a' } as never });
    ws.update(b, { data: { hasImage: true, hasUnsavedChanges: false, documentId: 'doc-b' } as never });
    // The registry still says A (dirty) is active, but the live store reads a clean B: a switch is in flight.
    (storeState as Record<string, unknown>).documentId = 'doc-b';
    storeState.hasUnsavedChanges = false;
    const { rerender } = render(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(true);
    // Agreeing readings: the active slice is stale by contract and is not read.
    (storeState as Record<string, unknown>).documentId = 'doc-a';
    rerender(el(ws));
    expect(fireBeforeUnload().defaultPrevented).toBe(false);
    delete (storeState as Record<string, unknown>).documentId;
  });
});
