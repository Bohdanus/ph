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
import { captureDocumentSlice } from '../document-slice.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { foregroundAdmits } from '../foreground-authority.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { getWorkspaceLedger } from '../open-admission-gate.ts';
import type { OpenClaim, OpenReservation } from '../open-decode-lane.ts';
import { createOpenTicket } from '../open-ticket.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type Action, type StoreData } from '../StoreContext.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '../useFile.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useApp } from '../../hooks/useApp.ts';

// PEWORK-1672 and PEWORK-1664 use these mounted boundary checks alongside the PEWORK-1753 public facade tests. The first photo
// enters through FileProvider's real decode claim and useApp's Open path, so later failures cover the accepted parked document.
// Keep current-main bypasses marked as expected failures; promote them as the integrated lower boundaries reject them.
const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 1, height: 1 };
const frame = { x: 0, y: 0, ...size };
const colorA = [220, 32, 54, 255];
const colorB = [21, 100, 203, 255];
const commonTitle = 'same-name.png';
let serial = 0;

type ReplacePayload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
type SwitchAction = Extract<Action, { type: 'SWITCH_DOCUMENT' }>;

const switchPublication = vi.hoisted(() => ({
  transform: null as ((action: SwitchAction) => SwitchAction) | null,
}));

vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  return {
    ...actual,
    createStoreWorkspace: (host: Parameters<typeof actual.createStoreWorkspace>[0]) =>
      actual.createStoreWorkspace({
        ...host,
        dispatch: (action) =>
          host.dispatch(
            action.type === 'SWITCH_DOCUMENT' && switchPublication.transform
              ? switchPublication.transform(action)
              : action
          ),
      }),
  };
});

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
  return { store, dispatch, app: useApp(), files: useFile(), owner: useEditorWorkspace() };
}

function acceptedState(live: StoreData) {
  const canvas = document.createElement('canvas');
  Object.assign(canvas, size);
  expect(drawLayersToCanvas(canvas, Object.values(live.layers), frame)).toBe(true);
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

function makeOpenData(seed: string, rgba: number[]): ImageUploadResponse {
  const photo = makePhoto(seed, rgba);
  const layers = photo.updates.layers;
  if (!layers) throw new Error('test failed to make Open layers');
  return { fileName: commonTitle, document: { size, layers, warnings: [] } };
}

async function mountTwoPhotos() {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
  const seed = `semantic-workspace-open-${++serial}`;
  const mounted = renderHook(useEditor, { wrapper: Wrapper });
  const api = () => mounted.result.current;
  const live = () => api().store.getCurrentState();
  const owner = api().owner;
  const workspace = owner.workspace;
  const openData = makeOpenData(seed, colorA);
  loadDocumentFile.mockReset().mockResolvedValueOnce(openData);
  const held: { reservation: OpenReservation | null } = { reservation: null };
  act(() => {
    held.reservation = api().files.reserveOpen();
  });
  const reservation = held.reservation;
  if (!reservation) throw new Error('test failed to reserve the semantic Open custody');
  const decoded: { claim: OpenClaim | null } = { claim: null };
  try {
    await act(async () => {
      decoded.claim = await api().files.decodeForOpen(new File(['fixture'], commonTitle), () => true, reservation);
    });
    const claim = decoded.claim;
    if (!claim) throw new Error('test failed to decode the semantic Open fixture');
    let opened = false;
    try {
      await act(async () => {
        const options = {
          hasUnsavedChanges: true,
          callerIsLive: claim.isLive,
          runAsOwner: claim.runAsOwner,
          ...('receipt' in claim ? { receipt: claim.receipt } : {}),
        } as Parameters<ReturnType<typeof useApp>['setImageFromUpload']>[1];
        opened = await api().app.setImageFromUpload(claim.data, options);
      });
    } finally {
      act(() => claim.release(opened ? 'accepted' : 'refused'));
    }
    if (!opened) throw new Error('test failed to publish the semantic Open fixture');
  } finally {
    act(() => reservation.release());
  }
  const a = live().documentId;
  const b = `semantic-workspace-b-${serial}`;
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

type Editor = Awaited<ReturnType<typeof mountTwoPhotos>>;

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

function attemptLegacyMutation(action: () => void): void {
  try {
    action();
  } catch {
    // A retired or guarded low-level entry may report refusal by throwing.
  }
}

function chargeParkedPhoto(editor: Editor) {
  const registry = getAssetRegistry();
  const ledger = new WorkspaceMemoryLedger(1024 * 1024);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  expect(getWorkspaceLedger()).toBe(ledger);
  const reserved = reserveForHolder(ledger, 4, 0);
  if (!reserved.ok) throw new Error('test charge was refused');
  const bitmap = editor.earlierA.layers.art!.bitmap as ImageBitmap;
  expect(createOpenTicket(reserved.pending, registry).adopt(editor.a, bitmap, size.width, size.height)).toEqual({
    ok: true,
  });
  expect(ledger.snapshot().liveBytes).toBe(4);
  return { registry, ledger };
}

afterEach(async () => {
  switchPublication.transform = null;
  const ledger = getWorkspaceLedger();
  cleanup();
  if (ledger) {
    await waitFor(() => expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 }));
    setExportMemoryPolicy(null);
  }
  vi.unstubAllGlobals();
});

