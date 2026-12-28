import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Layer as PsdLayer, PixelData } from 'ag-psd';

import { loadPsd } from '../psd-utils.ts';

/**
 * PEWORK-1662: the canvases `loadPsd` makes for the document it is building belong to the import until it returns. When
 * the import fails part-way, nothing returns them, so each one the import has acquired is reset, exactly once, with the
 * original error unchanged; when it succeeds, every one stays live for the caller.
 *
 * Same stubbed reader as `psd-utils.stub.test.ts` (the genuine codec only writes well-formed records), with a pixel-backed
 * 2d context and a fault that can be placed on one step of one canvas, counted in the order the import creates them.
 */
const { getCompositeImageData, getLayerImageData, readPsd } = vi.hoisted(() => ({
  getCompositeImageData: vi.fn(),
  getLayerImageData: vi.fn(),
  readPsd: vi.fn(),
}));

vi.mock('ag-psd', async (importActual) => {
  const actual = await importActual<typeof import('ag-psd')>();
  return { ...actual, getCompositeImageData, getLayerImageData, readPsd };
});

type Step = 'dimension' | 'getContext' | 'createImageData' | 'putImageData';
interface Fault {
  /** Which canvas of the import (0 is the first one it creates). */
  canvas: number;
  step: Step;
  /** What is thrown there; `getContext` returns null instead when this is `null`. */
  error: unknown;
}

let pixels: WeakMap<HTMLCanvasElement, Uint8ClampedArray>;
let created: HTMLCanvasElement[];
let fault: Fault | null;
let resetRefused: boolean;
let resets: Map<HTMLCanvasElement, { width: number; height: number }>;
const spies: { mockRestore: () => void }[] = [];

const widthSetter = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!.set!;
const heightSetter = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!.set!;

beforeEach(() => {
  pixels = new WeakMap();
  created = [];
  fault = null;
  resetRefused = false;
  resets = new Map();
  getCompositeImageData.mockReset();
  getLayerImageData.mockReset();
  readPsd.mockReset();
  getLayerImageData.mockImplementation((layer: PsdLayer) => layer.imageData);

  const create = document.createElement.bind(document);
  spies.push(
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
      const element = create(tag, options);
      if (element instanceof HTMLCanvasElement) created.push(element);
      return element;
    }) as typeof document.createElement)
  );
  const count = (canvas: HTMLCanvasElement, side: 'width' | 'height') => {
    const seen = resets.get(canvas) ?? { width: 0, height: 0 };
    seen[side]++;
    resets.set(canvas, seen);
  };
  spies.push(
    vi.spyOn(HTMLCanvasElement.prototype, 'width', 'set').mockImplementation(function (
      this: HTMLCanvasElement,
      value: number
    ) {
      if (value === 0) {
        count(this, 'width');
        if (resetRefused) throw new Error('reset refused');
      } else if (fault?.step === 'dimension' && created.indexOf(this) === fault.canvas) throw fault.error;
      widthSetter.call(this, value);
    }),
    vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set').mockImplementation(function (
      this: HTMLCanvasElement,
      value: number
    ) {
      if (value === 0) {
        count(this, 'height');
        if (resetRefused) throw new Error('reset refused');
      }
      heightSetter.call(this, value);
    })
  );

  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    const here = (step: Step) => fault?.step === step && created.indexOf(this) === fault.canvas;
    if (here('getContext')) {
      if (fault!.error === null) return null as never;
      throw fault!.error;
    }
    const readBack = (bytes: Uint8ClampedArray) => ({
      width: this.width,
      height: this.height,
      data: bytes.slice(),
      colorSpace: 'srgb' as const,
    });
    let bytes = pixels.get(this);
    if (!bytes) {
      bytes = new Uint8ClampedArray(this.width * this.height * 4);
      pixels.set(this, bytes);
    }
    const mine = bytes;
    return {
      canvas: this,
      createImageData: (width: number, height: number) => {
        if (here('createImageData')) throw fault!.error;
        return { width, height, data: new Uint8ClampedArray(width * height * 4) };
      },
      putImageData: (image: PixelData) => {
        if (here('putImageData')) throw fault!.error;
        mine.set(image.data);
      },
      getImageData: () => readBack(mine),
    } as unknown as CanvasRenderingContext2D;
  });
});

