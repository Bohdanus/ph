// Goes in src/hooks/__tests__/useApp.psd-import-lifetime.open-defect.test.tsx (a new test file under src/: no registration needed).
//
// OPEN DEFECT (independent review of PEWORK-1428): the two `it.fails` tests are tripwires that state the required behaviour and fail
// today; when a torn-down editor's New stops overtaking a live editor's import, flip them to `it`.
//
// PEWORK-1428 made `setImageFromUpload` on a torn-down provider refuse before it bumps the module-wide import revision, so it can no
// longer overtake a live provider's import. `setBlankImage` has no such fence: called on a torn-down provider it still does
// `imageImportRevision++`, which silently drops a layered import that a live provider has pending (the live import resolves false and
// opens nothing). The same holds at the parent of that commit. The App mounts a single StoreProvider, so this needs a late callback of
// a provider that is gone while another is live (a remount, a test harness); severity low.
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { createHistoryItem } from '../../contexts/history-utils.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentImportRevision, useApp } from '../useApp.ts';

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

afterEach(() => vi.unstubAllGlobals());

const size = { width: 20, height: 10 };

function blankLayer(id: string): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#ffffff', opacity: 1, pos, isBedrock: false },
  };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, app: useApp() };
}

function mount() {
  const { result, unmount } = renderHook(useHarness, { wrapper: StoreProvider });
  const layers = { old: blankLayer('old') };
  const frame = documentFrameFromSize(size);
  act(() => {
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'old-document',
        history: [
          createHistoryItem({
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'old',
            documentSource: { layers, size, frame },
          }),
        ],
        historyIndex: 0,
        updates: { layers, activeLayerId: 'old', totalSize: size, documentFrame: frame, hasImage: true },
      },
    });
  });
  return { result, unmount };
}

/** A layered import on `live` that waits on one controlled decode. */
async function startPendingImport(live: ReturnType<typeof mount>['result']) {
  const source = { ...size } as unknown as HTMLCanvasElement;
  const pos = { x: 0, y: 0, ...size };
  const layer = {
    ...blankLayer('image'),
    bitmap: source as unknown as ImageBitmap,
    source: { kind: 'image', bitmap: source as unknown as ImageBitmap, pos, isBedrock: false },
  } as Layer;
  let decoded!: (raster: { width: number; height: number; close: () => void }) => void;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn((input: unknown) =>
      input === source
        ? new Promise((resolve) => {
            decoded = resolve as typeof decoded;
          })
        : Promise.resolve({ ...size, close: vi.fn() })
    )
  );
  let promise!: Promise<boolean>;
  await act(async () => {
    promise = live.current.app.setImageFromUpload({
      fileName: 'live.psd',
      document: { size, warnings: [], layers: { image: layer } },
    });
  });
  return { promise, decode: () => decoded({ ...size, close: vi.fn() }) };
}

describe('a torn-down editor does not overtake a live editor’s pending import', () => {
  it.fails('its New leaves the import revision, and so the live import, alone', async () => {
    const live = mount();
    const dead = mount();
    const { setBlankImage } = dead.result.current.app;
    dead.unmount();
    const pending = await startPendingImport(live.result);
    const revision = documentImportRevision();

    await act(async () => {
      setBlankImage({ size, color: '#ffffff', opacity: 1, isBedrock: true });
    });
    expect(documentImportRevision()).toBe(revision);

    await act(async () => {
      pending.decode();
      await expect(pending.promise).resolves.toBe(true);
    });
    live.unmount();
  });

  it.fails('the live import still opens after the torn-down editor’s New', async () => {
    const live = mount();
    const dead = mount();
    const { setBlankImage } = dead.result.current.app;
    dead.unmount();
    const pending = await startPendingImport(live.result);

    await act(async () => {
      setBlankImage({ size, color: '#ffffff', opacity: 1, isBedrock: true });
      pending.decode();
      await expect(pending.promise).resolves.toBe(true);
    });
    expect(live.result.current.store.documentId).not.toBe('old-document');
    live.unmount();
  });
});
