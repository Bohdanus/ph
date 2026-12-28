import { afterEach, describe, expect, it, vi } from 'vitest';

import { correctRedEyePixels, RED_EYE_MAX_PIXELS, redEye, type RedEyeToolArgs } from '../redEye.ts';

// PEWORK-564 gaps the first round left open: the registered processor (what history replay actually runs), the exact
// `red === max(green, blue)` invariant the code documents, and the Darken Amount / threshold / limit edges.

type Rgba = [number, number, number, number];

const imageWithPixels = (width: number, height: number, pixels: Record<number, Rgba>) => {
  const image = { width, height, data: new Uint8ClampedArray(width * height * 4) };
  for (const [index, rgba] of Object.entries(pixels)) image.data.set(rgba, Number(index) * 4);
  return image;
};

/** A 4300 x 4300 image and the pixels of the disc a pupil size of 100 searches; the caller paints as many as it needs. */
const largeRedRegion = () => {
  const size = 4300;
  const radius = Math.round(size * 0.03);
  const centre = size / 2;
  const data = new Uint8ClampedArray(size * size * 4);
  const disc: number[] = [];
  for (let dy = -radius; dy <= radius; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      if (dx * dx + dy * dy <= radius * radius) disc.push((centre + dy) * size + centre + dx);
    }
  }
  return { size, centre, data, disc, image: { width: size, height: size, data } };
};

/** What a canvas gives back for `getImageData(x, y, width, height)`: that rectangle of the raster, as its own image. */
const rectangleOf = (
  raster: { width: number; data: Uint8ClampedArray },
  x: number,
  y: number,
  w: number,
  h: number
) => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row += 1) {
    const from = ((y + row) * raster.width + x) * 4;
    data.set(raster.data.subarray(from, from + w * 4), row * w * 4);
  }
  return { width: w, height: h, data };
};

const correct = (rgba: Rgba, darken: number, algorithm?: number) => {
  const image = imageWithPixels(3, 3, { 4: rgba });
  const result = correctRedEyePixels(image, { x: 1, y: 1 }, 50, darken, algorithm);
  return { result, pixel: [...image.data.slice(16, 20)] };
};