afterEach(() => spies.splice(0).forEach((spy) => spy.mockRestore()));

function psdBuffer(size = { width: 4, height: 3 }): ArrayBuffer {
  const buffer = new ArrayBuffer(26);
  const view = new DataView(buffer);
  view.setUint32(0, 0x38425053); // '8BPS'
  view.setUint16(4, 1);
  view.setUint32(14, size.height);
  view.setUint32(18, size.width);
  view.setUint16(22, 8);
  view.setUint16(24, 3); // RGB
  return buffer;
}

const pixelData = (fill: number): PixelData => ({
  width: 2,
  height: 2,
  data: new Uint8ClampedArray(Array.from({ length: 16 }, (_, index) => (index % 4 === 3 ? 255 : fill + index))),
});

const leaf = (name: string, fill: number): PsdLayer => ({
  name,
  left: 0,
  top: 0,
  right: 2,
  bottom: 2,
  imageData: pixelData(fill),
});

const twoLeaves = () =>
  readPsd.mockReturnValue({ width: 2, height: 2, children: [leaf('Lower', 10), leaf('Upper', 100)] });

const compositeOnly = () => {
  readPsd.mockReturnValue({ width: 2, height: 2, children: [] });
  getCompositeImageData.mockReturnValue(pixelData(50));
};

const resetsOf = (canvas: HTMLCanvasElement) => resets.get(canvas) ?? { width: 0, height: 0 };

/** Every canvas the import created is back at 0×0 and was reset once on each side. */
function expectAllRetired(count: number) {
  expect(created).toHaveLength(count);
  for (const canvas of created)
    expect([canvas.width, canvas.height, resetsOf(canvas)]).toEqual([0, 0, { width: 1, height: 1 }]);
}

function expectAllLive(count: number, size: { width: number; height: number }) {
  expect(created).toHaveLength(count);
  for (const canvas of created)
    expect([canvas.width, canvas.height, resetsOf(canvas)]).toEqual([size.width, size.height, { width: 0, height: 0 }]);
}

const readPixels = (canvas: HTMLCanvasElement) => [
  ...canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data,
];

describe('loadPsd keeps what it returns', () => {
  it('leaves every leaf canvas live, with its exact pixels, and a following import is independent', async () => {
    twoLeaves();

    const first = await loadPsd(psdBuffer({ width: 2, height: 2 }));

    expectAllLive(2, { width: 2, height: 2 });
    const bitmaps = Object.values(first.layers).map((layer) => layer.bitmap as HTMLCanvasElement);
    bitmaps.forEach((bitmap, index) => expect(bitmap).toBe(created[index]));
    expect(first.size).toEqual({ width: 2, height: 2 });
    expect(Object.values(first.layers).map((layer) => [layer.pos, layer.name])).toEqual([
      [{ x: 0, y: 0, width: 2, height: 2 }, 'Lower'],
      [{ x: 0, y: 0, width: 2, height: 2 }, 'Upper'],
    ]);
    expect(bitmaps.map(readPixels)).toEqual([[...pixelData(10).data], [...pixelData(100).data]]);

    twoLeaves();
    const second = await loadPsd(psdBuffer({ width: 2, height: 2 }));
    expectAllLive(4, { width: 2, height: 2 });
    const own = Object.values(second.layers).map((layer) => layer.bitmap as HTMLCanvasElement);
    own.forEach((bitmap, index) => expect(bitmap).toBe(created[2 + index]));
    expect(own.map(readPixels)).toEqual([[...pixelData(10).data], [...pixelData(100).data]]);
  });

  it('leaves the composite fallback canvas live with its exact pixels', async () => {
    compositeOnly();

    const result = await loadPsd(psdBuffer({ width: 2, height: 2 }));

    expectAllLive(1, { width: 2, height: 2 });
    const [only] = Object.values(result.layers);
    expect(only!.bitmap).toBe(created[0]);
    expect([only!.pos, result.size]).toEqual([
      { x: 0, y: 0, width: 2, height: 2 },
      { width: 2, height: 2 },
    ]);
    expect(readPixels(created[0]!)).toEqual([...pixelData(50).data]);
    expect(result.warnings).toContain('No leaf layers; imported the flattened composite image.');
  });
});

