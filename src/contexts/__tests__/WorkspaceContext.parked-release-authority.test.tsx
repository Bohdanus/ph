import { act, cleanup, renderHook } from '@testing-library/react';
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
import { StaleOwnerError } from '../foreground-authority.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { OpenClaim, OpenReservation } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { createOpenTicket } from '../open-ticket.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '../useFile.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

const size = { width: 1, height: 1 };
const frame = { x: 0, y: 0, ...size };
const parkedRgba = [210, 35, 18, 255];
const liveRgba = [12, 88, 194, 255];
const backingBytes = 4;
let serial = 0;

function backing(rgba: number[]) {
  const pixels = Uint8ClampedArray.from(rgba);
  return { ...size, pixels, close: vi.fn(() => pixels.fill(0)) };
}

function photo(documentId: string, bitmap: ImageBitmap): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layer = {
    ...createMockLayer({ id: 'art', order: 0, name: 'art', isBedrock: false, pos: frame }),
    bitmap,
    source: { kind: 'image' as const, bitmap, pos: frame },
  };
  const layers = { art: layer };
  return {
    documentId,
    history: [
      {
        id: documentId + '-open',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'art',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      activeLayerId: 'art',
      fileName: 'same-name.png',
      hasImage: true,
      hasUnsavedChanges: true,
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

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, files: useFile(), owner: useEditorWorkspace() };
}

function mount() {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
  const parkedDocumentId = 'parked-release-b-' + ++serial;
  const liveDocumentId = 'parked-release-a-' + serial;
  const parkedBacking = backing(parkedRgba);
  const liveBacking = backing(liveRgba);
  const ledger = new WorkspaceMemoryLedger(1024);
  const assets = getAssetRegistry();
  const mounted = renderHook(useHarness, { wrapper: Wrapper });
  const api = () => mounted.result.current;
  const live = () => api().store.getCurrentState();
  const workspace = api().owner.workspace;
  const bitmap = parkedBacking as unknown as ImageBitmap;

  act(() => {
    api().dispatch({ type: 'REPLACE_DOCUMENT', payload: photo(parkedDocumentId, bitmap) });
    api().store.adoptLayerBitmaps([bitmap]);
    // Use the ordinary charge attachment seam for the exact decoder backing of the parked photo.
    const reserved = reserveForHolder(ledger, backingBytes, 0);
    if (!reserved.ok) throw new Error('test charge was refused');
    const ticket = createOpenTicket(reserved.pending, assets);
    expect(ticket.adopt(parkedDocumentId, bitmap, size.width, size.height)).toEqual({ ok: true });
  });
  act(() => {
    const incoming = photo(liveDocumentId, liveBacking as unknown as ImageBitmap);
    const added = api().owner.addPhoto({ label: 'same-name.png', payload: incoming });
    if (!added.ok) throw new Error('test photo was refused: ' + added.reason);
  });

  const parked = workspace.getSnapshot().sessions.find(({ data }) => data.documentId === parkedDocumentId);
  if (!parked) throw new Error('fixture did not park a photo');
  expect(parked.data.hasUnsavedChanges).toBe(true);
  expect(live().documentId).toBe(liveDocumentId);
  expect(ledger.snapshot().liveBytes).toBe(backingBytes);
  expect(parkedBacking.close).not.toHaveBeenCalled();

  const observe = () => {
    const snapshot = workspace.getSnapshot();
    return {
      parkedGeneration: assets.getDocumentGeneration(parkedDocumentId),
      parkedCloseCalls: parkedBacking.close.mock.calls.length,
      parkedPixels: [...parkedBacking.pixels],
      retainedBytes: ledger.snapshot().liveBytes,
      sessionIds: snapshot.sessions.map(({ id }) => id),
      activeSession: snapshot.activeId,
      liveDocument: live().documentId,
      liveFileName: live().fileName,
      livePixels: [...liveBacking.pixels],
      liveHistory: live().history.map(({ id }) => id),
      liveDirty: live().hasUnsavedChanges,
    };
  };
  // A caller that names the photo and holds no receipt. The type requires one, so the call is cast: what is under test is that the
  // Store refuses it at runtime too, for the caller the compiler never saw (PEWORK-1751).
  const rawRelease = (documentId = parkedDocumentId) =>
    api().dispatch({ type: 'RELEASE_PARKED_DOCUMENT', payload: { documentId } } as unknown as Action);
  return { api, live, workspace, parked, ledger, parkedBacking, liveDocumentId, observe, rawRelease };
}

type Editor = ReturnType<typeof mount>;

function reserve(editor: Editor) {
  let reservation!: OpenReservation | null;
  act(() => {
    reservation = editor.api().files.reserveOpen();
  });
  if (!reservation) throw new Error('test Open reservation was refused');
  return reservation;
}

function holdDecode(editor: Editor, name: string) {
  let settle!: (data: ImageUploadResponse) => void;
  vi.mocked(loadDocumentFile).mockReturnValueOnce(
    new Promise((resolve) => {
      settle = resolve;
    })
  );
  const reservation = reserve(editor);
  let pending!: Promise<OpenClaim | null>;
  act(() => {
    pending = editor.api().files.decodeForOpen(new File([], name), () => true, reservation);
  });
  expect(openPhysicalScope().observe().decoding).toEqual([name]);
  let claim: OpenClaim | null = null;
  async function finish() {
    if (claim) return claim;
    await act(async () => {
      settle({ fileName: name, image: document.createElement('img') });
      claim = await pending;
    });
    if (!claim) throw new Error('test decoder did not produce its claim');
    return claim as OpenClaim;
  }
  return {
    settle: finish,
    async release() {
      const decoded = await finish();
      act(() => decoded.release('refused'));
    },
  };
}

async function switchAndRead(editor: Editor) {
  let result: Awaited<ReturnType<Editor['workspace']['switchTo']>> | undefined;
  await act(async () => {
    result = await editor.workspace.switchTo(editor.parked.id);
  });
  if (!result!.ok) return { result, pixels: null, dirty: null };
  const output = document.createElement('canvas');
  Object.assign(output, size);
  const current = editor.live();
  expect(drawLayersToCanvas(output, Object.values(current.layers), frame)).toBe(true);
  return {
    result,
    documentId: current.documentId,
    pixels: [...readPixelSource(output)!.data],
    dirty: current.hasUnsavedChanges,
    history: current.history.map(({ id }) => id),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.mocked(loadDocumentFile).mockReset();
});

describe('parked retirement requires the exact accepted close obligation', () => {
  it.each(['idle', 'reserved Open', 'pending decode', 'current Open claim', 'stale Open claim'] as const)(
    'refuses a raw parked release with %s and leaves the photo usable',
    async (phase) => {
      const editor = mount();
      const before = editor.observe();
      const reservation = phase === 'reserved Open' ? reserve(editor) : null;
      const first =
        phase === 'pending decode' || phase === 'current Open claim' || phase === 'stale Open claim'
          ? holdDecode(editor, 'first.png')
          : null;
      const claim = phase === 'current Open claim' || phase === 'stale Open claim' ? await first!.settle() : null;
      if (phase === 'stale Open claim') act(() => claim!.release('refused'));
      const successor = phase === 'stale Open claim' ? holdDecode(editor, 'successor.png') : null;
      let after: ReturnType<Editor['observe']>;
      try {
        expect(openPhysicalScope().observe().reserved).toBe(reservation ? 1 : 0);
        const decoder = phase === 'stale Open claim' ? 'successor.png' : first ? 'first.png' : null;
        expect(openPhysicalScope().observe().decoding).toEqual(decoder ? [decoder] : []);
        if (phase === 'pending decode') {
          act(() => editor.api().dispatch({ type: 'SET_FILE_NAME', payload: 'unrelated rename.png' }));
          expect(editor.live().fileName).toBe(before.liveFileName);
        }
        // A claim that no longer holds the page runs nothing at all and says so (PEMSG-7819); a live one runs the release exactly once
        // and the Store refuses it. The oracle does not swallow a live grant that fails, nor a stale one that runs.
        const release = vi.fn(() => editor.rawRelease());
        act(() => {
          if (!claim) return editor.rawRelease();
          if (phase === 'stale Open claim') {
            expect(() => claim.runAsOwner(release)).toThrow(StaleOwnerError);
          } else {
            claim.runAsOwner(release);
          }
        });
        if (phase === 'current Open claim') expect(release).toHaveBeenCalledTimes(1);
        if (phase === 'stale Open claim') expect(release).not.toHaveBeenCalled();
        after = editor.observe();
      } finally {
        act(() => reservation?.release());
        await first?.release();
        await successor?.release();
      }
      const switched = await switchAndRead(editor);
      expect({ after, switched }).toMatchObject({
        after: before,
        switched: {
          result: { ok: true },
          documentId: editor.parked.data.documentId,
          pixels: parkedRgba,
          dirty: true,
          history: [editor.parked.data.documentId + '-open'],
        },
      });
    }
  );

  it('refuses a public parked close before consent while an independent Open is decoding', async () => {
    const editor = mount();
    const before = editor.observe();
    const pending = holdDecode(editor, 'held.png');
    const choose = vi.fn(async () => 'discard' as const);
    try {
      let outcome: unknown;
      await act(async () => {
        outcome = await editor.api().owner.closePhoto(editor.parked.id, choose);
      });
      expect({
        consentCalls: choose.mock.calls.length,
        outcome,
        after: editor.observe(),
        held: openPhysicalScope().observe().decoding,
      }).toEqual({ consentCalls: 0, outcome: { ok: false, reason: 'busy' }, after: before, held: ['held.png'] });
    } finally {
      await pending.release();
    }
  });

  it('retires the exact parked photo once when the Workspace close is accepted', async () => {
    const editor = mount();
    const before = editor.observe();
    act(() => {
      editor.rawRelease(editor.liveDocumentId);
      editor.rawRelease('unknown');
    });
    expect(editor.observe()).toEqual(before);
    const choose = vi.fn(async () => 'discard' as const);
    await act(async () => {
      expect(await editor.api().owner.closePhoto(editor.parked.id, choose)).toMatchObject({ ok: true });
      expect(await editor.api().owner.closePhoto(editor.parked.id, choose)).toEqual({ ok: false, reason: 'closed' });
    });
    expect(choose).toHaveBeenCalledTimes(1);
    expect(editor.parkedBacking.close).toHaveBeenCalledTimes(1);
    expect(editor.ledger.snapshot().liveBytes).toBe(0);
    expect(editor.workspace.getSnapshot().sessions.map(({ data }) => data.documentId)).toEqual([editor.liveDocumentId]);
    expect(editor.observe()).toMatchObject({
      liveDocument: before.liveDocument,
      livePixels: before.livePixels,
      liveHistory: before.liveHistory,
      liveDirty: before.liveDirty,
    });
  });
});
