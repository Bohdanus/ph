/**
 * An independent check of the paste admission (internal Paste and a system PNG): what the ledger is asked and when,
 * what is allocated before the answer, what a refusal leaves behind, and who owns the charge afterwards.
 *
 * The store, the workspace, the append, the selection copy, the clipboard reader and the ledger are real. The browser
 * decoder is a pixel-capable double (`createImageBitmap` copies pixels; `loadDocumentFile` stands for the image element
 * decode, which jsdom does not have). Sizes are tiny: the admission arithmetic does not depend on the size, and a 12 MP
 * header is only ever measured, never decoded.
 *
 * PH_PASTE_REVIEW_HEAVY=1 adds the wider size sweep of the internal Paste.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
const appendFault = vi.hoisted(() => ({ next: null as Error | null }));
vi.mock('../history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-timeline.ts')>();
  return {
    ...actual,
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
import { resetStalledClipboardRetirementsForTests, useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { probeAppendCopy } from '../append-admission.ts';
import { claimDocumentGesture, releaseDocumentGesture } from '../../hooks/document-gesture.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  PixelOffscreenCanvas,
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const DOCS = ['review-a', 'review-b', 'review-next'];
const rgba8 = (width: number, height: number) => width * height * 4;
/** Opaque pixels: a canvas does not keep the colour of a transparent one. */
const fill = (width: number, height: number, seed: number) =>
  Array.from({ length: width * height * 4 }, (_, index) => (index % 4 === 3 ? 255 : (seed * 31 + index * 7) % 251));

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
function bitmapOf(width: number, height: number, data: ArrayLike<number>): Bitmap {
  const pixels = new Uint8ClampedArray(data);
  return { width, height, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as Bitmap;
}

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
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('review-a') });
  });
  return hook;
}
type Harness = ReturnType<typeof setup>;

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const layerCount = (harness: Harness) => Object.keys(live(harness).layers).length;
const snapshot = (harness: Harness) => {
  const state = live(harness);
  return {
    documentId: state.documentId,
    revision: state.documentRevision,
    layers: Object.values(state.layers).map((layer) => [layer.id, layer.name]),
    history: state.history.map((entry) => entry.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    clipboard: state.selectionClipboard,
    selections: state.selections,
  };
};
const pastedLayer = (harness: Harness) =>
  Object.values(live(harness).layers).find((candidate) => candidate.id !== 'background')!;

function installLedger(budgetBytes: number) {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const used = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, unmaterialized: unmaterializedBytes, headroom: headroomBytes };
};
const nothingHeld = { live: 0, unmaterialized: 0, headroom: 0 };
const drains: (() => void)[] = [];
/** Other work holding `bytes`: an export (a reservation) or another photo (a live holder). */
function pressure(ledger: WorkspaceMemoryLedger, bytes: number, kind: 'export' | 'photo') {
  if (kind === 'photo') {
    const holder = ledger.adopt({}, bytes);
    drains.push(() => holder.release());
    return;
  }
  const held = ledger.tryReserve(bytes);
  if (!held.ok) throw new Error('the pressure did not fit');
  drains.push(() => {
    if (held.reservation.state === 'pending') held.reservation.fail();
  });
}

/** Every OffscreenCanvas made from now on, with the size it was made at and each write to its sides. */
function watchCanvases() {
  const made: { size: string; writes: [string, number][]; canvas: OffscreenCanvas }[] = [];
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        const writes: [string, number][] = [];
        let w = this.width;
        let h = this.height;
        Object.defineProperty(this, 'width', {
          configurable: true,
          get: () => w,
          set: (value: number) => {
            writes.push(['width', value]);
            w = value;
          },
        });
        Object.defineProperty(this, 'height', {
          configurable: true,
          get: () => h,
          set: (value: number) => {
            writes.push(['height', value]);
            h = value;
          },
        });
        made.push({ size: `${width}x${height}`, writes, canvas: this });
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
  decode = vi.fn(copyPixels);
  vi.stubGlobal('createImageBitmap', decode);
  vi.mocked(loadDocumentFile).mockReset();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  resetStalledClipboardRetirementsForTests();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
  for (const id of DOCS) getAssetRegistry().disposeDocument(id);
});

