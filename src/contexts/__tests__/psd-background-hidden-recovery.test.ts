import { beforeEach, describe, expect, it, vi } from 'vitest';
import { initializeCanvas, writePsd, type PixelData } from 'ag-psd';

import { loadPsd, savePsd } from '../psd-utils.ts';
import { psdBackgroundMarker } from '../psd-background.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';

/**
 * PEWORK-408: a hidden Background survives the autosave round trip as the hidden Background, and nothing else is
 * promoted in its place. Coverage only: no product behaviour changes (PEWORK-259 wrote the recovery marker).
 *
 * `savePsd` and `loadPsd` run on the real `ag-psd` codec; only the canvas is a small pixel-backed stand-in (the
 * pattern of `psd-utils.errors.test.ts`, plus the context state stack `savePsd` uses), so the bytes read back are
 * the bytes the codec wrote. The marker is produced by `psdBackgroundMarker` from the very layers handed to
 * `savePsd`, as the autosave record does.
 *
 * Declared limitation preserved, not fixed: a bottom layer that does not sit on the document origin (a moved
 * frame) is never promoted, hidden or not.
 */
let contexts: WeakMap<HTMLCanvasElement, CanvasRenderingContext2D>;
beforeEach(() => {
  contexts = new WeakMap();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    const existing = contexts.get(this);
    if (existing) return existing;
    const bytes = new Uint8ClampedArray(this.width * this.height * 4);
    const stateStack: Array<{ alpha: number; mode: GlobalCompositeOperation; filter: string }> = [];
    const context = {
      canvas: this,
      globalAlpha: 1,
      globalCompositeOperation: 'source-over',
      filter: 'none',
      save(this: CanvasRenderingContext2D) {
        stateStack.push({ alpha: this.globalAlpha, mode: this.globalCompositeOperation, filter: this.filter });
      },
      restore(this: CanvasRenderingContext2D) {
        const state = stateStack.pop();
        if (!state) return;
        this.globalAlpha = state.alpha;
        this.globalCompositeOperation = state.mode;
        this.filter = state.filter;
      },
      createImageData: (width: number, height: number) => ({
        width,
        height,
        data: new Uint8ClampedArray(width * height * 4),
      }),
      getImageData: () => ({ width: this.width, height: this.height, data: bytes.slice() }),
      putImageData: (image: PixelData) => bytes.set(image.data),
      drawImage(
        this: CanvasRenderingContext2D,
        source: HTMLCanvasElement,
        x: number,
        y: number,
        width = source.width,
        height = source.height
      ) {
        const input = source.getContext('2d')!.getImageData(0, 0, source.width, source.height).data;
        for (let dy = 0; dy < height; dy++)
          for (let dx = 0; dx < width; dx++) {
            if (x + dx < 0 || y + dy < 0 || x + dx >= this.canvas.width || y + dy >= this.canvas.height) continue;
            const from =
              (Math.floor((dy * source.height) / height) * source.width + Math.floor((dx * source.width) / width)) * 4;
            const to = ((y + dy) * this.canvas.width + x + dx) * 4;
            const alpha = (input[from + 3] / 255) * this.globalAlpha;
            const oldAlpha = bytes[to + 3] / 255;
            const outAlpha = alpha + oldAlpha * (1 - alpha);
            for (let c = 0; c < 3; c++)
              bytes[to + c] = outAlpha
                ? (input[from + c] * alpha + bytes[to + c] * oldAlpha * (1 - alpha)) / outAlpha
                : 0;
            bytes[to + 3] = outAlpha * 255;
          }
      },
    } as unknown as CanvasRenderingContext2D;
    contexts.set(this, context);
    return context;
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

const SIZE = { width: 3, height: 2 };
/** Six distinct opaque pixels: each one is a different colour, so a swapped or blanked raster cannot pass. */
const BACKGROUND_PIXELS = [10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 1, 2, 3, 255, 4, 5, 6, 255, 7, 8, 9, 255];
/** The top layer is one opaque pixel plus nothing else, so the document keeps transparent area around it. */
const TOP_PIXELS = [200, 100, 50, 255];
const LOW_PIXELS = [90, 91, 92, 255];

function raster(width: number, height: number, bytes: number[]) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d')!.putImageData({ width, height, data: new Uint8ClampedArray(bytes) } as ImageData, 0, 0);
  return canvas;
}

function layer(patch: Partial<Layer> = {}): Layer {
  return {
    id: 'layer',
    name: 'Layer',
    isBedrock: false,
    bitmap: raster(1, 1, [255, 255, 255, 255]),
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

/** A full-frame bottom layer, as an opened image makes its Background (`isBedrock`), unless `patch` says otherwise. */
function fullFrame(patch: Partial<Layer> = {}): Layer {
  const bitmap = raster(SIZE.width, SIZE.height, BACKGROUND_PIXELS);
  return layer({
    id: 'bottom',
    name: 'landscape.jpg',
    isBedrock: true,
    bitmap,
    order: 0,
    pos: { x: 0, y: 0, ...SIZE },
    source: { kind: 'image', bitmap, name: 'landscape.jpg', isBedrock: true, size: { ...SIZE } },
    ...patch,
  });
}

/** The same bytes and shape, as an ordinary layer: what a converted Background is. */
const ordinaryFullFrame = (patch: Partial<Layer> = {}) => fullFrame({ isBedrock: false, source: undefined, ...patch });

const top = (patch: Partial<Layer> = {}) =>
  layer({
    id: 'top',
    name: 'Top',
    order: 1,
    bitmap: raster(1, 1, TOP_PIXELS),
    pos: { x: 1, y: 0, width: 1, height: 1 },
    ...patch,
  });

const ordered = (layers: LayersRecord) => Object.values(layers).sort((a, b) => a.order - b.order);

/** What a loaded layer is, without its fresh id and its raster object, in bottom-first order. */
function shape(layers: LayersRecord) {
  return ordered(layers).map(
    ({ name, isBedrock, locked, visible, opacity, fillOpacity, blendMode, order, pos, source }) => ({
      name,
      isBedrock,
      locked,
      visible,
      opacity,
      fillOpacity,
      blendMode,
      order,
      pos,
      sourceBedrock: source?.kind === 'image' ? (source.isBedrock ?? false) : undefined,
    })
  );
}

function pixelsOf(entry: Layer) {
  const canvas = entry.bitmap as HTMLCanvasElement;
  return Array.from(canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data);
}

describe('a hidden Background through the autosave round trip', () => {
  it('comes back as the hidden Background, with the top layer an ordinary visible layer and every pixel intact', async () => {
    const layers = { bottom: fullFrame({ visible: false }), top: top() };
    const marker = psdBackgroundMarker(layers);
    expect(marker).toEqual({ version: 1, layerCount: 2, backgroundIndex: 0 });

    const loaded = await loadPsd(await savePsd(layers, SIZE), { background: marker });

    expect(shape(loaded.layers)).toEqual([
      {
        name: 'landscape.jpg',
        isBedrock: true,
        locked: false,
        visible: false,
        opacity: 1,
        fillOpacity: 1,
        blendMode: 'source-over',
        order: 0,
        pos: { x: 0, y: 0, ...SIZE },
        sourceBedrock: true,
      },
      {
        name: 'Top',
        isBedrock: false,
        locked: false,
        visible: true,
        opacity: 1,
        fillOpacity: 1,
        blendMode: 'source-over',
        order: 1,
        pos: { x: 1, y: 0, width: 1, height: 1 },
        sourceBedrock: false,
      },
    ]);
    const [background, upper] = ordered(loaded.layers);
    expect(pixelsOf(background!)).toEqual(BACKGROUND_PIXELS);
    expect(pixelsOf(upper!)).toEqual(TOP_PIXELS);
    expect(loaded.size).toEqual(SIZE);
  });

  it('control: the same document with a visible Background loads it visible, so the hidden case is not a constant', async () => {
    const layers = { bottom: fullFrame(), top: top() };

    const loaded = await loadPsd(await savePsd(layers, SIZE), { background: psdBackgroundMarker(layers) });

    const [background, upper] = ordered(loaded.layers);
    expect(background).toMatchObject({ isBedrock: true, visible: true });
    expect(pixelsOf(background!)).toEqual(BACKGROUND_PIXELS);
    expect(upper).toMatchObject({ isBedrock: false, visible: true });
  });

  it('a hidden Background and a hidden top layer are each their own flag', async () => {
    const layers = { bottom: fullFrame({ visible: false }), top: top({ visible: false }) };

    const loaded = await loadPsd(await savePsd(layers, SIZE), { background: psdBackgroundMarker(layers) });

    expect(ordered(loaded.layers).map(({ isBedrock, visible }) => ({ isBedrock, visible }))).toEqual([
      { isBedrock: true, visible: false },
      { isBedrock: false, visible: false },
    ]);
  });

  it('a second autosave of the recovered document keeps the Background hidden, and its marker unchanged', async () => {
    const layers = { bottom: fullFrame({ visible: false }), top: top() };
    const first = await loadPsd(await savePsd(layers, SIZE), { background: psdBackgroundMarker(layers) });
    expect(ordered(first.layers)[0]).toMatchObject({ isBedrock: true, visible: false });

    const marker = psdBackgroundMarker(first.layers);
    expect(marker).toEqual({ version: 1, layerCount: 2, backgroundIndex: 0 });
    const second = await loadPsd(await savePsd(first.layers, first.size), { background: marker });

    expect(ordered(second.layers)[0]).toMatchObject({ isBedrock: true, visible: false });
    expect(ordered(second.layers)[1]).toMatchObject({ isBedrock: false, visible: true });
    expect(shape(second.layers)).toEqual(shape(first.layers));
    expect(pixelsOf(ordered(second.layers)[0]!)).toEqual(BACKGROUND_PIXELS);
  });

  it('a hidden Background above another layer keeps its place and its flags: the marker names a position, not the bottom', async () => {
    const low = layer({
      id: 'low',
      name: 'Low',
      order: 0,
      bitmap: raster(1, 1, LOW_PIXELS),
      pos: { x: 0, y: 0, width: 1, height: 1 },
    });
    const layers = { low, bottom: fullFrame({ order: 1, visible: false }), top: top({ order: 2 }) };
    const marker = psdBackgroundMarker(layers);
    expect(marker).toEqual({ version: 1, layerCount: 3, backgroundIndex: 1 });

    const loaded = await loadPsd(await savePsd(layers, SIZE), { background: marker });

    expect(
      shape(loaded.layers).map(({ name, isBedrock, visible, order }) => ({ name, isBedrock, visible, order }))
    ).toEqual([
      { name: 'Low', isBedrock: false, visible: true, order: 0 },
      { name: 'landscape.jpg', isBedrock: true, visible: false, order: 1 },
      { name: 'Top', isBedrock: false, visible: true, order: 2 },
    ]);
    expect(pixelsOf(ordered(loaded.layers)[1]!)).toEqual(BACKGROUND_PIXELS);
    expect(pixelsOf(ordered(loaded.layers)[0]!)).toEqual(LOW_PIXELS);
  });
});

describe('controls: nothing else is promoted to a hidden Background', () => {
  it('a hidden full-frame layer loads as an ordinary hidden layer without a marker, and the file cannot tell it from a Background', async () => {
    const asBackground = await savePsd({ bottom: fullFrame({ visible: false }), top: top() }, SIZE);
    const asOrdinary = await savePsd({ bottom: ordinaryFullFrame({ visible: false }), top: top() }, SIZE);
    // The premise of the marker: `savePsd` writes the same bytes for both, so only the record's marker can say which is which.
    expect(new Uint8Array(asBackground)).toEqual(new Uint8Array(asOrdinary));

    const loaded = await loadPsd(asOrdinary);

    expect(
      shape(loaded.layers).map(({ isBedrock, visible, sourceBedrock }) => ({ isBedrock, visible, sourceBedrock }))
    ).toEqual([
      { isBedrock: false, visible: false, sourceBedrock: false },
      { isBedrock: false, visible: true, sourceBedrock: false },
    ]);
    expect(pixelsOf(ordered(loaded.layers)[0]!)).toEqual(BACKGROUND_PIXELS);
    // The writer names no Background for a document that has none, so the record carries no marker either.
    expect(psdBackgroundMarker({ bottom: ordinaryFullFrame({ visible: false }), top: top() })).toBeUndefined();
  });

  it.each([
    ['locked', { locked: true }, (bottom: Layer) => expect(bottom.locked).toBe(true)],
    // PSD stores opacity and Fill in 8 bits: 0.5 comes back as 128/255.
    ['faded', { opacity: 0.5 }, (bottom: Layer) => expect(bottom.opacity).toBeCloseTo(0.5, 2)],
    ['at a lower Fill', { fillOpacity: 0.5 }, (bottom: Layer) => expect(bottom.fillOpacity).toBeCloseTo(0.5, 2)],
    ['blended', { blendMode: 'multiply' as const }, (bottom: Layer) => expect(bottom.blendMode).toBe('multiply')],
  ])('a hidden full-frame layer that is %s is not promoted by a marker naming it', async (_label, patch, retained) => {
    const layers = { bottom: ordinaryFullFrame({ visible: false, ...patch }), top: top() };
    const buffer = await savePsd(layers, SIZE);

    const loaded = await loadPsd(buffer, { background: { version: 1, layerCount: 2, backgroundIndex: 0 } });

    expect(shape(loaded.layers)).toEqual(shape((await loadPsd(buffer)).layers));
    const bottom = ordered(loaded.layers)[0]!;
    expect(bottom).toMatchObject({ isBedrock: false, visible: false });
    // The property that made it unfit survives on the ordinary layer; a promoted Background would have reset it.
    retained(bottom);
  });

  it.each([
    ['has an unknown version', { version: 2, layerCount: 2, backgroundIndex: 0 }],
    ['names the layer above, not the hidden one', { version: 1, layerCount: 2, backgroundIndex: 1 }],
    ['is malformed', { version: 1, layerCount: 2 }],
  ])(
    'a marker that %s promotes nothing, and the hidden Background stays an ordinary hidden layer',
    async (_label, background) => {
      const buffer = await savePsd({ bottom: fullFrame({ visible: false }), top: top() }, SIZE);

      const loaded = await loadPsd(buffer, { background });

      expect(shape(loaded.layers)).toEqual(shape((await loadPsd(buffer)).layers));
      expect(shape(loaded.layers).some(({ isBedrock }) => isBedrock)).toBe(false);
      expect(ordered(loaded.layers)[0]).toMatchObject({ visible: false });
    }
  );

  it.each([
    ['moved down, off the document origin', { left: 0, top: 1 }],
    ['moved right, off the document origin', { left: 1, top: 0 }],
  ])(
    'declared limitation: a hidden bottom layer %s is not promoted even though it is as large as the document',
    async (_label, offset) => {
      // A third-party-shaped file: the bottom layer has the document's size but not its position, so the
      // size check alone would pass. Only the bounds check keeps it ordinary.
      const buffer = await writePsd(
        {
          width: 3,
          height: 3,
          children: [
            {
              name: 'Moved',
              hidden: true,
              ...offset,
              imageData: {
                width: 3,
                height: 3,
                data: new Uint8ClampedArray(Array.from({ length: 36 }, (_, i) => i + 1)),
              },
            },
            {
              name: 'Top',
              left: 0,
              top: 0,
              imageData: { width: 1, height: 1, data: new Uint8ClampedArray(TOP_PIXELS) },
            },
          ],
        },
        { noBackground: true }
      );

      const loaded = await loadPsd(buffer, { background: { version: 1, layerCount: 2, backgroundIndex: 0 } });

      expect(loaded.size).toEqual({ width: 3, height: 3 });
      expect(shape(loaded.layers)).toEqual(shape((await loadPsd(buffer)).layers));
      expect(shape(loaded.layers)[0]).toMatchObject({
        name: 'Moved',
        isBedrock: false,
        visible: false,
        pos: { x: offset.left, y: offset.top, width: 3, height: 3 },
      });
    }
  );
});
