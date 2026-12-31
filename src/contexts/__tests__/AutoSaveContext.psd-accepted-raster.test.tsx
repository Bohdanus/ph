import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readPsd } from 'ag-psd';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { releaseCanvas } from '../../util/release-canvas.ts';
import type { Layer } from '../layer-types.ts';
import * as psd from '../psd-utils.ts';
import {
  advance,
  beginTest,
  endTest,
  flush,
  mountEditor,
  openPhoto,
  SIZE,
  stroke,
  warmCodec,
} from './held-codec-import.harness.ts';
import type { StorageSeam, StoredRecord } from './held-codec-import.harness.ts';
import { beginHold, endHold, type HoldSeam } from './held-codec-import.seam.ts';

const seams = vi.hoisted(() => ({
  hold: { ns: null, plain: null, release: () => undefined, promise: Promise.resolve(), held: 0 } as HoldSeam,
  storage: { slot: null, writes: [], gate: null, started: 0 } as StorageSeam,
}));

vi.mock('ag-psd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ag-psd')>();
  const codec = { ...actual, writePsd: vi.fn(actual.writePsd) };
  seams.hold.plain = { ...codec };
  seams.hold.ns = codec;
  return codec;
});

vi.mock('../autosave-storage.ts', () => {
  const copy = ({ metadata, buffer }: StoredRecord) => ({
    metadata: structuredClone(metadata),
    buffer: buffer.slice(0),
  });
  return {
    isAutosaveAvailable: () => true,
    loadAutosave: vi.fn(async () => (seams.storage.slot ? copy(seams.storage.slot) : null)),
    saveAutosave: vi.fn(async (record: StoredRecord) => {
      seams.storage.started += 1;
      seams.storage.slot = copy(record);
      seams.storage.writes.push(copy(record));
    }),
    clearAutosave: vi.fn(async () => {
      seams.storage.slot = null;
    }),
    clearAutosaveIfCurrent: vi.fn(async () => ({ status: 'missing' })),
  };
});

const priorColor = [10, 245, 7, 255];
const acceptedColor = [20, 235, 7, 255];

function pixelsOf(color: number[]) {
  return new Uint8ClampedArray(Array.from({ length: SIZE.width * SIZE.height }, () => color).flat());
}

function readLayer(buffer: ArrayBuffer) {
  const file = readPsd(buffer, { useImageData: true });
  const image = file.children?.[0]?.imageData;
  if (!image) throw new Error('The saved PSD has no child image');
  return { size: { width: image.width, height: image.height }, data: image.data };
}

beforeEach(async () => {
  await warmCodec();
  beginTest('browser', seams);
});

afterEach(() => {
  endTest(seams.hold);
});

