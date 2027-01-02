import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeGif, visiblePixelSample } from '../gif-utils.ts';

import { decodeIndices, graphicControl, imageBlock, parseGif, type GifBlock } from './fixtures/gif-reader.ts';

// The real library; each encoder is only watched, so a case can see which of its outputs was read.
const encoders = vi.hoisted(() => [] as Array<{ bytes: () => Uint8Array; bytesView: () => Uint8Array }>);
vi.mock('gifenc', async (importOriginal) => {
  const actual = await importOriginal<typeof import('gifenc')>();
  return {
    ...actual,
    GIFEncoder: () => {
      const encoder = actual.GIFEncoder();
      vi.spyOn(encoder, 'bytes');
      encoders.push(encoder);
      return encoder;
    },
  };
});

async function encodeBytes(width: number, height: number, data: Uint8ClampedArray, sampleCap?: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  vi.spyOn(canvas, 'getContext').mockReturnValue({
    getImageData: vi.fn(() => ({ data, width, height })),
  } as unknown as CanvasRenderingContext2D);
  const blob = await encodeGif(canvas, sampleCap);
  return new Uint8Array(await blob.arrayBuffer());
}

async function encode(width: number, height: number, data: Uint8ClampedArray, sampleCap?: number) {
  return parseGif(await encodeBytes(width, height, data, sampleCap));
}

// MurmurHash3's 32-bit finaliser, written from its published constants (not from gif-utils.ts).
function fmix32(value: number): number {
  let h = value >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h = (h ^ (h >>> 13)) >>> 0;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

/** Visible indices the bounded sampler must keep: every one up to the cap, else one per block of ceil(visible / cap). */
function expectedPicks(visible: number, cap: number): number[] {
  const block = Math.ceil(visible / cap);
  const picks: number[] = [];
  for (let start = 0, blockIndex = 0; start < visible; start += block, blockIndex += 1) {
    picks.push(start + (fmix32(blockIndex) % Math.min(block, visible - start)));
  }
  return picks;
}

/** Visible pixel n carries n in its colour channels; discarded noise pixels are put after every `noiseEvery` visible ones. */
function indexedFrame(visible: number, noiseEvery = 0): Uint8ClampedArray {
  const noise = noiseEvery > 0 ? Math.floor(visible / noiseEvery) + 1 : 1;
  const data = new Uint8ClampedArray((visible + noise) * 4);
  let pixel = 0;
  const pushNoise = () => {
    // Alpha cycles through 0..127 (all at or below the cutoff); the colour is arbitrary.
    const offset = pixel * 4;
    data[offset] = (pixel * 37) & 255;
    data[offset + 1] = (pixel * 91) & 255;
    data[offset + 2] = (pixel * 13) & 255;
    data[offset + 3] = pixel & 127;
    pixel += 1;
  };
  for (let index = 0; index < visible; index += 1) {
    if (noiseEvery > 0 && index % noiseEvery === 0) pushNoise();
    const offset = pixel * 4;
    data[offset] = index & 255;
    data[offset + 1] = (index >> 8) & 255;
    data[offset + 2] = index >> 16;
    data[offset + 3] = 128 + (index % 128);
    pixel += 1;
  }
  while (pixel * 4 < data.length) pushNoise();
  return data;
}

const visibleIndexAt = (sample: Uint8ClampedArray, position: number) =>
  sample[position * 4] | (sample[position * 4 + 1] << 8) | (sample[position * 4 + 2] << 16);
const sampledIndices = (sample: Uint8ClampedArray) =>
  Array.from({ length: sample.length / 4 }, (_, position) => visibleIndexAt(sample, position));
/** Positions where a (large) sample differs from the oracle; a count, so a failure does not diff millions of entries. */
function pickMismatches(sample: Uint8ClampedArray, visible: number, cap: number) {
  const picks = expectedPicks(visible, cap);
  let mismatches = Math.abs(picks.length - sample.length / 4);
  for (let position = 0; position < Math.min(picks.length, sample.length / 4); position += 1) {
    if (visibleIndexAt(sample, position) !== picks[position]) mismatches += 1;
  }
  return mismatches;
}

function gradient(width: number, height: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < width * height; index++) {
    data[index * 4] = (index * 53) % 256;
    data[index * 4 + 1] = (index * 101 + 7) % 256;
    data[index * 4 + 2] = (index * 199 + 29) % 256;
    data[index * 4 + 3] = 255;
  }
  return data;
}

