import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { crc32 } from '../../engine/memory/png-open-preflight.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const png = 'image/png';
const jpeg = 'image/jpeg';
const size = { width: 4, height: 4 };

function pngHeader(width = 2, height = 2) {
  const bytes = new Uint8Array(33);
  const view = new DataView(bytes.buffer);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes.set([8, 6, 0, 0, 0], 24);
  view.setUint32(29, crc32(bytes, 12, 29));
  return new Blob([bytes], { type: png });
}

function installClipboard(groups: Blob[][], wait?: Promise<void>) {
  const items = groups.map((group) => ({
    types: group.map(({ type }) => type),
    getType: vi.fn(async (type: string) => group.find((blob) => blob.type === type)!),
  }));
  const clipboard = {
    read: vi.fn(async () => {
      await wait;
      return items;
    }),
    write: vi.fn(),
  };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard });
  return { clipboard, items };
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, clipboard: useSelectionClipboard(), status: useCommandStatus() };
}

function setup(budget: number | null, dimensions = { width: 2, height: 2 }) {
  const ledger = budget === null ? null : new WorkspaceMemoryLedger(budget);
  if (ledger) setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  const replace = (documentId: string) =>
    act(() => {
      hook.result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          history: [],
          historyIndex: -1,
          updates: { hasImage: true, totalSize: size, documentFrame: documentFrameFromSize(size) },
        },
      });
    });
  replace('format-a');

  const decoded = { ...dimensions, close: vi.fn() } as unknown as ImageBitmap;
  const chargeAtDecode: number[] = [];
  const image = new Image(dimensions.width, dimensions.height);
  vi.mocked(loadDocumentFile).mockImplementation(async () => {
    chargeAtDecode.push(ledger?.snapshot().unmaterializedBytes ?? 0);
    return { image, fileName: 'clipboard-image' };
  });
  const convert = vi.fn().mockResolvedValue(decoded);
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    if (source === image) return convert();
    const pixels = readPixelSource(source);
    if (!pixels) throw new Error('Expected a pixel-bearing copy source');
    return bitmapFrom({ ...pixels, data: new Uint8ClampedArray(pixels.data), colorSpace: 'srgb' });
  });

  const readState = () => hook.result.current.store.getCurrentState();
  const paste = () => hook.result.current.clipboard.pasteSystemClipboardImage();
  return { ledger, replace, decoded, convert, readState, paste, chargeAtDecode, result: hook.result };
}

const decodedFormats = () => vi.mocked(loadDocumentFile).mock.calls.map(([file]) => file.type);
const jpegBlob = () => new Blob(['jpeg fixture'], { type: jpeg });

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});

afterEach(() => {
  cleanup();
  for (const id of ['format-a', 'format-b']) getAssetRegistry().disposeDocument(id);
  setExportMemoryPolicy(null);
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  vi.mocked(loadDocumentFile).mockReset();
  vi.unstubAllGlobals();
});

