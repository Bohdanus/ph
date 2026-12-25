// Goes to: src/contexts/__tests__/psd-utils.resolution.property.test.ts
// Registration: none (src/ test, not scripts/__tests__).
//
// The PSD resolution (resource 1005) through the real savePsd and loadPsd. The written bytes are parsed here from
// the file format (header, image-resource blocks, two 16.16 fixed-point numbers and their units), not read back
// through the code under test, and a file that carries a resolution is compared with one that does not so that
// nothing but the resource changes: layers, pixels and the composite stay as they were.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeCanvas, readPsd, writePsd, type PixelData } from 'ag-psd';

import { MAX_PPI, toDocumentResolution } from '../document-resolution.ts';
import { loadPsd, savePsd } from '../psd-utils.ts';
import type { Layer } from '../layer-types.ts';

// A canvas that stores pixels and draws by copying them: all these layers are opaque and unscaled.
const contextFor = (canvas: HTMLCanvasElement, contexts: WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>) => {
  const known = contexts.get(canvas);
  if (known) return known;
  const bytes = new Uint8ClampedArray(canvas.width * canvas.height * 4);
  const context = {
    canvas,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    filter: 'none',
    save: () => undefined,
    restore: () => undefined,
    translate: () => undefined,
    transform: () => undefined,
    createImageData: (width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }),
    getImageData: () => ({ width: canvas.width, height: canvas.height, data: bytes.slice() }),
    putImageData: (image: PixelData) => bytes.set(image.data),
    drawImage(source: HTMLCanvasElement, x: number, y: number) {
      const input = source.getContext('2d')!.getImageData(0, 0, source.width, source.height).data;
      for (let row = 0; row < source.height; row += 1)
        for (let column = 0; column < source.width; column += 1) {
          if (x + column < 0 || y + row < 0 || x + column >= canvas.width || y + row >= canvas.height) continue;
          const from = (row * source.width + column) * 4;
          bytes.set(input.subarray(from, from + 4), ((y + row) * canvas.width + x + column) * 4);
        }
    },
  } as unknown as CanvasRenderingContext2D;
  contexts.set(canvas, context);
  return context;
};

beforeEach(() => {
  const contexts = new WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    return contextFor(this, contexts);
  });
  initializeCanvas(
    (width: number, height: number) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    },
    (width: number, height: number) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData
  );
});

const raster = (...rgba: number[]) => {
  const canvas = document.createElement('canvas');
  canvas.width = rgba.length / 4;
  canvas.height = 1;
  canvas
    .getContext('2d')!
    .putImageData({ width: canvas.width, height: 1, data: new Uint8ClampedArray(rgba) } as ImageData, 0, 0);
  return canvas;
};
const layer = (patch: Partial<Layer>): Layer => ({
  id: 'layer',
  name: 'Layer',
  isBedrock: false,
  bitmap: raster(10, 20, 30, 255, 40, 50, 60, 255),
  tmpCanvas: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 2, height: 1 },
  presentationBounds: null,
  operations: [],
  ...patch,
});
const LAYERS = {
  base: layer({ id: 'base', name: 'Base', order: 0 }),
  top: layer({
    id: 'top',
    name: 'Top',
    order: 1,
    opacity: 0.5,
    bitmap: raster(200, 100, 50, 255, 0, 0, 0, 255),
  }),
};
const SIZE = { width: 2, height: 1 };

const u16 = (view: DataView, at: number) => view.getUint16(at);
const u32 = (view: DataView, at: number) => view.getUint32(at);

/** The image-resource blocks of a PSD: id and data, from the file layout alone. */
function imageResources(buffer: ArrayBuffer): Map<number, Uint8Array> {
  const view = new DataView(buffer);
  const found = new Map<number, Uint8Array>();
  const colourModeLength = u32(view, 26);
  const start = 26 + 4 + colourModeLength;
  const end = start + 4 + u32(view, start);
  let at = start + 4;
  while (at < end) {
    expect(String.fromCharCode(...new Uint8Array(buffer, at, 4))).toBe('8BIM');
    const id = u16(view, at + 4);
    const nameLength = view.getUint8(at + 6);
    const nameBytes = 1 + nameLength;
    const dataAt = at + 6 + nameBytes + (nameBytes % 2);
    const size = u32(view, dataAt);
    found.set(id, new Uint8Array(buffer, dataAt + 4, size));
    at = dataAt + 4 + size + (size % 2);
  }
  expect(at).toBe(end);
  return found;
}

const RESOLUTION_INFO = 1005;
const fixed = (value: number) => Math.round(value * 65536);

/** What resource 1005 holds for `ppi`: horizontal 16.16, unit 1 (pixels/inch), width unit 1 (inches), then vertical. */
const expectedResource = (ppi: number) => {
  const data = new Uint8Array(16);
  const view = new DataView(data.buffer);
  view.setUint32(0, fixed(ppi));
  view.setUint16(4, 1);
  view.setUint16(6, 1);
  view.setUint32(8, fixed(ppi));
  view.setUint16(12, 1);
  view.setUint16(14, 1);
  return [...data];
};