describe('GIF encoding', () => {
  it('encodes a canvas as a valid single-frame GIF with the expected signature', async () => {
    const context = {
      getImageData: vi.fn(() => ({
        data: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]),
        width: 2,
        height: 1,
      })),
    };
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);

    const blob = await encodeGif(canvas);
    const bytes = new Uint8Array(await blob.arrayBuffer());

    expect(blob.type).toBe('image/gif');
    expect(String.fromCharCode(...bytes.slice(0, 6))).toBe('GIF89a');
    expect(bytes.length).toBeGreaterThan(20);
    expect(bytes.at(0)).toBe(0x47);
    expect(bytes.at(1)).toBe(0x49);
    expect(bytes.at(2)).toBe(0x46);
    expect(bytes.at(3)).toBe(0x38);
    expect(bytes.at(-1)).toBe(0x3b);
  });

  it('writes a logical screen descriptor and a global colour table', async () => {
    const gif = await encode(2, 1, new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]));

    expect(gif.signature).toBe('GIF89a');
    expect([gif.width, gif.height]).toEqual([2, 1]);
    // Global colour table present, 8-bit colour resolution, unsorted.
    expect(gif.packed & 0x80).toBe(0x80);
    expect((gif.packed >> 4) & 0x07).toBe(0b111);
    expect((gif.packed >> 3) & 0x01).toBe(0);
    expect(gif.backgroundIndex).toBe(0);
    expect(gif.aspectRatio).toBe(0);
    expect(gif.globalColorTable).toHaveLength(2);
    // The quantizer's entry order is an implementation detail; the palette contents are not.
    expect(new Set(gif.globalColorTable.map((color) => color.join(',')))).toEqual(new Set(['0,255,0', '255,0,0']));
    expect(gif.trailer).toBe(0x3b);
  });

  it('writes exactly one image block with the canvas geometry and a local-table-free descriptor', async () => {
    const gif = await encode(2, 1, new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]));

    const images = gif.blocks.filter((block) => block.kind === 'image');
    expect(images).toHaveLength(1);
    const [image] = images as Extract<GifBlock, { kind: 'image' }>[];
    expect([image.left, image.top, image.width, image.height]).toEqual([0, 0, 2, 1]);
    expect(image.packed & 0x80).toBe(0);
    expect(image.packed & 0x40).toBe(0);
    expect(image.codeSize).toBe(8);
    expect(gif.blocks.some((block) => block.kind === 'application' && block.label === 'NETSCAPE2.0')).toBe(true);
  });

  it('marks an opaque image with the transparency flag cleared', async () => {
    const gif = await encode(2, 1, new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255]));

    const control = gif.blocks.find((block) => block.kind === 'graphic-control') as Extract<
      GifBlock,
      { kind: 'graphic-control' }
    >;
    expect(control.packed & 0x01).toBe(0);
    expect(control.delay).toBe(0);
  });

  it.each([
    { width: 1, height: 1 },
    { width: 1, height: 4 },
    { width: 4, height: 1 },
    { width: 3, height: 2 },
    { width: 6, height: 5 },
  ])('encodes a $width x $height frame with matching screen and image dimensions', async ({ width, height }) => {
    const gif = await encode(width, height, gradient(width, height));

    expect([gif.width, gif.height]).toEqual([width, height]);
    const images = gif.blocks.filter((block) => block.kind === 'image') as Extract<GifBlock, { kind: 'image' }>[];
    expect(images).toHaveLength(1);
    expect([images[0].width, images[0].height]).toEqual([width, height]);
    expect(gif.globalColorTable.length).toBeGreaterThanOrEqual(2);
    expect(gif.globalColorTable.length & (gif.globalColorTable.length - 1)).toBe(0);
    expect(gif.trailer).toBe(0x3b);
  });

  it('switches to a transparency-flagged frame when any pixel is not fully opaque', async () => {
    const gif = await encode(2, 1, new Uint8ClampedArray([0, 0, 0, 0, 255, 0, 0, 255]));

    const control = gif.blocks.find((block) => block.kind === 'graphic-control') as Extract<
      GifBlock,
      { kind: 'graphic-control' }
    >;
    expect(control.packed & 0x01).toBe(0x01);
    // The palette entry the transparent index points at must be the cleared colour so the
    // transparent pixel blends against whatever is behind it.
    expect(gif.globalColorTable[control.transparentIndex]).toEqual([0, 0, 0]);
    expect(gif.globalColorTable).toContainEqual([255, 0, 0]);
  });

  // GIF only has a 1-bit transparency flag, so gifenc's `oneBitAlpha` threshold decides
  // which side of the midpoint a semi-transparent pixel lands on. 127 and below become
  // transparent, 128 and above are written out fully opaque.
  it.each([
    { alpha: 127, transparent: true },
    { alpha: 128, transparent: false },
  ])('rounds a pixel with alpha $alpha to transparent=$transparent', async ({ alpha, transparent }) => {
    const gif = await encode(2, 1, new Uint8ClampedArray([0, 0, 0, alpha, 0, 0, 255, 255]));

    const control = gif.blocks.find((block) => block.kind === 'graphic-control') as Extract<
      GifBlock,
      { kind: 'graphic-control' }
    >;
    expect((control.packed & 0x01) === 0x01).toBe(transparent);
    if (transparent) {
      expect(gif.globalColorTable[control.transparentIndex]).toEqual([0, 0, 0]);
    }
    expect(gif.globalColorTable).toContainEqual([0, 0, 255]);
  });

  it('encodes a fully transparent single pixel without an opaque colour entry', async () => {
    const gif = await encode(1, 1, new Uint8ClampedArray([0, 0, 0, 0]));

    const control = gif.blocks.find((block) => block.kind === 'graphic-control') as Extract<
      GifBlock,
      { kind: 'graphic-control' }
    >;
    expect(control.transparentIndex).toBe(0);
    expect(control.packed & 0x01).toBe(0x01);
    expect(gif.globalColorTable).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
  });
});