describe('the registered red-eye processor replays the recorded arithmetic (PEWORK-564)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** A 3x3 canvas holding one pixel at the centre; records what the processor writes back. */
  const runProcessor = (args: Partial<RedEyeToolArgs> & Pick<RedEyeToolArgs, 'darkenAmount'>, rgba: Rgba) => {
    const source = new Uint8ClampedArray(3 * 3 * 4);
    source.set(rgba, 4 * 4);
    const written: Uint8ClampedArray[] = [];
    const canvases: StubCanvas[] = [];
    class StubCanvas {
      readonly width: number;
      readonly height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        canvases.push(this);
      }
      getContext() {
        return {
          drawImage: vi.fn(),
          getImageData: () => ({ width: this.width, height: this.height, data: new Uint8ClampedArray(source) }),
          putImageData: (image: { data: Uint8ClampedArray }) => {
            written.push(new Uint8ClampedArray(image.data));
          },
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', StubCanvas as unknown as typeof OffscreenCanvas);
    const bitmap = { width: 3, height: 3 } as ImageBitmap;
    const [output] = redEye({ size: { width: 3, height: 3 }, bitmap })({
      toolName: 'red-eye',
      pupilSize: 50,
      point: { x: 1, y: 1 },
      ...args,
    } as RedEyeToolArgs);
    return {
      output,
      bitmap,
      canvas: canvases[0],
      center: written[0] ? [...written[0].slice(16, 20)] : null,
      writes: written.length,
    };
  };

  it('replays an operation recorded without a discriminator with the legacy arithmetic', () => {
    expect(runProcessor({ darkenAmount: 100 }, [200, 80, 40, 255]).center).toEqual([80, 0, 0, 255]);
    expect(runProcessor({ darkenAmount: 0 }, [200, 80, 40, 255]).center).toEqual([80, 80, 40, 255]);
  });

  it('replays an operation recorded with algorithm 2 with the darkened red', () => {
    expect(runProcessor({ darkenAmount: 100, algorithm: 2 }, [200, 80, 40, 255]).center).toEqual([0, 0, 0, 255]);
    const { center, output, canvas } = runProcessor({ darkenAmount: 50, algorithm: 2 }, [200, 80, 40, 255]);
    expect(center).toEqual([40, 40, 20, 255]);
    expect(output).toBe(canvas);
    expect(canvas).toMatchObject({ width: 3, height: 3 });
  });

  it('reads Pupil Size and Darken Amount from their own fields', () => {
    // Swapped, this would darken by 0% and read a pupil size of 100.
    expect(runProcessor({ pupilSize: 0, darkenAmount: 100, algorithm: 2 }, [200, 80, 40, 255]).center).toEqual([
      0, 0, 0, 255,
    ]);
  });

  it('returns the source bitmap untouched when there is nothing red to correct', () => {
    const { output, bitmap, canvas, writes } = runProcessor({ darkenAmount: 100, algorithm: 2 }, [80, 70, 65, 255]);
    expect(output).toBe(bitmap);
    expect(writes).toBe(0);
    expect(canvas).toMatchObject({ width: 0, height: 0 });
    expect(bitmap).toMatchObject({ width: 3, height: 3 });
  });

  it('retires the private result and names the limit when the red region is too large', () => {
    const { size, centre, data, disc, image } = largeRedRegion();
    for (const index of disc.slice(0, RED_EYE_MAX_PIXELS + 1)) data.set([200, 80, 40, 255], index * 4);
    const putImageData = vi.fn();
    const canvas = {
      width: size,
      height: size,
      getContext: () => ({
        drawImage: vi.fn(),
        getImageData: (x: number, y: number, w: number, h: number) => rectangleOf(image, x, y, w, h),
        putImageData,
      }),
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      vi.fn(function () {
        return canvas;
      })
    );
    const bitmap = { width: size, height: size, close: vi.fn() } as unknown as ImageBitmap;

    expect(() =>
      redEye({ size: { width: size, height: size }, bitmap })({
        toolName: 'red-eye',
        point: { x: centre, y: centre },
        pupilSize: 100,
        darkenAmount: 100,
        algorithm: 2,
      })
    ).toThrow(`Red Eye region exceeds ${RED_EYE_MAX_PIXELS} pixels`);

    expect(putImageData).not.toHaveBeenCalled();
    expect(canvas).toMatchObject({ width: 0, height: 0 });
    expect(bitmap).toMatchObject({ width: size, height: size });
    expect(bitmap.close).not.toHaveBeenCalled();
  });

  it.each(['context', 'draw', 'readback', 'writeback'] as const)(
    'retires the private result and preserves the %s fault',
    (stage) => {
      const fault = Symbol(stage);
      const fail = () => {
        throw fault;
      };
      const canvas = {
        width: 3,
        height: 3,
        getContext:
          stage === 'context'
            ? fail
            : () => ({
                drawImage: stage === 'draw' ? fail : vi.fn(),
                getImageData: stage === 'readback' ? fail : () => imageWithPixels(3, 3, { 4: [200, 80, 40, 255] }),
                putImageData: stage === 'writeback' ? fail : vi.fn(),
              }),
      };
      vi.stubGlobal(
        'OffscreenCanvas',
        vi.fn(function () {
          return canvas;
        })
      );
      const bitmap = { width: 3, height: 3, close: vi.fn() } as unknown as ImageBitmap;
      let caught: unknown;
      try {
        redEye({ size: { width: 3, height: 3 }, bitmap })({
          toolName: 'red-eye',
          point: { x: 1, y: 1 },
          pupilSize: 50,
          darkenAmount: 50,
          algorithm: 2,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBe(fault);
      expect(canvas).toMatchObject({ width: 0, height: 0 });
      expect(bitmap).toMatchObject({ width: 3, height: 3 });
      expect(bitmap.close).not.toHaveBeenCalled();
    }
  );
});

describe('algorithm 2 keeps red exactly equal to max(green, blue) (PEWORK-564)', () => {
  it('holds on every rounding tie and for blue-dominant and green-dominant pixels alike', () => {
    // Odd values at 50% are exact .5 ties; floor/ceil/unrounded red would fall one level off green/blue.
    for (let green = 0; green <= 30; green += 1) {
      for (let blue = 0; blue <= 30; blue += 1) {
        for (const darken of [0, 25, 50, 75, 100]) {
          const { pixel } = correct([255, green, blue, 255], darken, 2);
          expect(pixel[0], `g=${green} b=${blue} darken=${darken}`).toBe(Math.max(pixel[1]!, pixel[2]!));
        }
      }
    }
  });
});

describe('Darken Amount and acceptance edges (PEWORK-564)', () => {
  it('treats a non-finite, negative or over-100 Darken Amount as 0 or 100 for both arithmetics', () => {
    for (const darken of [Number.NaN, -10, Number.NEGATIVE_INFINITY]) {
      expect(correct([200, 80, 40, 255], darken).pixel).toEqual([80, 80, 40, 255]);
      expect(correct([200, 80, 40, 255], darken, 2).pixel).toEqual([80, 80, 40, 255]);
    }
    expect(correct([200, 80, 40, 255], 150).pixel).toEqual([80, 0, 0, 255]);
    expect(correct([200, 80, 40, 255], 150, 2).pixel).toEqual([0, 0, 0, 255]);
  });

  it('accepts red 40 with dominance 24 and refuses red 39 or dominance 23', () => {
    expect(correct([40, 16, 0, 255], 100, 2).result.status).toBe('changed');
    expect(correct([40, 16, 16, 255], 100, 2).result.status).toBe('changed');
    expect(correct([39, 0, 0, 255], 100, 2).result.status).toBe('unchanged');
    expect(correct([60, 37, 0, 255], 100, 2).result.status).toBe('unchanged');
    expect(correct([61, 37, 0, 255], 100, 2).result.status).toBe('changed');
  });

  it('refuses at 50,001 connected red pixels and corrects exactly 50,000, for both arithmetics', () => {
    const { centre, data, disc, image } = largeRedRegion();
    expect(disc.length).toBeGreaterThan(RED_EYE_MAX_PIXELS + 1);
    for (const index of disc.slice(0, RED_EYE_MAX_PIXELS + 1)) data.set([200, 80, 40, 255], index * 4);
    const point = { x: centre, y: centre };

    for (const algorithm of [undefined, 2]) {
      expect(correctRedEyePixels(image, point, 100, 100, algorithm)).toEqual({ status: 'too-large', pixelsChanged: 0 });
    }
    // Remove the last pixel of the row-major prefix: 50,000 remain, still one connected region.
    data.fill(0, disc[RED_EYE_MAX_PIXELS]! * 4, disc[RED_EYE_MAX_PIXELS]! * 4 + 4);
    expect(correctRedEyePixels(image, point, 100, 100, 2)).toEqual({
      status: 'changed',
      pixelsChanged: RED_EYE_MAX_PIXELS,
    });
  });
});
