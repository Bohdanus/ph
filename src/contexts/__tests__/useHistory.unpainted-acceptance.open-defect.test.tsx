/**
 * PEWORK-1927: a History step that an Open interrupted while the Store converted it was left moved and unpainted, with no pending
 * mark, so autosave and Save took it for accepted work. REPAIRED by the page's release phase (PEWORK-1672): the Store converts the
 * step inside a release phase of the page, in which no lane can take custody, so the injected Open is refused the page and the step
 * is painted and accepted as it is without one. The cases below were `it.fails` while the defect stood and are ordinary now; the
 * control pins that the Open really is refused, so they cannot pass because the Open never ran.
 *
 * WHAT IS REAL: the Store, the History and layer hooks, the asset registry, the Open lane, the autosave provider, the file
 * provider and its Save dialog. MOCKED: the renderer (counted: a step that reaches it counts as painted), the autosave
 * slot, the PSD encoder and the file writer. No pixels on screen, IndexedDB record or saved file is claimed here.
 *
 * INJECTED: an Open takes the page from inside the Store's synchronous conversion of the step. No product code is known to
 * start one from there; this pins what the Store does if anything does.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { useApp } from '../../hooks/useApp.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import type { AutosaveRecord } from '../autosave-storage.ts';
import { saveImageToDisk } from '../image-load-save-utils.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

const slot = vi.hoisted(() => ({ record: null as unknown }));
vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: async () => null,
  saveAutosave: async (record: unknown) => void (slot.record = record),
  clearAutosave: async () => void (slot.record = null),
  clearAutosaveIfCurrent: async () => ({ status: 'missing' }),
}));
vi.mock('../psd-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../psd-utils.ts')>()),
  savePsd: vi.fn(async () => new ArrayBuffer(4)),
}));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  saveImageToDisk: vi.fn(async () => {}),
}));
vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  // Sizes the target as the renderer does, which is all the export checks before it encodes.
  drawLayersToCanvas: vi.fn((canvas: HTMLCanvasElement, _layers: unknown, frame: { width: number; height: number }) => {
    canvas.width = frame.width;
    canvas.height = frame.height;
    return true;
  }),
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
/** Longer than the autosave's debounce and its minimum interval together. */
const AUTOSAVE_DUE = 15_000;

type Probe = {
  store: ReturnType<typeof useStore>[0];
  app: ReturnType<typeof useApp>;
  files: ReturnType<typeof useFile>;
  history: ReturnType<typeof useHistory>;
  layers: ReturnType<typeof useLayers>;
  autoSave: ReturnType<typeof useAutoSave>;
};
const probe = {} as Probe;
function Probe() {
  const [store] = useStore();
  const app = useApp();
  const files = useFile();
  const history = useHistory();
  const layers = useLayers();
  const autoSave = useAutoSave();
  useLayoutEffect(() => {
    Object.assign(probe, { store, app, files, history, layers, autoSave });
  });
  return null;
}

const live = () => probe.store.getCurrentState();
const pass = (ms = 0) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const autosavedIndex = () => (slot.record as AutosaveRecord | null)?.metadata.historyIndex;

/** A document with one committed Invert, mounted as the app mounts it. */
async function mountWithAnInvert() {
  render(
    <FileProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        <UnsavedChangesProvider>
          <CurrentToolProvider>
            <AutoSaveProvider>
              <Probe />
            </AutoSaveProvider>
          </CurrentToolProvider>
        </UnsavedChangesProvider>
      </StoreProvider>
    </FileProvider>
  );
  await pass();
  await act(async () => {
    probe.app.setBlankImage({ color: '#ffffff', opacity: 1, size: DOCUMENT, isBedrock: true });
  });
  act(() => {
    probe.store.canvasRef.current = document.createElement('canvas');
    probe.store.toolOverlayRef.current = document.createElement('canvas');
  });
  const bitmap = document.createElement('canvas');
  Object.assign(bitmap, { width: LAYER.width, height: LAYER.height });
  const paint = bitmap.getContext('2d')!;
  paint.fillStyle = '#285a78';
  paint.fillRect(0, 0, LAYER.width, LAYER.height);
  await act(async () => {
    await probe.layers.createLayerFromBitmap({ bitmap, name: 'subject', pos: { ...LAYER } });
  });
  const id = live().activeLayerId!;
  await act(async () => {
    expect(await probe.layers.updateLayerByTool({ id, toolArgs: { toolName: 'invert' } as ToolArgs })).toBe(true);
  });
  await pass(AUTOSAVE_DUE);
}