// The transparent slot cannot be *found* in the quantised palette: `quantize` merges
// colour bins on RGB alone and only binarises the surviving clusters' mean alpha
// afterwards, so a fully transparent pixel absorbed into an opaque neighbour leaves no
// zero-alpha entry to find and the frame is written opaque — a valid file, a successful
// download, and silent data loss.
describe('GIF transparent palette slot', () => {
  it('keeps the transparent slot for a single fully transparent pixel in a large opaque field', async () => {
    const width = 100;
    const height = 100;
    const data = gradient(width, height);
    const transparentPixel = 4321;
    data[transparentPixel * 4] = 0;
    data[transparentPixel * 4 + 1] = 0;
    data[transparentPixel * 4 + 2] = 0;
    data[transparentPixel * 4 + 3] = 0;

    const gif = await encode(width, height, data);
    const control = graphicControl(gif);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices).toHaveLength(width * height);
    expect(control.packed & 0x01).toBe(0x01);
    expect(control.transparentIndex).toBe(0);
    expect(gif.globalColorTable[control.transparentIndex]).toEqual([0, 0, 0]);
    // Only the genuinely transparent pixel may sit on the reserved slot.
    expect(indices[transparentPixel]).toBe(0);
    expect(indices.filter((entry) => entry === 0)).toHaveLength(1);
    // Reserving the slot must not shift the opaque field onto its neighbour's colour.
    let worstChannelError = 0;
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const color = gif.globalColorTable[indices[pixel]];
      worstChannelError = Math.max(
        worstChannelError,
        Math.abs(color[0] - data[pixel * 4]),
        Math.abs(color[1] - data[pixel * 4 + 1]),
        Math.abs(color[2] - data[pixel * 4 + 2])
      );
    }
    expect(worstChannelError).toBeLessThanOrEqual(32);
  });

  it('forces only pixels at or below the transparency threshold onto the reserved slot', async () => {
    // 127 is the alpha that gifenc's `oneBitAlpha` binarises to transparent, so it is the
    // last value that belongs on the slot; 128 has to keep an opaque entry of its own.
    const width = 4;
    const height = 1;
    const data = new Uint8ClampedArray([255, 255, 255, 0, 255, 255, 255, 127, 255, 255, 255, 128, 0, 0, 0, 255]);

    const gif = await encode(width, height, data);
    const control = graphicControl(gif);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices).toHaveLength(width * height);
    expect(control.packed & 0x01).toBe(0x01);
    expect(control.transparentIndex).toBe(0);
    expect(indices[0]).toBe(0);
    expect(indices[1]).toBe(0);
    expect(indices[2]).not.toBe(0);
    expect(gif.globalColorTable[indices[2]]).toEqual([255, 255, 255]);
    expect(indices[3]).not.toBe(0);
    expect(gif.globalColorTable[indices[3]]).toEqual([0, 0, 0]);
  });

  it('keeps a semi-opaque black pixel off the reserved transparent slot, because the slot is its nearest colour', async () => {
    // The reserved entry is transparent black, so for black at alpha 128 it is a closer RGBA match
    // than any of the opaque colours. Alpha 127 is the last value that belongs on the slot.
    const width = 6;
    const height = 1;
    const data = new Uint8ClampedArray([
      0, 0, 0, 0, 0, 0, 0, 127, 0, 0, 0, 128, 0, 0, 0, 129, 255, 255, 255, 255, 200, 40, 40, 255,
    ]);

    const gif = await encode(width, height, data);
    const control = graphicControl(gif);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices).toHaveLength(width * height);
    expect(control.packed & 0x01).toBe(0x01);
    expect(control.transparentIndex).toBe(0);
    expect(indices[0]).toBe(0);
    expect(indices[1]).toBe(0);
    expect(indices[2]).not.toBe(0);
    expect(indices[3]).not.toBe(0);
    // Quantised RGB is not asserted exactly; what matters is that the pixel stays visible.
    expect(indices[4]).not.toBe(0);
    expect(indices[5]).not.toBe(0);
    expect(indices.filter((entry) => entry === 0)).toHaveLength(2);
  });

  it('writes no transparent-slot index for any pixel above the threshold in a frame full of soft blacks', async () => {
    const width = 16;
    const height = 16;
    const data = gradient(width, height);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4;
      if (pixel % 4 === 0) {
        data[offset] = 0;
        data[offset + 1] = 0;
        data[offset + 2] = 0;
        data[offset + 3] = 128 + (pixel % 120);
      }
    }
    data[3] = 0;
    data[4 * 5 + 3] = 0;

    const gif = await encode(width, height, data);
    const indices = decodeIndices(imageBlock(gif));

    expect(graphicControl(gif).transparentIndex).toBe(0);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      expect(indices[pixel] === 0).toBe(data[pixel * 4 + 3] <= 127);
    }
  });

  it('keeps a fully opaque frame and an all-transparent frame unchanged', async () => {
    const opaque = await encode(4, 4, gradient(4, 4));
    expect(graphicControl(opaque).packed & 0x01).toBe(0);

    const clear = await encode(2, 2, new Uint8ClampedArray(2 * 2 * 4));
    expect(graphicControl(clear).packed & 0x01).toBe(0x01);
    expect(decodeIndices(imageBlock(clear))).toEqual([0, 0, 0, 0]);
  });

  it('spends no palette slot on a frame whose softest pixel is above the threshold', async () => {
    // Nothing here binarises transparent, so the frame stays unflagged and keeps the full
    // colour budget rather than reserving a slot that no pixel points at. The four levels
    // are far enough apart that each survives quantisation exactly.
    const width = 8;
    const height = 8;
    const levels = [64, 128, 192, 255];
    const data = new Uint8ClampedArray(width * height * 4);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const level = levels[pixel % levels.length];
      data[pixel * 4] = level;
      data[pixel * 4 + 1] = level;
      data[pixel * 4 + 2] = level;
      data[pixel * 4 + 3] = 255;
    }
    for (const [pixel, alpha] of [
      [0, 128],
      [1, 200],
      [width, 254],
      [width + 1, 130],
    ] as const) {
      data[pixel * 4] = 255;
      data[pixel * 4 + 1] = 255;
      data[pixel * 4 + 2] = 255;
      data[pixel * 4 + 3] = alpha;
    }

    const gif = await encode(width, height, data);
    const control = graphicControl(gif);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices).toHaveLength(width * height);
    expect(control.packed & 0x01).toBe(0);
    // A reserved fifth entry would pad the table to eight colours; four is the whole set.
    expect(gif.globalColorTable).toEqual([
      [255, 255, 255],
      [64, 64, 64],
      [128, 128, 128],
      [192, 192, 192],
    ]);
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      expect(gif.globalColorTable[indices[pixel]]).toEqual([data[pixel * 4], data[pixel * 4 + 1], data[pixel * 4 + 2]]);
    }
  });
});

