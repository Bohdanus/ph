/**
 * PEWORK-1484 and PEWORK-1487: a paste is admitted by the shared workspace ledger before it allocates.
 *
 * The store, the workspace, the append, the selection copy, the clipboard reader and the ledger are real. The browser's
 * decoder is a pixel-capable double: `createImageBitmap` copies pixels, and `loadDocumentFile` stands for the image
 * element decode, which jsdom does not have.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
const appendFault = vi.hoisted(() => ({ next: null as Error | null }));
/** Thrown once, right after the store has accepted an edit and before its raster is handed over (PEWORK-1923). */
const acceptedFault = vi.hoisted(() => ({ next: null as Error | null }));
vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    wasDocumentEditAccepted: (...args: Parameters<typeof actual.wasDocumentEditAccepted>) => {
      const accepted = actual.wasDocumentEditAccepted(...args);
      const fault = accepted ? acceptedFault.next : null;
      if (fault) {
        acceptedFault.next = null;
        throw fault;
      }
      return accepted;
    },
  };
});
vi.mock('../history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-timeline.ts')>();
  return {
    ...actual,
    // The dispatcher's first step of an append, before anything is published.
    updateHistoryTimeline: (...args: Parameters<typeof actual.updateHistoryTimeline>) => {
      const fault = appendFault.next;
      appendFault.next = null;
      if (fault) throw fault;
      return actual.updateHistoryTimeline(...args);
    },
  };
});

import { loadDocumentFile } from '../image-load-save-utils.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
// Both pastes are 2 wide and 2 high. An admission charges the copy and the source that stands beside it.
const COPY = 2 * 2 * 4;
const PEAK = 2 * COPY;
const CENTRED = { x: 3, y: 3, width: 2, height: 2 };
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOCS = ['paste-a', 'paste-b', 'paste-next'];

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
function bitmapOf(width: number, height: number, data: ArrayLike<number>): Bitmap {
  const pixels = new Uint8ClampedArray(data);
  return { width, height, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as Bitmap;
}

/** Every bitmap the decoder double handed out. */
let bitmaps: Bitmap[] = [];
let decode: ReturnType<typeof vi.fn<(source: unknown) => Promise<Bitmap>>>;
const copyPixels = async (source: unknown) => {
  const image = readPixelSource(source);
  if (!image) throw new Error('Cannot copy a source without pixels');
  const bitmap = bitmapOf(image.width, image.height, image.data);
  bitmaps.push(bitmap);
  return bitmap;
};

function payloadFor(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: bitmapOf(8, 8, new Uint8ClampedArray(8 * 8 * 4).fill(200)),
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  };
}

function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    history: useHistory(),
    clipboard: useSelectionClipboard(),
    owner: useEditorWorkspace(),
    status: useCommandStatus(),
  };
}

function setup() {
  const hook = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('paste-a') });
  });
  return hook;
}
type Harness = ReturnType<typeof setup>;

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const names = (harness: Harness) => Object.values(live(harness).layers).map((layer) => layer.name);
const snapshot = (harness: Harness) => {
  const state = live(harness);
  return {
    documentId: state.documentId,
    layers: names(harness),
    history: state.history.map((entry) => entry.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    clipboard: state.selectionClipboard,
  };
};
function pasted(harness: Harness) {
  const layer = Object.values(live(harness).layers).find((candidate) => candidate.id !== 'background')!;
  return { layer, pixels: [...readPixelSource(layer.bitmap)!.data] };
}

function installLedger(budgetBytes: number) {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const used = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, pending: unmaterializedBytes + headroomBytes };
};
/** Other work holding `bytes` of the ledger until the returned function is called. */
function pressure(ledger: WorkspaceMemoryLedger, bytes: number) {
  const held = ledger.tryReserve(bytes);
  if (!held.ok) throw new Error('the pressure did not fit');
  const drain = () => {
    if (held.reservation.state === 'pending') held.reservation.fail();
  };
  // A case that fails before it drains must not leave the next one a ledger that cannot be replaced.
  drains.push(drain);
  return drain;
}
const drains: (() => void)[] = [];

