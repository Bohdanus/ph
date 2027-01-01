import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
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
import { resetStalledClipboardRetirementsForTests, useSelectionClipboard } from '../useSelectionClipboard.ts';

vi.mock('../append-admission.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../append-admission.ts')>();
  return { ...actual, admitAppendCopy: vi.fn(actual.admitAppendCopy) };
});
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
  return { ledger, replace, decoded, image, convert, readState, paste, chargeAtDecode, result: hook.result };
}

const decodedFormats = () => vi.mocked(loadDocumentFile).mock.calls.map(([file]) => file.type);
const jpegBlob = () => new Blob(['jpeg fixture'], { type: jpeg });

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});

afterEach(() => {
  cleanup();
  resetStalledClipboardRetirementsForTests();
  for (const id of ['format-a', 'format-b']) getAssetRegistry().disposeDocument(id);
  setExportMemoryPolicy(null);
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else Reflect.deleteProperty(navigator, 'clipboard');
  vi.mocked(loadDocumentFile).mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('system clipboard encoding selection under the shared ledger', () => {
  it.each([
    { order: 'JPEG ahead of PNG', blobs: () => [[jpegBlob(), pngHeader()]], budget: 32, format: png, charge: 16 },
    { order: 'PNG ahead of JPEG', blobs: () => [[pngHeader(), jpegBlob()]], budget: 32, format: png, charge: 16 },
    {
      order: 'JPEG in an earlier item',
      blobs: () => [[jpegBlob()], [pngHeader()]],
      budget: 32,
      format: png,
      charge: 16,
    },
    {
      order: 'JPEG ahead of PNG without the shared policy',
      blobs: () => [[jpegBlob(), pngHeader()]],
      budget: null,
      format: jpeg,
      charge: 0,
    },
  ])('fetches only the eligible encoding for $order', async ({ blobs, budget, format, charge }) => {
    const { clipboard, items } = installClipboard(blobs());
    const { ledger, decoded, convert, readState, paste, chargeAtDecode, replace } = setup(budget);
    const before = readState();

    await act(async () => expect(await paste()).toBe(true));

    expect(items.flatMap((item) => item.getType.mock.calls)).toEqual([[format]]);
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
      replace('format-b');
      expect(decoded.close).toHaveBeenCalledOnce();
      expect(ledger.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
    }
  });

  it.each([
    { order: 'JPEG only', blobs: () => [[jpegBlob()]], fetches: [], code: 'unsupported-clipboard-format' },
    {
      order: 'bad PNG then JPEG',
      blobs: () => [[new Blob(['bad'], { type: png }), jpegBlob()]],
      fetches: [[png]],
      code: 'invalid-clipboard-image',
    },
    {
      order: 'bad PNG then another item',
      blobs: () => [[new Blob(['bad'], { type: png })], [jpegBlob()]],
      fetches: [[png]],
      code: 'invalid-clipboard-image',
    },
  ])('reports $order without an uncharged fallback', async ({ blobs, fetches, code }) => {
    const { clipboard, items } = installClipboard(blobs());
    const { ledger, convert, readState, paste, result } = setup(32);
    const before = readState();

    await act(async () => expect(await paste()).toBe(false));

    expect(items.flatMap((item) => item.getType.mock.calls)).toEqual(fetches);
    expect(decodedFormats()).toEqual([]);
    expect(convert).not.toHaveBeenCalled();
    expect(readState().history).toBe(before.history);
    expect(readState().layers).toBe(before.layers);
    expect(clipboard.write).not.toHaveBeenCalled();
    expect(result.current.status?.refusal.code).toBe(code);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  });

  it('preserves the original image prefix check when the policy is off', async () => {
    const { items } = installClipboard([[jpegBlob(), pngHeader()]]);
    items[0]!.types[0] = ' IMAGE/JPEG';
    const { paste } = setup(null);
    await act(async () => expect(await paste()).toBe(true));
    expect(items[0]!.getType.mock.calls).toEqual([[png]]);
    expect(decodedFormats()).toEqual([png]);
  });

  it('does not report unsupported image format for a text-only clipboard', async () => {
    const { items } = installClipboard([[new Blob(['text'], { type: 'text/plain' })]]);
    const { paste, result } = setup(32);
    await act(async () => expect(await paste()).toBe(false));
    expect(items[0]!.getType).not.toHaveBeenCalled();
    expect(result.current.status?.refusal).toBeUndefined();
  });

  it('does not switch to a newly installed policy during getType', async () => {
    const { items } = installClipboard([[jpegBlob(), pngHeader()]]);
    const { paste } = setup(null);
    items[0]!.getType.mockImplementationOnce(async () => {
      setExportMemoryPolicy({
        ledger: new WorkspaceMemoryLedger(32),
        canvasCopies: 1,
        encoderCopies: 0,
        qualified: true,
      });
      return jpegBlob();
    });
    await act(async () => expect(await paste()).toBe(false));
    expect(items[0]!.getType.mock.calls).toEqual([[jpeg]]);
    expect(decodedFormats()).toEqual([]);
  });

  it('preserves fallback after a failed decode with the policy off', async () => {
    installClipboard([[pngHeader(), jpegBlob()]]);
    const { paste } = setup(null);
    vi.mocked(loadDocumentFile).mockRejectedValueOnce(new Error('bad PNG'));

    await act(async () => expect(await paste()).toBe(true));
    expect(decodedFormats()).toEqual([png, jpeg]);
  });

  it('releases a failed admission before trying the next eligible PNG', async () => {
    const { items } = installClipboard([[pngHeader(), jpegBlob()], [pngHeader()]]);
    const { ledger, decoded, readState, paste, chargeAtDecode } = setup(32);
    const failedDecodeCharge = vi.fn(() => ledger!.snapshot().unmaterializedBytes);
    vi.mocked(loadDocumentFile).mockImplementationOnce(async () => {
      failedDecodeCharge();
      throw new Error('injected PNG decoder failure');
    });

    await act(async () => expect(await paste()).toBe(true));

    expect(failedDecodeCharge).toHaveReturnedWith(16);
    expect(items.map((item) => item.getType.mock.calls)).toEqual([[[png]], [[png]]]);
    expect(decodedFormats()).toEqual([png, png]);
    expect(chargeAtDecode).toEqual([16]);
    const live = readState();
    expect(live.layers[live.activeLayerId!]?.bitmap).toBe(decoded);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 16, openReservations: 0 });
  });

  it('refuses pressure before decoding either the PNG or an alternative in another item', async () => {
    const { clipboard, items } = installClipboard([[jpegBlob(), pngHeader()], [pngHeader()]]);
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

  it.each([png, jpeg])('fetches nothing if the prompt outlives its document: %s', async (format) => {
    let finishRead!: () => void;
    const permission = new Promise<void>((resolve) => {
      finishRead = resolve;
    });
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

    for (const item of items) expect(item.getType).not.toHaveBeenCalled();
    expect(decodedFormats()).toEqual([]);
    expect(decoded.close).not.toHaveBeenCalled();
    expect(readState().documentId).toBe('format-b');
    expect(readState().history).toBe(before.history);
    expect(readState().layers).toBe(before.layers);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
    expect(clipboard.write).not.toHaveBeenCalled();
  });

  it('rejects swapped dimensions and releases the charge when the bitmap is confirmed closed', async () => {
    installClipboard([[pngHeader(2, 3), jpegBlob()]]);
    const { ledger, decoded, image, readState, paste, chargeAtDecode, result } = setup(48, { width: 3, height: 2 });
    // The element matches the header, but the second decoder returns a transposed bitmap.
    image.width = 2;
    image.height = 3;
    const before = readState();

    await act(async () => expect(await paste()).toBe(false));

    expect(decodedFormats()).toEqual([png]);
    expect(chargeAtDecode).toEqual([24]);
    expect(decoded.close).toHaveBeenCalledOnce();
    expect(readState().history).toBe(before.history);
    expect(readState().layers).toBe(before.layers);
    expect(result.current.status?.refusal.code).toBe('invalid-clipboard-image');
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  });

  // PEMSG-7185: a bitmap whose close threw may still hold its backing store. Nothing is credited for it, no other encoding or
  // item is fetched in its place, and no other paste starts until its own cleanup is confirmed.
  describe('a rejected bitmap that cannot be closed', () => {
    const stalled = /unreleased memory holds the editor/;

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    /** Fail accounting after the native result is bound, not the physical binding itself. */
    function keepFailsOnce(ledger: WorkspaceMemoryLedger) {
      const reserve = ledger.tryReserve.bind(ledger);
      vi.spyOn(ledger, 'tryReserve').mockImplementationOnce((bytes, extra) => {
        const grant = reserve(bytes, extra);
        if (grant.ok)
          vi.spyOn(grant.reservation, 'materialize').mockImplementationOnce(() => {
            throw new Error('the ledger failed');
          });
        return grant;
      });
    }

    function freshBitmap(width = 2, height = 3) {
      return { width, height, close: vi.fn() } as unknown as ImageBitmap;
    }

    it('keeps its charge, fetches nothing else, refuses the next paste outright, and serves a fresh one once the cleanup is confirmed', async () => {
      const { items } = installClipboard([[pngHeader(2, 3)], [pngHeader(2, 3)]]);
      const { ledger, decoded, image, convert, readState, paste, chargeAtDecode, result } = setup(48, {
        width: 3,
        height: 2,
      });
      // The element matches the header, but the decoder returns a transposed bitmap, and closing it throws.
      image.width = 2;
      image.height = 3;
      const before = readState();
      vi.mocked(decoded.close).mockImplementation(() => {
        throw new Error('close failed');
      });
      const fetched = () => items.flatMap((item) => item.getType.mock.calls);

      await act(async () => expect(await paste()).toBe(false));

      // The only producer ran once; the second item was never fetched or decoded; nothing is credited for the uncertain bitmap.
      expect(fetched()).toEqual([[png]]);
      expect(decodedFormats()).toEqual([png]);
      expect(chargeAtDecode).toEqual([24]);
      expect(convert).toHaveBeenCalledOnce();
      expect(decoded.close).toHaveBeenCalledOnce();
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 24, openReservations: 1 });
      expect(result.current.status?.refusal.code).toBe('over-memory-budget');
      expect(result.current.status?.refusal.message).toMatch(stalled);
      expect(readState().history).toBe(before.history);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/could not be closed/), expect.any(Error));

      // The next paste retries that exact bitmap, is refused while it still throws, and fetches and decodes nothing.
      await act(async () => expect(await paste()).toBe(false));
      expect(decoded.close).toHaveBeenCalledTimes(2);
      expect(fetched()).toEqual([[png]]);
      expect(decodedFormats()).toEqual([png]);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 24, openReservations: 1 });
      expect(result.current.status?.refusal.message).toMatch(stalled);

      // Once the close is confirmed the charge is credited, and a fresh paste of a good image is served.
      vi.mocked(decoded.close).mockImplementation(() => undefined);
      const fresh = freshBitmap();
      convert.mockResolvedValue(fresh);
      await act(async () => expect(await paste()).toBe(true));
      expect(decoded.close).toHaveBeenCalledTimes(3);
      expect(decodedFormats()).toEqual([png, png]);
      const live = readState();
      expect(live.layers[live.activeLayerId!]?.bitmap).toBe(fresh);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
    });

    it('does the same when the bitmap was rejected after it was accepted by the decode, because the request lost its document', async () => {
      installClipboard([[pngHeader()], [pngHeader()]]);
      const { ledger, replace, decoded, convert, readState, paste, result } = setup(32);
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      convert.mockImplementation(async () => {
        await gate;
        return decoded;
      });
      vi.mocked(decoded.close).mockImplementation(() => {
        throw new Error('close failed');
      });

      const pasting = act(async () => expect(await paste()).toBe(false));
      await vi.waitFor(() => expect(convert).toHaveBeenCalledOnce());
      replace('format-b');
      finish();
      await pasting;

      // The destination is gone, so it is told nothing; the uncertain bitmap's charge stays.
      expect(result.current.status?.refusal ?? null).toBeNull();
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 16, openReservations: 0 });
      expect(decoded.close).toHaveBeenCalledOnce();

      // The next paste, in the document that is live now, is refused until the cleanup is confirmed.
      const decodes = vi.mocked(loadDocumentFile).mock.calls.length;
      const before = readState();
      await act(async () => expect(await paste()).toBe(false));
      expect(vi.mocked(loadDocumentFile).mock.calls.length).toBe(decodes);
      expect(readState().history).toBe(before.history);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 16, openReservations: 0 });

      vi.mocked(decoded.close).mockImplementation(() => undefined);
      convert.mockResolvedValue(freshBitmap(2, 2));
      await act(async () => expect(await paste()).toBe(true));
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 16, openReservations: 0 });
    });

    it('refuses a result already owned by another ledger holder without closing or crediting it', async () => {
      installClipboard([[pngHeader(2, 3)]]);
      const { ledger, decoded, image, convert, paste, readState } = setup(80, { width: 3, height: 2 });
      image.width = 2;
      image.height = 3;
      const known = ledger!.adopt(decoded, 8);
      const before = readState().history;
      await act(async () => expect(await paste()).toBe(false));
      expect(decoded.close).not.toHaveBeenCalled();
      expect(readState().history).toBe(before);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 8, unmaterializedBytes: 0, openReservations: 0 });
      known.release();
      convert.mockResolvedValue(freshBitmap());
      await act(async () => expect(await paste()).toBe(true));
      expect(decoded.close).not.toHaveBeenCalled();
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
      ledger!.assertConsistent();
    });

    it.each([
      { closes: 'throws', stalls: true },
      { closes: 'succeeds', stalls: false },
    ])(
      'treats a ledger that fails to take the bitmap over as uncredited until it is closed: the close $closes',
      async ({ closes, stalls }) => {
        installClipboard([[pngHeader(2, 3)]]);
        const { ledger, decoded, image, convert, paste, result } = setup(48, { width: 2, height: 3 });
        image.width = 2;
        image.height = 3;
        keepFailsOnce(ledger!);
        if (closes === 'throws') {
          vi.mocked(decoded.close).mockImplementation(() => {
            throw new Error('close failed');
          });
        }

        await act(async () => expect(await paste()).toBe(false));

        expect(decoded.close).toHaveBeenCalledOnce();
        if (stalls) {
          expect(ledger!.snapshot()).toMatchObject({ unmaterializedBytes: 24, openReservations: 1 });
          expect(result.current.status?.refusal.message).toMatch(stalled);
          vi.mocked(decoded.close).mockImplementation(() => undefined);
          convert.mockResolvedValue(freshBitmap());
          await act(async () => expect(await paste()).toBe(true));
          expect(decoded.close).toHaveBeenCalledTimes(2);
        } else {
          expect(result.current.status?.refusal.code).toBe('invalid-clipboard-image');
          expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 0, openReservations: 0 });
        }
        ledger!.assertConsistent();
      }
    );

    it.each(['permission', 'PNG header', 'native loader'] as const)(
      'admits only the first paste while it waits at %s, then blocks all new work on its refused result',
      async (boundary) => {
        const blob = pngHeader(2, 3);
        const { clipboard, items } = installClipboard([[blob]]);
        const { ledger, decoded, image, convert, paste } = setup(200, { width: 3, height: 2 });
        image.width = 2;
        image.height = 3;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let entered = false;
        if (boundary === 'permission') {
          clipboard.read.mockImplementationOnce(async () => {
            entered = true;
            await gate;
            return items;
          });
        } else if (boundary === 'PNG header') {
          const slice = blob.slice.bind(blob);
          vi.spyOn(blob, 'slice').mockImplementationOnce((...args) => {
            const piece = slice(...args);
            return {
              arrayBuffer: async () => {
                entered = true;
                await gate;
                return piece.arrayBuffer();
              },
            } as Blob;
          });
        } else {
          vi.mocked(loadDocumentFile).mockImplementationOnce(async () => {
            entered = true;
            await gate;
            return { image, fileName: 'clipboard-image' };
          });
        }
        vi.mocked(decoded.close).mockImplementation(() => {
          throw new Error('close failed');
        });
        let waiting!: Promise<boolean>;
        await act(async () => {
          waiting = paste();
        });
        await waitFor(() => expect(entered).toBe(true));
        const reads = clipboard.read.mock.calls.length;
        const conversions = convert.mock.calls.length;
        await act(async () => expect(await paste()).toBe(false));
        expect(clipboard.read).toHaveBeenCalledTimes(reads);
        expect(convert).toHaveBeenCalledTimes(conversions);
        release();
        await act(async () => expect(await waiting).toBe(false));
        expect(decoded.close).toHaveBeenCalledOnce();
        expect(ledger!.snapshot()).toMatchObject({ unmaterializedBytes: 24, openReservations: 1 });
        await act(async () => expect(await paste()).toBe(false));
        expect(clipboard.read).toHaveBeenCalledTimes(reads);
        vi.mocked(decoded.close).mockImplementation(() => undefined);
        convert.mockResolvedValue(freshBitmap());
        await act(async () => expect(await paste()).toBe(true));
        // The accepted append can now start its own durable presentation. Wait for its temporary backing to settle.
        await waitFor(() => expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 }));
        ledger!.assertConsistent();
      }
    );

    it('blocks a fresh paste on an unsettled physical result even without a byte policy', async () => {
      installClipboard([[pngHeader()]]);
      const { replace, decoded, convert, paste } = setup(null);
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      convert.mockImplementation(async () => {
        await gate;
        return decoded;
      });
      vi.mocked(decoded.close).mockImplementation(() => {
        throw new Error('close failed');
      });

      const pasting = act(async () => expect(await paste()).toBe(false));
      await vi.waitFor(() => expect(convert).toHaveBeenCalledOnce());
      replace('format-b');
      finish();
      await pasting;

      const calls = convert.mock.calls.length;
      await act(async () => expect(await paste()).toBe(false));
      expect(convert).toHaveBeenCalledTimes(calls);
      vi.mocked(decoded.close).mockImplementation(() => undefined);
      convert.mockResolvedValue(freshBitmap(2, 2));
      await act(async () => expect(await paste()).toBe(true));
    });
  });

  it('stops after getType when the active document changes, even with no memory policy', async () => {
    const blob = jpegBlob();
    const slice = vi.spyOn(blob, 'slice');
    const { items } = installClipboard([[blob, pngHeader()]]);
    const { replace, paste } = setup(null);
    items[0]!.getType.mockImplementationOnce(async () => {
      replace('format-b');
      return blob;
    });
    await act(async () => expect(await paste()).toBe(false));
    expect(items[0]!.getType).toHaveBeenCalledOnce();
    expect(slice).not.toHaveBeenCalled();
    expect(decodedFormats()).toEqual([]);
  });

  it.each(['off', 'same ledger', 'new ledger'])('refuses a policy change during the header read: %s', async (next) => {
    const blob = pngHeader();
    const header = await blob.arrayBuffer();
    const { items } = installClipboard([[blob, jpegBlob()], [pngHeader()]]);
    const { ledger, paste, readState } = setup(32);
    const before = readState();
    const slice = blob.slice();
    vi.spyOn(blob, 'slice').mockReturnValueOnce(slice);
    vi.spyOn(slice, 'arrayBuffer').mockImplementationOnce(async () => {
      setExportMemoryPolicy(
        next === 'off'
          ? null
          : {
              ledger: next === 'same ledger' ? ledger! : new WorkspaceMemoryLedger(32),
              canvasCopies: 1,
              encoderCopies: 0,
              qualified: true,
            }
      );
      return header;
    });
    await act(async () => expect(await paste()).toBe(false));
    expect(items[0]!.getType.mock.calls).toEqual([[png]]);
    expect(items[1]!.getType).not.toHaveBeenCalled();
    expect(decodedFormats()).toEqual([]);
    expect(readState().history).toBe(before.history);
    expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
  });

  it.each(['PNG preflight', 'native decode'])(
    'drains a replaced request during %s without another allocation',
    async (step) => {
      // A complete 2x2 RGBA PNG. Use the actual signature and chunk checks, controlling only the asynchronous boundary.
      const bytes = Uint8Array.from(
        atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR4nGP4z8DwH4QZYAwAR8oH+WdZbrcAAAAASUVORK5CYII='),
        (c) => c.charCodeAt(0)
      );
      const { items } = installClipboard([[new Blob([bytes], { type: png }), jpegBlob()], [pngHeader()]]);
      const { ledger, replace, paste, readState, image, convert } = setup(32);
      const actual = await vi.importActual<typeof import('../image-load-save-utils.ts')>('../image-load-save-utils.ts');
      vi.mocked(loadDocumentFile).mockImplementationOnce(actual.loadDocumentFile);
      const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:paste-test');
      const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      let finish: (() => void) | undefined;
      let hold = true;
      const onSource = vi.fn(() => {
        const loaded = () => image.onload?.(new Event('load'));
        if (hold && step === 'native decode') finish = loaded;
        else loaded();
      });
      Object.defineProperty(image, 'src', { set: onSource });
      vi.stubGlobal(
        'Image',
        class {
          constructor() {
            return image;
          }
        }
      );
      if (step === 'PNG preflight') {
        const slice = File.prototype.slice;
        vi.spyOn(File.prototype, 'slice').mockImplementation(function (this: File, start, end, type) {
          const part = slice.call(this, start, end, type);
          if (hold && start === 33 && end === 41) {
            const read = part.arrayBuffer.bind(part);
            vi.spyOn(part, 'arrayBuffer').mockImplementationOnce(
              () =>
                new Promise((resolve) => {
                  finish = () => resolve(read());
                })
            );
          }
          return part;
        });
      }

      let pending!: Promise<boolean>;
      await act(async () => {
        pending = paste();
        await vi.waitFor(() => expect(finish).toBeDefined());
      });
      replace('format-b');
      replace('format-a');
      const before = readState();
      expect(ledger!.snapshot()).toMatchObject({ unmaterializedBytes: 16, openReservations: 1 });
      await act(async () => {
        finish!();
        expect(await pending).toBe(false);
      });

      const started = step === 'native decode' ? 1 : 0;
      expect(url).toHaveBeenCalledTimes(started);
      expect(onSource).toHaveBeenCalledTimes(started);
      expect(revoke).toHaveBeenCalledTimes(started);
      expect(convert).not.toHaveBeenCalled();
      expect(items[1]!.getType).not.toHaveBeenCalled();
      expect(readState().history).toBe(before.history);
      expect(readState().layers).toBe(before.layers);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, openReservations: 0 });
      hold = false;
      vi.mocked(loadDocumentFile).mockImplementationOnce(actual.loadDocumentFile);
      await act(async () => expect(await paste()).toBe(true));
      expect(onSource).toHaveBeenCalledTimes(started + 1);
      expect(revoke).toHaveBeenCalledTimes(started + 1);
      expect(convert).toHaveBeenCalledOnce();
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 16, openReservations: 0 });
    }
  );
});