describe('GIF opaque palette sampling (PEWORK-1118)', () => {
  it('keeps both colours in a periodic two-colour frame and decodes every source pixel', async () => {
    const pixels = Array.from({ length: 16 }, (_, index) => (index % 2 === 0 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
    const gif = await encode(pixels.length, 1, new Uint8ClampedArray(pixels.flat()), 8);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices.map((index) => gif.globalColorTable[index]).map((color) => color.join(','))).toEqual(
      pixels.map((pixel) => pixel.slice(0, 3).join(','))
    );
  });

  it('quantifies decoded error on a deterministic high-colour adjacent-bin sample', async () => {
    const pixels: number[][] = [];
    // Each pair is distinct in RGBA but shares an RGB565 bin. The 512 bins span 32 red by 16 green values;
    // a cap of 512 picks one member of each pair. The unsampled training baseline has both members of each bin.
    for (let redBin = 0; redBin < 32; redBin += 1) {
      for (let greenBin = 0; greenBin < 16; greenBin += 1) {
        const red = redBin * 8 + 3;
        const green = greenBin * 4 + 1;
        pixels.push([red, green, 23, 255], [red + 1, green, 23, 255]);
      }
    }
    const data = new Uint8ClampedArray(pixels.flat());
    const fullTraining = await encode(pixels.length, 1, data);
    const sampledTraining = await encode(pixels.length, 1, new Uint8ClampedArray(data), 512);
    const decode = (gif: ReturnType<typeof parseGif>) =>
      decodeIndices(imageBlock(gif)).map((index) => gif.globalColorTable[index]);
    const fullPixels = decode(fullTraining);
    const sampledPixels = decode(sampledTraining);
    let differingPixels = 0;
    let totalAbsoluteChannelError = 0;
    let maxChannelError = 0;

    for (let pixel = 0; pixel < fullPixels.length; pixel += 1) {
      let differs = false;
      for (let channel = 0; channel < 3; channel += 1) {
        const error = Math.abs(fullPixels[pixel][channel] - sampledPixels[pixel][channel]);
        totalAbsoluteChannelError += error;
        maxChannelError = Math.max(maxChannelError, error);
        differs ||= error !== 0;
      }
      if (differs) differingPixels += 1;
    }

    // 1,024 distinct RGBA source colours are reduced to 512 training pixels. Against full training, at most 272
    // decoded pixels differ, with a total RGB delta of at most 272 and no channel moving by more than one step.
    expect(differingPixels).toBeLessThanOrEqual(272);
    expect(totalAbsoluteChannelError).toBeLessThanOrEqual(272);
    expect(maxChannelError).toBeLessThanOrEqual(1);
  });

  it('preserves byte-identical output for fully opaque frames within the cap', async () => {
    const data = new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]);

    expect(Array.from(await encodeBytes(4, 1, data))).toEqual(Array.from(await encodeBytes(4, 1, data, 4)));
  });
});

