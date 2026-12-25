/**
 * PLACE IN: src/contexts/__tests__/delete-cropped.export-parity.test.tsx (no registration needed under src/).
 *
 * After a crop with Delete Cropped Pixels, what leaves the editor is what the model says remains:
 * the flattened export equals the on-screen composite equals a composite worked out per pixel from
 * the model, and the layered PSD (the real writer and reader) holds NOTHING outside the frame on any
 * trimmed layer while the same crop without the option does. A PSD read back is the autosave copy.
 *
 * Layers here have one raster pixel per document pixel and whole offsets, with binary alpha, so the
 * composite is a plain choice of the top visible opaque pixel and no blending arithmetic is compared.
 * Seeded; DELETE_CROPPED_SEEDS=60 runs the longer sweep.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { renderExportCanvas } from '../export-canvas.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { loadPsd, savePsd } from '../psd-utils.ts';
import { getSortedLayersArray } from '../layer-utils.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const int = (low: number, high: number) => low + Math.floor(next() * (high - low + 1));
  return { next, int };
}

type Spec = {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  data: Uint8ClampedArray;
  visible: boolean;
};

function binaryPixels(width: number, height: number, random: ReturnType<typeof rng>) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    const alpha = random.int(0, 3) === 0 ? 0 : 255;
    data.set([1 + random.int(0, 250), 1 + random.int(0, 250), 1 + random.int(0, 250), alpha], index * 4);
  }
  return data;
}

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}

async function build(random: ReturnType<typeof rng>) {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  const doc = { width: random.int(10, 24), height: random.int(10, 24) };
  const specs: Spec[] = [
    { name: 'Background', x: 0, y: 0, ...doc, data: binaryPixels(doc.width, doc.height, random), visible: true },
  ];
  for (let index = 0; index < 3; index += 1) {
    const width = random.int(4, 20);
    const height = random.int(4, 20);
    specs.push({
      name: `L${index}`,
      x: random.int(-8, doc.width),
      y: random.int(-8, doc.height),
      width,
      height,
      data: binaryPixels(width, height, random),
      visible: random.int(0, 3) !== 0,
    });
  }
  for (const [index, spec] of specs.entries()) {
    await act(async () => {
      await result.current.layers.createLayerFromBitmap(
        {
          bitmap: bitmapFrom({
            data: spec.data,
            width: spec.width,
            height: spec.height,
            colorSpace: 'srgb',
          } as unknown as ImageData),
          name: spec.name,
          pos: { x: spec.x, y: spec.y, width: spec.width, height: spec.height },
          isBedrock: index === 0,
          ...(index === 0 ? { size: { width: spec.width, height: spec.height } } : {}),
        } as never,
        index === 0
      );
    });
  }
  for (const [index, spec] of specs.entries()) {
    if (index > 0 && !spec.visible) {
      const layer = Object.values(result.current.store.layers).find((candidate) =>
        candidate.name.startsWith(`${spec.name} `)
      )!;
      await act(async () => result.current.layers.toggleVisibility(layer.id));
    }
  }
  return { result, doc, specs };
}

/** The flattened document the model expects: the top visible opaque pixel of each cell of `frame`. */
function modelComposite(
  specs: readonly Spec[],
  frame: { x: number; y: number; width: number; height: number },
  deleted: boolean
) {
  const out = new Array<number>(frame.width * frame.height * 4).fill(0);
  for (let y = 0; y < frame.height; y += 1) {
    for (let x = 0; x < frame.width; x += 1) {
      for (const spec of specs) {
        if (!spec.visible) continue;
        const column = frame.x + x - spec.x;
        const row = frame.y + y - spec.y;
        if (column < 0 || row < 0 || column >= spec.width || row >= spec.height) continue;
        const at = (row * spec.width + column) * 4;
        if (spec.data[at + 3] === 255) out.splice((y * frame.width + x) * 4, 4, ...spec.data.slice(at, at + 4));
      }
    }
  }
  void deleted;
  return out;
}

const cells = (data: ArrayLike<number>) =>
  Array.from(data, (value, index) => (data[index - (index % 4) + 3] === 0 ? 0 : value));

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SEEDS = Number(process.env.DELETE_CROPPED_SEEDS ?? 10);