describe('PEDEC-50 mounted semantic transaction boundary (PEMSG-7789, PEMSG-7800)', () => {
  it('admits a valid Add under the current owner and retains the earlier parked charge', async () => {
    const editor = await mountTwoPhotos();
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

  it.fails.each(['close neighbor', 'close decision'] as const)(
    'preserves parked History on reactivation after a write attempted through %s',
    async (source) => {
      const editor = await mountTwoPhotos();
      const before = editor.topology();
      const listener = vi.fn();
      const unsubscribe = editor.workspace.subscribe(listener);
      try {
        if (source === 'close neighbor') {
          const activeId = editor.workspace.getSnapshot().activeId!;
          const legacy = editor.owner as { closeNeighbor?: (id: string) => unknown };
          removeExposedHistory(legacy.closeNeighbor?.(activeId));
        } else {
          const decide = vi.fn(async (record: unknown) => {
            removeExposedHistory(record);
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

  it.fails('refuses a raw Store park that would leave the Workspace naming a live photo', async () => {
    const editor = await mountTwoPhotos();
    const before = editor.topology();
    act(() => attemptLegacyMutation(() => dispatchLegacyAction(editor, { type: 'PARK_LIVE_DOCUMENT' })));
    expect(editor.topology()).toEqual(before);
    await editor.switchToA();
  });

  it.fails('refuses a raw Switch delegated by an unrelated real Open owner', async () => {
    const editor = await mountTwoPhotos();
    const before = editor.topology();
    const beforeLive = acceptedState(editor.live());
    const incoming = { ...editor.earlierA, history: [], historyIndex: -1 };
    const action = { type: 'SWITCH_DOCUMENT', payload: { incoming } };
    act(() => {
      const hold = holdOpen(editor);
      try {
        attemptLegacyMutation(() => dispatchLegacyAction(editor, action));
        expect(editor.topology()).toEqual(before);
        hold.runAsOwner(() => {
          expect(foregroundAdmits()).toBe(true);
          attemptLegacyMutation(() => dispatchLegacyAction(editor, action));
        });
      } finally {
        hold.end();
      }
    });
    expect(editor.topology()).toEqual(before);
    expect(acceptedState(editor.live())).toEqual(beforeLive);
    await editor.switchToA();
  });

  it('accepts the exact target prepared by a real Switch command at the lower publication boundary', async () => {
    const editor = await mountTwoPhotos();
    const { ledger } = chargeParkedPhoto(editor);
    const intercept = vi.fn((action: SwitchAction) => action);
    switchPublication.transform = intercept;

    await editor.switchToA();

    expect(intercept).toHaveBeenCalledOnce();
    expect(intercept.mock.calls[0]?.[0].payload.incoming.documentId).toBe(editor.a);
    const { activeId, identities, liveId } = editor.topology();
    expect(identities.find(([id]) => id === activeId)?.[1]).toBe(editor.a);
    expect(liveId).toBe(editor.a);
    expect(ledger.snapshot().liveBytes).toBe(4);
  });

  it.fails.each(['cursor outside History', 'unissued replacement History'] as const)(
    'refuses a Switch publication with %s under the matching semantic command',
    async (fault) => {
      const editor = await mountTwoPhotos();
      const { ledger } = chargeParkedPhoto(editor);
      const before = editor.topology();
      const beforeLive = acceptedState(editor.live());
      const beforeCharge = ledger.snapshot();
      const listener = vi.fn(() => editor.topology());
      const unsubscribe = editor.workspace.subscribe(listener);

      // Change only the payload at the actual Store call made by Switch. Preserve the command, requested session,
      // document identity, revision and any delegation arguments used by that call.
      const intercept = vi.fn((action: SwitchAction): SwitchAction => {
        const { incoming } = action.payload;
        const invalid =
          fault === 'cursor outside History'
            ? { ...incoming, historyIndex: incoming.history.length }
            : { ...incoming, history: incoming.history.map((item) => ({ ...item, id: `${item.id}-unissued` })) };
        return { ...action, payload: { ...action.payload, incoming: invalid } };
      });
      switchPublication.transform = intercept;
      try {
        let accepted: boolean | undefined;
        await act(async () => {
          const outcome = await editor.workspace.switchTo(editor.idA);
          accepted = outcome.ok;
        });
        expect(intercept).toHaveBeenCalledOnce();
        expect(intercept.mock.calls[0]?.[0].payload.incoming.documentId).toBe(editor.a);
        expect({
          accepted,
          topology: editor.topology(),
          live: acceptedState(editor.live()),
          charge: ledger.snapshot(),
        }).toEqual({ accepted: false, topology: before, live: beforeLive, charge: beforeCharge });
        for (const observed of listener.mock.results) expect(observed.value).toEqual(before);
      } finally {
        switchPublication.transform = null;
        unsubscribe();
      }

      await editor.switchToA();
    }
  );

  it.fails('refuses the shell identity in a semantic Add even in a real foreground owner scope', async () => {
    const editor = await mountTwoPhotos();
    const before = editor.topology();
    const beforeLive = acceptedState(editor.live());
    act(() => {
      const hold = holdOpen(editor);
      try {
        const result = hold.runAsOwner(() =>
          editor.owner.addPhoto({ label: commonTitle, payload: makePhoto('uninitialized', colorA) })
        );
        expect(result.ok).toBe(false);
      } finally {
        hold.end();
      }
    });
    expect(editor.topology()).toEqual(before);
    expect(acceptedState(editor.live())).toEqual(beforeLive);
  });

  it.fails('cannot release a parked photo charge by identity through the shared ledger', async () => {
    const editor = await mountTwoPhotos();
    const { ledger } = chargeParkedPhoto(editor);
    const sharedLedger = getWorkspaceLedger();
    if (sharedLedger !== ledger) throw new Error('test charge is not installed as the workspace ledger');
    const before = editor.topology();
    const beforeGeneration = getAssetRegistry().getDocumentGeneration(editor.a);
    const bitmap = editor.earlierA.layers.art?.bitmap;
    if (!bitmap) throw new Error('test Open did not retain A bitmap identity');

    attemptLegacyMutation(() => sharedLedger.release(bitmap));

    expect({
      topology: editor.topology(),
      generation: getAssetRegistry().getDocumentGeneration(editor.a),
      bytes: ledger.snapshot().liveBytes,
    }).toEqual({ topology: before, generation: beforeGeneration, bytes: 4 });
    await editor.switchToA();
  });

  it.fails('does not expose the shared ledger identity-release primitive to editor callers', async () => {
    const editor = await mountTwoPhotos();
    chargeParkedPhoto(editor);
    const sharedLedger = getWorkspaceLedger();
    if (!sharedLedger) throw new Error('test charge is not installed as the workspace ledger');

    expect(typeof sharedLedger.release).toBe('undefined');
  });

  it.fails('does not expose the live Store History array through its observation API', async () => {
    const editor = await mountTwoPhotos();
    const before = acceptedState(editor.live());
    const history = editor.live().history;
    const acceptedHistory = [...history];

    try {
      attemptLegacyMutation(() => history.splice(0, history.length));
      expect(acceptedState(editor.live())).toEqual(before);
    } finally {
      if (history.length !== acceptedHistory.length) history.splice(0, history.length, ...acceptedHistory);
    }
  });

  it.fails.each(['disposeDocument', 'settleDocumentReleases'] as const)(
    'cannot retire accepted parked resource custody through %s',
    async (operation) => {
      const editor = await mountTwoPhotos();
      const { registry, ledger } = chargeParkedPhoto(editor);
      const before = editor.topology();
      attemptLegacyMutation(() => {
        (registry as Partial<Record<typeof operation, (id: string) => void>>)[operation]?.(editor.a);
      });
      expect({ topology: editor.topology(), bytes: ledger.snapshot().liveBytes }).toEqual({
        topology: before,
        bytes: 4,
      });
      await editor.switchToA();
      expect(ledger.snapshot().liveBytes).toBe(4);
    }
  );
});