describe('GIF visible-only palette (PEWORK-633)', () => {
  it('does not let discarded pixels take palette entries from the visible colours', async () => {
    const visibleColors = Array.from({ length: 16 }, (_, index) => [index * 17, (15 - index) * 17, 85]);
    const pixels: number[][] = [];
    for (const color of visibleColors) for (let repeat = 0; repeat < 7; repeat += 1) pixels.push([...color, 255]);
    const visible = pixels.length;
    // Every 4-bit RGB bin once, fully transparent: 4096 colours that never reach the output.
    for (let bin = 0; bin < 4096; bin += 1)
      pixels.push([(bin >> 8) * 16 + 8, ((bin >> 4) & 15) * 16 + 8, (bin & 15) * 16 + 8, 0]);
    const gif = await encode(pixels.length, 1, new Uint8ClampedArray(pixels.flat()));
    const indices = decodeIndices(imageBlock(gif));

    for (let pixel = 0; pixel < visible; pixel += 1) {
      expect(gif.globalColorTable[indices[pixel]]).toEqual(pixels[pixel].slice(0, 3));
    }
    for (let pixel = visible; pixel < pixels.length; pixel += 1) expect(indices[pixel]).toBe(0);
  });

  it('gives the same GIF whatever the discarded pixels hold, when the visible pixels are the same', async () => {
    // The card's own A/B shape: two frames whose visible pixels are identical and whose discarded
    // (alpha at or below 127) pixels differ in colour and alpha. The loud frame carries every 4-bit RGB
    // bin among its discarded pixels, enough to crowd a 255-entry palette if they were allowed into it.
    // Discarded pixels only ever land on the reserved slot, so a palette built from visible pixels
    // alone makes the two files byte-identical.
    const visibleColors = Array.from({ length: 40 }, (_, index) => [
      (index * 29) & 255,
      (index * 71) & 255,
      (index * 5) & 255,
    ]);
    const build = (discardedColor: (bin: number) => number[]) => {
      const pixels: number[][] = [];
      for (let index = 0; index < 120; index += 1) pixels.push([...visibleColors[index % visibleColors.length], 255]);
      for (let bin = 0; bin < 4096; bin += 1) pixels.push(discardedColor(bin));
      return new Uint8ClampedArray(pixels.flat());
    };
    const quiet = build(() => [0, 0, 0, 0]);
    const loud = build((bin) => [(bin >> 8) * 16 + 8, ((bin >> 4) & 15) * 16 + 8, (bin & 15) * 16 + 8, bin % 128]);
    expect(quiet).not.toEqual(loud);

    const width = quiet.length / 4;
    const first = await encodeBytes(width, 1, quiet);
    const second = await encodeBytes(width, 1, loud);
    expect(Array.from(second)).toEqual(Array.from(first));
  });

  it('samples visible pixels only, in raster order, and leaves uniform frames untouched', () => {
    const data = new Uint8ClampedArray([1, 1, 1, 255, 9, 9, 9, 0, 2, 2, 2, 128, 8, 8, 8, 127]);
    expect(Array.from(visiblePixelSample(data))).toEqual([1, 1, 1, 255, 2, 2, 2, 128]);
    const opaque = new Uint8ClampedArray([1, 1, 1, 255, 2, 2, 2, 255]);
    expect(visiblePixelSample(opaque)).toBe(opaque);
    const clear = new Uint8ClampedArray([1, 1, 1, 0, 2, 2, 2, 0]);
    expect(visiblePixelSample(clear)).toBe(clear);
  });

  // Four-bit-distinct opaque colours, so each is its own histogram bin and survives quantisation exactly.
  const binColor = (index: number) => [(index & 15) * 17, (index >> 4) * 17, 85];

  it.each([
    { colors: 255, exact: 255 },
    { colors: 256, exact: 254 },
  ])('keeps $colors visible colours beside a pixel at the cutoff: $exact of them exact', async ({ colors, exact }) => {
    const pixels: number[][] = [];
    for (let index = 0; index < colors; index += 1) pixels.push([...binColor(index), 255]);
    // Alpha 127 is the last discarded value. It switches the frame onto the visible-only path, and a
    // sample that counted it as visible would leave one stray all-zero pixel in the quantiser's buffer.
    pixels.push([255, 255, 255, 127]);
    const gif = await encode(pixels.length, 1, new Uint8ClampedArray(pixels.flat()));
    const indices = decodeIndices(imageBlock(gif));

    expect(gif.globalColorTable).toHaveLength(256);
    expect(indices[colors]).toBe(0);
    let matching = 0;
    for (let pixel = 0; pixel < colors; pixel += 1) {
      expect(indices[pixel]).not.toBe(0);
      if (gif.globalColorTable[indices[pixel]].join() === pixels[pixel].slice(0, 3).join()) matching += 1;
    }
    expect(matching).toBe(exact);
  });

  it('takes every visible pixel up to 4 Mi of them and one per block above, never more than 16 MiB', () => {
    // PEWORK-1061 replaced the even stride (every second pixel from the first) with one hashed pick per block; the
    // 4 Mi pixel (16 MiB) ceiling, the block sizes and the exact-length buffer are unchanged.
    const limit = 4_194_304;
    const frame = (visible: number) => indexedFrame(visible);

    const atLimit = visiblePixelSample(frame(limit));
    expect(atLimit.length).toBe(limit * 4);
    expect([visibleIndexAt(atLimit, 1), visibleIndexAt(atLimit, limit - 1)]).toEqual([1, limit - 1]);

    // One visible pixel over: blocks of 2, one pixel from each.
    const over = visiblePixelSample(frame(limit + 1));
    expect(over.length).toBe(Math.ceil((limit + 1) / 2) * 4);
    // gifenc reads the whole backing buffer, not the view, so the buffer must not be longer than the sample.
    expect(over.buffer.byteLength).toBe(over.length);
    expect(pickMismatches(over, limit + 1, limit)).toBe(0);
    // The last block holds a single pixel, so it must be the last visible one.
    expect(visibleIndexAt(over, over.length / 4 - 1)).toBe(limit);

    // 8 Mi visible pixels still fill exactly the 16 MiB bound (blocks of 2); one more steps to blocks of 3.
    expect(visiblePixelSample(frame(2 * limit)).length).toBe(limit * 4);
    const third = visiblePixelSample(frame(2 * limit + 1));
    expect(third.length).toBe(Math.ceil((2 * limit + 1) / 3) * 4);
    expect(third.length).toBeLessThanOrEqual(limit * 4);
    expect(third.buffer.byteLength).toBe(third.length);
    expect(pickMismatches(third, 2 * limit + 1, limit)).toBe(0);
  });

  it('bounds a fully opaque sample at the production cap', () => {
    const cap = 4_194_304;
    const opaque = new Uint8ClampedArray((cap + 1) * 4).fill(255);
    const sample = visiblePixelSample(opaque);

    expect(sample.length).toBe(Math.ceil((cap + 1) / 2) * 4);
    expect(sample.buffer.byteLength).toBe(sample.length);
    expect(sample[3]).toBe(255);
    expect(sample[sample.length - 1]).toBe(255);
  });

  it('keeps all 256 colours of a frame without discarded pixels', async () => {
    // rgb565 bins: red steps of 16, green steps of 16, so each of the 256 colours is its own bin.
    const pixels = Array.from({ length: 256 }, (_, index) => [(index & 15) * 16, (index >> 4) * 16, 64, 255]);
    const gif = await encode(256, 1, new Uint8ClampedArray(pixels.flat()));
    const indices = decodeIndices(imageBlock(gif));

    expect(graphicControl(gif).packed & 0x01).toBe(0);
    expect(gif.globalColorTable).toHaveLength(256);
    for (let pixel = 0; pixel < 256; pixel += 1) {
      expect(gif.globalColorTable[indices[pixel]]).toEqual(pixels[pixel].slice(0, 3));
    }
  });

  it('keeps a soft-edged frame on the colours nearest in RGB, not on entries that match its alpha', async () => {
    // GIF alpha is 1 bit, so a palette entry's alpha must not pull a half-transparent pixel towards a different
    // colour. Mean squared RGB error is 125 here and 333 with oneBitAlpha off.
    const width = 600;
    let seed = 7;
    const next = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
    const data = new Uint8ClampedArray(width * 4);
    for (let pixel = 0; pixel < width; pixel += 1) {
      data[pixel * 4] = next() * 256;
      data[pixel * 4 + 1] = next() * 256;
      data[pixel * 4 + 2] = next() * 256;
      data[pixel * 4 + 3] = 128 + Math.floor(next() * 127);
    }
    data[3] = 0; // one discarded pixel puts the frame on the visible-only path
    const gif = await encode(width, 1, data);
    const indices = decodeIndices(imageBlock(gif));

    let squaredError = 0;
    for (let pixel = 1; pixel < width; pixel += 1) {
      const color = gif.globalColorTable[indices[pixel]];
      for (let channel = 0; channel < 3; channel += 1)
        squaredError += (color[channel] - data[pixel * 4 + channel]) ** 2;
    }
    expect(squaredError / (width - 1)).toBeLessThan(200);
  });

  it('keeps a visible pixel off the reserved slot when the strided sample of a huge frame never saw its colour', async () => {
    // 2049 x 2049 leaves 4 198 400 visible pixels, above the 4 Mi bound, so the sample takes one of every two.
    // Block 0 keeps its first pixel (fmix32(0) = 0), so visible pixel 1 (document pixel 2) is skipped; the sample is
    // all white, so the palette is white plus slot 0
    // and the dark half-transparent pixel is nearer to slot 0 than to white until it is moved to an opaque entry.
    const side = 2049;
    const data = new Uint8ClampedArray(side * side * 4).fill(255);
    data.fill(0, 0, 4); // pixel 0 is discarded
    data.set([0, 0, 0, 128], 2 * 4);
    const gif = await encode(side, side, data);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices[0]).toBe(0);
    expect(indices[2]).not.toBe(0);
    expect(indices.filter((entry) => entry === 0)).toHaveLength(1);
  });
});

