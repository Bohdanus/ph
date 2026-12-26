import { vi } from 'vitest';

import { PixelContext } from './pixelCanvas.ts';

/** Sub-samples per pixel axis. A straight edge on a multiple of 1/8 px gets its exact area coverage. */
const SAMPLES = 8;

/** A test that reaches this size has missed a refusal; failing here beats exhausting the machine. */
const MAX_TEST_PIXELS = 1_000_000;

type PathPoint = { x: number; y: number };

const crossesRightOf = (contour: PathPoint[], x: number, y: number): boolean => {
  let inside = false;
  for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
    const a = contour[i];
    const b = contour[j];
    if (a.y > y !== b.y > y && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
};

/**
 * `PixelContext` with a real, anti-aliased path `fill()`, which the shared double only records.
 *
 * The fill is even-odd for every call, so it matches the browser for one simple contour and for an
 * explicit `'evenodd'` fill. `clip()` stays unmodelled: do not compare pixels drawn through a clip.
 */
class PathPixelContext extends PixelContext {
  private contours: PathPoint[][] = [];

  override beginPath(): void {
    this.contours = [];
  }

  override moveTo(...[x, y]: number[]): void {
    this.contours.push([{ x, y }]);
  }

  override lineTo(...[x, y]: number[]): void {
    this.contours.at(-1)?.push({ x, y });
  }

  override fill(): void {
    for (let y = 0; y < this.height; y += 1) {
      for (let x = 0; x < this.width; x += 1) {
        let hits = 0;
        for (let sample = 0; sample < SAMPLES * SAMPLES; sample += 1) {
          const sampleX = x + ((sample % SAMPLES) + 0.5) / SAMPLES;
          const sampleY = y + (Math.floor(sample / SAMPLES) + 0.5) / SAMPLES;
          const crossings = this.contours.filter((contour) => crossesRightOf(contour, sampleX, sampleY)).length;
          if (crossings % 2 === 1) hits += 1;
        }
        this.pixels[(y * this.width + x) * 4 + 3] = Math.round((hits / (SAMPLES * SAMPLES)) * 255);
      }
    }
  }
}

export class PathPixelCanvas {
  /** Every canvas built since the last `stubPathPixelCanvas()`, in allocation order. */
  static constructed: PathPixelCanvas[] = [];
  readonly width: number;
  readonly height: number;
  private readonly ctx: PathPixelContext;

  constructor(width: number, height: number) {
    if (width * height > MAX_TEST_PIXELS)
      throw new Error(`PathPixelCanvas: ${width}x${height} is too large for a test`);
    this.width = width;
    this.height = height;
    this.ctx = new PathPixelContext(width, height);
    PathPixelCanvas.constructed.push(this);
  }

  get pixels(): Uint8ClampedArray {
    return this.ctx.pixels;
  }

  getContext(): PathPixelContext {
    return this.ctx;
  }

  getAttribute(): null {
    return null;
  }
}

export const stubPathPixelCanvas = () => {
  PathPixelCanvas.constructed = [];
  vi.stubGlobal('OffscreenCanvas', PathPixelCanvas as unknown as typeof OffscreenCanvas);
};