function setClipboard(harness: Harness, width: number, height: number, seed = 1, reportedWidth = width) {
  act(() => {
    harness.result.current.dispatch({
      type: 'SET_SELECTION_CLIPBOARD',
      payload: {
        bitmap: bitmapOf(reportedWidth, height, fill(width, height, seed)),
        copiedAt: 1,
        name: 'Selection copy',
        pos: { x: 0, y: 0, width, height },
        sourceSelectionId: 'selection',
        sourceTool: 'rectangle-select',
      } as never,
    });
  });
  return live(harness).selectionClipboard!;
}

const addPhotoB = (harness: Harness) =>
  act(() => {
    expect(harness.result.current.owner.addPhoto({ label: 'b.png', payload: payloadFor('review-b') }).ok).toBe(true);
  });
const replaceDocument = (harness: Harness) =>
  act(() => {
    harness.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('review-next') });
  });
const pasteInternal = async (harness: Harness) => {
  let result!: boolean;
  await act(async () => {
    result = await harness.result.current.clipboard.pasteSelectionClipboard();
  });
  return result;
};

describe('internal Paste: the ledger answers before anything is allocated (PEWORK-1484)', () => {
  const sizes: [number, number][] = [
    [1, 1],
    [2, 3],
    [5, 1],
    ...(process.env.PH_PASTE_REVIEW_HEAVY === '1'
      ? ([
          [8, 8],
          [7, 2],
          [1, 8],
        ] as [number, number][])
      : []),
  ];
  const cases = sizes.flatMap(([width, height]) =>
    (['none', 'export', 'photo'] as const).flatMap((held) =>
      ([0, -1] as const).map((delta) => ({ width, height, held, delta }))
    )
  );

  it.each(cases)(
    '$width x $height, other work: $held, free bytes against the need: $delta',
    async ({ width, height, held, delta }) => {
      const harness = setup();
      addPhotoB(harness);
      const clip = setClipboard(harness, width, height);
      const clipPixels = [...readPixelSource(clip.bitmap)!.data];
      const need = 2 * rgba8(width, height);
      const other = held === 'none' ? 0 : 3;
      const ledger = installLedger(need + other + delta);
      if (held !== 'none') pressure(ledger, other, held);
      const reserve = vi.spyOn(ledger, 'tryReserve');
      const before = snapshot(harness);
      const ledgerBefore = ledger.snapshot();
      const canvases = watchCanvases();

      const ok = await pasteInternal(harness);

      if (delta < 0) {
        expect(ok).toBe(false);
        // Nothing was allocated before the answer, and the answer was asked once.
        expect(canvases).toEqual([]);
        expect(decode).not.toHaveBeenCalled();
        expect(reserve).toHaveBeenCalledTimes(1);
        expect(snapshot(harness)).toEqual(before);
        expect(ledger.snapshot()).toEqual(ledgerBefore);
        expect(harness.result.current.status?.refusal?.code).toBe('over-memory-budget');
        expect(live(harness).selectionClipboard).toBe(clip);
        expect([...readPixelSource(clip.bitmap)!.data]).toEqual(clipPixels);
        return;
      }
      expect(ok).toBe(true);
      expect(harness.result.current.status?.refusal ?? null).toBeNull();
      expect(layerCount(harness)).toBe(2);
      expect([...readPixelSource(pastedLayer(harness).bitmap)!.data]).toEqual(clipPixels);
      // A bytes-only probe, then the exact clone, then the immutable result beside its held source.
      expect(reserve.mock.calls).toEqual([
        [rgba8(width, height), rgba8(width, height)],
        [rgba8(width, height), 0],
        [rgba8(width, height), 0],
      ]);
      // The charge is the layer's raster alone, and the paste's temporary surface was retired exactly once.
      expect(used(ledger)).toEqual({
        live: rgba8(width, height) + (held === 'photo' ? other : 0),
        unmaterialized: held === 'export' ? other : 0,
        headroom: 0,
      });
      const temporary = canvases.filter((made) => made.size === `${width}x${height}`);
      expect(temporary).toHaveLength(1);
      expect(temporary[0]!.writes).toEqual([
        ['width', 0],
        ['height', 0],
      ]);
      expect(live(harness).selectionClipboard).toBe(clip);
      expect([...readPixelSource(clip.bitmap)!.data]).toEqual(clipPixels);
    }
  );

  it('measures a 12 MP clipboard at twice its RGBA8 size, to the byte, without allocating one', () => {
    const twelveMegapixels = { width: 4000, height: 3000 };
    const need = 2 * rgba8(4000, 3000);
    expect(need).toBe(96_000_000);
    const exact = installLedger(need);
    expect(probeAppendCopy(twelveMegapixels)).toBeNull();
    // A probe holds nothing.
    expect(used(exact)).toEqual(nothingHeld);
    setExportMemoryPolicy(null);
    installLedger(need - 1);
    expect(probeAppendCopy(twelveMegapixels)?.code).toBe('over-memory-budget');
  });

  it('refuses a clipboard surface whose own size cannot be measured, before it allocates', async () => {
    const harness = setup();
    addPhotoB(harness);
    // The record says 2 x 2; the surface itself reports nothing usable.
    for (const reported of [0, Number.NaN, -3]) {
      setClipboard(harness, 2, 2, 1, reported);
      const ledger = installLedger(64);
      const before = snapshot(harness);
      const canvases = watchCanvases();
      expect(await pasteInternal(harness)).toBe(false);
      expect(canvases).toEqual([]);
      expect(decode).not.toHaveBeenCalled();
      expect(snapshot(harness)).toEqual(before);
      expect(used(ledger)).toEqual(nothingHeld);
      setExportMemoryPolicy(null);
      vi.unstubAllGlobals();
      stubPixelOffscreenCanvas();
      vi.stubGlobal('createImageBitmap', decode);
    }
  });

  it('keeps the ledger exact across two independent pastes, the second needing room beside the first', async () => {
    const harness = setup();
    addPhotoB(harness);
    const clip = setClipboard(harness, 2, 2);
    const copy = rgba8(2, 2);
    const ledger = installLedger(3 * copy);
    expect(await pasteInternal(harness)).toBe(true);
    expect(used(ledger)).toEqual({ live: copy, unmaterialized: 0, headroom: 0 });
    expect(await pasteInternal(harness)).toBe(true);
    expect(used(ledger)).toEqual({ live: 2 * copy, unmaterialized: 0, headroom: 0 });
    expect(layerCount(harness)).toBe(3);
    // The third needs two copies of room and has one.
    const before = snapshot(harness);
    expect(await pasteInternal(harness)).toBe(false);
    expect(snapshot(harness)).toEqual(before);
    expect(used(ledger)).toEqual({ live: 2 * copy, unmaterialized: 0, headroom: 0 });
    expect(live(harness).selectionClipboard).toBe(clip);
  });

  it('returns the charge and retires the surface when the photo is replaced while the copy is made', async () => {
    const harness = setup();
    addPhotoB(harness);
    const clip = setClipboard(harness, 2, 2);
    const ledger = installLedger(2 * rgba8(2, 2));
    const canvases = watchCanvases();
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
      request = harness.result.current.clipboard.pasteSelectionClipboard();
      await vi.waitFor(() => expect(finish).toBeDefined());
    });
    // Admitted and held while the append copies.
    expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: rgba8(2, 2), headroom: 0 });
    replaceDocument(harness);
    await act(async () => {
      finish();
      expect(await request).toBe(false);
    });
    expect(used(ledger)).toEqual(nothingHeld);
    expect(bitmaps).toHaveLength(1);
    expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    const temporary = canvases.filter((made) => made.size === '2x2');
    expect(temporary).toHaveLength(1);
    expect(temporary[0]!.writes).toEqual([
      ['width', 0],
      ['height', 0],
    ]);
    expect(Object.keys(live(harness).layers)).toEqual(['background']);
    expect(live(harness).selectionClipboard).toBe(clip);
  });

  it.each(['the clone cannot get a 2D context', 'the clone cannot draw'])(
    'leaves the document, the clipboard and the ledger as they were when %s',
    async (fault) => {
      const harness = setup();
      addPhotoB(harness);
      const clip = setClipboard(harness, 2, 2);
      const ledger = installLedger(2 * rgba8(2, 2));
      const before = snapshot(harness);
      const ledgerBefore = ledger.snapshot();
      if (fault === 'the clone cannot draw') {
        vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(
          () =>
            ({
              drawImage: () => {
                throw new Error('refused');
              },
            }) as never
        );
      } else {
        vi.spyOn(PixelOffscreenCanvas.prototype, 'getContext').mockImplementationOnce(() => null as never);
      }

      expect(await pasteInternal(harness)).toBe(false);
      expect(snapshot(harness)).toEqual(before);
      expect(ledger.snapshot()).toEqual(ledgerBefore);
      expect(decode).not.toHaveBeenCalled();
      expect(harness.result.current.status?.refusal ?? null).toBeNull();
      expect(live(harness).selectionClipboard).toBe(clip);

      // The next paste is not poisoned by it.
      expect(await pasteInternal(harness)).toBe(true);
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });
    }
  );

  it('with a gesture open, retires the surface and charges nothing; under pressure it now says why (stated change)', async () => {
    const harness = setup();
    addPhotoB(harness);
    setClipboard(harness, 2, 2);
    const copy = rgba8(2, 2);
    const ledger = installLedger(2 * copy);
    expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    try {
      const canvases = watchCanvases();
      expect(await pasteInternal(harness)).toBe(false);
      expect(layerCount(harness)).toBe(1);
      expect(used(ledger)).toEqual(nothingHeld);
      const temporary = canvases.filter((made) => made.size === '2x2');
      expect(temporary).toHaveLength(1);
      expect(temporary[0]!.writes).toEqual([
        ['width', 0],
        ['height', 0],
      ]);
      expect(harness.result.current.status?.refusal ?? null).toBeNull();

      pressure(ledger, 1, 'export');
      const none = watchCanvases();
      expect(await pasteInternal(harness)).toBe(false);
      expect(none).toEqual([]);
      expect(harness.result.current.status?.refusal?.code).toBe('over-memory-budget');
    } finally {
      releaseDocumentGesture('paint-stroke', 1);
    }
  });
});