/** Starts an Open, decoding, from inside the next conversion the Store makes; `release` ends it. */
function interruptNextConversion() {
  const lane = createOpenDecodeLane(
    vi.fn(),
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
    openPhysicalScope()
  );
  const registry = getAssetRegistry();
  const begin = registry.beginDocumentAssetTransaction.bind(registry);
  let attempted = false;
  let reserved = false;
  let finish: (() => void) | null = null;
  vi.spyOn(registry, 'beginDocumentAssetTransaction').mockImplementation((...args) => {
    if (!attempted) {
      attempted = true;
      const reservation = lane.reserve();
      reserved = reservation !== null;
      finish = lane.begin(reservation, 'held.png');
    }
    return begin(...args);
  });
  return { attempted: () => attempted, tookThePage: () => reserved, release: () => finish?.() };
}

/**
 * Undo, or undo then redo. The step under test is the last one; with `interrupted`, an Open arrives during it and gives the
 * page back afterwards. Says whether the step had reached the renderer by then.
 */
async function takeStep(command: 'undo' | 'redo', interrupted: boolean) {
  await mountWithAnInvert();
  if (command === 'redo') {
    await act(async () => {
      await probe.history.undo();
    });
    await pass(AUTOSAVE_DUE);
  }
  const from = live().historyIndex;
  // The accepted cursor is in the slot before the step: what autosave holds afterwards is compared with this.
  expect(autosavedIndex()).toBe(from);
  const open = interrupted ? interruptNextConversion() : null;
  vi.mocked(drawLayersToCanvas).mockClear();
  try {
    await act(async () => {
      await probe.history[command]();
    });
    await pass();
  } finally {
    open?.release();
  }
  // Read once the Open has let go, so a step that waits for that before painting still counts as painted.
  await pass();
  const drawn = vi.mocked(drawLayersToCanvas).mock.calls.length > 0;
  return {
    from,
    to: from + (command === 'undo' ? -1 : 1),
    drawn,
    attempted: open?.attempted() ?? false,
    tookThePage: open?.tookThePage() ?? false,
  };
}

/** File > Save as PNG, applying the result as the header's menu item does. */
async function saveAsPng() {
  act(() => {
    const { layers, totalSize, documentFrame } = live();
    void probe.files
      .openSaveImageDialog({ fileName: 'drawing', layers, size: totalSize, documentFrame })
      .then((saved) => saved && probe.app.handleImageSave(saved));
  });
  fireEvent.change(screen.getByTestId('save-dialog-format-select'), { target: { value: 'image/png' } });
  fireEvent.click(screen.getByTestId('save-dialog-submit-button'));
  await pass(100);
}

beforeEach(() => {
  vi.useFakeTimers();
  slot.record = null;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe.each(['undo', 'redo'] as const)('an uninterrupted %s', (command) => {
  it('is painted, autosaved, and saved to a file as the current work', async () => {
    const { to, drawn } = await takeStep(command, false);

    expect(drawn).toBe(true);
    expect(live().historyIndex).toBe(to);
    await pass(AUTOSAVE_DUE);
    expect(autosavedIndex()).toBe(to);
    await saveAsPng();
    expect(saveImageToDisk).toHaveBeenCalledTimes(1);
    expect(live().hasUnsavedChanges).toBe(false);
  });
});

describe.each(['undo', 'redo'] as const)('an Open that arrives while %s is being converted', (command) => {
  it('control: arrives during the step, and is refused the page', async () => {
    const { attempted, tookThePage } = await takeStep(command, true);
    expect(attempted).toBe(true);
    expect(tookThePage).toBe(false);
  });

  it('does not leave the step moved, unpainted and unmarked', async () => {
    const { from, drawn } = await takeStep(command, true);
    const { documentId, documentRevision, historyIndex } = live();

    const pending = probe.store.hasPendingHistoryReplayPresentation(documentId, documentRevision);
    expect(drawn || pending || historyIndex === from).toBe(true);
  });

  it('does not autosave a step it never painted', async () => {
    const { from, drawn } = await takeStep(command, true);

    await pass(AUTOSAVE_DUE);

    expect(drawn || autosavedIndex() === from).toBe(true);
  });

  // A step that did not move leaves the accepted work live, and Save is right to write that.
  it('does not let Save write and mark saved a step it never painted', async () => {
    const { from, drawn } = await takeStep(command, true);

    await saveAsPng();

    const moved = live().historyIndex !== from;
    const refused = vi.mocked(saveImageToDisk).mock.calls.length === 0 && live().hasUnsavedChanges;
    expect(!moved || drawn || refused).toBe(true);
  });
});