const SAVED = [1, 2, 72, 72.5, 96, 150, 299.9994, 300, 1234.5678, 11811 * 0.0254, 32766.99998, MAX_PPI];
const NOT_SAVED = [0, 0.99, -300, NaN, Infinity, 32767.5, 32768, 1e9, null, undefined];

describe('PSD resolution, written', () => {
  it.each(SAVED)('writes %f ppi as the one resource the format defines, to the stored precision', async (ppi) => {
    const stored = toDocumentResolution(ppi)!;
    const resources = imageResources(await savePsd(LAYERS, SIZE, undefined, undefined, ppi));
    expect([...resources.get(RESOLUTION_INFO)!]).toEqual(expectedResource(stored));
  });

  it.each(NOT_SAVED)('writes no resolution for %s, as the format allows', async (value) => {
    const resources = imageResources(await savePsd(LAYERS, SIZE, undefined, undefined, value as number | null));
    expect(resources.has(RESOLUTION_INFO)).toBe(false);
  });

  it.each([...SAVED, null])('changes nothing else about the file for %s', async (ppi) => {
    const plain = readPsd(await savePsd(LAYERS, SIZE), { useImageData: true });
    const withResolution = readPsd(await savePsd(LAYERS, SIZE, undefined, undefined, ppi), { useImageData: true });
    expect(withResolution.children!.map((child) => [child.name, child.opacity, child.left, child.top])).toEqual(
      plain.children!.map((child) => [child.name, child.opacity, child.left, child.top])
    );
    expect(withResolution.children!.map((child) => [...child.imageData!.data])).toEqual(
      plain.children!.map((child) => [...child.imageData!.data])
    );
    expect([...withResolution.imageData!.data]).toEqual([...plain.imageData!.data]);
    const otherResources = { ...withResolution.imageResources };
    delete otherResources.resolutionInfo;
    expect(otherResources).toEqual(plain.imageResources ?? {});
  });

  it.each([...SAVED, null])('opens %s through loadPsd as the layers it saved plus that resolution', async (ppi) => {
    const opened = await loadPsd(await savePsd(LAYERS, SIZE, undefined, undefined, ppi));
    expect(opened.size).toEqual(SIZE);
    expect(Object.values(opened.layers).map((entry) => entry.name)).toEqual(['Base', 'Top']);
    if (ppi === null) expect(opened).not.toHaveProperty('resolution');
    else expect(opened.resolution).toBe(toDocumentResolution(ppi));
  });
});

describe('PSD resolution, read from files other software wrote', () => {
  const written = (resolutionInfo?: Record<string, unknown>) =>
    writePsd(
      {
        width: 2,
        height: 1,
        children: [{ name: 'L', imageData: { width: 2, height: 1, data: new Uint8ClampedArray(8).fill(255) } }],
        ...(resolutionInfo ? { imageResources: { resolutionInfo } } : {}),
      } as never,
      { noBackground: true }
    );
  const info = (horizontal: number, vertical: number, units: 'PPI' | 'PPCM' = 'PPI') => ({
    horizontalResolution: horizontal,
    horizontalResolutionUnit: units,
    widthUnit: units === 'PPI' ? 'Inches' : 'Centimeters',
    verticalResolution: vertical,
    verticalResolutionUnit: units,
    heightUnit: units === 'PPI' ? 'Inches' : 'Centimeters',
  });

  it.each([
    ['equal axes', 72, 72, 72],
    ['axes within rounding', 300, 300.005, 300],
    ['a fraction', 299.5, 299.5, 299.5],
    ['the smallest', 1, 1, 1],
    ['the largest', MAX_PPI, MAX_PPI, MAX_PPI],
    ['axes that differ', 300, 150, null],
    ['axes a pixel apart', 72, 73, null],
    ['zero horizontal', 0, 72, null],
    ['zero vertical', 72, 0, null],
    ['below the range', 0.5, 0.5, null],
    ['above the range', 32768, 32768, null],
  ])('%s: %f x %f reads as %s', async (_label, horizontal, vertical, expected) => {
    const opened = await loadPsd(await written(info(horizontal, vertical)));
    if (expected === null) expect(opened).not.toHaveProperty('resolution');
    else expect(opened.resolution).toBeCloseTo(expected, 3);
  });

  it('reads the stored number as pixels per inch, whatever unit the file shows it in', async () => {
    // The field is pixels per inch by definition; the unit beside it only says how an editor displays it.
    expect((await loadPsd(await written(info(300, 300, 'PPCM')))).resolution).toBe(300);
  });

  it('opens a file that names no resolution without one, and with its layers', async () => {
    const opened = await loadPsd(await written());
    expect(opened).not.toHaveProperty('resolution');
    expect(Object.keys(opened.layers)).toHaveLength(1);
  });
});