describe('GIF bounded sampler across blocks (PEWORK-1061)', () => {
  const red = [255, 0, 0];
  const blue = [0, 0, 255];

  it('uses the published MurmurHash3 finaliser values in the oracle', () => {
    // Reference values computed independently (Python, 32-bit arithmetic).
    expect([0, 1, 2, 3, 4, 5].map(fmix32)).toEqual([0, 1364076727, 821347078, 2247144487, 614249093, 3423425485]);
  });

  /** Red and blue alternate along the visible sequence; a discarded noise pixel follows every third visible one. */
  function alternatingWithNoise(visible: number) {
    const pixels: number[][] = [];
    const kinds: ('red' | 'blue' | 'noise')[] = [];
    for (let index = 0; index < visible; index += 1) {
      const color = index % 2 === 0 ? red : blue;
      pixels.push([...color, index % 3 === 0 ? 200 : 255]);
      kinds.push(index % 2 === 0 ? 'red' : 'blue');
      if (index % 3 === 2) {
        const n = pixels.length;
        // Below-cutoff noise in colours far from both red and blue, with alpha anywhere in 0..127.
        pixels.push([(n * 53) & 255, 128 + ((n * 29) & 127), (n * 71) & 127, (n * 41) & 127]);
        kinds.push('noise');
      }
    }
    return { data: new Uint8ClampedArray(pixels.flat()), kinds };
  }

  it.each([
    { cap: 64, visible: 128, block: 2 },
    { cap: 32, visible: 128, block: 4 },
    { cap: 50, visible: 100, block: 2 },
  ])(
    'keeps both colours of a red/blue alternation through a real encode and decode (cap $cap, blocks of $block)',
    async ({ cap, visible, block }) => {
      expect(Math.ceil(visible / cap)).toBe(block);
      const { data, kinds } = alternatingWithNoise(visible);
      const gif = await encode(kinds.length, 1, data, cap);
      const indices = decodeIndices(imageBlock(gif));
      const control = graphicControl(gif);

      expect(control.packed & 0x01).toBe(0x01);
      expect(control.transparentIndex).toBe(0);
      kinds.forEach((kind, pixel) => {
        if (kind === 'noise') expect(indices[pixel], `pixel ${pixel}`).toBe(0);
        else expect(gif.globalColorTable[indices[pixel]], `pixel ${pixel}`).toEqual(kind === 'red' ? red : blue);
      });
    }
  );

  it('passes the injected cap to the sampler the encoder quantises', async () => {
    // Two visible pixels, cap 1: one block of 2, whose hashed pick is offset fmix32(0) % 2 = 0 (white). The yellow
    // pixel is then outside the sample and is drawn from the white entry; with the default cap it keeps its colour.
    const data = new Uint8ClampedArray([0, 0, 0, 0, 255, 255, 255, 255, 250, 250, 10, 255]);
    const capped = await encode(3, 1, data, 1);
    const cappedIndices = decodeIndices(imageBlock(capped));
    expect(capped.globalColorTable[cappedIndices[2]]).toEqual([255, 255, 255]);
    const full = await encode(3, 1, data);
    const fullIndices = decodeIndices(imageBlock(full));
    expect(full.globalColorTable[fullIndices[2]]).toEqual([250, 250, 10]);
  });

  it('keeps both colours at the production 4 Mi cap, where the even stride kept only red, and samples at that cap', async () => {
    // 2049 x 2049 with one discarded pixel leaves 4 198 400 visible pixels (even, between 4 Mi and 8 Mi): blocks of 2.
    // Visible pixel 1 is yellow instead of blue. Block 0 keeps its first pixel (fmix32(0) = 0), so at the true 4 Mi
    // default the yellow pixel is outside the sample and is drawn from the nearest sampled colour, red; any default
    // of at least 4 198 400 would sample it and keep it yellow.
    const side = 2049;
    const visible = side * side - 1;
    const yellow = [250, 250, 10];
    const colorOf = (pixel: number) => (pixel === 2 ? yellow : (pixel - 1) % 2 === 0 ? red : blue);
    const data = new Uint8ClampedArray(side * side * 4).fill(255);
    for (let pixel = 1; pixel < side * side; pixel += 1) {
      const [r, g, b] = colorOf(pixel);
      data[pixel * 4] = r;
      data[pixel * 4 + 1] = g;
      data[pixel * 4 + 2] = b;
    }
    data.fill(0, 0, 4);

    expect(visiblePixelSample(data).length).toBe((visible / 2) * 4);
    const gif = await encode(side, side, data);
    const indices = decodeIndices(imageBlock(gif));

    expect(indices[0]).toBe(0);
    expect(gif.globalColorTable[indices[2]]).toEqual(red);
    let wrong = 0;
    for (let pixel = 3; pixel < side * side; pixel += 1) {
      const expected = colorOf(pixel);
      const actual = gif.globalColorTable[indices[pixel]];
      if (actual[0] !== expected[0] || actual[1] !== expected[1] || actual[2] !== expected[2]) wrong += 1;
    }
    expect(wrong).toBe(0);
    expect(gif.globalColorTable[indices[1]]).toEqual(red);
  });

  it.each([
    { visible: 15, cap: 16 },
    { visible: 16, cap: 16 },
    { visible: 17, cap: 16 },
    { visible: 32, cap: 16 },
    { visible: 33, cap: 16 },
    { visible: 112, cap: 16 },
    { visible: 1000, cap: 7 },
    { visible: 1, cap: 1 },
    { visible: 5, cap: 1 },
    // Blocks either side of 2^15 pixels, where the offset switches from the split int32 modulo to the plain one;
    // block 3's hash has a high half of 34288, so a split modulo past 2^15 would overflow int32 there.
    { visible: 4 * 32768, cap: 4 },
    { visible: 4 * 32769, cap: 4 },
    { visible: 4 * 40000, cap: 4 },
    { visible: 4 * 65536, cap: 4 },
  ])('keeps exactly the hashed pick of each block ($visible visible, cap $cap)', ({ visible, cap }) => {
    const sample = visiblePixelSample(indexedFrame(visible, 3), cap);
    const picks = expectedPicks(visible, cap);

    expect(sample.length).toBe(picks.length * 4);
    expect(sample.length).toBeLessThanOrEqual(cap * 4);
    expect(sample.buffer.byteLength).toBe(sample.length);
    expect(sampledIndices(sample)).toEqual(picks);
    // Only visible pixels: every sampled alpha is above the cutoff.
    for (let offset = 3; offset < sample.length; offset += 4) expect(sample[offset]).toBeGreaterThan(127);
  });

  it('keeps every visible pixel, in raster order, at and below the cap, and one per block just above it', () => {
    const cap = 16;
    expect(sampledIndices(visiblePixelSample(indexedFrame(cap - 1, 2), cap))).toEqual(
      Array.from({ length: cap - 1 }, (_, index) => index)
    );
    expect(sampledIndices(visiblePixelSample(indexedFrame(cap, 2), cap))).toEqual(
      Array.from({ length: cap }, (_, index) => index)
    );
    const over = sampledIndices(visiblePixelSample(indexedFrame(cap + 1, 2), cap));
    expect(over).toHaveLength(Math.ceil((cap + 1) / 2));
    over.forEach((index, block) => expect(Math.floor(index / 2)).toBe(block));
  });

  it('is repeatable: the same frame gives the same sample and the same GIF bytes', async () => {
    const frame = indexedFrame(999, 4);
    const first = visiblePixelSample(frame, 37);
    const second = visiblePixelSample(new Uint8ClampedArray(frame), 37);
    expect(Array.from(second)).toEqual(Array.from(first));
    // The pick depends on the visible sequence only, not on where the discarded pixels sit.
    expect(Array.from(visiblePixelSample(indexedFrame(999, 7), 37))).toEqual(Array.from(first));

    const { data, kinds } = alternatingWithNoise(128);
    const a = await encodeBytes(kinds.length, 1, data, 64);
    const b = await encodeBytes(kinds.length, 1, new Uint8ClampedArray(data), 64);
    expect(Array.from(b)).toEqual(Array.from(a));
  });

  it.each([
    { stride: 2, period: 2 },
    { stride: 3, period: 3 },
    { stride: 4, period: 2 },
    { stride: 4, period: 4 },
    { stride: 7, period: 7 },
  ])('is not phase-locked: blocks of $stride over a period-$period pattern', ({ stride, period }) => {
    // Visible pixel n has colour n mod period. Blocks of `stride` hold a whole number of periods, so a sampler that
    // takes the same offset in every block sees one colour only.
    const cap = 4096;
    const visible = cap * stride;
    const data = new Uint8ClampedArray((visible + 1) * 4);
    for (let index = 0; index < visible; index += 1) data.set([index % period, 0, 0, 255], index * 4);
    const sample = visiblePixelSample(data, cap);
    expect(sample.length).toBe(cap * 4);

    const colorCounts = new Array<number>(period).fill(0);
    let changes = 0;
    for (let position = 0; position < cap; position += 1) {
      colorCounts[sample[position * 4]] += 1;
      if (position > 0 && sample[position * 4] !== sample[(position - 1) * 4]) changes += 1;
    }
    // Every colour is represented near its true share 1/period (binomial sd is under 1.6 % of the sample here).
    for (const count of colorCounts) {
      expect(count / cap).toBeGreaterThan((1 / period) * 0.85);
      expect(count / cap).toBeLessThan((1 / period) * 1.15);
    }
    // Consecutive picks are not correlated: the colour changes about (1 - 1/period) of the time.
    const expectedChanges = (cap - 1) * (1 - 1 / period);
    expect(Math.abs(changes - expectedChanges)).toBeLessThan(expectedChanges * 0.1);
  });

  it.each([2 ** 53, 2 ** 60])('refuses a sample cap of %s, which is an integer but not a safe one', (cap) => {
    expect(() => visiblePixelSample(indexedFrame(4), cap)).toThrow(RangeError);
  });

  it('keeps the oracle pick in every block of an 8 Mi frame, up to the highest block index the production cap reaches', () => {
    // 2 * 4 Mi visible pixels at the production cap are 4 Mi blocks of 2. The first hash multiply, h * 0x85ebca6b, stays
    // exact in a double only while h < 2^53 / 0x85ebca6b (about 4.009 M), so the last ~185 000 blocks are the ones that
    // tell Math.imul from a plain `*`; the 2 * limit + 1 case above stops at block 2 796 202 and never reaches them.
    const limit = 4_194_304;
    const visible = 2 * limit;
    expect(pickMismatches(visiblePixelSample(indexedFrame(visible)), visible, limit)).toBe(0);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses a sample cap of %s', (cap) => {
    expect(() => visiblePixelSample(indexedFrame(4), cap)).toThrow(RangeError);
  });
});

