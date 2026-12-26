import type { BitmapSource } from '../../contexts/general-types.ts';

/**
 * A stand-in `OffscreenCanvas` for tests of cleanup after a failure: the browser can refuse to resize a canvas, a
 * context can be missing, and a draw or a readback can fail. Which canvas it happens to is named by its position in
 * the order the code under test creates them (`index`), through the shared `refusals` plan. It ignores what is drawn,
 * so it says nothing about pixels; the tests of the pixels use `pixelCanvas.ts`. The arguments of `getContext` and the
 * smoothing settings written to the context are not recorded or asserted.
 *
 * Install it with `vi.stubGlobal('OffscreenCanvas', RefusableCanvas)` and call `resetRefusals()` before each test.
 */
export type Refusals = {
  widthResetRefused: Set<number>;
  heightResetRefused: Set<number>;
  drawRefused: Set<number>;
  noContext: Set<number>;
  readbackRefused: boolean;
  /** The readback has a visible pixel in it, instead of none. */
  readbackFindsPixel: boolean;
};

export const refusals: Refusals = {
  widthResetRefused: new Set(),
  heightResetRefused: new Set(),
  drawRefused: new Set(),
  noContext: new Set(),
  readbackRefused: false,
  readbackFindsPixel: false,
};

/** Forgets every refusal and every canvas made so far. */
export function resetRefusals(): void {
  refusals.widthResetRefused.clear();
  refusals.heightResetRefused.clear();
  refusals.drawRefused.clear();
  refusals.noContext.clear();
  refusals.readbackRefused = false;
  refusals.readbackFindsPixel = false;
  RefusableCanvas.made = [];
}

export class RefusableCanvas {
  /** The canvases made since the last `resetRefusals`, in order. */
  static made: RefusableCanvas[] = [];

  readonly index: number;
  /** Every value written to `width` and to `height`, refused or not. */
  readonly widthWrites: number[] = [];
  readonly heightWrites: number[] = [];
  private currentWidth: number;
  private currentHeight: number;

  constructor(width: number, height: number) {
    this.currentWidth = width;
    this.currentHeight = height;
    this.index = RefusableCanvas.made.length;
    RefusableCanvas.made.push(this);
  }

  get width(): number {
    return this.currentWidth;
  }

  set width(value: number) {
    this.widthWrites.push(value);
    if (refusals.widthResetRefused.has(this.index)) throw new Error(`width reset refused on canvas ${this.index}`);
    this.currentWidth = value;
  }

  get height(): number {
    return this.currentHeight;
  }

  set height(value: number) {
    this.heightWrites.push(value);
    if (refusals.heightResetRefused.has(this.index)) throw new Error(`height reset refused on canvas ${this.index}`);
    this.currentHeight = value;
  }

  getContext() {
    if (refusals.noContext.has(this.index)) return null;
    return {
      imageSmoothingEnabled: true,
      imageSmoothingQuality: 'low',
      drawImage: () => {
        if (refusals.drawRefused.has(this.index)) throw new Error('draw refused');
      },
      getImageData: (_x: number, _y: number, width: number, height: number) => {
        if (refusals.readbackRefused) throw new Error('readback refused');
        const data = new Uint8ClampedArray(width * height * 4);
        if (refusals.readbackFindsPixel) data[3] = 255;
        return { data };
      },
    };
  }
}

/**
 * A raster that belongs to someone else, a layer's own: it reads as `width` by `height`, and any attempt to resize it
 * is recorded in `writes` and has no effect.
 */
export function borrowedRaster(width: number, height: number) {
  const writes: string[] = [];
  const source = {
    get width() {
      return width;
    },
    set width(_value: number) {
      writes.push('width');
    },
    get height() {
      return height;
    },
    set height(_value: number) {
      writes.push('height');
    },
  };
  return { source: source as unknown as BitmapSource, writes };
}