describe('system clipboard encoding selection under the shared ledger', () => {
  it.each([
    { order: 'JPEG ahead of PNG', blobs: () => [[jpegBlob(), pngHeader()]], budget: 31, format: jpeg, charge: 0 },
    { order: 'PNG ahead of JPEG', blobs: () => [[pngHeader(), jpegBlob()]], budget: 32, format: png, charge: 16 },
    {
      order: 'malformed PNG then JPEG',
      blobs: () => [[new Blob(['bad PNG'], { type: png }), jpegBlob()]],
      budget: 32,
      format: jpeg,
      charge: 0,
    },
    {
      order: 'malformed PNG in another item',
      blobs: () => [[new Blob(['bad PNG'], { type: png })], [jpegBlob()]],
      budget: 32,
      format: jpeg,
      charge: 0,
    },
    { order: 'JPEG only', blobs: () => [[jpegBlob()]], budget: 32, format: jpeg, charge: 0 },
    {
      order: 'JPEG ahead of PNG without the shared policy',
      blobs: () => [[jpegBlob(), pngHeader()]],
      budget: null,
      format: jpeg,
      charge: 0,
    },
  ])('characterizes $order', async ({ blobs, budget, format, charge }) => {
    const { clipboard } = installClipboard(blobs());
    const { ledger, decoded, convert, readState, paste, chargeAtDecode } = setup(budget);
    const before = readState();

    await act(async () => expect(await paste()).toBe(true));

    expect(decodedFormats()).toEqual([format]);
    expect(chargeAtDecode).toEqual([charge]);
    expect(convert).toHaveBeenCalledOnce();
    expect(clipboard.write).not.toHaveBeenCalled();
    const live = readState();
    expect(live.history).toHaveLength(before.history.length + 1);
    expect(live.layers[live.activeLayerId!]?.bitmap).toBe(decoded);
    expect(decoded.close).not.toHaveBeenCalled();
    if (ledger) {
      expect(ledger.snapshot()).toMatchObject({ liveBytes: charge, openReservations: 0 });
    }
  });

  it('characterizes an admitted PNG decode failure followed by an uncharged JPEG decode', async () => {
    installClipboard([[pngHeader(), jpegBlob()]]);
    const { ledger, decoded, readState, paste, chargeAtDecode } = setup(32);
    const failedDecodeCharge = vi.fn(() => ledger!.snapshot().unmaterializedBytes);
    vi.mocked(loadDocumentFile).mockImplementationOnce(async () => {
      failedDecodeCharge();
      throw new Error('injected PNG decoder failure');
    });

    await act(async () => expect(await paste()).toBe(true));

    expect(failedDecodeCharge).toHaveReturnedWith(16);
    expect(decodedFormats()).toEqual([png, jpeg]);
    expect(chargeAtDecode).toEqual([0]);
    const live = readState();
    expect(live.layers[live.activeLayerId!]?.bitmap).toBe(decoded);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  });

  it('refuses pressure before decoding either the PNG or an alternative in another item', async () => {
    const { clipboard, items } = installClipboard([[pngHeader(), jpegBlob()], [jpegBlob()]]);
    const { ledger, convert, readState, paste, result } = setup(31);
    const before = readState();

    await act(async () => expect(await paste()).toBe(false));

    // Turned away for good: the JPEG beside it and the other item are never even fetched.
    expect(items[0]!.getType.mock.calls).toEqual([[png]]);
    expect(items[1]!.getType).not.toHaveBeenCalled();
    expect(decodedFormats()).toEqual([]);
    expect(convert).not.toHaveBeenCalled();
    expect(readState().history).toBe(before.history);
    expect(readState().layers).toBe(before.layers);
    expect(clipboard.write).not.toHaveBeenCalled();
    expect(result.current.status?.refusal.code).toBe('over-memory-budget');
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  });

  it.each([png, jpeg])('characterizes decode after the clipboard prompt outlives its document: %s', async (format) => {
    let finishRead!: () => void;
    const permission = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
    // A turned-away PNG is final: the JPEG beside it and the item after are not even fetched.
    const { clipboard, items } = installClipboard(
      format === png ? [[pngHeader(), jpegBlob()], [jpegBlob()]] : [[jpegBlob()]],
      permission
    );
    const { ledger, replace, decoded, readState, paste } = setup(32);
    let request!: Promise<boolean>;
    act(() => {
      request = paste();
    });
    expect(clipboard.read).toHaveBeenCalledOnce();
    replace('format-b');
    const before = readState();

    await act(async () => {
      finishRead();
      expect(await request).toBe(false);
    });

    if (format === png) {
      expect(items[0]!.getType.mock.calls).toEqual([[png]]);
      expect(items[1]!.getType).not.toHaveBeenCalled();
    }
    expect(decodedFormats()).toEqual(format === png ? [] : [jpeg]);
    expect(decoded.close).toHaveBeenCalledTimes(format === png ? 0 : 1);
    expect(readState().documentId).toBe('format-b');
    expect(readState().history).toBe(before.history);
    expect(readState().layers).toBe(before.layers);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
    expect(clipboard.write).not.toHaveBeenCalled();
  });

  it('characterizes a decoded PNG with the admitted area but swapped dimensions', async () => {
    installClipboard([[pngHeader(2, 3)]]);
    const { ledger, decoded, readState, paste, chargeAtDecode } = setup(48, { width: 3, height: 2 });

    await act(async () => expect(await paste()).toBe(true));

    expect(decodedFormats()).toEqual([png]);
    expect(chargeAtDecode).toEqual([24]);
    const live = readState();
    expect(live.layers[live.activeLayerId!]?.bitmap).toBe(decoded);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
  });
});