// PEWORK-2259: an opaque frame is sampled by position, and the file must be the one the counting sampler produced.
describe('GIF opaque direct sample', () => {
  const opaque = (pixels: number) => {
    const data = new Uint8ClampedArray(pixels * 4);
    for (let i = 0; i < pixels; i += 1) data.set([(i * 37) % 256, (i * 11) % 256, i % 3 === 0 ? 255 : 0, 255], i * 4);
    return data;
  };
  const reference = (width: number, data: Uint8ClampedArray, cap: number) => {
    const palette = quantize(visiblePixelSample(data, cap), 256, { format: 'rgb565', oneBitAlpha: false });
    const encoder = GIFEncoder();
    encoder.writeFrame(applyPalette(data, palette, 'rgb565'), width, data.length / 4 / width, {
      palette,
      transparent: false,
      transparentIndex: 0,
    });
    encoder.finish();
    return Array.from(encoder.bytes());
  };

  it.each([
    [1, 1],
    [7, 1],
    [8, 1],
    [9, 1],
    [31, 8],
    [32, 8],
    [33, 8],
    [1000, 7],
    [1001, 300],
  ])('encodes %i opaque pixels at cap %i exactly as before', async (pixels, cap) => {
    const data = opaque(pixels);
    expect(Array.from(await encodeBytes(pixels, 1, data, cap))).toEqual(reference(pixels, data, cap));
  });

  it('still refuses a cap that is not a positive integer', async () => {
    await expect(encodeBytes(4, 1, opaque(4), 0)).rejects.toThrow('GIF sample cap must be a positive integer');
  });
});