async function heldAcceptedRaster(mode: 'obsolete fallback' | 'missing refresh' | 'equal fallback') {
  const editor = mountEditor();
  await flush();
  await openPhoto(editor);
  await advance(1500);
  await stroke(editor, 10);
  await advance(12_000);
  const prior = seams.storage.slot;
  if (!prior) throw new Error('The prior recovery slot must exist before the test edit');
  const priorBuffer = prior.buffer.slice(0);
  const priorMetadata = structuredClone(prior.metadata);
  expect(readLayer(priorBuffer)).toEqual({ size: SIZE, data: pixelsOf(priorColor) });

  await stroke(editor, 20);
  const acceptedLayer = editor.store.layers[editor.store.activeLayerId!]!;
  const acceptedRaster = readPixelSource(acceptedLayer.tmpCanvas ?? acceptedLayer.bitmap);
  expect(acceptedRaster?.data).toEqual(pixelsOf(acceptedColor));
  const history = editor.store.history;
  const cursor = editor.store.historyIndex;
  expect(editor.store.hasUnsavedChanges).toBe(true);
  const primary = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
  primary.ctx.pixels.set(acceptedRaster!.data);
  const fallbackColor = mode === 'equal fallback' ? acceptedColor : priorColor;
  const fallback = ownedBitmapFrom({ ...SIZE, data: pixelsOf(fallbackColor), colorSpace: 'srgb' });
  const writes = seams.storage.writes.length;
  const encode = seams.hold.plain!.writePsd as ReturnType<typeof vi.fn>;
  encode.mockClear();

  const save = vi.mocked(psd.savePsd);
  const currentSave = save.getMockImplementation();
  if (!currentSave) throw new Error('The held codec fixture must wrap the real PSD encoder');
  const refresh = vi.fn();
  save.mockImplementationOnce((layers, size, frame, beforeRasterize, resolution) => {
    const captured = layers[acceptedLayer.id];
    if (!captured) throw new Error('The accepted layer is missing from the capture');
    const staged: Layer = { ...captured, tmpCanvas: primary as unknown as OffscreenCanvas, bitmap: fallback };
    const capturedLayers = { ...layers, [captured.id]: staged };
    return currentSave(
      capturedLayers,
      size,
      frame,
      () => {
        beforeRasterize?.();
        refresh();
        if (mode === 'missing refresh') {
          return { ...capturedLayers, [staged.id]: { ...staged, tmpCanvas: null, bitmap: null } };
        }
        return undefined;
      },
      resolution
    );
  });

  beginHold(seams.hold);
  await advance(12_000);
  expect(seams.hold.held).toBe(1);
  expect(seams.storage.slot).toBe(prior);
  expect(encode).not.toHaveBeenCalled();
  if (mode !== 'missing refresh') releaseCanvas(primary);
  endHold(seams.hold);
  await flush();

  expect(refresh).toHaveBeenCalledOnce();
  expect(editor.store.history).toBe(history);
  expect(editor.store.historyIndex).toBe(cursor);
  expect(editor.store.hasUnsavedChanges).toBe(true);
  expect(readPixelSource(fallback)?.data).toEqual(pixelsOf(fallbackColor));
  return { prior, priorBuffer, priorMetadata, writes, encode };
}

describe('accepted PSD bytes after the held codec import', () => {
  // Convert alongside the accepted snapshot and physical raster ownership checks.
  it.fails.each(['obsolete fallback', 'missing refresh'] as const)(
    'preserves the recovery slot or publishes the exact accepted raster when the codec sees %s',
    async (mode) => {
      const { prior, priorBuffer, priorMetadata, writes, encode } = await heldAcceptedRaster(mode);
      if (seams.storage.writes.length === writes) {
        expect(encode).not.toHaveBeenCalled();
        expect(seams.storage.slot).toBe(prior);
        expect(seams.storage.slot?.metadata).toEqual(priorMetadata);
        expect(new Uint8Array(seams.storage.slot!.buffer)).toEqual(new Uint8Array(priorBuffer));
        expect(readLayer(seams.storage.slot!.buffer)).toEqual({ size: SIZE, data: pixelsOf(priorColor) });
      } else {
        expect(seams.storage.writes).toHaveLength(writes + 1);
        expect(readLayer(seams.storage.slot!.buffer)).toEqual({ size: SIZE, data: pixelsOf(acceptedColor) });
      }
    }
  );

  it('publishes the accepted pixels from an independently equal live fallback', async () => {
    const { writes, encode } = await heldAcceptedRaster('equal fallback');
    expect(encode).toHaveBeenCalledOnce();
    expect(seams.storage.writes).toHaveLength(writes + 1);
    expect(readLayer(seams.storage.slot!.buffer)).toEqual({ size: SIZE, data: pixelsOf(acceptedColor) });
  });

  it('continues to export a genuine blank layer as a transparent child', async () => {
    const layer = createMockLayer({ id: 'empty', pos: { x: 0, y: 0, ...SIZE }, tmpCanvas: null, bitmap: null });
    expect(readLayer(await psd.savePsd({ empty: layer }, SIZE))).toEqual({
      size: { width: 1, height: 1 },
      data: new Uint8ClampedArray(4),
    });
  });
});
