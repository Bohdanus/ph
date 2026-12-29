import { act, renderHook, waitFor } from '@testing-library/react';
import { writePsd } from 'ag-psd';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { holdUpload, publishUpload, type OpenClaim } from '../../contexts/open-decode-lane.ts';
import { FileProvider, useFile } from '../../contexts/useFile.tsx';
import { useApp } from '../useApp.ts';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const size = { width: 2, height: 2 };
const red = [255, 0, 0, 255];
const blue = [0, 0, 255, 255];
const image = (color: number[]): ImageData =>
  ({
    ...size,
    colorSpace: 'srgb',
    data: Uint8ClampedArray.from([...color, ...color, ...color, ...color]),
  }) as ImageData;

function Providers({ children }: PropsWithChildren) {
  return (
    <FileProvider>
      <StoreProvider>{children}</StoreProvider>
    </FileProvider>
  );
}

function useHarness() {
  const [store] = useStore();
  return { store, app: useApp(), files: useFile() };
}

beforeEach(() => {
  installPixelCanvasElement();
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function decodedDocument() {
  const view = renderHook(useHarness, { wrapper: Providers });
  const file = new File(
    [
      writePsd(
        {
          ...size,
          children: [
            { name: 'red', top: 0, left: 0, imageData: image(red) },
            { name: 'blue', top: 0, left: 0, imageData: image(blue) },
          ],
        },
        { noBackground: true }
      ),
    ],
    'source.psd'
  );
  let claim!: OpenClaim | null;
  await act(async () => {
    claim = await view.result.current.files.decodeForOpen(file, () => true);
  });
  const held = claim;
  if (!held || !('document' in held.data)) throw new Error('The PSD decode did not return a layered document');
  const data = held.data;
  const decoded = Object.values(data.document.layers);
  expect(decoded).toHaveLength(2);
  const sources = decoded.map((layer) => {
    if (layer.source?.kind !== 'image' || !(layer.bitmap instanceof HTMLCanvasElement))
      throw new Error('Expected the exact mutable canvas allocated by the PSD decoder');
    expect(layer.source.bitmap).toBe(layer.bitmap);
    return layer.bitmap;
  });
  const publish = (wanted: () => boolean = () => true) => {
    holdUpload(held);
    return publishUpload(data, (guard, isLive, runAsOwner, receipt) =>
      view.result.current.app.setImageFromUpload(data, {
        approval: guard(),
        callerIsLive: () => isLive() && wanted(),
        runAsOwner,
        receipt,
      })
    );
  };
  return { ...view, data, decoded, sources, publish };
}

function holdConversions(sources: readonly HTMLCanvasElement[]) {
  const copies = sources.map(() => {
    let resolve!: (value: ImageBitmap) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<ImageBitmap>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    return { promise, resolve, reject };
  });
  const started: number[] = [];
  const create = vi.fn((source: CanvasImageSource) => {
    const index = sources.findIndex((canvas) => canvas === source);
    if (index >= 0) {
      started.push(index);
      return copies[index].promise;
    }
    const raster = readPixelSource(source);
    if (!raster) throw new Error('A raster outside the PSD has no pixels');
    return Promise.resolve(
      ownedBitmapFrom({ ...raster, data: new Uint8ClampedArray(raster.data), colorSpace: 'srgb' })
    );
  });
  const output = (index: number) => ownedBitmapFrom(sources[index].getContext('2d')!.getImageData(0, 0, 2, 2));
  vi.stubGlobal('createImageBitmap', create);
  return { started, copies, output };
}

const dimensions = (sources: readonly HTMLCanvasElement[]) => sources.map(({ width, height }) => [width, height]);
const pixel = (source: unknown) => Array.from(readPixelSource(source)?.data.slice(0, 4) ?? []);

/** Publishes the decoded PSD one held copy at a time, and fails if the publication is not accepted. */
async function publishAccepted() {
  const { result, sources, decoded, publish } = await decodedDocument();
  const conversion = holdConversions(sources);
  const original = sources.map(pixel);
  expect(original).toEqual([red, blue]);
  const oldDocument = result.current.store.documentId;
  let opened!: Promise<boolean>;
  act(() => {
    opened = publish();
  });

  await waitFor(() => expect(conversion.started).toEqual([0]));
  expect(dimensions(sources)).toEqual([
    [2, 2],
    [2, 2],
  ]);
  expect(result.current.store.documentId).toBe(oldDocument);

  const outputs = [conversion.output(0), conversion.output(1)];
  await act(async () => {
    conversion.copies[0].resolve(outputs[0]);
  });
  expect(conversion.started).toEqual([0, 1]);
  expect(dimensions(sources)).toEqual([
    [2, 2],
    [2, 2],
  ]);
  expect(result.current.store.documentId).toBe(oldDocument);
  await act(async () => {
    conversion.copies[1].resolve(outputs[1]);
    await expect(opened).resolves.toBe(true);
  });
  return { result, sources, decoded, outputs, original, oldDocument };
}

describe('PEWORK-1705: decoded PSD input ownership through the mounted Open lane', () => {
  describe('after an accepted publication', () => {
    // A hook that throws also satisfies `it.fails` below; the ordinary case shares it, so a broken publication still
    // turns the run red.
    let accepted: Awaited<ReturnType<typeof publishAccepted>>;
    beforeEach(async () => {
      accepted = await publishAccepted();
    });

    it('keeps its own copies in the layers and History, and returns the Open claim', () => {
      const { result, decoded, outputs, original, oldDocument } = accepted;
      const current = result.current.store;
      expect(current.documentId).not.toBe(oldDocument);
      expect(current.history).toHaveLength(1);
      const baseline = current.history[0].documentSource?.layers;
      decoded.forEach(({ id }, index) => {
        expect(current.layers[id].bitmap).toBe(outputs[index]);
        expect(baseline?.[id]?.bitmap).toBe(outputs[index]);
        expect(pixel(outputs[index])).toEqual(original[index]);
      });
      act(() => {
        const next = result.current.files.reserveOpen();
        expect(next).not.toBeNull();
        next?.release();
      });
    });

    // Remove .fails when the decoder's own canvases are retired once the copies own the pixels.
    it.fails('zeros both sides of each decoder canvas', () => {
      expect(dimensions(accepted.sources)).toEqual([
        [0, 0],
        [0, 0],
      ]);
    });
  });

  it('leaves both decoder canvases live during cancellation until the in-flight copy settles', async () => {
    const { result, sources, publish } = await decodedDocument();
    const conversion = holdConversions(sources);
    const before = result.current.store;
    let wanted = true;
    let opened!: Promise<boolean>;
    act(() => {
      opened = publish(() => wanted);
    });
    await waitFor(() => expect(conversion.started).toEqual([0]));
    const orphan = conversion.output(0);
    const close = vi.spyOn(orphan, 'close');

    wanted = false;
    expect(dimensions(sources)).toEqual([
      [2, 2],
      [2, 2],
    ]);
    act(() => expect(result.current.files.reserveOpen()).toBeNull());
    await act(async () => {
      conversion.copies[0].resolve(orphan);
      await expect(opened).resolves.toBe(false);
    });

    expect(conversion.started).toEqual([0]);
    expect(dimensions(sources)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(result.current.store.documentId).toBe(before.documentId);
    expect(result.current.store.history).toBe(before.history);
  });

  it('gives back the decoder inputs and the first unpublished copy after the second conversion rejects', async () => {
    const { result, sources, publish } = await decodedDocument();
    const conversion = holdConversions(sources);
    const before = result.current.store;
    const failure = new Error('Second conversion refused');
    const first = conversion.output(0);
    const close = vi.spyOn(first, 'close');
    let opened!: Promise<boolean>;
    act(() => {
      opened = publish();
    });

    await waitFor(() => expect(conversion.started).toEqual([0]));
    await act(async () => {
      conversion.copies[0].resolve(first);
    });
    expect(conversion.started).toEqual([0, 1]);
    expect(dimensions(sources)).toEqual([
      [2, 2],
      [2, 2],
    ]);
    expect(close).not.toHaveBeenCalled();
    await act(async () => {
      conversion.copies[1].reject(failure);
      await expect(opened).rejects.toBe(failure);
    });

    expect(dimensions(sources)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(result.current.store.documentId).toBe(before.documentId);
    expect(result.current.store.history).toBe(before.history);
  });

  it('retires decoder inputs without starting conversions when the warning is declined', async () => {
    const { result, data, sources, publish } = await decodedDocument();
    data.document.warnings.push('This fixture exercises the warning decision.');
    const conversion = holdConversions(sources);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const before = result.current.store;
    await act(async () => {
      await expect(publish()).resolves.toBe(false);
    });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(conversion.started).toEqual([]);
    expect(dimensions(sources)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(result.current.store.documentId).toBe(before.documentId);
    expect(result.current.store.history).toBe(before.history);
  });
});
