import { openPhysicalScope } from '../open-physical-scope.ts';
import { issueParkedReleaseReceipt } from '../parked-release-receipt.ts';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { captureDocumentSlice } from '../document-slice.ts';
import { foregroundAdmits } from '../foreground-authority.ts';
import { drawLayerSource } from '../layer-renderer.ts';
import { createOpenTicket } from '../open-ticket.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

// PEWORK-1672 and PEWORK-1664 use these mounted baselines (the cases still marked `it.fails` are the open defects) alongside the
// PEWORK-1753 public facade tests.
// When integrating the runtime, migrate the fixture's initial Open and custody to the semantic commands and promote the cases.
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 1, height: 1 };
const frame = { x: 0, y: 0, ...size };
const colorA = [220, 32, 54, 255];
const colorB = [21, 100, 203, 255];
const commonTitle = 'same-name.png';
let serial = 0;

type ReplacePayload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

function makePhoto(documentId: string, rgba: number[]): ReplacePayload {
  const pixels = Uint8ClampedArray.from(rgba);
  const bitmap = { ...size, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as ImageBitmap;
  const layers = {
    art: {
      ...createMockLayer({ id: 'art', name: 'art', order: 0, isBedrock: false, pos: frame }),
      bitmap,
      source: { kind: 'image' as const, bitmap, pos: frame },
    },
  };
  return {
    documentId,
    history: [
      {
        id: `${documentId}-open`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'art',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: 'art',
      hasImage: true,
      hasUnsavedChanges: true,
      fileName: commonTitle,
      totalSize: size,
      documentFrame: frame,
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <FileProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
}

function useEditor() {
  const [store, dispatch] = useStore();
  return { store, dispatch, files: useFile(), owner: useEditorWorkspace() };
}

function acceptedState(live: StoreData) {
  const canvas = document.createElement('canvas');
  Object.assign(canvas, size);
  // Read through the layers' own drawing, not through the paint: the paint refuses while the page owes memory, and several
  // cases here hold exactly that while they measure.
  const context = canvas.getContext('2d') as CanvasRenderingContext2D;
  for (const layer of Object.values(live.layers).sort((left, right) => left.order - right.order)) {
    if (layer.visible) expect(drawLayerSource(context, layer, layer.pos, frame)).toBe(true);
  }
  return {
    documentId: live.documentId,
    revision: live.documentRevision,
    branch: live.branchRevision,
    history: live.history.map(({ id }) => id),
    cursor: live.historyIndex,
    dirty: live.hasUnsavedChanges,
    activeLayerId: live.activeLayerId,
    pixels: [...readPixelSource(canvas)!.data],
  };
}

function mountTwoPhotos() {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
  const a = `semantic-workspace-a-${++serial}`;
  const b = `semantic-workspace-b-${serial}`;
  const mounted = renderHook(useEditor, { wrapper: Wrapper });
  const api = () => mounted.result.current;
  const live = () => api().store.getCurrentState();
  const owner = api().owner;
  const workspace = owner.workspace;
  act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: makePhoto(a, colorA) }));
  const earlierA = captureDocumentSlice(live());
  const acceptedA = acceptedState(live());
  const idA = workspace.getSnapshot().activeId;
  if (!idA) throw new Error('test failed to open the first photo');
  act(() => {
    const outcome = owner.addPhoto({ label: commonTitle, payload: makePhoto(b, colorB) });
    if (!outcome.ok) throw new Error(`test failed to add the second photo: ${outcome.reason}`);
  });
  const idB = workspace.getSnapshot().activeId;
  expect(idB).not.toBe(idA);
  expect(live().documentId).toBe(b);
  expect(acceptedA.pixels).toEqual(colorA);
  expect(acceptedState(live()).pixels).toEqual(colorB);

  const topology = () => {
    const { activeId, activationEpoch, sessions } = workspace.getSnapshot();
    return {
      activeId,
      activationEpoch,
      identities: sessions.map(({ id, data }) => [id, data.documentId]),
      liveId: live().documentId,
      generations: [a, b].map((id) => getAssetRegistry().getDocumentGeneration(id)),
    };
  };

  async function switchToA() {
    await act(async () => expect(await workspace.switchTo(idA)).toMatchObject({ ok: true }));
    expect(acceptedState(live())).toEqual(acceptedA);
  }

  return { api, live, owner, workspace, a, b, idA, earlierA, topology, switchToA };
}

it('keeps the active photo and its pixels when an independent switch meets unfinished retirement', async () => {
  const editor = mountTwoPhotos();
  const scope = openPhysicalScope();
  const before = acceptedState(editor.live());
  const topology = editor.topology();
  let ready = false;
  let nested: ReturnType<typeof editor.workspace.switchTo> | undefined;
  try {
    expect(
      scope.retire({}, () => {
        nested ??= editor.workspace.switchTo(editor.idA);
        return ready;
      })
    ).toBe(false);
    expect(await nested).toMatchObject({ ok: false, reason: 'busy' });
    await act(async () => {
      expect(await editor.workspace.switchTo(editor.idA)).toMatchObject({ ok: false, reason: 'busy' });
    });
    expect(editor.topology()).toEqual(topology);
    expect(acceptedState(editor.live())).toEqual(before);
    ready = true;
    await editor.switchToA();
  } finally {
    ready = true;
    expect(scope.retryUnsettledMemory()).toBe(false);
  }
});

it('allows release-only Close but refuses shell activation before allocating while old backing is unresolved', async () => {
  const editor = mountTwoPhotos();
  const ledger = new WorkspaceMemoryLedger(1024 * 1024);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const scope = openPhysicalScope();
  let ready = false;
  scope.retire({}, () => ready);
  try {
    act(() => {
      const current = editor.workspace.getSnapshot().activeId!;
      expect(editor.owner.closeActiveWithoutNeighbor(current)).toMatchObject({ ok: true });
    });
    const parked = editor.workspace.getSnapshot();
    const before = ledger.snapshot();
    expect(parked.activeId).toBeNull();
    await act(async () => {
      expect(await editor.owner.activateFromShell(editor.idA)).toMatchObject({ ok: false, reason: 'busy' });
    });
    expect(editor.workspace.getSnapshot()).toBe(parked);
    expect(ledger.snapshot()).toEqual(before);
    ready = true;
    await act(async () => {
      expect(await editor.owner.activateFromShell(editor.idA)).toMatchObject({ ok: true });
    });
    expect(acceptedState(editor.live()).pixels).toEqual(colorA);
    await waitFor(() => expect(ledger.snapshot().openReservations).toBe(0));
  } finally {
    ready = true;
    expect(scope.retryUnsettledMemory()).toBe(false);
    setExportMemoryPolicy(null);
  }
});

type Editor = ReturnType<typeof mountTwoPhotos>;

function holdOpen(editor: Editor) {
  const file = editor.api().files;
  const reservation = file.reserveOpen();
  if (!reservation) throw new Error('test could not reserve an actual foreground command');
  const custody = file.beginOpen(reservation, 'held.png');
  if (!custody) throw new Error('test could not activate the actual Open custody');
  expect(foregroundAdmits()).toBe(false);
  return { end: custody, runAsOwner: custody.runAsOwner };
}

function removeExposedHistory(value: unknown): void {
  if (!value || typeof value !== 'object' || !('data' in value)) return;
  const data = value.data;
  if (!data || typeof data !== 'object' || !('history' in data) || !Array.isArray(data.history)) return;
  if (Object.isFrozen(data.history)) return;
  data.history.splice(0, data.history.length);
}

function dispatchLegacyAction(editor: Editor, action: unknown): void {
  (editor.api().dispatch as (untypedAction: unknown) => void)(action);
}

function chargeParkedPhoto(editor: Editor) {
  const registry = getAssetRegistry();
  const ledger = new WorkspaceMemoryLedger(1024);
  const reserved = reserveForHolder(ledger, 4, 0);
  if (!reserved.ok) throw new Error('test charge was refused');
  const bitmap = editor.earlierA.layers.art!.bitmap as ImageBitmap;
  expect(createOpenTicket(reserved.pending, registry).adopt(editor.a, bitmap, size.width, size.height)).toEqual({
    ok: true,
  });
  expect(ledger.snapshot().liveBytes).toBe(4);
  return { registry, ledger };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('PEDEC-50 mounted semantic transaction boundary (PEMSG-7789, PEMSG-7800)', () => {
  it('admits a valid Add under the current owner and retains the earlier parked charge', async () => {
    const editor = mountTwoPhotos();
    const c = `semantic-workspace-c-${serial}`;
    const { ledger } = chargeParkedPhoto(editor);
    act(() => {
      const hold = holdOpen(editor);
      try {
        const result = hold.runAsOwner(() =>
          editor.owner.addPhoto({ label: commonTitle, payload: makePhoto(c, colorB) })
        );
        expect(result.ok).toBe(true);
      } finally {
        hold.end();
      }
    });
    const { activeId, identities, liveId } = editor.topology();
    expect(identities.map(([, id]) => id)).toEqual([editor.a, editor.b, c]);
    expect(identities.find(([id]) => id === activeId)?.[1]).toBe(c);
    expect(liveId).toBe(c);
    expect(ledger.snapshot().liveBytes).toBe(4);
    await editor.switchToA();
    expect(ledger.snapshot().liveBytes).toBe(4);
  });

  it.each(['close neighbor', 'close decision'] as const)(
    'preserves parked History on reactivation after a write attempted through %s',
    async (source) => {
      const editor = mountTwoPhotos();
      const before = editor.topology();
      const listener = vi.fn();
      const unsubscribe = editor.workspace.subscribe(listener);
      const assertObservation = (record: NonNullable<ReturnType<typeof editor.owner.closeNeighbor>>) => {
        removeExposedHistory(record);
        expect(record.id).toBe(editor.idA);
        expect(record.label).toBe(commonTitle);
        expect(record.data).toEqual({ documentId: editor.a, hasImage: true, hasUnsavedChanges: true });
        expect(Object.isFrozen(record)).toBe(true);
        expect(Object.isFrozen(record.data)).toBe(true);
        expect(Reflect.set(record.data, 'documentId', editor.b)).toBe(false);
      };
      try {
        if (source === 'close neighbor') {
          const activeId = editor.workspace.getSnapshot().activeId!;
          assertObservation(editor.owner.closeNeighbor(activeId)!);
        } else {
          const decide = vi.fn(async (record: NonNullable<ReturnType<typeof editor.owner.closeNeighbor>>) => {
            assertObservation(record);
            return 'cancel' as const;
          });
          await act(async () => {
            expect(await editor.owner.closePhoto(editor.idA, decide)).toEqual({ ok: false, reason: 'cancelled' });
          });
          expect(decide).toHaveBeenCalledOnce();
        }
        expect(editor.topology()).toEqual(before);
        expect(listener).not.toHaveBeenCalled();
        await editor.switchToA();
      } finally {
        unsubscribe();
      }
    }
  );

  it('refuses a raw Store park that would leave the Workspace naming a live photo', () => {
    const editor = mountTwoPhotos();
    const before = editor.topology();
    act(() => dispatchLegacyAction(editor, { type: 'PARK_LIVE_DOCUMENT' }));
    expect(editor.topology()).toEqual(before);
  });

  it('refuses an unissued parked slice even in a real foreground owner scope', () => {
    const editor = mountTwoPhotos();
    const before = editor.topology();
    const beforeLive = acceptedState(editor.live());
    const incoming = { ...editor.earlierA, history: [], historyIndex: -1 };
    const action = { type: 'SWITCH_DOCUMENT', payload: { incoming } };
    act(() => {
      const hold = holdOpen(editor);
      try {
        dispatchLegacyAction(editor, action);
        expect(editor.topology()).toEqual(before);
        hold.runAsOwner(() => {
          expect(foregroundAdmits()).toBe(true);
          dispatchLegacyAction(editor, action);
        });
      } finally {
        hold.end();
      }
    });
    expect(editor.topology()).toEqual(before);
    expect(acceptedState(editor.live())).toEqual(beforeLive);
  });

  it('refuses an unissued retain-outgoing replacement even as an actual foreground owner', () => {
    const editor = mountTwoPhotos();
    const before = editor.topology();
    const beforeLive = acceptedState(editor.live());
    const action = {
      type: 'REPLACE_DOCUMENT',
      payload: { ...makePhoto(`unissued-${serial}`, colorA), retainOutgoing: true },
    };
    act(() => {
      dispatchLegacyAction(editor, action);
      const hold = holdOpen(editor);
      try {
        hold.runAsOwner(() => dispatchLegacyAction(editor, action));
      } finally {
        hold.end();
      }
    });
    expect(editor.topology()).toEqual(before);
    expect(acceptedState(editor.live())).toEqual(beforeLive);
  });

  it.each(['uninitialized', '', '  '])(
    'refuses invalid document identity %j in a semantic Add even in a real foreground owner scope',
    (invalidId) => {
      const editor = mountTwoPhotos();
      const before = editor.topology();
      const beforeLive = acceptedState(editor.live());
      act(() => {
        const hold = holdOpen(editor);
        try {
          const result = hold.runAsOwner(() =>
            editor.owner.addPhoto({ label: commonTitle, payload: makePhoto(invalidId, colorA) })
          );
          expect(result).toEqual({ ok: false, reason: 'invalid-document' });
        } finally {
          hold.end();
        }
      });
      expect(editor.topology()).toEqual(before);
      expect(acceptedState(editor.live())).toEqual(beforeLive);
    }
  );

  it('refuses even a genuine release receipt without the matching semantic registry removal', async () => {
    const editor = mountTwoPhotos();
    const before = editor.topology();
    const { registry, ledger } = chargeParkedPhoto(editor);
    const dispose = vi.spyOn(registry, 'disposeDocument');
    act(() => {
      const hold = holdOpen(editor);
      try {
        hold.runAsOwner(() =>
          dispatchLegacyAction(editor, {
            type: 'RELEASE_PARKED_DOCUMENT',
            payload: { documentId: editor.a, receipt: issueParkedReleaseReceipt(editor.a) },
          })
        );
      } finally {
        hold.end();
      }
    });
    expect(dispose).not.toHaveBeenCalledWith(editor.a);
    expect(editor.topology()).toEqual(before);
    expect(ledger.snapshot().liveBytes).toBe(4);
    await editor.switchToA();
  });

  it('holds the same publication authority through a parked Close and its retirement callback', async () => {
    const editor = mountTwoPhotos();
    const before = acceptedState(editor.live());
    const { registry, ledger } = chargeParkedPhoto(editor);
    const originalDispose = registry.disposeDocument.bind(registry);
    const decideNested = vi.fn(async () => 'discard' as const);
    let nestedAdd: ReturnType<typeof editor.owner.addPhoto> | undefined;
    let nestedClose: ReturnType<typeof editor.owner.closePhoto> | undefined;
    vi.spyOn(registry, 'disposeDocument').mockImplementationOnce((documentId) => {
      nestedAdd = editor.owner.addPhoto({ label: 'foreign.png', payload: makePhoto('foreign-' + serial, colorA) });
      nestedClose = editor.owner.closePhoto(editor.workspace.getSnapshot().activeId!, decideNested);
      editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'foreign.png' });
      originalDispose(documentId);
    });
    await act(async () =>
      expect(await editor.owner.closePhoto(editor.idA, async () => 'discard')).toMatchObject({ ok: true })
    );
    expect(nestedAdd).toEqual({ ok: false, reason: 'busy' });
    expect(await nestedClose).toEqual({ ok: false, reason: 'busy' });
    expect(decideNested).not.toHaveBeenCalled();
    expect(acceptedState(editor.live())).toEqual(before);
    expect(editor.live().fileName).toBe(commonTitle);
    expect(editor.topology().identities.map(([, id]) => id)).toEqual([editor.b]);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it.fails.each(['disposeDocument'] as const)(
    'cannot retire accepted parked resource custody through %s',
    async (operation) => {
      const editor = mountTwoPhotos();
      const { registry, ledger } = chargeParkedPhoto(editor);
      const before = editor.topology();
      (registry as Partial<Record<typeof operation, (id: string) => void>>)[operation]?.(editor.a);
      expect({ topology: editor.topology(), bytes: ledger.snapshot().liveBytes }).toEqual({
        topology: before,
        bytes: 4,
      });
      await editor.switchToA();
    }
  );

  it.each(['settleDocumentReleases'] as const)(
    'cannot retire accepted parked resource custody through %s',
    async (operation) => {
      const editor = mountTwoPhotos();
      const { registry, ledger } = chargeParkedPhoto(editor);
      const before = editor.topology();
      (registry as Partial<Record<typeof operation, (id: string) => void>>)[operation]?.(editor.a);
      expect({ topology: editor.topology(), bytes: ledger.snapshot().liveBytes }).toEqual({
        topology: before,
        bytes: 4,
      });
      await editor.switchToA();
    }
  );
});

// These are actual mounted red-before witnesses, not native memory measurements.
// The `it.fails` cases stay explicit desired-policy failures until the accepted custody/census cutover; a case that is promoted
// to a plain `it` is a defect that was fixed and now guards against its return.
it.fails('a census observation cannot dispose the parked photo raster (PEMSG-7905)', async () => {
  const editor = mountTwoPhotos();
  const registry = getAssetRegistry();
  const asset = registry.censusHoldings().assets.find((entry) => entry.baselineDocumentIds.includes(editor.a));
  expect(asset).toBeDefined();
  const exposed = asset && Reflect.get(asset, 'bitmap');
  if (exposed && typeof Reflect.get(exposed, 'close') === 'function')
    Reflect.apply(Reflect.get(exposed, 'close'), exposed, []);
  await editor.switchToA();
  expect(exposed).toBeUndefined();
});

it('a transaction opened before semantic Add cannot roll back its accepted baseline (PEMSG-7905)', () => {
  const editor = mountTwoPhotos();
  const registry = getAssetRegistry();
  const c = `stale-transaction-c-${serial}`;
  const begin = Reflect.get(registry, 'beginDocumentAssetTransaction');
  const stale = typeof begin === 'function' ? Reflect.apply(begin, registry, [c]) : undefined;
  act(() =>
    expect(editor.owner.addPhoto({ label: commonTitle, payload: makePhoto(c, colorB) })).toMatchObject({ ok: true })
  );
  expect(editor.live().documentId).toBe(c);
  expect(editor.live().durableStatus).toBe('current');
  const baselineCount = () =>
    registry.censusHoldings().assets.filter((entry) => entry.baselineDocumentIds.includes(c)).length;
  const before = baselineCount();
  expect(before).toBeGreaterThan(0);
  const state = editor.live();
  const topology = editor.topology();
  stale?.rollback();
  expect(editor.live()).toBe(state);
  expect(editor.topology()).toEqual(topology);
  expect(baselineCount()).toBe(before);
});
