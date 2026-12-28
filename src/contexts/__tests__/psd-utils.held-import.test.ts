/**
 * `savePsd` with its codec import held (PEWORK-302): the export validates and prepares synchronously, then awaits
 * `import('ag-psd')`, and only after that rasterizes the layer records it was given. These tests hold that import and
 * change what the records point at, to pin what the export reads, what it creates, and what it gives back.
 *
 * Replaced: canvases (pixel doubles), and the codec import, which is held through a retained namespace object (see
 * `held-codec-import.seam.ts`). Real: `savePsd`, `drawLayerSource`, the codec's writer and `loadPsd` to read the result.
 * Not covered: a browser, where a closed ImageBitmap reports a size of 0 (the double below follows that rule).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPsd, savePsd } from '../psd-utils.ts';
import * as renderer from '../layer-renderer.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { installPixelCanvasElement, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { beginHold, endHold, type HoldSeam } from './held-codec-import.seam.ts';

const seams = vi.hoisted(() => ({
  hold: { ns: null, plain: null, release: () => undefined, promise: Promise.resolve(), held: 0 } as HoldSeam,
}));

vi.mock('ag-psd', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ag-psd')>();
  seams.hold.plain = { ...actual };
  seams.hold.ns = { ...actual };
  return seams.hold.ns;
});

const SIZE = { width: 4, height: 3 };

/** A bitmap that follows the HTML rule for a closed one: no size and no pixels. */
class ClosingBitmap {
  closeCalls = 0;
  private closed = false;
  readonly pixels: Uint8ClampedArray;
  constructor(rgba: readonly number[]) {
    this.pixels = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
    for (let index = 0; index < SIZE.width * SIZE.height; index += 1) this.pixels.set(rgba, index * 4);
  }
  get width() {
    return this.closed ? 0 : SIZE.width;
  }
  get height() {
    return this.closed ? 0 : SIZE.height;
  }
  close() {
    this.closeCalls += 1;
    this.closed = true;
    this.pixels.fill(0);
  }
}

/** A bitmap that keeps its size once closed and throws when read, as a draw from a detached bitmap does. */
class DetachingBitmap {
  closeCalls = 0;
  private closed = false;
  private readonly buffer = new Uint8ClampedArray(SIZE.width * SIZE.height * 4).fill(77);
  width = SIZE.width;
  height = SIZE.height;
  get pixels() {
    if (this.closed) throw new DOMException('The image source is detached', 'InvalidStateError');
    return this.buffer;
  }
  close() {
    this.closeCalls += 1;
    this.closed = true;
  }
}

let created: HTMLCanvasElement[] = [];

function solidCanvas(rgba: readonly number[]) {
  const canvas = new OffscreenCanvas(SIZE.width, SIZE.height) as unknown as TrackedCanvas;
  for (let index = 0; index < SIZE.width * SIZE.height; index += 1) canvas.ctx.pixels.set(rgba, index * 4);
  return canvas;
}

function layerOf(raster: { canvas?: TrackedCanvas; bitmap?: unknown }, overrides: Partial<Layer> = {}): Layer {
  return createMockLayer({
    id: 'a',
    name: 'a',
    isBedrock: true,
    order: 0,
    pos: { x: 0, y: 0, ...SIZE },
    tmpCanvas: (raster.canvas ?? null) as unknown as Layer['tmpCanvas'],
    bitmap: (raster.bitmap ?? null) as unknown as Layer['bitmap'],
    ...overrides,
  });
}

const record = (...layers: Layer[]): LayersRecord => Object.fromEntries(layers.map((layer) => [layer.id, layer]));

async function settle() {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

async function firstPixel(buffer: ArrayBuffer, name = 'a') {
  const document = await loadPsd(buffer);
  const layer = Object.values(document.layers).find((candidate) => candidate.name === name)!;
  return Array.from(readPixelSource(layer.bitmap)!.data.slice(0, 4)).join(',');
}

const canvasEvents = (canvas: TrackedCanvas) => canvas.events.map((event) => event.kind);

beforeEach(async () => {
  await import('ag-psd');
  installTrackedCanvas();
  installPixelCanvasElement();
  created = [];
  const realCreate = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    const element = realCreate(tag, options);
    if (tag === 'canvas') created.push(element as HTMLCanvasElement);
    return element;
  }) as typeof document.createElement);
});

afterEach(() => {
  endHold(seams.hold);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('what savePsd does before and while its import is held', () => {
  it('refuses an invalid layer before it awaits the import: nothing is held and no canvas is made', async () => {
    const layers = record(layerOf({ canvas: solidCanvas([9, 8, 7, 255]) }, { pos: { x: Number.NaN, y: 0, ...SIZE } }));
    beginHold(seams.hold);
    await expect(savePsd(layers, SIZE)).rejects.toThrow('Invalid PSD layer offset: a');
    expect(seams.hold.held).toBe(0);
    expect(created).toEqual([]);
  });

  it('rasterizes nothing while held: no scratch canvas exists, no layer is drawn, the borrowed raster has not been touched', async () => {
    const source = solidCanvas([9, 8, 7, 255]);
    const draw = vi.spyOn(renderer, 'drawLayerSource');
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ canvas: source })), SIZE);
    await settle();
    expect(seams.hold.held).toBe(1);
    expect(created).toEqual([]);
    expect(draw).not.toHaveBeenCalled();
    expect(canvasEvents(source)).toEqual([]);
    endHold(seams.hold);
    await pending;
    expect(draw).toHaveBeenCalledTimes(1);
  });
});