describe('GIF encoding error paths', () => {
  // Every case below states its geometry on the canvas rather than in a fake `getImageData`
  // return value. `encodeGif` reads `canvas.width`/`canvas.height` for its guards, because
  // `getCanvasImageData` allocates the whole raster before a guard that used its reported
  // geometry could run — so a mock reporting an impossible canvas proved nothing about the
  // ordering. A real canvas cannot be 70000 px wide and a mocked `getImageData` could, which is
  // exactly the gap: these are the geometries the guard has to survive, put where the guard
  // reads them.

  it('rejects a canvas with a zero width without reading its pixels', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 0;
    canvas.height = 1;
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(0), width: 0, height: 1 }));
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);

    await expect(encodeGif(canvas)).rejects.toThrow('GIF dimensions must be greater than zero');
    expect(getImageData).not.toHaveBeenCalled();
  });

  it('rejects a canvas with a zero height without reading its pixels', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 0;
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(0), width: 1, height: 0 }));
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);

    await expect(encodeGif(canvas)).rejects.toThrow('GIF dimensions must be greater than zero');
    expect(getImageData).not.toHaveBeenCalled();
  });

  it('rejects canvases that exceed the 65535 pixel limit before allocating their raster', async () => {
    // 70000 × 100000 is the case the hoisted guard exists for: `getCanvasImageData` would
    // allocate 28 GB of it to hand back a buffer this then refuses.
    const canvas = document.createElement('canvas');
    canvas.width = 70000;
    canvas.height = 100000;
    const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(0), width: 70000, height: 100000 }));
    vi.spyOn(canvas, 'getContext').mockReturnValue({ getImageData } as unknown as CanvasRenderingContext2D);

    await expect(encodeGif(canvas)).rejects.toThrow('GIF dimensions cannot exceed 65535 pixels');
    expect(getImageData).not.toHaveBeenCalled();
  });

  it('rejects an over-limit width and an over-limit height independently', async () => {
    const tooWide = document.createElement('canvas');
    tooWide.width = 65536;
    tooWide.height = 1;
    vi.spyOn(tooWide, 'getContext').mockReturnValue({ getImageData: vi.fn() } as unknown as CanvasRenderingContext2D);
    const tooTall = document.createElement('canvas');
    tooTall.width = 1;
    tooTall.height = 65536;
    vi.spyOn(tooTall, 'getContext').mockReturnValue({ getImageData: vi.fn() } as unknown as CanvasRenderingContext2D);

    await expect(encodeGif(tooWide)).rejects.toThrow('GIF dimensions cannot exceed 65535 pixels');
    await expect(encodeGif(tooTall)).rejects.toThrow('GIF dimensions cannot exceed 65535 pixels');
  });

  it('accepts exactly 65535 pixels on each axis', async () => {
    // The 16-bit logical screen descriptor cannot express more, so the boundary must be
    // inclusive rather than an off-by-one rejection. The guard reads the canvas, so the canvas
    // has to carry the boundary geometry — a mocked `getImageData` reporting it would leave
    // the real canvas at 300 × 150 and the assertion would be about nothing.
    const canvas = document.createElement('canvas');
    canvas.width = 65535;
    canvas.height = 65535;
    const context = {
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([1, 2, 3, 255]), width: 65535, height: 65535 })),
    };
    vi.spyOn(canvas, 'getContext').mockReturnValue(context as unknown as CanvasRenderingContext2D);

    const gif = parseGif(new Uint8Array(await (await encodeGif(canvas)).arrayBuffer()));

    expect([gif.width, gif.height]).toEqual([65535, 65535]);
  });

  it('rejects a canvas without a 2d context', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    vi.spyOn(canvas, 'getContext').mockReturnValue(null);

    await expect(encodeGif(canvas)).rejects.toThrow('Unable to read canvas pixels');
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GIF output built from the finished stream view', () => {
  /** Colour and alpha noise, so the file outgrows the stream's first capacity and leaves spare room behind it. */
  function noise(width: number, height: number, opaque: boolean): Uint8ClampedArray {
    return Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) =>
      opaque && i % 4 === 3 ? 255 : fmix32(i + 1) & 255
    );
  }

  it.each([
    ['one opaque pixel', 1, 1, true],
    ['an odd opaque frame', 7, 3, true],
    ['noisy partial alpha', 97, 101, false],
    ['a large noisy frame', 211, 199, true],
  ])('is exactly the finished stream for %s, without copying it first', async (_name, width, height, opaque) => {
    encoders.length = 0;

    const file = await encodeBytes(width, height, noise(width, height, opaque));

    expect(encoders).toHaveLength(1);
    const encoder = encoders[0]!;
    expect(encoder.bytes).not.toHaveBeenCalled();
    const finished = encoder.bytes();
    expect(file.length).toBe(finished.length);
    expect(file.every((value, i) => value === finished[i])).toBe(true);
    expect(file.at(-1)).toBe(0x3b);
  });

  it('keeps its bytes when the encoder storage changes afterwards', async () => {
    encoders.length = 0;
    const canvas = document.createElement('canvas');
    canvas.width = 5;
    canvas.height = 4;
    const data = noise(5, 4, true);
    vi.spyOn(canvas, 'getContext').mockReturnValue({
      getImageData: vi.fn(() => ({ data, width: 5, height: 4 })),
    } as unknown as CanvasRenderingContext2D);

    const blob = await encodeGif(canvas);
    const before = new Uint8Array(await blob.arrayBuffer());
    new Uint8Array(encoders[0]!.bytesView().buffer).fill(0);

    expect(blob.type).toBe('image/gif');
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(before);
  });
});