/** Every OffscreenCanvas made from now on, with the size it was made at. */
function watchCanvases() {
  const made: { size: string; canvas: OffscreenCanvas }[] = [];
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        made.push({ size: `${width}x${height}`, canvas: this });
      }
    }
  );
  return made;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  bitmaps = [];
  appendFault.next = null;
  acceptedFault.next = null;
  decode = vi.fn(copyPixels);
  vi.stubGlobal('createImageBitmap', decode);
  vi.mocked(loadDocumentFile).mockReset();
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
  for (const id of DOCS) getAssetRegistry().disposeDocument(id);
});

/** Copy a 2x2 selection in photo A, then add photo B and leave it active. */
function copyFromAThenOpenB(harness: Harness) {
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
    harness.result.current.store.canvasRef.current = composite;
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({
        id: 'selection',
        rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
        imageSize: SIZE,
      })!,
    });
  });
  act(() => {
    expect(harness.result.current.clipboard.copyActiveSelection()).toBe(true);
  });
  act(() => {
    expect(harness.result.current.owner.addPhoto({ label: 'b.png', payload: payloadFor('paste-b') }).ok).toBe(true);
  });
  expect(live(harness).documentId).toBe('paste-b');
}

const pasteInternal = async (harness: Harness) => {
  let result!: boolean;
  await act(async () => {
    result = await harness.result.current.clipboard.pasteSelectionClipboard();
  });
  return result;
};

describe('internal Paste is admitted before it allocates (PEWORK-1484)', () => {
  it('refuses one byte over before any copy, then pastes once under an exact fit', async () => {
    const harness = setup();
    copyFromAThenOpenB(harness);
    const clip = live(harness).selectionClipboard!.bitmap;
    const clipPixels = [...readPixelSource(clip)!.data];
    expect(clipPixels).toEqual(CLIP);
    const ledger = installLedger(PEAK);
    const drain = pressure(ledger, 1);
    const before = snapshot(harness);
    const canvases = watchCanvases();
    vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(await pasteInternal(harness)).toBe(false);
    expect(canvases).toEqual([]);
    expect(decode).not.toHaveBeenCalled();
    expect(snapshot(harness)).toEqual(before);
    expect(harness.result.current.status?.refusal?.code).toBe('over-memory-budget');
    expect(used(ledger)).toEqual({ live: 0, pending: 1 });

    drain();
    expect(await pasteInternal(harness)).toBe(true);
    // The paste's own surface is given back once the append has its copy.
    const copies = canvases.filter((made) => made.size === '2x2');
    expect(copies.map(({ canvas }) => [canvas.width, canvas.height])).toEqual([[0, 0]]);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(names(harness)).toHaveLength(2);
    expect(live(harness).history).toHaveLength(before.history.length + 1);
    expect(pasted(harness).pixels).toEqual(CLIP);
    expect(pasted(harness).layer.pos).toEqual(CENTRED);
    expect(used(ledger)).toEqual({ live: COPY, pending: 0 });

    // The clipboard keeps its own surface and pixels.
    expect(live(harness).selectionClipboard!.bitmap).toBe(clip);
    expect(pasted(harness).layer.bitmap).not.toBe(clip);
    expect([clip.width, clip.height]).toEqual([2, 2]);
    expect([...readPixelSource(clip)!.data]).toEqual(CLIP);
  });

  it.each(['decoder', 'append'])('leaves the clipboard whole and nothing charged when the %s throws', async (step) => {
    const harness = setup();
    copyFromAThenOpenB(harness);
    const clip = live(harness).selectionClipboard!.bitmap;
    const ledger = installLedger(PEAK);
    const before = snapshot(harness);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    if (step === 'decoder') decode.mockRejectedValueOnce(new Error('decode failed'));
    else appendFault.next = new Error('append failed');
    const canvases = watchCanvases();

    expect(await pasteInternal(harness)).toBe(false);
    expect(snapshot(harness)).toEqual(before);
    expect([clip.width, clip.height]).toEqual([2, 2]);
    expect([...readPixelSource(clip)!.data]).toEqual(CLIP);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1);
    const copies = canvases.filter((made) => made.size === '2x2');
    expect(copies.map(({ canvas }) => [canvas.width, canvas.height])).toEqual([[0, 0]]);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });
});