/** The signature and IHDR of a PNG, with the fields a fixture may change. */
function pngHeader(
  width: number,
  height: number,
  { bitDepth = 8, colorType = 6, interlace = 0, validCrc = true, length = 33 } = {}
): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([bitDepth, colorType, 0, 0, interlace], 24);
  view.setUint32(29, validCrc ? crc32(bytes, 12, 29) : 0);
  return bytes.slice(0, length);
}
const pngBlob = (header: Uint8Array<ArrayBuffer>, type = 'image/png') => new Blob([header], { type });

function systemClipboard(entries: Record<string, Blob>) {
  const item = { types: Object.keys(entries), getType: vi.fn(async (type: string) => entries[type]!) };
  const clipboard = { read: vi.fn(async () => [item]), write: vi.fn() };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  return clipboard;
}
function decodesTo(width: number, height: number) {
  vi.mocked(loadDocumentFile).mockResolvedValue({
    fileName: 'clipboard-image',
    image: {
      width,
      height,
      naturalWidth: width,
      naturalHeight: height,
      pixels: new Uint8ClampedArray(fill(width, height, 5)),
    },
  } as never);
}
const pasteSystem = async (harness: Harness) => {
  let result!: boolean;
  await act(async () => {
    result = await harness.result.current.clipboard.pasteSystemClipboardImage();
  });
  return result;
};

