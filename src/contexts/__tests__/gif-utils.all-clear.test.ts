import { applyPalette, quantize } from 'gifenc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeGif, visiblePixelSample } from '../gif-utils.ts';
import { decodeIndices, graphicControl, imageBlock, parseGif } from './fixtures/gif-reader.ts';

/** PEWORK-2327: a frame with no visible pixel is written without training a palette or matching pixels to it. */

vi.mock('gifenc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('gifenc')>();
  return { ...actual, quantize: vi.fn(actual.quantize), applyPalette: vi.fn(actual.applyPalette) };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(quantize).mockClear();
  vi.mocked(applyPalette).mockClear();
});

async function encode(width: number, height: number, data: Uint8ClampedArray, sampleCap?: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    getImageData: () => ({ data, width, height }),
  } as unknown as CanvasRenderingContext2D);
  const blob = await encodeGif(canvas, sampleCap);
  return parseGif(new Uint8Array(await blob.arrayBuffer()));
}

/** Varied hidden colour under alpha 0..127. */
const hidden = (pixels: number) =>
  Uint8ClampedArray.from({ length: pixels * 4 }, (_, i) => (i % 4 === 3 ? (i * 7) % 128 : (i * 53) % 256));

describe('GIF export of a frame with no visible pixel', () => {
  it.each([
    [1, 1],
    [1, 7],
    [7, 1],
    [13, 11],
  ])('writes %i x %i as the transparent slot alone, training nothing', async (width, height) => {
    const data = hidden(width * height);
    const before = data.slice();

    const gif = await encode(width, height, data);

    const image = imageBlock(gif);
    expect([image.width, image.height]).toEqual([width, height]);
    expect(graphicControl(gif).transparentIndex).toBe(0);
    expect(graphicControl(gif).packed & 0x01).toBe(0x01);
    expect(gif.globalColorTable).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
    expect([...decodeIndices(image)]).toEqual(new Array(width * height).fill(0));
    expect(quantize).not.toHaveBeenCalled();
    expect(applyPalette).not.toHaveBeenCalled();
    expect(data).toEqual(before);
  });

  it.each([0, 71, 142])('trains and matches as before when pixel %i alone is visible', async (pixel) => {
    const data = hidden(143);
    data.set([200, 40, 10, 128], pixel * 4);

    const gif = await encode(13, 11, data);

    const indices = [...decodeIndices(imageBlock(gif))];
    expect(indices.flatMap((value, at) => (value === 0 ? [] : [at]))).toEqual([pixel]);
    expect(quantize).toHaveBeenCalledOnce();
    expect(applyPalette).toHaveBeenCalledOnce();
  });

  it.each([1, 5, 1000])('answers the same for a sample cap of %i', async (cap) => {
    const gif = await encode(13, 11, hidden(143), cap);

    expect([...decodeIndices(imageBlock(gif))]).toEqual(new Array(143).fill(0));
    expect(quantize).not.toHaveBeenCalled();
  });

  it('still refuses a sample cap that is not a positive integer', async () => {
    await expect(encode(2, 2, hidden(4), 0)).rejects.toThrow(RangeError);
  });

  it('keeps handing the frame itself out of the exported sampler', () => {
    const data = hidden(9);
    expect(visiblePixelSample(data)).toBe(data);
  });
});