/** The signature and IHDR of an 8-bit RGBA PNG. */
function pngBlob(width: number, height: number): Blob {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  view.setUint32(29, crc32(bytes, 12, 29));
  return new Blob([bytes], { type: 'image/png' });
}

function systemClipboard(entries: Record<string, Blob> = { 'image/png': pngBlob(2, 2) }) {
  const item = { types: Object.keys(entries), getType: vi.fn(async (type: string) => entries[type]!) };
  const clipboard = { read: vi.fn(async () => [item]), write: vi.fn() };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  return clipboard;
}

/** The decoded image element: what `loadDocumentFile` answers for the PNG. */
function decodesTo(width: number, height: number, data: number[]) {
  vi.mocked(loadDocumentFile).mockResolvedValue({
    fileName: 'clipboard-image',
    image: { width, height, naturalWidth: width, naturalHeight: height, pixels: new Uint8ClampedArray(data) },
  } as never);
}

const pasteSystem = async (harness: Harness) => {
  let result!: boolean;
  await act(async () => {
    result = await harness.result.current.clipboard.pasteSystemClipboardImage();
  });
  return result;
};
const replaceDocument = (harness: Harness) =>
  act(() => {
    harness.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('paste-next') });
  });

describe('system PNG paste is admitted before the full decode (PEWORK-1487)', () => {
  beforeEach(() => {
    decodesTo(2, 2, CLIP);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('refuses one byte over before the decode, then pastes once under an exact fit, with undo and redo', async () => {
    const harness = setup();
    const clipboard = systemClipboard();
    const ledger = installLedger(PEAK);
    const drain = pressure(ledger, 1);
    const before = snapshot(harness);

    expect(await pasteSystem(harness)).toBe(false);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    expect(snapshot(harness)).toEqual(before);
    expect(clipboard.write).not.toHaveBeenCalled();
    expect(harness.result.current.status?.refusal?.code).toBe('over-memory-budget');
    expect(used(ledger)).toEqual({ live: 0, pending: 1 });

    drain();
    expect(await pasteSystem(harness)).toBe(true);
    expect(harness.result.current.status?.refusal ?? null).toBeNull();
    expect(live(harness).history).toHaveLength(before.history.length + 1);
    expect(pasted(harness).pixels).toEqual(CLIP);
    expect(pasted(harness).layer.pos).toEqual(CENTRED);
    expect(used(ledger)).toEqual({ live: COPY, pending: 0 });

    await act(async () => {
      await harness.result.current.history.undo();
    });
    expect(names(harness)).toHaveLength(1);
    await act(async () => {
      await harness.result.current.history.redo();
    });
    expect(pasted(harness).pixels).toEqual(CLIP);
    expect(pasted(harness).layer.pos).toEqual(CENTRED);
    expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    expect(used(ledger)).toEqual({ live: COPY, pending: 0 });

    // The document is the raster's owner: the charge stands until it lets go, and the close happens once.
    replaceDocument(harness);
    expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
    harness.unmount();
    expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
  });

  it('tries no other encoding of an image that was refused', async () => {
    const harness = setup();
    systemClipboard({ 'image/png': pngBlob(2, 2), 'image/jpeg': new Blob(['jpeg'], { type: 'image/jpeg' }) });
    const ledger = installLedger(PEAK - 1);

    expect(await pasteSystem(harness)).toBe(false);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it('does not decode a PNG whose header cannot be measured', async () => {
    const harness = setup();
    systemClipboard({ 'image/png': new Blob(['not a png'], { type: 'image/png' }) });
    const ledger = installLedger(PEAK);

    expect(await pasteSystem(harness)).toBe(false);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it.each([
    ['with a ledger', true],
    ['without one', false],
  ])('decodes nothing when the document is replaced during the permission prompt, %s', async (_name, gated) => {
    const harness = setup();
    const clipboard = systemClipboard();
    const ledger = gated ? installLedger(PEAK) : null;
    const item = await clipboard.read();
    let allow!: () => void;
    clipboard.read.mockImplementationOnce(
      () =>
        new Promise<typeof item>((resolve) => {
          allow = () => resolve(item);
        })
    );
    let request!: Promise<boolean>;
    act(() => {
      request = harness.result.current.clipboard.pasteSystemClipboardImage();
    });
    replaceDocument(harness);
    await act(async () => {
      allow();
      expect(await request).toBe(false);
    });
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    expect(names(harness)).toHaveLength(1);
    if (ledger) expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it.each([true, false])(
    'pins the decoder, refuses independent Paste/Open, and retires a stale result (qualified=%s)',
    async (gated) => {
      const harness = setup();
      const clipboard = systemClipboard();
      const ledger = gated ? installLedger(PEAK) : null;
      let finish!: () => void;
      decode.mockImplementationOnce(async (source) => {
        const bitmap = await copyPixels(source);
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return bitmap;
      });
      let request!: Promise<boolean>;
      await act(async () => {
        request = harness.result.current.clipboard.pasteSystemClipboardImage();
        await vi.waitFor(() => expect(finish).toBeDefined());
      });
      if (ledger) expect(used(ledger)).toEqual({ live: 0, pending: PEAK });
      expect(openPhysicalScope().hold(Symbol('independent Open'))).toBe(false);
      await act(async () => {
        expect(await harness.result.current.clipboard.pasteSystemClipboardImage()).toBe(false);
      });
      expect(clipboard.read).toHaveBeenCalledTimes(1);
      expect(decode).toHaveBeenCalledTimes(1);
      replaceDocument(harness);
      await act(async () => {
        finish();
        expect(await request).toBe(false);
      });
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
      expect(names(harness)).toHaveLength(1);
      if (ledger) expect(used(ledger)).toEqual({ live: 0, pending: 0 });
    }
  );

  it.each(['element decode', 'bitmap decode', 'append'])('leaves nothing behind when the %s throws', async (step) => {
    const harness = setup();
    systemClipboard();
    const ledger = installLedger(PEAK);
    const before = snapshot(harness);
    if (step === 'element decode') vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('bad file'));
    else if (step === 'bitmap decode') decode.mockRejectedValueOnce(new Error('decode failed'));
    else appendFault.next = new Error('append failed');

    expect(await pasteSystem(harness)).toBe(false);
    expect(snapshot(harness)).toEqual(before);
    for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1);
    expect(bitmaps).toHaveLength(step === 'append' ? 1 : 0);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it('refuses a decoded size that is not the size in the header', async () => {
    const harness = setup();
    systemClipboard();
    const ledger = installLedger(PEAK);
    decodesTo(4, 2, [...CLIP, ...CLIP]);

    expect(await pasteSystem(harness)).toBe(false);
    expect(names(harness)).toHaveLength(1);
    expect(decode).not.toHaveBeenCalled();
    expect(bitmaps).toHaveLength(0);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });

  it('reads no header and pastes as before without a ledger', async () => {
    const harness = setup();
    systemClipboard({ 'image/png': new Blob(['unmeasured'], { type: 'image/png' }) });

    expect(await pasteSystem(harness)).toBe(true);
    expect(pasted(harness).pixels).toEqual(CLIP);
    harness.unmount();
    expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
  });
});

describe('a paste that cannot be published (PEWORK-1923)', () => {
  beforeEach(() => {
    decodesTo(2, 2, CLIP);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => resetOpenPhysicalScopeForTests());

  function prepare(route: 'internal' | 'system') {
    const harness = setup();
    if (route === 'internal') copyFromAThenOpenB(harness);
    else systemClipboard();
    const ledger = installLedger(PEAK);
    const paste = () => (route === 'internal' ? pasteInternal(harness) : pasteSystem(harness));
    return { harness, ledger, paste, before: snapshot(harness) };
  }

  /** Each takes the page, or leaves it owing memory, and returns what gives it back. */
  const occupants: Record<string, () => () => void> = {
    'an independent Open': () => {
      const token = Symbol('independent Open');
      expect(openPhysicalScope().hold(token)).toBe(true);
      return () => openPhysicalScope().release(token);
    },
    'another heavy producer': () => {
      const release = openPhysicalScope().holdHeavy('other work');
      expect(release).not.toBeNull();
      return release!;
    },
    'memory that would not retire': () => {
      let settles = false;
      expect(openPhysicalScope().retire({}, () => settles)).toBe(false);
      return () => {
        settles = true;
        expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
      };
    },
  };
  const cases = (['internal', 'system'] as const).flatMap((route) =>
    Object.keys(occupants).map((occupant) => [route, occupant] as const)
  );

  it.each(cases)('refuses %s Paste before it decodes beside %s, then pastes once', async (route, occupant) => {
    const { harness, ledger, paste, before } = prepare(route);
    const canvases = watchCanvases();
    const release = occupants[occupant]!();

    expect(await paste()).toBe(false);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(decode).not.toHaveBeenCalled();
    expect(canvases).toEqual([]);
    expect(snapshot(harness)).toEqual(before);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });

    act(() => release());
    expect(await paste()).toBe(true);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(live(harness).history).toHaveLength(before.history.length + 1);
    expect(pasted(harness).pixels).toEqual(CLIP);
    expect(used(ledger)).toEqual({ live: COPY, pending: 0 });
  });

  it.each(['internal', 'system'] as const)(
    'reports failure and keeps nothing when the store refuses the prepared %s Paste',
    async (route) => {
      const { harness, ledger, paste, before } = prepare(route);
      // The copy is made and admitted; only the store's own guard on the edit says no.
      let refusing!: ReturnType<typeof vi.spyOn>;
      decode.mockImplementationOnce(async (source) => {
        const bitmap = await copyPixels(source);
        refusing = vi.spyOn(openPhysicalScope(), 'admitsWrites').mockReturnValue(false);
        return bitmap;
      });

      expect(await paste()).toBe(false);
      expect(decode).toHaveBeenCalledTimes(1);
      expect(snapshot(harness)).toEqual(before);
      expect(bitmaps).toHaveLength(1);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
      expect(used(ledger)).toEqual({ live: 0, pending: 0 });

      refusing.mockRestore();
      expect(await paste()).toBe(true);
      expect(live(harness).history).toHaveLength(before.history.length + 1);
      expect(used(ledger)).toEqual({ live: COPY, pending: 0 });
    }
  );

  /** The store takes the layer, and the very next step of the append throws. */
  async function acceptThenThrow(route: 'internal' | 'system') {
    const { harness, ledger, paste, before } = prepare(route);
    acceptedFault.next = new Error('the step after acceptance failed');
    const answered = await paste();
    expect(acceptedFault.next).toBeNull();
    expect(live(harness).history).toHaveLength(before.history.length + 1);
    expect(pasted(harness).pixels).toEqual(CLIP);
    expect(used(ledger)).toEqual({ live: COPY, pending: 0 });
    return { harness, answered };
  }

  it('keeps the accepted system Paste, its raster, charge and success when what follows acceptance throws', async () => {
    const { harness, answered } = await acceptThenThrow('system');
    expect(pasted(harness).layer.bitmap).toBe(bitmaps[0]);
    expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    expect(answered).toBe(true);
  });

  it('keeps the accepted internal Paste, its raster, charge and success when what follows acceptance throws', async () => {
    const { answered } = await acceptThenThrow('internal');
    expect(answered).toBe(true);
  });

  it('reports an accepted Layer via Copy as done when what follows acceptance throws', async () => {
    const { harness, before } = prepare('system');
    act(() => {
      const composite = document.createElement('canvas');
      composite.width = SIZE.width;
      composite.height = SIZE.height;
      composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
      harness.result.current.store.canvasRef.current = composite;
      harness.result.current.dispatch({
        type: 'COMMIT_SELECTION',
        payload: createCommittedRectangleSelection({
          id: 'selection',
          rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
          imageSize: SIZE,
        })!,
      });
    });
    const history = live(harness).history.length;
    acceptedFault.next = new Error('the step after acceptance failed');
    let answered: boolean | undefined;
    await act(async () => {
      answered = await harness.result.current.clipboard.layerViaCopy();
    });
    expect(acceptedFault.next).toBeNull();
    expect(names(harness)).toHaveLength(before.layers.length + 1);
    expect(live(harness).history).toHaveLength(history + 1);
    expect(answered).toBe(true);
  });
});

describe.each([true, false])('retirement debt that arrives during a system Paste (qualified=%s)', (gated) => {
  it.each(['clipboard read', 'element decode', 'bitmap decode'])(
    'says memory is owed when it arrives during the %s, and pastes once it settles',
    async (stage) => {
      const harness = setup();
      const clipboard = systemClipboard(
        gated ? undefined : { 'image/png': new Blob(['unmeasured'], { type: 'image/png' }) }
      );
      const ledger = gated ? installLedger(PEAK) : null;
      decodesTo(2, 2, CLIP);
      const before = snapshot(harness);
      let resume: (() => void) | undefined;
      const held = () =>
        new Promise<void>((resolve) => {
          resume = resolve;
        });
      if (stage === 'clipboard read') {
        const read = clipboard.read.getMockImplementation()!;
        clipboard.read.mockImplementationOnce(async () => {
          await held();
          return read();
        });
      } else if (stage === 'element decode') {
        const element = { width: 2, height: 2, naturalWidth: 2, naturalHeight: 2, pixels: new Uint8ClampedArray(CLIP) };
        vi.mocked(loadDocumentFile).mockImplementationOnce(async () => {
          await held();
          return { fileName: 'clipboard-image', image: element } as never;
        });
      } else {
        decode.mockImplementationOnce(async (source) => {
          await held();
          return copyPixels(source);
        });
      }
      let request!: Promise<boolean>;
      await act(async () => {
        request = harness.result.current.clipboard.pasteSystemClipboardImage();
        await vi.waitFor(() => expect(resume).toBeDefined());
      });

      let releasable = false;
      expect(openPhysicalScope().retire({}, () => releasable)).toBe(false);
      try {
        await act(async () => {
          resume!();
          expect(await request).toBe(false);
        });
        expect(decode).toHaveBeenCalledTimes(stage === 'bitmap decode' ? 1 : 0);
        for (const bitmap of bitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1);
        expect(snapshot(harness)).toEqual(before);
        if (ledger) expect(used(ledger)).toEqual({ live: 0, pending: 0 });
        expect(harness.result.current.status?.refusal?.code).toBe('over-memory-budget');
        expect(harness.result.current.status?.refusal?.message).toMatch(/unreleased memory holds the editor/);
      } finally {
        releasable = true;
        expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
      }

      expect(await pasteSystem(harness)).toBe(true);
      expect(decode).toHaveBeenCalledTimes(stage === 'bitmap decode' ? 2 : 1);
      expect(pasted(harness).pixels).toEqual(CLIP);
      expect(harness.result.current.status?.refusal ?? null).toBeNull();
    }
  );
});
