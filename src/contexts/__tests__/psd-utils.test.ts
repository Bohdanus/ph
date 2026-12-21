import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeCanvas, readPsd, writePsd, type Layer as PsdLayer, type PixelData } from 'ag-psd';

import { loadPsd, savePsd } from '../psd-utils.ts';
import { psdBackgroundMarker } from '../psd-background.ts';
import { MAX_PSD_PIXELS } from '../../util/raster-limits.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import type { Layer } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';

const pixel = (r = 0, g = 0, b = 0, a = 255): PixelData => ({
  width: 1,
  height: 1,
  data: new Uint8ClampedArray([r, g, b, a]),
});

// Local pixel-backed canvas: actual PSD encoding/decoding, without node-canvas.
// Only source-over composition is simulated; other modes are checked as metadata/canvas calls.
let contexts: WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>;
let drawCalls: { mode: string; alpha: number }[];
type CanvasMatrix = { a: number; b: number; c: number; d: number; e: number; f: number };
beforeEach(() => {
  contexts = new WeakMap();
  drawCalls = [];
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    let context = contexts.get(this);
    if (context) return context;
    const canvas = this;
    const bytes = new Uint8ClampedArray(canvas.width * canvas.height * 4);
    const stateStack: Array<{
      alpha: number;
      mode: GlobalCompositeOperation;
      filter: string;
      matrix: CanvasMatrix;
    }> = [];
    let matrix: CanvasMatrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    context = {
      canvas,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      filter: 'none',
      save(this: CanvasRenderingContext2D) {
        stateStack.push({
          alpha: this.globalAlpha,
          mode: this.globalCompositeOperation,
          filter: this.filter,
          matrix: { ...matrix },
        });
      },
      restore(this: CanvasRenderingContext2D) {
        const state = stateStack.pop();
        if (!state) return;
        this.globalAlpha = state.alpha;
        this.globalCompositeOperation = state.mode;
        this.filter = state.filter;
        matrix = state.matrix;
      },
      translate(this: CanvasRenderingContext2D, x: number, y: number) {
        matrix = {
          ...matrix,
          e: matrix.a * x + matrix.c * y + matrix.e,
          f: matrix.b * x + matrix.d * y + matrix.f,
        };
      },
      transform(this: CanvasRenderingContext2D, a: number, b: number, c: number, d: number, e: number, f: number) {
        const current = matrix;
        matrix = {
          a: current.a * a + current.c * b,
          b: current.b * a + current.d * b,
          c: current.a * c + current.c * d,
          d: current.b * c + current.d * d,
          e: current.a * e + current.c * f + current.e,
          f: current.b * e + current.d * f + current.f,
        };
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData: () => ({ width: canvas.width, height: canvas.height, data: bytes.slice() }),
      putImageData: (image: PixelData) => bytes.set(image.data),
      drawImage(
        this: CanvasRenderingContext2D,
        source: HTMLCanvasElement,
        x: number,
        y: number,
        width: number = source.width,
        height: number = source.height
      ) {
        const input = source.getContext('2d')!.getImageData(0, 0, source.width, source.height).data;
        drawCalls.push({ mode: this.globalCompositeOperation, alpha: this.globalAlpha });
        const composite = (from: number, to: number) => {
          const alpha = (input[from + 3] / 255) * this.globalAlpha;
          const oldAlpha = bytes[to + 3] / 255;
          const outAlpha = alpha + oldAlpha * (1 - alpha);
          for (let c = 0; c < 3; c++)
            bytes[to + c] = outAlpha
              ? (input[from + c] * alpha + bytes[to + c] * oldAlpha * (1 - alpha)) / outAlpha
              : 0;
          bytes[to + 3] = outAlpha * 255;
        };

        if (matrix.a === 1 && matrix.b === 0 && matrix.c === 0 && matrix.d === 1 && matrix.e === 0 && matrix.f === 0) {
          for (let dy = 0; dy < height; dy++)
            for (let dx = 0; dx < width; dx++) {
              if (x + dx < 0 || y + dy < 0 || x + dx >= canvas.width || y + dy >= canvas.height) continue;
              const from =
                (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) *
                4;
              const to = ((y + dy) * canvas.width + x + dx) * 4;
              composite(from, to);
            }
          return;
        }

        const determinant = matrix.a * matrix.d - matrix.b * matrix.c;
        if (determinant === 0) return;
        const corners = [
          [x, y],
          [x + width, y],
          [x, y + height],
          [x + width, y + height],
        ].map(([sourceX, sourceY]) => ({
          x: matrix.a * sourceX + matrix.c * sourceY + matrix.e,
          y: matrix.b * sourceX + matrix.d * sourceY + matrix.f,
        }));
        const minX = Math.max(0, Math.floor(Math.min(...corners.map((point) => point.x))));
        const maxX = Math.min(canvas.width, Math.ceil(Math.max(...corners.map((point) => point.x))));
        const minY = Math.max(0, Math.floor(Math.min(...corners.map((point) => point.y))));
        const maxY = Math.min(canvas.height, Math.ceil(Math.max(...corners.map((point) => point.y))));

        for (let destinationY = minY; destinationY < maxY; destinationY++) {
          for (let destinationX = minX; destinationX < maxX; destinationX++) {
            const translatedX = destinationX + 0.5 - matrix.e;
            const translatedY = destinationY + 0.5 - matrix.f;
            const sourceX = (matrix.d * translatedX - matrix.c * translatedY) / determinant;
            const sourceY = (-matrix.b * translatedX + matrix.a * translatedY) / determinant;
            if (sourceX < x || sourceX >= x + width || sourceY < y || sourceY >= y + height) continue;
            const sourcePixelX = Math.min(source.width - 1, Math.floor(((sourceX - x) / width) * source.width));
            const sourcePixelY = Math.min(source.height - 1, Math.floor(((sourceY - y) / height) * source.height));
            const from = (sourcePixelY * source.width + sourcePixelX) * 4;
            const to = (destinationY * canvas.width + destinationX) * 4;
            composite(from, to);
          }
        }
      },
    } as unknown as CanvasRenderingContext2D;
    contexts.set(canvas, context);
    return context;
  });
  initializeCanvas(
    (width: number, height: number) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    },
    (width: number, height: number) =>
      ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }) as ImageData
  );
});

