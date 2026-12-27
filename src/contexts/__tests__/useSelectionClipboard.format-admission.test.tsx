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
import { admitAppendCopy } from '../append-admission.ts';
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
    const stalled = /could not be released/;

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    /** The next admission hands back a charge whose `keep` fails, as a defect in the ledger would. */
    async function keepFailsOnce() {
      const actual = await vi.importActual<typeof import('../append-admission.ts')>('../append-admission.ts');
      vi.mocked(admitAppendCopy).mockImplementationOnce((source) => {
        const admission = actual.admitAppendCopy(source);
        return admission?.ok
          ? {
              ok: true,
              charge: {
                ...admission.charge,
                keep: () => {
                  throw new Error('the ledger failed');
                },
              },
            }
          : admission;
      });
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
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
      expect(result.current.status?.refusal.code).toBe('over-memory-budget');
      expect(result.current.status?.refusal.message).toMatch(stalled);
      expect(readState().history).toBe(before.history);
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/could not be closed/), expect.any(Error));

      // The next paste retries that exact bitmap, is refused while it still throws, and fetches and decodes nothing.
      await act(async () => expect(await paste()).toBe(false));
      expect(decoded.close).toHaveBeenCalledTimes(2);
      expect(fetched()).toEqual([[png]]);
      expect(decodedFormats()).toEqual([png]);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
      expect(result.current.status?.refusal.message).toMatch(stalled);

      // Once the close is confirmed the charge is credited, and a fresh paste of a good image is served.
      vi.mocked(decoded.close).mockImplementation(() => undefined);
      Object.assign(decoded, { width: 2, height: 3 });
      await act(async () => expect(await paste()).toBe(true));
      expect(decoded.close).toHaveBeenCalledTimes(3);
      expect(decodedFormats()).toEqual([png, png]);
      const live = readState();
      expect(live.layers[live.activeLayerId!]?.bitmap).toBe(decoded);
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
      convert.mockResolvedValue(decoded);
      await act(async () => expect(await paste()).toBe(true));
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 16, openReservations: 0 });
    });

    it('keeps the reservation when the ledger will not take the bitmap over, until the close is confirmed', async () => {
      installClipboard([[pngHeader(2, 3)]]);
      const { ledger, decoded, image, paste, result } = setup(80, { width: 3, height: 2 });
      image.width = 2;
      image.height = 3;
      // The same allocation is already known to the ledger at another size, so it is refused as this paste's bitmap.
      const known = ledger!.adopt(decoded, 8);
      vi.mocked(decoded.close).mockImplementation(() => {
        throw new Error('close failed');
      });

      await act(async () => expect(await paste()).toBe(false));

      expect(decoded.close).toHaveBeenCalledOnce();
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 8, unmaterializedBytes: 24, openReservations: 1 });
      expect(result.current.status?.refusal.message).toMatch(stalled);

      // Refused again while it still throws; the reservation is still held, once.
      await act(async () => expect(await paste()).toBe(false));
      expect(decoded.close).toHaveBeenCalledTimes(2);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 8, unmaterializedBytes: 24, openReservations: 1 });

      // Confirmed: the reservation is given back, exactly once.
      vi.mocked(decoded.close).mockImplementation(() => undefined);
      known.release();
      Object.assign(decoded, { width: 2, height: 3 });
      await act(async () => expect(await paste()).toBe(true));
      expect(decoded.close).toHaveBeenCalledTimes(3);
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, unmaterializedBytes: 0, openReservations: 0 });
      ledger!.assertConsistent();
    });

    it.each([
      { closes: 'throws', stalls: true },
      { closes: 'succeeds', stalls: false },
    ])(
      'treats a ledger that fails to take the bitmap over as uncredited until it is closed: the close $closes',
      async ({ closes, stalls }) => {
        installClipboard([[pngHeader(2, 3)]]);
        const { ledger, decoded, image, paste, result } = setup(48, { width: 3, height: 2 });
        image.width = 2;
        image.height = 3;
        await keepFailsOnce();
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
          Object.assign(decoded, { width: 2, height: 3 });
          await act(async () => expect(await paste()).toBe(true));
          expect(decoded.close).toHaveBeenCalledTimes(2);
        } else {
          expect(result.current.status?.refusal.code).toBe('invalid-clipboard-image');
          expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 0, openReservations: 0 });
        }
        ledger!.assertConsistent();
      }
    );

    it('starts no decode for a paste that was already waiting on its bytes when another stalled', async () => {
      const { items } = installClipboard([[pngHeader(2, 3)]]);
      const { ledger, decoded, image, convert, paste } = setup(200, { width: 3, height: 2 });
      image.width = 2;
      image.height = 3;
      vi.mocked(decoded.close).mockImplementation(() => {
        throw new Error('close failed');
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const clipboard = navigator.clipboard as unknown as { read: ReturnType<typeof vi.fn> };
      // The first paste waits at the permission prompt; the second one goes straight through and stalls.
      clipboard.read.mockImplementationOnce(async () => {
        await gate;
        return items;
      });

      let waiting!: Promise<boolean>;
      await act(async () => {
        waiting = paste();
      });
      await act(async () => expect(await paste()).toBe(false));
      expect(decoded.close).toHaveBeenCalledOnce();
      const decodes = vi.mocked(loadDocumentFile).mock.calls.length;

      release();
      await act(async () => expect(await waiting).toBe(false));

      expect(vi.mocked(loadDocumentFile).mock.calls.length).toBe(decodes);
      expect(convert).toHaveBeenCalledOnce();
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });

      // The cleanup is confirmed on the next paste, which gives the bytes back (and is itself turned away: the bitmap is wrong).
      vi.mocked(decoded.close).mockImplementation(() => undefined);
      await act(async () => expect(await paste()).toBe(false));
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 0, unmaterializedBytes: 0, openReservations: 0 });
    });

    it.each([
      { held: 'the PNG header', slice: 1, reserved: false },
      { held: 'the signature read after the reservation', slice: 2, reserved: true },
    ])(
      'stops a paste that was waiting on $held when another stalled, before any new reservation or native start, though the budget has room',
      async ({ slice, reserved }) => {
        const slow = pngHeader(2, 3);
        const { clipboard, items } = installClipboard([[slow]]);
        const { ledger, decoded, image, convert, paste, result } = setup(200, { width: 3, height: 2 });
        // The decoder returns a transposed bitmap for the stalling paste, and closing it throws.
        image.width = 2;
        image.height = 3;
        vi.mocked(decoded.close).mockImplementation(() => {
          throw new Error('close failed');
        });
        // The waiting paste's read of its own bytes is held by hand, at the step the case names.
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const real = slow.slice.bind(slow);
        let reads = 0;
        vi.spyOn(slow, 'slice').mockImplementation((...args) => {
          const piece = real(...args);
          reads += 1;
          if (reads !== slice) return piece;
          return { arrayBuffer: async () => (await gate, piece.arrayBuffer()) } as Blob;
        });
        const stallingItems = [{ types: [png], getType: vi.fn(async () => pngHeader(2, 3)) }];
        clipboard.read.mockImplementationOnce(async () => items).mockImplementationOnce(async () => stallingItems);

        let waiting!: Promise<boolean>;
        await act(async () => {
          waiting = paste();
        });
        await waitFor(() => expect(reads).toBe(slice));
        const reservations = vi.mocked(admitAppendCopy).mock.calls.length;
        const decodes = vi.mocked(loadDocumentFile).mock.calls.length;
        expect(reservations).toBe(reserved ? 1 : 0);
        expect(decodes).toBe(0);

        // Another paste meanwhile decodes a bitmap it must reject and cannot close: it keeps its charge and stalls.
        await act(async () => expect(await paste()).toBe(false));
        expect(decoded.close).toHaveBeenCalledOnce();
        const stalledCharge = ledger!.snapshot().liveBytes;
        expect(stalledCharge).toBe(24);
        const reservationsAtStall = vi.mocked(admitAppendCopy).mock.calls.length;
        const decodesAtStall = vi.mocked(loadDocumentFile).mock.calls.length;

        release();
        await act(async () => expect(await waiting).toBe(false));

        // Nothing started beside the stalled bitmap, with ample budget: no new reservation, no decode, no second copy.
        expect(vi.mocked(admitAppendCopy).mock.calls.length).toBe(reservationsAtStall);
        expect(vi.mocked(loadDocumentFile).mock.calls.length).toBe(decodesAtStall);
        expect(convert).toHaveBeenCalledOnce();
        expect(result.current.status?.refusal.message).toMatch(/could not be released/);
        // What the waiting paste had reserved is given back; what the stalled one holds is neither credited nor changed.
        expect(ledger!.snapshot()).toMatchObject({
          liveBytes: stalledCharge,
          unmaterializedBytes: 0,
          openReservations: 0,
        });
        ledger!.assertConsistent();

        // Once the cleanup is confirmed, a fresh paste is served and the stalled charge is credited.
        vi.mocked(decoded.close).mockImplementation(() => undefined);
        Object.assign(decoded, { width: 2, height: 3 });
        await act(async () => expect(await paste()).toBe(true));
        expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
      }
    );

    it('ends the whole paste, not only that encoding, when the stall began while its file was loading, and fetches no other item', async () => {
      const { clipboard, items } = installClipboard([[pngHeader(2, 3)], [pngHeader(2, 3)]]);
      const { ledger, decoded, image, paste, result } = setup(200, { width: 3, height: 2 });
      image.width = 2;
      image.height = 3;
      vi.mocked(decoded.close).mockImplementation(() => {
        throw new Error('close failed');
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // The first decode (the waiting paste's) is held inside the loader, which then refuses with its own plain error once the
      // request it was given is no longer wanted, as the real loader does.
      vi.mocked(loadDocumentFile).mockImplementationOnce(async (_file, options) => {
        await gate;
        if (options?.isWanted && !options.isWanted())
          throw new Error('The file load was superseded before it was decoded');
        return { image, fileName: 'clipboard-image' };
      });
      const stallingItems = [{ types: [png], getType: vi.fn(async () => pngHeader(2, 3)) }];
      clipboard.read.mockImplementationOnce(async () => items).mockImplementationOnce(async () => stallingItems);

      let waiting!: Promise<boolean>;
      await act(async () => {
        waiting = paste();
      });
      await waitFor(() => expect(loadDocumentFile).toHaveBeenCalledOnce());
      await act(async () => expect(await paste()).toBe(false));
      expect(decoded.close).toHaveBeenCalledOnce();
      const stalledCharge = ledger!.snapshot().liveBytes;
      expect(stalledCharge).toBe(24);

      release();
      await act(async () => expect(await waiting).toBe(false));

      // Only the first item was fetched: the stall ended the paste, and it is what is reported.
      expect(items.flatMap((item) => item.getType.mock.calls)).toEqual([[png]]);
      expect(result.current.status?.refusal.message).toMatch(/could not be released/);
      expect(ledger!.snapshot()).toMatchObject({
        liveBytes: stalledCharge,
        unmaterializedBytes: 0,
        openReservations: 0,
      });
      ledger!.assertConsistent();

      vi.mocked(decoded.close).mockImplementation(() => undefined);
      Object.assign(decoded, { width: 2, height: 3 });
      await act(async () => expect(await paste()).toBe(true));
      expect(ledger!.snapshot()).toMatchObject({ liveBytes: 24, openReservations: 0 });
    });

    it('is not a stall without the shared policy: nothing is charged, and a close failure changes nothing', async () => {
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

      vi.mocked(decoded.close).mockImplementation(() => undefined);
      convert.mockResolvedValue(decoded);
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
