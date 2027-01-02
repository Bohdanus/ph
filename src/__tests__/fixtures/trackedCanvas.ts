import { vi } from 'vitest';
import { PixelOffscreenCanvas } from './pixelCanvas.ts';

/**
 * An `OffscreenCanvas` double that behaves like a real one in the two ways a release test needs, and records the rest.
 *
 * - Assigning `width` or `height` discards the pixels, as a browser does, so a read made AFTER the surface was given
 *   back returns transparent black instead of the picture. The plain pixel double keeps its buffer across a resize and
 *   cannot tell the two orders apart.
 * - Every use of a surface that was already given back (context, draw into it, read from it, draw it into another) is
 *   written down as a use after release.
 */
export type CanvasEvent = { seq: number; kind: string };

export type CanvasFaults = {
  /** The nth canvas made since installing (0-based) answers `null` for its 2d context. */
  nullContextAt?: number;
  /** The canvas has a context without `getImageData`, as a reduced environment does. */
  withoutGetImageData?: boolean;
  /** Assigning `width` or `height` throws. */
  throwOnResize?: boolean;
  /** Assigning zero dimensions silently leaves the physical surface unchanged. */
  ignoreZeroResize?: boolean;
  /** The constructor throws, as a surface over the platform limit does. */
  throwOnConstruct?: boolean;
};

let sequence = 0;
const made: TrackedCanvas[] = [];
let faults: CanvasFaults = {};

export class TrackedCanvas extends PixelOffscreenCanvas {
  readonly events: CanvasEvent[] = [];
  readonly index: number;
  readonly constructedAs: readonly [number, number];
  released = false;

  constructor(width: number, height: number) {
    if (faults.throwOnConstruct) throw new RangeError('The canvas is too large');
    super(width, height);
    this.index = made.length;
    this.constructedAs = [width, height];
    made.push(this);
    let currentWidth = this.width;
    let currentHeight = this.height;
    const drop = () => {
      this.released = currentWidth === 0 || currentHeight === 0;
      this.ctx.pixels = new Uint8ClampedArray(this.ctx.pixels.length);
    };
    Object.defineProperty(this, 'width', {
      configurable: true,
      get: () => currentWidth,
      set: (value: number) => {
        this.record(`set-width:${value}`);
        if (faults.throwOnResize) throw new Error('The canvas cannot be resized');
        if (faults.ignoreZeroResize && value === 0) return;
        currentWidth = value;
        drop();
      },
    });
    Object.defineProperty(this, 'height', {
      configurable: true,
      get: () => currentHeight,
      set: (value: number) => {
        this.record(`set-height:${value}`);
        if (faults.throwOnResize) throw new Error('The canvas cannot be resized');
        if (faults.ignoreZeroResize && value === 0) return;
        currentHeight = value;
        drop();
      },
    });
    const context = this.ctx;
    const read = context.getImageData.bind(context);
    context.getImageData = (...args: Parameters<typeof read>) => {
      if (this.released) this.record('use-after-release:read');
      this.record('read');
      return read(...args);
    };
    if (faults.withoutGetImageData) (context as unknown as { getImageData?: unknown }).getImageData = undefined;
    const draw = context.drawImage.bind(context) as (...args: unknown[]) => void;
    (context as unknown as { drawImage: (...args: unknown[]) => void }).drawImage = (source: unknown, ...rest) => {
      if (this.released) this.record('use-after-release:draw-into');
      if (source instanceof TrackedCanvas) {
        if (source.released) this.record('use-after-release:draw-from');
        source.record('draw-from');
      }
      this.record('draw');
      draw(source, ...rest);
    };
  }

  record(kind: string) {
    this.events.push({ seq: ++sequence, kind });
  }

  getContext() {
    if (this.released) this.record('use-after-release:context');
    if (this.index === faults.nullContextAt) return null as never;
    return super.getContext();
  }
}

/** Replaces the global `OffscreenCanvas` and starts a fresh list; `vi.unstubAllGlobals()` undoes it. */
export const installTrackedCanvas = (nextFaults: CanvasFaults = {}): readonly TrackedCanvas[] => {
  made.length = 0;
  faults = nextFaults;
  vi.stubGlobal('OffscreenCanvas', TrackedCanvas as unknown as typeof OffscreenCanvas);
  return made;
};

/** Changes the faults for the canvases made from now on, keeping the list. */
export const setCanvasFaults = (nextFaults: CanvasFaults) => {
  faults = nextFaults;
};

const isRelease = (kind: string) => kind === 'set-width:0' || kind === 'set-height:0';

/** How many times each side was set to 0, as `1w/1h`. A surface given back exactly once reads `1w/1h`. */
export const zeroings = (canvas: TrackedCanvas): string =>
  `${canvas.events.filter(({ kind }) => kind === 'set-width:0').length}w/${canvas.events.filter(({ kind }) => kind === 'set-height:0').length}h`;

/** Whether every release came after the last read or draw of the canvas, itself included as a source. */
export const releasedAfterLastUse = (canvas: TrackedCanvas): boolean => {
  const uses = canvas.events.filter(({ kind }) => !isRelease(kind) && !kind.startsWith('use-after-release'));
  const lastUse = Math.max(0, ...uses.map(({ seq }) => seq));
  return canvas.events.filter(({ kind }) => isRelease(kind)).every(({ seq }) => seq > lastUse);
};

/** Every use of a surface after it was given back, over all the canvases. */
export const usesAfterRelease = (canvases: readonly TrackedCanvas[]): string[] =>
  canvases.flatMap((canvas) =>
    canvas.events
      .filter(({ kind }) => kind.startsWith('use-after-release'))
      .map(({ kind }) => `#${canvas.index} ${kind}`)
  );