function raster(data = pixel(255)) {
  const canvas = document.createElement('canvas');
  canvas.width = data.width;
  canvas.height = data.height;
  canvas.getContext('2d')!.putImageData(data as ImageData, 0, 0);
  return canvas;
}

function layer(patch: Partial<Layer> = {}): Layer {
  return {
    id: 'layer',
    name: 'Layer',
    isBedrock: false,
    bitmap: raster(),
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 1, height: 1 },
    presentationBounds: null,
    operations: [],
    ...patch,
  };
}

function binary(children: PsdLayer[]) {
  return writePsd({ width: 3, height: 2, children }, { noBackground: true });
}

function pixels(...values: number[]): PixelData {
  return {
    width: 2,
    height: 2,
    data: new Uint8ClampedArray(values),
  };
}

describe('PSD codec binary roundtrip', () => {
  it('rejects unsupported PSD headers before reading the whole file', async () => {
    const header = () => {
      const bytes = new ArrayBuffer(26);
      const view = new DataView(bytes);
      view.setUint32(0, 0x38425053);
      view.setUint16(4, 1);
      view.setUint32(14, 2);
      view.setUint32(18, 3);
      view.setUint16(22, 8);
      view.setUint16(24, 3);
      return bytes;
    };
    const psb = header();
    new DataView(psb).setUint16(4, 2);
    const depth = header();
    new DataView(depth).setUint16(22, 16);
    const mode = header();
    new DataView(mode).setUint16(24, 4);
    const oversized = header();
    new DataView(oversized).setUint32(14, 8193);
    new DataView(oversized).setUint32(18, 8192);
    for (const [bytes, error] of [
      [header().slice(0, 25), 'Invalid PSD header'],
      [psb, 'Only PSD files are supported (not PSB)'],
      [depth, 'Only 8-bit PSD documents are supported'],
      [mode, 'Only RGB and grayscale PSD documents are supported'],
      [oversized, 'Unsupported PSD dimensions'],
    ] as const) {
      const file = new File([bytes], 'test.psd');
      const wholeRead = vi.spyOn(file, 'arrayBuffer');
      await expect(loadDocumentFile(file)).rejects.toThrow(error);
      expect(wholeRead).not.toHaveBeenCalled();
    }
  });

  it('runs the optional snapshot guard after loading the encoder and before rasterizing', async () => {
    const stale = new Error('export snapshot is stale');
    const beforeRasterize = vi.fn(() => {
      throw stale;
    });

    await expect(savePsd({}, { width: 1, height: 1 }, undefined, beforeRasterize)).rejects.toBe(stale);

    expect(beforeRasterize).toHaveBeenCalledExactlyOnceWith();
    expect(drawCalls).toEqual([]);
  });

  it('uses the live layer records returned by the post-import snapshot guard', async () => {
    const staged = layer({ name: 'staged', tmpCanvas: raster(pixel(255, 0, 0, 255)) });
    const live = { ...staged, name: 'live', tmpCanvas: raster(pixel(0, 0, 255, 255)) };
    const beforeRasterize = vi.fn(() => ({ [live.id]: live }));

    const saved = await savePsd({ [staged.id]: staged }, { width: 1, height: 1 }, undefined, beforeRasterize);
    const decoded = readPsd(saved, { useImageData: true });

    expect(beforeRasterize).toHaveBeenCalledExactlyOnceWith();
    expect(decoded.children?.[0]?.name).toBe('live');
    expect(decoded.children?.[0]?.imageData?.data).toEqual(new Uint8ClampedArray([0, 0, 255, 255]));
  });

  it('opens a real layered PSD through the document loader with displayable leaf layers', async () => {
    const buffer = await writePsd(
      {
        width: 3,
        height: 2,
        children: [
          {
            name: 'Background',
            left: 0,
            top: 0,
            imageData: pixels(12, 24, 36, 255, 48, 60, 72, 255, 84, 96, 108, 255, 120, 132, 144, 255),
          },
          {
            name: 'Foreground',
            left: 1,
            top: 0,
            imageData: {
              width: 2,
              height: 1,
              data: new Uint8ClampedArray([220, 10, 20, 255, 30, 40, 50, 128]),
            },
            opacity: 200 / 255,
          },
        ],
      },
      { noBackground: true }
    );
    const file = new File([buffer], 'layered.PSD', { type: 'application/octet-stream' });
    const wholeRead = vi.spyOn(file, 'arrayBuffer');

    const imported = await loadDocumentFile(file);
    expect(wholeRead).toHaveBeenCalledOnce();

    expect(imported).toMatchObject({ fileName: 'layered.PSD' });
    expect('document' in imported).toBe(true);
    if (!('document' in imported)) throw new Error('Expected a PSD document');

    const layers = Object.values(imported.document.layers).sort((a, b) => a.order - b.order);
    expect(imported.document.size).toEqual({ width: 3, height: 2 });
    expect(layers).toHaveLength(2);
    expect(layers.map(({ name, order }) => [name, order])).toEqual([
      ['Background', 0],
      ['Foreground', 1],
    ]);
    expect(layers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'Background',
          visible: true,
          tmpCanvas: null,
          pos: { x: 0, y: 0, width: 2, height: 2 },
          bitmap: expect.any(HTMLCanvasElement),
        }),
        expect.objectContaining({
          name: 'Foreground',
          visible: true,
          opacity: 200 / 255,
          tmpCanvas: null,
          pos: { x: 1, y: 0, width: 2, height: 1 },
          bitmap: expect.any(HTMLCanvasElement),
        }),
      ])
    );

    const background = layers[0].bitmap as HTMLCanvasElement;
    const foreground = layers[1].bitmap as HTMLCanvasElement;
    expect({ width: background.width, height: background.height }).toEqual({ width: 2, height: 2 });
    expect({ width: foreground.width, height: foreground.height }).toEqual({ width: 2, height: 1 });
    expect(Array.from(background.getContext('2d')!.getImageData(0, 0, 2, 2).data)).toEqual([
      12, 24, 36, 255, 48, 60, 72, 255, 84, 96, 108, 255, 120, 132, 144, 255,
    ]);
    expect(Array.from(foreground.getContext('2d')!.getImageData(0, 0, 2, 1).data)).toEqual([
      220, 10, 20, 255, 30, 40, 50, 128,
    ]);

    const display = document.createElement('canvas');
    display.width = imported.document.size.width;
    display.height = imported.document.size.height;
    const displayContext = display.getContext('2d')!;
    const drawImage = vi.spyOn(displayContext, 'drawImage');
    for (const currentLayer of layers) {
      if (!currentLayer.visible || !currentLayer.bitmap) continue;
      displayContext.globalAlpha = currentLayer.opacity;
      displayContext.globalCompositeOperation = currentLayer.blendMode;
      displayContext.drawImage(
        currentLayer.bitmap,
        currentLayer.pos.x,
        currentLayer.pos.y,
        currentLayer.pos.width,
        currentLayer.pos.height
      );
    }
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawImage).toHaveBeenNthCalledWith(1, background, 0, 0, 2, 2);
    expect(drawImage).toHaveBeenNthCalledWith(2, foreground, 1, 0, 2, 1);
    expect(Array.from(displayContext.getImageData(0, 0, 3, 2).data)).toEqual([
      12, 24, 36, 255, 183, 21, 31, 255, 30, 40, 50, 100, 84, 96, 108, 255, 120, 132, 144, 255, 0, 0, 0, 0,
    ]);
    expect(imported.document.warnings).toEqual([]);
  });

  it('preserves metadata, bottom-first order, negative offsets, hidden pixels and locks', async () => {
    const imported = await loadPsd(
      binary([
        { name: 'Bottom', imageData: pixel(255), left: -1, top: 2 },
        {
          name: 'Top ✓',
          imageData: pixel(0, 255),
          left: 1,
          opacity: 128 / 255,
          hidden: true,
          blendMode: 'soft light',
          protected: { position: true },
        },
      ])
    );
    const layers = Object.values(imported.layers);
    expect(imported.size).toEqual({ width: 3, height: 2 });
    expect(layers.map(({ name, order }) => [name, order])).toEqual([
      ['Bottom', 0],
      ['Top ✓', 1],
    ]);
    expect(layers[0].pos).toEqual({ x: -1, y: 2, width: 1, height: 1 });
    expect(layers[1]).toMatchObject({ visible: false, locked: true, opacity: 128 / 255, blendMode: 'soft-light' });
    expect(imported.warnings.join(' ')).toContain('Photoshop lock flags are represented by a single full-layer lock.');

    const saved = await savePsd(imported.layers, imported.size);
    const result = readPsd(saved, { useImageData: true });
    expect(result.children?.map((l) => l.name)).toEqual(['Bottom', 'Top ✓']);
    expect(result.children?.[1]).toMatchObject({
      hidden: true,
      opacity: 128 / 255,
      blendMode: 'soft light',
      transparencyProtected: true,
    });
    expect(result.children?.[1]?.protected).toMatchObject({
      composite: true,
      position: true,
      transparency: false,
    });
    expect(Array.from(result.children![1].imageData!.data)).toEqual([0, 255, 0, 255]);

    const roundTripped = await loadPsd(saved);
    expect(Object.values(roundTripped.layers).find(({ name }) => name === 'Top ✓')?.locked).toBe(true);
  });

  it('warns when a layer uses non-default Blend If ranges', async () => {
    const imported = await loadPsd(
      binary([
        {
          name: 'Blend If',
          imageData: pixel(255),
          blendingRanges: {
            compositeGrayBlendSource: [0, 0, 128, 255],
            compositeGraphBlendDestinationRange: [0, 0, 255, 255],
            ranges: [],
          },
        },
      ])
    );

    expect(imported.warnings.join(' ')).toContain('Blend If');
  });

  it('uses tmpCanvas, scales pixels, sorts layers and composites visible layers with quantized opacity', async () => {
    const bottom = layer({
      id: 'bottom',
      order: -2,
      tmpCanvas: raster(pixel(0, 0, 255)),
      pos: { x: 0, y: 0, width: 2, height: 1 },
    });
    const top = layer({ id: 'top', order: 5, opacity: 0.5 });
    const hidden = layer({ id: 'hidden', order: 9, visible: false, bitmap: raster(pixel(0, 255)) });
    const result = readPsd(await savePsd({ hidden, top, bottom }, { width: 2, height: 1 }), { useImageData: true });
    expect(Array.from(result.children![0].imageData!.data)).toEqual([0, 0, 255, 255, 0, 0, 255, 255]);
    expect(Array.from(result.imageData!.data)).toEqual([128, 0, 127, 255, 0, 0, 255, 255]);
    expect(result.children).toHaveLength(3);
    expect(top.opacity).toBe(0.5);
  });

  it('round-trips independent PSD layer opacity and Fill opacity', async () => {
    const input = layer({ opacity: 0.5, fillOpacity: 0.25 });
    const saved = await savePsd({ input }, { width: 1, height: 1 });
    const decoded = readPsd(saved, { useImageData: true });

    expect(decoded.children?.[0]).toMatchObject({ opacity: 128 / 255, fillOpacity: 64 / 255 });
    expect(drawCalls.at(-1)?.alpha).toBeCloseTo((128 / 255) * (64 / 255));

    const imported = await loadPsd(saved);
    expect(Object.values(imported.layers)[0]).toMatchObject({ opacity: 128 / 255, fillOpacity: 64 / 255 });
    expect(imported.warnings).toEqual([]);
  });

  it('keeps empty layers with a transparent 1x1 raster', async () => {
    const imported = await loadPsd(binary([{ name: 'Empty', hidden: true }]));
    expect(Object.values(imported.layers)[0].pos).toMatchObject({ width: 1, height: 1 });
    expect(imported.warnings.join(' ')).toContain('No raster preview');
    const empty = layer({ bitmap: null, pos: { x: 2, y: 1, width: 8, height: 9 } });
    const result = readPsd(await savePsd({ empty }, { width: 3, height: 2 }), { useImageData: true });
    expect(result.children![0]).toMatchObject({ left: 2, top: 1, right: 3, bottom: 2 });
    expect(Array.from(result.children![0].imageData!.data)).toEqual([0, 0, 0, 0]);
  });

  it('flattens nested groups and warns about fidelity, masks, effects, clipping, and text previews', async () => {
    const imported = await loadPsd(
      binary([
        {
          name: 'Group',
          hidden: true,
          opacity: 128 / 255,
          blendMode: 'multiply',
          protected: { composite: true },
          children: [
            {
              name: 'Nested',
              children: [
                {
                  name: 'Text',
                  imageData: pixel(44),
                  text: { text: 'Hello' },
                  clipping: true,
                  mask: { imageData: pixel(255) },
                  effects: { disabled: true },
                  blendMode: 'dissolve',
                },
                { name: 'Empty' },
              ],
            },
          ],
        },
      ])
    );
    const layers = Object.values(imported.layers);
    expect(layers.map((l) => l.name)).toEqual(['Text', 'Empty']);
    expect(layers[0]).toMatchObject({ visible: false, locked: true, opacity: 128 / 255, blendMode: 'source-over' });
    for (const feature of [
      'Group flattened',
      'mask',
      'effects',
      'clipping',
      'Text is imported as a raster preview',
      'dissolve',
    ]) {
      expect(imported.warnings.join(' ')).toContain(feature);
    }
    expect(Array.from((layers[0].bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, 1, 1).data)).toEqual(
      [44, 0, 0, 255]
    );
  });

  it.each([
    ['source-over', 'normal'],
    ['color-dodge', 'color dodge'],
    ['color-burn', 'color burn'],
    ['hard-light', 'hard light'],
    ['soft-light', 'soft light'],
    ['multiply', 'multiply'],
    ['screen', 'screen'],
    ['overlay', 'overlay'],
    ['darken', 'darken'],
    ['lighten', 'lighten'],
    ['difference', 'difference'],
    ['exclusion', 'exclusion'],
    ['hue', 'hue'],
    ['saturation', 'saturation'],
    ['color', 'color'],
    ['luminosity', 'luminosity'],
  ] as const)('maps canvas %s to PSD %s in both directions', async (canvasMode, psdMode) => {
    const input = layer({ blendMode: canvasMode });
    const saved = await savePsd({ input }, { width: 1, height: 1 });
    expect(readPsd(saved, { useImageData: true }).children![0].blendMode).toBe(psdMode);
    expect(drawCalls.some(({ mode }) => mode === canvasMode)).toBe(true);
    expect(Object.values((await loadPsd(saved)).layers)[0].blendMode).toBe(canvasMode);
  });

  it.each(['destination-out', 'lighter', 'copy', 'xor'] as const)(
    'rejects unsupported export mode %s',
    async (blendMode) => {
      await expect(savePsd({ layer: layer({ blendMode }) }, { width: 1, height: 1 })).rejects.toThrow(
        'Unsupported PSD export blend mode'
      );
    }
  );

  it.each([
    { width: 0, height: 1 },
    { width: 1.5, height: 1 },
    { width: 30001, height: 1 },
    { width: 10000, height: 10000 },
  ])('rejects invalid dimensions %j', async (size) => {
    await expect(savePsd({}, size)).rejects.toThrow('dimensions');
  });

  it('uses the valid document-frame extent for the PSD composite', async () => {
    const saved = await savePsd({}, { width: 800, height: 600 }, { x: 40, y: 25, width: 640, height: 480 });
    const result = readPsd(saved);

    expect({ width: result.width, height: result.height }).toEqual({ width: 640, height: 480 });
  });

  it('retains off-frame layer pixels across a cropped PSD save, reopen, and expanded save', async () => {
    const sourcePixels = new Uint8ClampedArray(
      Array.from({ length: 16 }, (_, index) => [index + 1, index + 41, index + 81, 255]).flat()
    );
    const source = layer({
      bitmap: raster({ width: 4, height: 4, data: sourcePixels }),
      pos: { x: 0, y: 0, width: 4, height: 4 },
    });
    const croppedFrame = { x: 1, y: 1, width: 2, height: 2 };
    const croppedBuffer = await savePsd({ source }, { width: 4, height: 4 }, croppedFrame);
    const croppedPsd = readPsd(croppedBuffer, { useImageData: true });

    expect({ width: croppedPsd.width, height: croppedPsd.height }).toEqual({ width: 2, height: 2 });
    expect(croppedPsd.children?.[0]).toMatchObject({ left: -1, top: -1, right: 3, bottom: 3 });
    expect(croppedPsd.children?.[0]?.imageData).toMatchObject({ width: 4, height: 4 });
    expect(Array.from(croppedPsd.children![0].imageData!.data)).toEqual(Array.from(sourcePixels));

    const reopened = await loadPsd(croppedBuffer);
    const reopenedLayer = Object.values(reopened.layers)[0];
    expect(reopened.size).toEqual({ width: 2, height: 2 });
    expect(reopenedLayer.pos).toEqual({ x: -1, y: -1, width: 4, height: 4 });
    expect(reopenedLayer.bitmap).not.toBeNull();
    expect(
      Array.from((reopenedLayer.bitmap as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, 4, 4).data)
    ).toEqual(Array.from(sourcePixels));

    const expandedPsd = readPsd(await savePsd(reopened.layers, reopened.size, { x: -1, y: -1, width: 4, height: 4 }), {
      useImageData: true,
    });
    expect({ width: expandedPsd.width, height: expandedPsd.height }).toEqual({ width: 4, height: 4 });
    expect(Array.from(expandedPsd.imageData!.data)).toEqual(Array.from(sourcePixels));
  });

  it('falls back to the size-derived frame when the supplied document frame is invalid', async () => {
    const saved = await savePsd({}, { width: 320, height: 240 }, { x: 0, y: 0, width: 0, height: 240 });
    const result = readPsd(saved);

    expect({ width: result.width, height: result.height }).toEqual({ width: 320, height: 240 });
  });

  it('rejects unsupported headers and bit depths before decoding', async () => {
    await expect(loadPsd(new ArrayBuffer(1))).rejects.toThrow('header');
    for (const [offset, value, message] of [
      [22, 16, '8-bit'],
      [22, 32, '8-bit'],
      [24, 4, 'RGB'],
      [4, 2, 'PSB'],
    ] as const) {
      const buffer = binary([]);
      new DataView(buffer).setUint16(offset, value);
      await expect(loadPsd(buffer)).rejects.toThrow(message);
    }
    const buffer = binary([]);
    new DataView(buffer).setUint32(18, 0);
    await expect(loadPsd(buffer)).rejects.toThrow('dimensions');
  });

  it('rejects invalid layer geometry, opacity, and raster budgets', async () => {
    await expect(
      savePsd({ input: layer({ pos: { x: NaN, y: 0, width: 1, height: 1 } }) }, { width: 1, height: 1 })
    ).rejects.toThrow('offset');
    await expect(savePsd({ input: layer({ opacity: NaN }) }, { width: 1, height: 1 })).rejects.toThrow('opacity');
    await expect(savePsd({ input: layer({ fillOpacity: NaN }) }, { width: 1, height: 1 })).rejects.toThrow(
      'fill opacity'
    );
    await expect(
      savePsd({ input: layer({ pos: { x: 0, y: 0, width: 8000, height: 8000 } }) }, { width: 8000, height: 8000 })
    ).rejects.toThrow('budget');
  });

  it('accepts an export whose combined raster area is exactly the PSD budget', async () => {
    const rowPixels = 8192;
    const largeLayerHeight = (MAX_PSD_PIXELS - 2 * rowPixels) / (2 * rowPixels);
    expect(largeLayerHeight).toBe(4095);

    // The document and final row consume 8192 pixels each; two full-width
    // layers consume the exact remainder without allocating their rasters.
    const layers = {
      largeA: layer({
        id: 'large-a',
        order: 0,
        pos: { x: 0, y: 0, width: rowPixels, height: largeLayerHeight },
      }),
      largeB: layer({
        id: 'large-b',
        order: 1,
        pos: { x: 0, y: 0, width: rowPixels, height: largeLayerHeight },
      }),
      finalRow: layer({ id: 'final-row', order: 2, pos: { x: 0, y: 0, width: rowPixels, height: 1 } }),
    };
    const stopBeforeRasterize = new Error('stop after budget validation');
    const beforeRasterize = vi.fn(() => {
      throw stopBeforeRasterize;
    });

    await expect(savePsd(layers, { width: rowPixels, height: 1 }, undefined, beforeRasterize)).rejects.toBe(
      stopBeforeRasterize
    );

    expect(beforeRasterize).toHaveBeenCalledExactlyOnceWith();

    const onePixelOverSentinel = new Error('over-budget PSD reached the pre-rasterization hook');
    const onePixelOver = vi.fn(() => {
      throw onePixelOverSentinel;
    });
    const excessiveLayers = {
      ...layers,
      extraPixel: layer({ id: 'extra-pixel', order: 3, pos: { x: 0, y: 0, width: 1, height: 1 } }),
    };
    await expect(savePsd(excessiveLayers, { width: rowPixels, height: 1 }, undefined, onePixelOver)).rejects.toThrow(
      'PSD exceeds the 64 megapixel total raster budget'
    );
    expect(onePixelOver).not.toHaveBeenCalled();
  });

  it('rasterizes fractional geometry into enclosing integer bounds', async () => {
    const input = layer({ pos: { x: -0.5, y: 0.25, width: 1.75, height: 1.5 } });
    const saved = await savePsd({ input }, { width: 3, height: 3 });
    const result = readPsd(saved, { useImageData: true });
    expect(result.children![0]).toMatchObject({ left: -1, top: 0, right: 2, bottom: 2 });
    expect(input.pos).toEqual({ x: -0.5, y: 0.25, width: 1.75, height: 1.5 });
  });

  it('rasterizes a cached presentation relative to its PSD layer origin', async () => {
    const cached = layer({
      pos: { x: 12, y: 22, width: 1, height: 1 },
      tmpCanvas: raster(pixel(0, 255, 0)),
      presentationBounds: { x: 12, y: 22, width: 1, height: 1 },
    });

    const result = readPsd(await savePsd({ cached }, { width: 4, height: 4 }, { x: 10, y: 20, width: 4, height: 4 }), {
      useImageData: true,
    });

    expect(result.children![0]).toMatchObject({ left: 2, top: 2, right: 3, bottom: 3 });
    expect(Array.from(result.children![0].imageData!.data)).toEqual([0, 255, 0, 255]);
    expect(Array.from(result.imageData!.data.slice((2 * 4 + 2) * 4, (2 * 4 + 2) * 4 + 4))).toEqual([0, 255, 0, 255]);
  });

  it.each([
    ['text', { toolName: 'text', text: 'PSD' } as unknown as ToolArgs],
    ['vector', { toolName: 'shape', figure: 'rectangle' } as unknown as ToolArgs],
  ] as const)('exports the rotated cache for a retained %s source at its PSD origin', async (_kind, args) => {
    const sourcePos = { x: 2, y: 2, width: 4, height: 2 };
    const presentationBounds = { x: 3, y: 1, width: 2, height: 4 };
    const affineOperation = {
      id: 'quarter-turn',
      kind: 'affine-transform' as const,
      transform: { a: 0, b: 1, c: -1, d: 0, e: 3, f: -1 },
      enabled: true,
    };
    const sourcePixels = {
      width: 4,
      height: 2,
      data: new Uint8ClampedArray([
        255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255, 0, 255, 255, 255, 255, 0, 255, 255, 255, 255,
        255, 255, 0, 0, 0, 255,
      ]),
    };
    const transformedPixels = new Uint8ClampedArray([
      0, 255, 255, 255, 255, 0, 0, 255, 255, 0, 255, 255, 0, 255, 0, 255, 255, 255, 255, 255, 0, 0, 255, 255, 0, 0, 0,
      255, 255, 255, 0, 255,
    ]);
    const source = { kind: 'tool' as const, args, pos: sourcePos };
    const retained = layer({
      id: 'retained',
      name: 'Retained source',
      source,
      bitmap: null,
      tmpCanvas: raster(sourcePixels),
      pos: sourcePos,
      operations: [affineOperation],
    });

    const result = readPsd(await savePsd({ retained }, { width: 8, height: 8 }), { useImageData: true });
    const exportedLayer = result.children![0];

    expect(exportedLayer).toMatchObject({ left: 3, top: 1, right: 5, bottom: 5 });
    expect(exportedLayer.imageData).toMatchObject({ width: 2, height: 4 });
    expect(Array.from(exportedLayer.imageData!.data)).toEqual(Array.from(transformedPixels));
    expect(retained.source).toEqual(source);
    expect(retained.operations).toEqual([affineOperation]);

    const expectedComposite = new Uint8ClampedArray(8 * 8 * 4);
    for (let y = 0; y < presentationBounds.height; y += 1) {
      for (let x = 0; x < presentationBounds.width; x += 1) {
        const inputOffset = (y * presentationBounds.width + x) * 4;
        const outputOffset = ((presentationBounds.y + y) * 8 + presentationBounds.x + x) * 4;
        expectedComposite.set(transformedPixels.subarray(inputOffset, inputOffset + 4), outputOffset);
      }
    }
    expect(Array.from(result.imageData!.data)).toEqual(Array.from(expectedComposite));
  });

  it('uses smart object previews and warns when previews are absent', async () => {
    const placedLayer: NonNullable<PsdLayer['placedLayer']> = {
      id: '12345678-1234-1234-1234-123456789abc',
      type: 'raster',
      transform: [0, 0, 1, 0, 1, 1, 0, 1],
      width: 1,
      height: 1,
    };
    const result = await loadPsd(
      binary([
        { name: 'Smart', placedLayer, imageData: pixel(25, 50, 75) },
        { name: 'Missing', placedLayer },
      ])
    );
    expect(result.warnings.filter((warning) => warning.includes('Smart object'))).toHaveLength(2);
    expect(result.warnings.join(' ')).toContain('No raster preview');
    const saved = readPsd(await savePsd(result.layers, result.size), { useImageData: true });
    expect(Array.from(saved.children![0].imageData!.data)).toEqual([25, 50, 75, 255]);
    expect(saved.children![0].placedLayer).toBeUndefined();
  });
});

