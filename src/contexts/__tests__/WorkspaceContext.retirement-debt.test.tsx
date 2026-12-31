/**
 * PEWORK-1950: while a physical retirement is unsettled, or still running, no photo is switched to or added, on the real
 * page scope, editor authority, store and workspace. Releasing a parked photo only gives memory back, so it still runs.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import type { LayersRecord } from '../layer-types.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { installPixelCanvasElement, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const DOCUMENTS = ['photo-a', 'photo-b', 'photo-c'];

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const base = createMockLayer({
    id: 'base',
    name: documentId,
    order: 0,
    isBedrock: true,
    pos: { x: 0, y: 0, ...SIZE },
  });
  const layers = {
    base: { ...base, source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE } },
  } as LayersRecord;
  const frame = documentFrameFromSize(SIZE);
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    historyIndex: 0,
    updates: { layers, totalSize: SIZE, documentFrame: frame, hasImage: true, fileName: `${documentId}.jpg` },
  };
}

/** Photo A parked, photo B live. */
function setup() {
  const hook = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, owner: useEditorWorkspace() };
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <StoreProvider>
          <WorkspaceProvider>{children}</WorkspaceProvider>
        </StoreProvider>
      ),
    }
  );
  act(() => hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('photo-a') }));
  const owner = () => hook.result.current.owner;
  const a = owner().workspace.getSnapshot().activeId!;
  act(() => expect(owner().addPhoto({ label: 'b.jpg', payload: payload('photo-b') }).ok).toBe(true));
  const facts = () => {
    const snapshot = owner().workspace.getSnapshot();
    const state = hook.result.current.store.getCurrentState();
    return {
      sessions: snapshot.sessions.map((session) => session.id),
      activeId: snapshot.activeId,
      documentId: state.documentId,
      history: state.history.map((entry) => entry.id),
      dirty: state.hasUnsavedChanges,
    };
  };
  const switchToA = () => owner().workspace.switchTo(a);
  const addC = () => owner().addPhoto({ label: 'c.jpg', payload: payload('photo-c') });
  return { a, owner, facts, switchToA, addC };
}

/** Every obligation a case made. The scope's test reset keeps them, so a case that fails must not hand one to the next. */
const debts: { settles: boolean }[] = [];

/** A retirement that fails until `settles` is set. */
function unsettled() {
  const held = { settles: false, attempts: 0 };
  debts.push(held);
  expect(
    openPhysicalScope().retire({}, () => {
      held.attempts++;
      return held.settles;
    })
  ).toBe(false);
  return held;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
/** The case's numeric memory policy; null for the case that runs without one. */
let ledger: WorkspaceMemoryLedger | null = null;

afterEach(async () => {
  // A switch keeps its grant until the browser has painted, and a policy cannot be replaced while one is open.
  if (ledger) await vi.waitFor(() => expect(ledger!.snapshot().openReservations).toBe(0));
  ledger = null;
  cleanup();
  for (const held of debts.splice(0)) held.settles = true;
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const id of DOCUMENTS) getAssetRegistry().disposeDocument(id);
});

describe.each([
  ['with a ledger', true],
  ['without one', false],
])('photo switch and add beside unsettled memory, %s (PEWORK-1950)', (_name, gated) => {
  beforeEach(() => {
    if (!gated) return;
    ledger = new WorkspaceMemoryLedger(64 * 1024 * 1024);
    setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  });

  it('refuses both while a retirement is unsettled, changing nothing, and admits them once it settles', async () => {
    const env = setup();
    await vi.waitFor(() => expect(ledger?.snapshot().openReservations ?? 0).toBe(0));
    const held = unsettled();
    const before = env.facts();
    const charged = ledger?.snapshot();

    // Each command asks the obligation to settle before it is turned away.
    let asked = held.attempts;
    await act(async () => {
      expect(await env.switchToA()).toEqual({ ok: false, reason: 'busy' });
    });
    expect(held.attempts).toBeGreaterThan(asked);
    asked = held.attempts;
    act(() => expect(env.addC()).toEqual({ ok: false, reason: 'busy' }));
    expect(held.attempts).toBeGreaterThan(asked);
    expect(env.facts()).toEqual(before);
    if (ledger) expect(ledger.snapshot()).toEqual(charged);

    held.settles = true;
    await act(async () => {
      expect(await env.switchToA()).toEqual({ ok: true });
    });
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
    expect(env.facts()).toMatchObject({ activeId: env.a, documentId: 'photo-a' });
    act(() => expect(env.addC().ok).toBe(true));
    expect(env.facts().documentId).toBe('photo-c');
  });

  it('refuses both when asked from inside a retirement that is still running', async () => {
    const env = setup();
    const before = env.facts();
    let switched!: ReturnType<typeof env.switchToA>;
    let added!: ReturnType<typeof env.addC>;

    act(() => {
      expect(
        openPhysicalScope().retire({}, () => {
          switched = env.switchToA();
          added = env.addC();
          return true;
        })
      ).toBe(true);
    });
    await act(async () => {
      expect(await switched).toEqual({ ok: false, reason: 'busy' });
    });
    expect(added).toEqual({ ok: false, reason: 'busy' });
    expect(env.facts()).toEqual(before);

    await act(async () => {
      expect(await env.switchToA()).toEqual({ ok: true });
    });
  });

  it('still releases a parked photo, which only gives memory back', async () => {
    const env = setup();
    const held = unsettled();

    await act(async () => {
      expect(await env.owner().closePhoto(env.a, async () => 'discard')).toMatchObject({ ok: true });
    });
    expect(env.facts().sessions).toHaveLength(1);
    expect(env.facts().documentId).toBe('photo-b');
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    held.settles = true;
    act(() => expect(openPhysicalScope().retryUnsettledMemory()).toBe(false));
  });
});