describe('loadPsd retires every canvas it acquired when it fails', () => {
  const second: Step[] = ['dimension', 'getContext', 'createImageData', 'putImageData'];

  it.each(second)(
    'when the second leaf canvas fails at %s: both canvases are retired and nothing is returned',
    async (step) => {
      twoLeaves();
      const error = new Error(`second leaf ${step}`);
      fault = { canvas: 1, step, error: step === 'getContext' ? null : error };

      await expect(loadPsd(psdBuffer({ width: 2, height: 2 }))).rejects.toThrow(
        step === 'getContext' ? 'PSD requires a 2D canvas context' : `second leaf ${step}`
      );

      expectAllRetired(2);
    }
  );

  it('when the first leaf canvas fails, only that one was acquired and only that one is retired', async () => {
    twoLeaves();
    fault = { canvas: 0, step: 'putImageData', error: new Error('first leaf') };

    await expect(loadPsd(psdBuffer({ width: 2, height: 2 }))).rejects.toThrow('first leaf');

    expectAllRetired(1);
  });

  it('when a later leaf is refused before it has a canvas, the earlier canvas is retired', async () => {
    readPsd.mockReturnValue({
      width: 2,
      height: 2,
      children: [leaf('Lower', 10), { name: 'Inverted', left: 10, top: 0, right: 2, bottom: 2 }],
    });

    await expect(loadPsd(psdBuffer({ width: 2, height: 2 }))).rejects.toThrow('Invalid PSD layer dimensions: Inverted');

    expectAllRetired(1);
  });

  it('when the composite fallback fails after its canvas exists, that canvas is retired', async () => {
    compositeOnly();
    fault = { canvas: 0, step: 'putImageData', error: new Error('composite') };

    await expect(loadPsd(psdBuffer({ width: 2, height: 2 }))).rejects.toThrow('composite');

    expectAllRetired(1);
  });

  it('when something fails after the last canvas was made, all of them are retired', async () => {
    const error = new Error('resolution unreadable');
    readPsd.mockReturnValue({
      width: 2,
      height: 2,
      children: [leaf('Lower', 10), leaf('Upper', 100)],
      imageResources: {
        get resolutionInfo() {
          throw error;
        },
      },
    });

    await expect(loadPsd(psdBuffer({ width: 2, height: 2 }))).rejects.toBe(error);

    expectAllRetired(2);
  });

  it('rethrows the exact value that failed, and a reset that also fails changes nothing about it', async () => {
    twoLeaves();
    const thrown = Symbol('putImageData refused');
    fault = { canvas: 1, step: 'putImageData', error: thrown };
    resetRefused = true;
    const logged = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn')];
    spies.push(...logged);
    logged.forEach((spy) => spy.mockImplementation(() => undefined));

    await expect(loadPsd(psdBuffer({ width: 2, height: 2 }))).rejects.toBe(thrown);

    // Each canvas was still asked on both sides, although the first side of each refused.
    expect(created).toHaveLength(2);
    for (const canvas of created) expect(resetsOf(canvas)).toEqual({ width: 1, height: 1 });
    expect(logged.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
  });
});

describe('loadPsd that is refused before it decodes allocates nothing', () => {
  it('stops at the superseded check before the codec runs', async () => {
    twoLeaves();

    await expect(loadPsd(psdBuffer({ width: 2, height: 2 }), { isWanted: () => false })).rejects.toThrow(
      'The PSD load was superseded before it was decoded'
    );

    expect(readPsd).not.toHaveBeenCalled();
    expect(created).toHaveLength(0);
  });
});