/**
 * PEWORK-259: the autosave record carries a versioned marker naming its Background, and recovery
 * hands it to `loadPsd`. Only the layer the marker names, in a file shaped as `savePsd` wrote it,
 * comes back as the Background. A layer's name or lock never makes one, and without the marker
 * (an older record, or the same bytes opened as a PSD file) the document loads as before.
 */
describe('loadPsd with the autosave Background marker', () => {
  const SIZE = { width: 3, height: 2 };
  const BACKGROUND_PIXELS = [
    10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255,
  ];

  function backgroundLayer(): Layer {
    const bitmap = raster({ width: 3, height: 2, data: new Uint8ClampedArray(BACKGROUND_PIXELS) });
    return layer({
      id: 'background',
      name: 'landscape.jpg',
      isBedrock: true,
      bitmap,
      order: 0,
      pos: { x: 0, y: 0, ...SIZE },
      source: { kind: 'image', bitmap, name: 'landscape.jpg', isBedrock: true, size: { ...SIZE } },
    });
  }
  const topLayer = () =>
    layer({ id: 'top', name: 'Top', order: 1, locked: true, pos: { x: 1, y: 0, width: 1, height: 1 } });
  /** What a loaded layer is, without its fresh id and its raster object. */
  const shape = (layers: Record<string, Layer>) =>
    Object.values(layers)
      .sort((a, b) => a.order - b.order)
      .map(({ name, isBedrock, locked, visible, opacity, blendMode, order, pos, source }) => ({
        name,
        isBedrock,
        locked,
        visible,
        opacity,
        blendMode,
        order,
        pos,
        sourceIsBedrock: source?.kind === 'image' ? (source.isBedrock ?? false) : undefined,
      }));
  const pixelsOf = (entry: Layer) => {
    const canvas = entry.bitmap as HTMLCanvasElement;
    return Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
  };

  it('round-trips the Background as the Background, with its pixels, beside an ordinary locked layer', async () => {
    const layers = { background: backgroundLayer(), top: topLayer() };
    const marker = psdBackgroundMarker(layers);
    expect(marker).toEqual({ version: 1, layerCount: 2, backgroundIndex: 0 });

    const loaded = await loadPsd(await savePsd(layers, SIZE), { background: marker });

    const [background, top] = Object.values(loaded.layers).sort((a, b) => a.order - b.order);
    expect(background).toMatchObject({
      name: 'landscape.jpg',
      isBedrock: true,
      locked: false,
      opacity: 1,
      fillOpacity: 1,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, ...SIZE },
      source: { kind: 'image', name: 'landscape.jpg', isBedrock: true, size: SIZE },
    });
    expect((background!.source as { bitmap: unknown }).bitmap).toBe(background!.bitmap);
    expect(pixelsOf(background!)).toEqual(BACKGROUND_PIXELS);
    expect(top).toMatchObject({
      name: 'Top',
      isBedrock: false,
      locked: true,
      pos: { x: 1, y: 0, width: 1, height: 1 },
    });

    // A second autosave of the recovered document writes the same marker and recovers the same way.
    const again = await loadPsd(await savePsd(loaded.layers, loaded.size), {
      background: psdBackgroundMarker(loaded.layers),
    });
    expect(shape(again.layers)).toEqual(shape(loaded.layers));
  });

  it('keeps a hidden Background hidden: Recover does not bring back what the Layers panel hid', async () => {
    // The Layers panel offers Hide layer on a Background, and the Background is built on its own
    // path in `loadPsd`, apart from the ordinary-layer path whose visibility tests cover leaves.
    const layers = { background: { ...backgroundLayer(), visible: false }, top: topLayer() };
    const marker = psdBackgroundMarker(layers);
    expect(marker).toEqual({ version: 1, layerCount: 2, backgroundIndex: 0 });

    const loaded = await loadPsd(await savePsd(layers, SIZE), { background: marker });

    const [background, top] = Object.values(loaded.layers).sort((a, b) => a.order - b.order);
    expect(background).toMatchObject({ name: 'landscape.jpg', isBedrock: true, visible: false });
    expect(pixelsOf(background!)).toEqual(BACKGROUND_PIXELS);
    // The other layer stays visible, so the Background's flag is its own and not a document-wide one.
    expect(top).toMatchObject({ name: 'Top', isBedrock: false, visible: true });

    // A visible Background still loads visible, so the assertion above is not a constant.
    const shown = await loadPsd(await savePsd({ background: backgroundLayer(), top: topLayer() }, SIZE), {
      background: marker,
    });
    expect(shape(shown.layers)[0]).toMatchObject({ isBedrock: true, visible: true });

    // A second autosave of the recovered document keeps it hidden.
    const again = await loadPsd(await savePsd(loaded.layers, loaded.size), {
      background: psdBackgroundMarker(loaded.layers),
    });
    expect(shape(again.layers)).toEqual(shape(loaded.layers));
    expect(shape(again.layers)[0]).toMatchObject({ isBedrock: true, visible: false });
  });

  it('loads the same bytes without the marker as before: no Background (an older record, or File > Open)', async () => {
    const layers = { background: backgroundLayer(), top: topLayer() };
    const buffer = await savePsd(layers, SIZE);

    const loaded = await loadPsd(buffer);

    expect(shape(loaded.layers).map(({ isBedrock }) => isBedrock)).toEqual([false, false]);
    expect(shape(loaded.layers)[0]).toMatchObject({ name: 'landscape.jpg', pos: { x: 0, y: 0, ...SIZE } });
  });

  it('control: an ordinary locked bottom layer named “Background” is never promoted by its name or its lock', async () => {
    const bitmap = raster({ width: 3, height: 2, data: new Uint8ClampedArray(BACKGROUND_PIXELS) });
    const named = layer({
      id: 'named',
      name: 'Background',
      locked: true,
      bitmap,
      order: 0,
      pos: { x: 0, y: 0, ...SIZE },
    });
    const layers = { named, top: topLayer() };
    expect(psdBackgroundMarker(layers), 'the writer names no Background').toBeUndefined();
    const buffer = await savePsd(layers, SIZE);

    expect(shape((await loadPsd(buffer)).layers)[0]).toMatchObject({
      name: 'Background',
      isBedrock: false,
      locked: true,
    });
    // Even a marker that names it does not: a Background is never locked.
    const forged = await loadPsd(buffer, { background: { version: 1, layerCount: 2, backgroundIndex: 0 } });
    expect(shape(forged.layers)[0]).toMatchObject({ name: 'Background', isBedrock: false, locked: true });
  });

  it.each([
    ['names more layers than the file has', { version: 1, layerCount: 3, backgroundIndex: 0 }],
    ['names the wrong layer', { version: 1, layerCount: 2, backgroundIndex: 1 }],
    ['has an unknown version', { version: 2, layerCount: 2, backgroundIndex: 0 }],
    ['is malformed', { version: 1, layerCount: 2 }],
  ])('ignores a marker that %s, and loads as without one', async (_label, background) => {
    const layers = { background: backgroundLayer(), top: topLayer() };
    const buffer = await savePsd(layers, SIZE);

    const loaded = await loadPsd(buffer, { background });

    expect(shape(loaded.layers)).toEqual(shape((await loadPsd(buffer)).layers));
    expect(shape(loaded.layers).some(({ isBedrock }) => isBedrock)).toBe(false);
  });

  it.each([
    ['grown by Canvas Size, the image on the right', { x: -1, y: 0, width: 4, height: 2 }],
    ['moved without changing its size', { x: -1, y: 0, width: 3, height: 2 }],
  ])(
    'ignores the marker when the frame was %s: the Background no longer covers the document from its origin',
    async (_label, frame) => {
      const layers = { background: backgroundLayer(), top: topLayer() };
      const buffer = await savePsd(layers, SIZE, frame);

      const loaded = await loadPsd(buffer, { background: psdBackgroundMarker(layers) });

      expect(loaded.size).toEqual({ width: frame.width, height: frame.height });
      expect(shape(loaded.layers)).toEqual(shape((await loadPsd(buffer)).layers));
      expect(shape(loaded.layers)[0]).toMatchObject({ isBedrock: false, pos: { x: 1, y: 0, ...SIZE } });
    }
  );

  it.each([
    ['faded', { opacity: 0.5 }],
    ['at a lower Fill', { fillOpacity: 0.5 }],
    ['blended', { blendMode: 'multiply' as const }],
  ])('ignores a marker naming a full-frame layer that is %s, which a Background never is', async (_label, patch) => {
    const bitmap = raster({ width: 3, height: 2, data: new Uint8ClampedArray(BACKGROUND_PIXELS) });
    const layers = {
      bottom: layer({ id: 'bottom', name: 'Bottom', bitmap, order: 0, pos: { x: 0, y: 0, ...SIZE }, ...patch }),
      top: topLayer(),
    };
    const buffer = await savePsd(layers, SIZE);

    const loaded = await loadPsd(buffer, { background: { version: 1, layerCount: 2, backgroundIndex: 0 } });

    expect(shape(loaded.layers)).toEqual(shape((await loadPsd(buffer)).layers));
    expect(shape(loaded.layers)[0]).toMatchObject({ name: 'Bottom', isBedrock: false });
  });

  it('ignores the marker for a grouped third-party PSD, which `savePsd` never writes', async () => {
    const buffer = await writePsd(
      {
        width: 3,
        height: 2,
        children: [
          {
            name: 'Background',
            left: 0,
            top: 0,
            imageData: { width: 3, height: 2, data: new Uint8ClampedArray(BACKGROUND_PIXELS) },
          },
          { name: 'Group', children: [{ name: 'Inner', imageData: pixel(255) }] },
        ],
      },
      { noBackground: true }
    );

    const loaded = await loadPsd(buffer, { background: { version: 1, layerCount: 2, backgroundIndex: 0 } });

    expect(shape(loaded.layers).some(({ isBedrock }) => isBedrock)).toBe(false);
  });
});