describe('system PNG: the header is measured and the ledger answers before the decode (PEWORK-1487)', () => {
  describe('headers that are admitted are charged as RGBA8, whatever the file stores', () => {
    it.each([
      ['a valid 1 x 1', pngHeader(1, 1), 1, 1],
      ['an interlaced 2 x 2', pngHeader(2, 2, { interlace: 1 }), 2, 2],
      ['a 16 bit 3 x 2', pngHeader(3, 2, { bitDepth: 16 }), 3, 2],
      ['a palette 2 x 4', pngHeader(2, 4, { colorType: 3 }), 2, 4],
    ])('%s', async (_name, header, width, height) => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(header) });
      const ledger = installLedger(2 * rgba8(width, height));
      decodesTo(width, height);

      expect(await pasteSystem(harness)).toBe(true);
      expect(used(ledger)).toEqual({ live: rgba8(width, height), unmaterialized: 0, headroom: 0 });
      expect(layerCount(harness)).toBe(2);
      replaceDocument(harness);
      expect(used(ledger)).toEqual(nothingHeld);
    });
  });

  describe('headers that are turned away before the decode', () => {
    it.each([
      ['a dimension overflow', pngHeader(2 ** 31 - 1, 2 ** 31 - 1)],
      ['a width over the specification', pngHeader(2 ** 31, 1)],
      ['a zero height', pngHeader(4, 0)],
      ['a damaged checksum', pngHeader(2, 2, { validCrc: false })],
      ['a truncated header', pngHeader(2, 2, { length: 20 })],
      ['an empty file', new Uint8Array(0)],
      [
        'a JPEG labelled as PNG',
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
      ],
      ['text labelled as PNG', new TextEncoder().encode('not a png at all, just text of some length')],
    ])('%s', async (_name, header) => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(header) });
      const ledger = installLedger(1024);
      decodesTo(2, 2);
      const before = snapshot(harness);

      expect(await pasteSystem(harness)).toBe(false);
      expect(loadDocumentFile).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
      expect(snapshot(harness)).toEqual(before);
      expect(used(ledger)).toEqual(nothingHeld);
    });

    it('reports a malformed PNG without decoding an unqualified JPEG', async () => {
      const harness = setup();
      systemClipboard({
        'image/png': new Blob(['not a png'], { type: 'image/png' }),
        'image/jpeg': new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' }),
      });
      const ledger = installLedger(2 * rgba8(2, 2));
      decodesTo(2, 2);

      expect(await pasteSystem(harness)).toBe(false);
      expect(loadDocumentFile).not.toHaveBeenCalled();
      expect(harness.result.current.status?.refusal.code).toBe('invalid-clipboard-image');
      expect(used(ledger)).toEqual(nothingHeld);
    });

    it('refuses a correctly labelled JPEG before decoding under the shared policy', async () => {
      const harness = setup();
      systemClipboard({ 'image/jpeg': new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], { type: 'image/jpeg' }) });
      const ledger = installLedger(0);
      decodesTo(2, 2);

      expect(await pasteSystem(harness)).toBe(false);
      expect(loadDocumentFile).not.toHaveBeenCalled();
      expect(harness.result.current.status?.refusal.code).toBe('unsupported-clipboard-format');
      expect(used(ledger)).toEqual(nothingHeld);
    });
  });

  describe('the budget is exact, per pixel', () => {
    it.each([
      [5, 1, false],
      [4, 1, true],
    ])('a %i x %i header against a ledger that holds 4 pixels twice over', async (width, height, admitted) => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(width, height)) });
      const ledger = installLedger(2 * rgba8(4, 1));
      decodesTo(width, height);

      expect(await pasteSystem(harness)).toBe(admitted);
      expect(vi.mocked(loadDocumentFile).mock.calls).toHaveLength(admitted ? 1 : 0);
      expect(used(ledger)).toEqual(admitted ? { live: rgba8(4, 1), unmaterialized: 0, headroom: 0 } : nothingHeld);
      expect(harness.result.current.status?.refusal?.code ?? null).toBe(admitted ? null : 'over-memory-budget');
    });

    it('reserves twice RGBA8 while a 12 MP PNG decodes, and gives it all back when the decode fails', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(4000, 3000)) });
      const ledger = installLedger(2 * rgba8(4000, 3000));
      let fail!: (error: Error) => void;
      vi.mocked(loadDocumentFile).mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            fail = reject;
          })
      );
      let request!: Promise<boolean>;
      await act(async () => {
        request = harness.result.current.clipboard.pasteSystemClipboardImage();
        await vi.waitFor(() => expect(fail).toBeDefined());
      });
      // 48 MB for the bitmap that is kept, and 48 MB beside it while the image element and the copy coexist.
      expect(used(ledger)).toEqual({ live: 0, unmaterialized: 48_000_000, headroom: 48_000_000 });
      await act(async () => {
        fail(new Error('decoder gave up'));
        expect(await request).toBe(false);
      });
      expect(used(ledger)).toEqual(nothingHeld);
    });

    it('is one pixel short of a 12 MP PNG: refused with nothing decoded and nothing held', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(4000, 3000)) });
      const ledger = installLedger(2 * rgba8(4000, 3000) - 1);

      expect(await pasteSystem(harness)).toBe(false);
      expect(loadDocumentFile).not.toHaveBeenCalled();
      expect(used(ledger)).toEqual(nothingHeld);
    });
  });

  describe('what stays charged after the decode, and for how long', () => {
    it('is the raster alone, once, until the document that owns it lets it go', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      const ledger = installLedger(2 * rgba8(2, 2));
      decodesTo(2, 2);

      expect(await pasteSystem(harness)).toBe(true);
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });
      const holdings = harness.result.current.store.censusPresentationHoldings();
      const pasted = holdings.filter((holding) => holding.bitmap === pastedLayer(harness).bitmap);
      expect(pasted).toEqual([{ bitmap: pastedLayer(harness).bitmap, documentIds: ['review-a'], leases: 1 }]);
      // A second holder of the same raster (the outgoing-photo census adopts holdings by identity) shares the charge.
      const bytes = rgba8(2, 2);
      const outgoing = ledger.adopt(pastedLayer(harness).bitmap as object, bytes);
      expect(used(ledger)).toEqual({ live: bytes, unmaterialized: 0, headroom: 0 });
      replaceDocument(harness);
      // The paste's own holder is gone and the outgoing holder keeps the bytes until it lets go.
      expect(used(ledger)).toEqual({ live: bytes, unmaterialized: 0, headroom: 0 });
      outgoing.release();
      expect(used(ledger)).toEqual(nothingHeld);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    });

    it('cannot be stranded by parking the photo: a second photo is refused while the PNG decodes', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      const ledger = installLedger(2 * rgba8(2, 2));
      decodesTo(2, 2);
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
      expect(used(ledger).unmaterialized).toBe(rgba8(2, 2));
      let parked: { ok: boolean } | undefined;
      act(() => {
        parked = harness.result.current.owner.addPhoto({ label: 'b.png', payload: payloadFor('review-b') });
      });
      expect(parked?.ok).toBe(false);
      await act(async () => {
        finish();
        expect(await request).toBe(true);
      });
      expect(live(harness).documentId).toBe('review-a');
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });
      replaceDocument(harness);
      expect(used(ledger)).toEqual(nothingHeld);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
    });

    it('is returned when the animated file is rejected by the importer after its header was admitted', async () => {
      const harness = setup();
      // An animated PNG has the same first 33 bytes as a still one.
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      const ledger = installLedger(2 * rgba8(2, 2));
      vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('Animated PNG files are not supported'));

      expect(await pasteSystem(harness)).toBe(false);
      expect(loadDocumentFile).toHaveBeenCalledTimes(1);
      expect(used(ledger)).toEqual(nothingHeld);
      expect(layerCount(harness)).toBe(1);
    });
  });

  describe('two pastes at once', () => {
    async function raced(budget: number) {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      const ledger = installLedger(budget);
      decodesTo(2, 2);
      const releases: (() => void)[] = [];
      decode.mockImplementation(async (source) => {
        const bitmap = await copyPixels(source);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return bitmap;
      });
      const requests: Promise<boolean>[] = [];
      await act(async () => {
        requests.push(harness.result.current.clipboard.pasteSystemClipboardImage());
        requests.push(harness.result.current.clipboard.pasteSystemClipboardImage());
        await vi.waitFor(() => expect(releases.length).toBe(1));
      });
      return { harness, ledger, releases, requests };
    }

    it('admits only one when the ledger holds one paste, and charges the survivor once', async () => {
      const { harness, ledger, releases, requests } = await raced(2 * rgba8(2, 2));
      let results: boolean[] = [];
      await act(async () => {
        for (const release of releases) release();
        results = await Promise.all(requests);
      });
      // The first to read the header holds the room; the second is turned away at its own header.
      expect(results).toEqual([true, false]);
      expect(layerCount(harness)).toBe(2);
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });
    });

    it('admits only one even when the ledger holds two; after settlement a new paste is admitted', async () => {
      const { harness, ledger, releases, requests } = await raced(4 * rgba8(2, 2));
      expect(used(ledger)).toEqual({ live: 0, unmaterialized: rgba8(2, 2), headroom: rgba8(2, 2) });
      let results: boolean[] = [];
      await act(async () => {
        for (const release of releases) release();
        results = await Promise.all(requests);
      });
      expect(results).toEqual([true, false]);
      expect(layerCount(harness)).toBe(2);
      decode.mockImplementation(copyPixels);
      expect(await pasteSystem(harness)).toBe(true);
      expect(layerCount(harness)).toBe(3);
      expect(used(ledger)).toEqual({ live: 2 * rgba8(2, 2), unmaterialized: 0, headroom: 0 });
      replaceDocument(harness);
      expect(used(ledger)).toEqual(nothingHeld);
      expect(bitmaps.map((bitmap) => bitmap.close.mock.calls.length)).toEqual([1, 1]);
    });
  });

  describe('the decoded size and the label', () => {
    it('refuses both swapped dimensions and a different area under the shared policy', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(4, 1)) });
      const ledger = installLedger(2 * rgba8(4, 1));
      decodesTo(1, 4);

      expect(await pasteSystem(harness)).toBe(false);
      expect(used(ledger)).toEqual(nothingHeld);
      expect(decode).not.toHaveBeenCalled();

      decodesTo(3, 1);
      expect(await pasteSystem(harness)).toBe(false);
      expect(used(ledger)).toEqual(nothingHeld);
      expect(decode).not.toHaveBeenCalled();
    });

    it.each(['image/PNG', 'image/png;x=y', ' image/png '])('gates a PNG labelled %j like any other', async (label) => {
      const harness = setup();
      systemClipboard({ [label]: pngBlob(pngHeader(2, 2), label) });
      const ledger = installLedger(2 * rgba8(2, 2) - 1);
      decodesTo(2, 2);

      expect(await pasteSystem(harness)).toBe(false);
      expect(loadDocumentFile).not.toHaveBeenCalled();
      expect(used(ledger)).toEqual(nothingHeld);
    });
  });

  describe('a layer that is not made, or that is made and then faults', () => {
    it('closes the bitmap once and returns the charge when a gesture refuses the layer', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      const ledger = installLedger(2 * rgba8(2, 2));
      decodesTo(2, 2);
      expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
      try {
        expect(await pasteSystem(harness)).toBe(false);
      } finally {
        releaseDocumentGesture('paint-stroke', 1);
      }
      expect(bitmaps).toHaveLength(1);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(1);
      expect(used(ledger)).toEqual(nothingHeld);
      expect(layerCount(harness)).toBe(1);
    });

    // PEMSG-7185: a refused bitmap whose close throws may still hold its backing store: nothing is credited for it, the
    // refusal says why, and no other paste starts until its own cleanup is confirmed.
    it('keeps the charge, says why, and starts no other paste while the refused bitmap cannot be closed', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      const ledger = installLedger(2 * rgba8(2, 2));
      decodesTo(2, 2);
      decode.mockImplementationOnce(async (source) => {
        const bitmap = await copyPixels(source);
        bitmap.close.mockImplementation(() => {
          throw new Error('close failed');
        });
        return bitmap;
      });
      expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
      try {
        expect(await pasteSystem(harness)).toBe(false);
      } finally {
        releaseDocumentGesture('paint-stroke', 1);
      }
      expect(bitmaps[0]!.close).toHaveBeenCalledOnce();
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });
      expect(harness.result.current.status?.refusal.message).toMatch(/unreleased memory holds the editor/);
      const decodes = vi.mocked(loadDocumentFile).mock.calls.length;

      // The next paste retries that exact bitmap, is refused while it still throws, and decodes nothing.
      expect(await pasteSystem(harness)).toBe(false);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(2);
      expect(vi.mocked(loadDocumentFile).mock.calls.length).toBe(decodes);
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });

      // Once the close is confirmed the bytes are credited and a fresh paste is served.
      bitmaps[0]!.close.mockImplementation(() => undefined);
      expect(await pasteSystem(harness)).toBe(true);
      expect(bitmaps[0]!.close).toHaveBeenCalledTimes(3);
      expect(layerCount(harness)).toBe(2);
      expect(used(ledger)).toEqual({ live: rgba8(2, 2), unmaterialized: 0, headroom: 0 });
    });

    it('does not close a bitmap the document already owns when the hand-over faults after the layer is published', async () => {
      const harness = setup();
      systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
      decodesTo(2, 2);
      vi.spyOn(DocumentPresentationScope.prototype, 'trackPublished').mockImplementationOnce(() => {
        throw new Error('the scope refused the bitmap');
      });

      expect(await pasteSystem(harness)).toBe(true);
      expect(layerCount(harness)).toBe(2);
      expect(bitmaps[0]!.close).not.toHaveBeenCalled();
    });
  });

  it('reads no header and asks the ledger nothing while there is no ledger', async () => {
    const harness = setup();
    systemClipboard({ 'image/png': pngBlob(pngHeader(2, 2)) });
    decodesTo(2, 2);
    const slices = vi.spyOn(Blob.prototype, 'slice');

    expect(await pasteSystem(harness)).toBe(true);
    expect(slices.mock.calls.filter(([start, end]) => start === 0 && end === 33)).toEqual([]);
  });
});