describe('exports after a crop', () => {
  it.each(Array.from({ length: SEEDS }, (_, index) => index + 1))('seed %i: composite, PNG and PSD', async (seed) => {
    const random = rng(seed * 2654435761);
    const kept = await build(random);
    const withOption = kept.result;
    const { doc, specs } = kept;
    // A box inside the document, so the crop certainly changes the frame.
    const x1 = random.int(0, Math.floor(doc.width / 2) - 1);
    const y1 = random.int(0, Math.floor(doc.height / 2) - 1);
    const rect = { x1, y1, x2: x1 + random.int(3, doc.width - x1), y2: y1 + random.int(3, doc.height - y1) };
    await act(async () => {
      withOption.current.layers.applyDocumentCrop(rect, 0, { deleteCropped: true });
    });
    const { layers, totalSize, documentFrame } = withOption.current.store;
    const frame = documentFrame!;
    expect(frame).toEqual({ x: rect.x1, y: rect.y1, width: rect.x2 - rect.x1, height: rect.y2 - rect.y1 });
    const want = modelComposite(specs, frame, true);

    // flattened export and the on-screen compositor
    const exported = renderExportCanvas(layers, totalSize, frame);
    expect(cells(readPixelSource(exported)!.data)).toEqual(want);
    const screen = document.createElement('canvas');
    expect(drawLayersToCanvas(screen, getSortedLayersArray(layers), frame)).toBe(true);
    expect(cells(readPixelSource(screen)!.data)).toEqual(want);

    // layered PSD: read it back (the autosave copy) and flatten what it holds
    const psd = await loadPsd(await savePsd(layers, totalSize, frame));
    const back = Object.values(psd.layers).sort((a, b) => a.order - b.order);
    expect(back.map(({ name }) => name.replace(/ \d+$/, ''))).toEqual(specs.map(({ name }) => name));
    const flat = new Array<number>(frame.width * frame.height * 4).fill(0);
    for (const layer of back) {
      const read = readPixelSource(layer.bitmap)!;
      const stored = Object.values(layers).find(({ name }) => name === layer.name)!;
      for (let row = 0; row < layer.pos.height; row += 1) {
        for (let column = 0; column < layer.pos.width; column += 1) {
          const at = (row * layer.pos.width + column) * 4;
          const inside =
            layer.pos.x + column >= 0 &&
            layer.pos.y + row >= 0 &&
            layer.pos.x + column < frame.width &&
            layer.pos.y + row < frame.height;
          // What the layer holds outside the document is gone, not merely hidden.
          if (!inside) expect(read.data[at + 3], `${layer.name} outside the frame at ${column},${row}`).toBe(0);
          else if (stored.visible && read.data[at + 3] === 255) {
            flat.splice(
              ((layer.pos.y + row) * frame.width + layer.pos.x + column) * 4,
              4,
              ...read.data.slice(at, at + 4)
            );
          }
        }
      }
    }
    expect(cells(flat)).toEqual(want);
  });

  it('control: without the option the same crop leaves the cropped pixels in the layered file', async () => {
    const random = rng(99);
    const { result, doc } = await build(random);
    await act(async () => {
      result.current.layers.applyDocumentCrop({ x1: 3, y1: 3, x2: doc.width - 2, y2: doc.height - 2 }, 0);
    });
    const { layers, totalSize, documentFrame } = result.current.store;
    const psd = await loadPsd(await savePsd(layers, totalSize, documentFrame!));
    const background = Object.values(psd.layers).find(({ name }) => name.startsWith('Background'))!;
    // The whole Background raster is in the file, though the canvas is smaller than it.
    expect({ width: background.pos.width, height: background.pos.height }).toEqual(doc);
    const read = readPixelSource(background.bitmap)!;
    const outside = Array.from({ length: read.data.length / 4 }, (_, index) => read.data[index * 4 + 3]).filter(
      (alpha, index) => {
        const column = index % doc.width;
        const row = Math.floor(index / doc.width);
        const outsideFrame =
          column + background.pos.x < 0 ||
          row + background.pos.y < 0 ||
          column + background.pos.x >= documentFrame!.width ||
          row + background.pos.y >= documentFrame!.height;
        return outsideFrame && alpha === 255;
      }
    );
    expect(outside.length).toBeGreaterThan(0);
  });
});