describe('what savePsd creates and gives back once the import is released', () => {
  it('writes the raster the record held, retires every canvas it made, and leaves the borrowed raster as it was', async () => {
    const source = solidCanvas([9, 8, 7, 255]);
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ canvas: source })), SIZE);
    await settle();
    endHold(seams.hold);
    const buffer = await pending;
    const madeByExport = [...created];
    expect(madeByExport.length).toBeGreaterThanOrEqual(2);
    expect(madeByExport.every(({ width, height }) => width === 0 && height === 0)).toBe(true);
    expect(await firstPixel(buffer)).toBe('9,8,7,255');
    expect([source.width, source.height]).toEqual([SIZE.width, SIZE.height]);
    expect(canvasEvents(source).filter((kind) => kind.startsWith('set-'))).toEqual([]);
  });

  it('never closes a borrowed bitmap it exported', async () => {
    const bitmap = new ClosingBitmap([5, 6, 7, 255]);
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ bitmap })), SIZE);
    await settle();
    endHold(seams.hold);
    expect(await firstPixel(await pending)).toBe('5,6,7,255');
    expect(bitmap.closeCalls).toBe(0);
    expect([bitmap.width, bitmap.height]).toEqual([SIZE.width, SIZE.height]);
  });

  it('a layer whose raster is read by a draw that throws: the export rejects, every canvas it made is retired, the borrowed raster is not closed', async () => {
    const bitmap = new DetachingBitmap();
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ bitmap })), SIZE);
    await settle();
    bitmap.close();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow('The image source is detached');
    expect(created.length).toBeGreaterThanOrEqual(2);
    expect(created.every(({ width, height }) => width === 0 && height === 0)).toBe(true);
    expect(bitmap.closeCalls).toBe(1);
  });

  it('an export that cannot get a second 2D context: it rejects, every canvas made so far is retired, the borrowed raster is untouched', async () => {
    const source = solidCanvas([9, 8, 7, 255]);
    const pixelContext = installPixelCanvasElement();
    const implementation = pixelContext.getMockImplementation()!;
    let calls = 0;
    pixelContext.mockImplementation(function getContext(this: HTMLCanvasElement, ...args: unknown[]) {
      calls += 1;
      return calls === 2 ? null : (implementation as (...rest: unknown[]) => unknown).apply(this, args);
    } as never);
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ canvas: source })), SIZE);
    await settle();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow('PSD requires a 2D canvas context');
    expect(created).toHaveLength(2);
    expect(created.every(({ width, height }) => width === 0 && height === 0)).toBe(true);
    expect([source.width, source.height]).toEqual([SIZE.width, SIZE.height]);
    expect(canvasEvents(source).filter((kind) => kind.startsWith('set-'))).toEqual([]);
  });
});

describe('the rebind callback a caller can pass (manual save does)', () => {
  it('rebinds the raster by layer id after the hold: the export holds the live raster', async () => {
    const captured = layerOf({ canvas: solidCanvas([9, 8, 7, 255]) });
    const live = layerOf({ canvas: solidCanvas([1, 2, 3, 255]) });
    const callback = vi.fn(() => record(live));
    beginHold(seams.hold);
    const pending = savePsd(record(captured), SIZE, undefined, callback);
    await settle();
    expect(callback).not.toHaveBeenCalled();
    endHold(seams.hold);
    const buffer = await pending;
    expect(callback).toHaveBeenCalledTimes(1);
    expect(await firstPixel(buffer)).toBe('1,2,3,255');
  });

  it('takes the live position too, inside the bounds validated before the hold: a live layer moved by one pixel leaves the first pixel of those bounds empty', async () => {
    const captured = layerOf({ canvas: solidCanvas([9, 8, 7, 255]) });
    const live = layerOf({ canvas: solidCanvas([1, 2, 3, 255]) }, { pos: { x: 1, y: 1, ...SIZE } });
    beginHold(seams.hold);
    const pending = savePsd(record(captured), SIZE, undefined, () => record(live));
    await settle();
    endHold(seams.hold);
    expect(await firstPixel(await pending)).toBe('0,0,0,0');
  });

  it('takes the whole live record, not only its raster: the live opacity is exported with the captured geometry', async () => {
    const captured = layerOf({ canvas: solidCanvas([9, 8, 7, 255]) });
    const live = layerOf({ canvas: solidCanvas([9, 8, 7, 255]) }, { opacity: 0.5 });
    beginHold(seams.hold);
    const pending = savePsd(record(captured), SIZE, undefined, () => record(live));
    await settle();
    endHold(seams.hold);
    const document = await loadPsd(await pending);
    expect(Object.values(document.layers)[0]!.opacity).toBeCloseTo(0.5, 2);
  });

  it('refuses a layer set that changed, before any canvas is made and with the borrowed raster untouched', async () => {
    const source = solidCanvas([9, 8, 7, 255]);
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ canvas: source })), SIZE, undefined, () =>
      record(layerOf({ canvas: solidCanvas([1, 1, 1, 255]) }, { id: 'other', name: 'other' }))
    );
    await settle();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow('PSD layer set changed before rasterization');
    expect(created).toEqual([]);
    expect(canvasEvents(source)).toEqual([]);
  });

  it('a callback that throws is the export error as it is, with no canvas made', async () => {
    beginHold(seams.hold);
    const pending = savePsd(record(layerOf({ canvas: solidCanvas([9, 8, 7, 255]) })), SIZE, undefined, () => {
      throw new Error('capture is stale');
    });
    await settle();
    endHold(seams.hold);
    await expect(pending).rejects.toThrow('capture is stale');
    expect(created).toEqual([]);
  });
});
