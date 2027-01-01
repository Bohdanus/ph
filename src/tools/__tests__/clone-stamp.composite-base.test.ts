/**
 * PEWORK-2103, PEWORK-2120: a composite-mode Clone Stamp keeps the destination's original pixels only under its dabs,
 * and a Current Layer stroke keeps one rectangle holding what it writes and what it samples. When the composite holds
 * exactly the layer's own pixels at its own origin, the two sample the same texels and must paint the same bytes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { cloneStamp, type CloneStampToolArgs } from '../cloneStamp.ts';
import type { DocumentSampleReadback } from '../documentSample.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { bitmapFrom, readPixelSource, stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

type Random = () => number;
type Extent = { width: number; height: number };

const pixels = (random: Random, { width, height }: Extent) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let index = 0; index < data.length; index++) data[index] = random() * 256;
  return data;
};

const image = (data: Uint8ClampedArray, size: Extent) => bitmapFrom({ ...size, data } as unknown as ImageData);

/** The tool call alone, ready to run: Current Layer, or all layers over a composite of just these pixels. */
const prepare = (size: Extent, source: Uint8ClampedArray, args: CloneStampToolArgs, mode: 'layer' | 'composite') => {
  const bitmap = image(source.slice(), size);
  const run = cloneStamp(
    mode === 'layer'
      ? { bitmap, size }
      : { bitmap, size, documentSample: { bitmap: image(source.slice(), size), x: 0, y: 0 } }
  );
  const full: CloneStampToolArgs =
    mode === 'layer' ? args : { ...args, sample: 'all-layers', layerBounds: { x: 0, y: 0, ...size } };
  return () => run(full)[0];
};

const stamp = (size: Extent, source: Uint8ClampedArray, args: CloneStampToolArgs, mode: 'layer' | 'composite') =>
  readPixelSource(prepare(size, source, args, mode)())!.data;

const argsFor = (random: Random, size: Extent): CloneStampToolArgs => {
  const coordinate = (extent: number) => Math.round((random() * 1.4 - 0.2) * extent * 4) / 4;
  const points = Array.from({ length: 1 + Math.floor(random() * 4) }, () => ({
    x: coordinate(size.width),
    y: coordinate(size.height),
  }));
  const bytes = new Uint8Array(size.width * size.height);
  for (let index = 0; index < bytes.length; index++) bytes[index] = index === 0 || random() < 0.7 ? 1 : 0;
  const mask = encodeRasterSelectionMask(bytes, size.width, size.height, { x: 0, y: 0, ...size })!;

  return {
    size: 1 + Math.floor(random() * 24),
    hardness: Math.floor(random() * 101),
    alpha: random() < 0.5 ? 1 : random(),
    source: { x: 0, y: 0 },
    aligned: false,
    ...(random() < 0.25 ? {} : { flow: 1 + Math.floor(random() * 100) }),
    samplingOffset: { x: (random() - 0.5) * size.width, y: (random() - 0.5) * size.height },
    points,
    ...(random() < 0.3
      ? { selection: { points: [], rasterMask: { ...mask, x: 0, y: 0 }, featherRadius: 0, antiAlias: true } }
      : {}),
    toolName: 'clone-stamp',
  };
};

const firstDifference = (actual: Uint8ClampedArray, expected: Uint8ClampedArray) =>
  actual.length === expected.length ? actual.findIndex((byte, index) => byte !== expected[index]) : 0;

describe('the destination a composite-mode clone stroke keeps', () => {
  it('paints what a whole copy of the destination paints', () => {
    const random = seeded(2103);
    let changed = 0;
    let changedWithFlow = 0;

    for (let trial = 0; trial < 150; trial++) {
      const size = { width: 8 + Math.floor(random() * 48), height: 8 + Math.floor(random() * 40) };
      const source = pixels(random, size);
      const args = argsFor(random, size);

      const expected = stamp(size, source, args, 'layer');
      expect(firstDifference(stamp(size, source, args, 'composite'), expected), `trial ${trial}`).toBe(-1);
      if (firstDifference(expected, source) === -1) continue;
      changed += 1;
      if (args.flow !== undefined) changedWithFlow += 1;
    }

    expect(changed).toBeGreaterThan(80);
    expect(changedWithFlow).toBeGreaterThan(50);
  });

  it('leaves a dab that is not a number out of the rectangle and keeps the others', () => {
    const size = { width: 40, height: 30 };
    const source = pixels(seeded(11), size);
    const args: CloneStampToolArgs = {
      size: 9,
      hardness: 50,
      alpha: 1,
      source: { x: 0, y: 0 },
      aligned: false,
      flow: 50,
      samplingOffset: { x: 5, y: 3 },
      points: [
        { x: 10, y: 10 },
        { x: 20, y: 10 },
        { x: Number.NaN, y: Number.NaN },
      ],
      toolName: 'clone-stamp',
    };

    const expected = stamp(size, source, args, 'layer');

    expect(firstDifference(expected, source)).not.toBe(-1);
    expect(firstDifference(stamp(size, source, args, 'composite'), expected)).toBe(-1);
  });

  it('places the rectangle by the whole pixels of a layer with fractional extents', () => {
    const size = { width: 40, height: 30 };
    const source = pixels(seeded(12), size);
    const args: CloneStampToolArgs = {
      size: 11,
      hardness: 70,
      alpha: 1,
      source: { x: 0, y: 0 },
      aligned: false,
      flow: 70,
      samplingOffset: { x: -6, y: 4 },
      points: [
        { x: 12, y: 8 },
        { x: 30, y: 22 },
      ],
      toolName: 'clone-stamp',
    };
    const fractional = { width: 40.7, height: 30.2 };
    const paint = (mode: 'layer' | 'composite') => {
      const bitmap = image(source.slice(), size);
      const run = cloneStamp(
        mode === 'layer'
          ? { bitmap, size: fractional }
          : { bitmap, size: fractional, documentSample: { bitmap: image(source.slice(), size), x: 0, y: 0 } }
      );
      const [canvas] = run(
        mode === 'layer' ? args : { ...args, sample: 'all-layers', layerBounds: { x: 0, y: 0, ...size } }
      );
      return readPixelSource(canvas!)!.data;
    };

    const expected = paint('layer');

    expect(firstDifference(paint('composite'), expected)).toBe(-1);
    // The same stroke on the whole extents paints the same pixels, so the fraction was dropped and not drawn over.
    expect(firstDifference(expected.subarray(0, 4), stamp(size, source, args, 'layer').subarray(0, 4))).toBe(-1);
  });

  /** Lengths of the arrays a stroke makes as copies of other arrays, and of those it makes empty of a given size. */
  const allocations = (work: () => void) => {
    const Native = Uint8ClampedArray;
    const copies: number[] = [];
    const sized: number[] = [];
    // `subarray` also constructs, over an existing buffer, which copies nothing.
    class Counted extends Native {
      constructor(first: number | ArrayBuffer | ArrayLike<number>, byteOffset?: number, length?: number) {
        super(first as ArrayBuffer, byteOffset, length);
        if (typeof first === 'number') sized.push(first);
        else if (ArrayBuffer.isView(first)) copies.push(this.length);
      }
    }
    vi.stubGlobal('Uint8ClampedArray', Counted);
    try {
      work();
    } finally {
      vi.stubGlobal('Uint8ClampedArray', Native);
    }
    return { copies, sized };
  };

  const large = { width: 200, height: 150 };
  const dab: CloneStampToolArgs = {
    size: 20,
    hardness: 50,
    alpha: 1,
    source: { x: 0, y: 0 },
    aligned: false,
    flow: 60,
    samplingOffset: { x: 30, y: 10 },
    points: [{ x: 100, y: 75 }],
    toolName: 'clone-stamp',
  };
  // The pixels from the dab's centre less its radius to its centre plus its radius, both ends included.
  const square = 21 * 21 * 4;
  const whole = large.width * large.height * 4;

  it('copies one dab square, not the raster, for a composite stroke with Flow', () => {
    const source = pixels(seeded(7), large);
    const { copies, sized } = allocations(prepare(large, source, dab, 'composite'));

    expect(sized.filter((length) => length === square)).toHaveLength(1);
    expect(copies.filter((length) => length === whole)).toHaveLength(0);
  });

  it('copies no destination for a composite stroke saved without Flow', () => {
    const source = pixels(seeded(7), large);
    const { flow: _, ...historic } = dab;
    const { copies, sized } = allocations(prepare(large, source, historic, 'composite'));

    expect(sized.filter((length) => length === square)).toHaveLength(0);
    expect(copies.filter((length) => length === whole)).toHaveLength(0);
  });

  it('keeps nothing for a composite stroke whose dabs all miss the raster', () => {
    const source = pixels(seeded(7), large);
    const away = { ...dab, points: [{ x: -100, y: -100 }] };
    const { flow: _, ...historic } = away;
    const withFlow = allocations(prepare(large, source, away, 'composite'));
    const withoutFlow = allocations(prepare(large, source, historic, 'composite'));

    // The same read-backs in both; Flow adds only its empty base.
    expect(withFlow.sized.filter((length) => length === whole)).toHaveLength(
      withoutFlow.sized.filter((length) => length === whole).length
    );
  });

  // PEWORK-2207: with no dab on the layer nothing samples the composite, so it is not read at all.
  it.each([
    ['with Flow', dab.flow],
    ['saved without Flow', undefined],
  ])('reads no composite for a stroke wholly off the layer %s, and reads it for one that lands', (_, flow) => {
    const source = pixels(seeded(2207), large);
    const readback: DocumentSampleReadback = {};
    const run = (points: CloneStampToolArgs['points']) =>
      readPixelSource(
        cloneStamp({
          bitmap: image(source.slice(), large),
          size: large,
          documentSample: { bitmap: image(source.slice(), large), x: 0, y: 0 },
          documentReadback: readback,
        })({ ...dab, flow, sample: 'all-layers', layerBounds: { x: 0, y: 0, ...large }, points })[0]
      )!.data;

    // What the canvas gives back for an unpainted layer: a Current Layer stroke that misses it reads and writes it.
    const unpainted = stamp(large, source, { ...dab, flow, points: [{ x: -100, y: -100 }] }, 'layer');

    expect(firstDifference(run([{ x: -100, y: -100 }]), unpainted)).toBe(-1);
    expect(readback.pixels).toBeUndefined();

    expect(firstDifference(run(dab.points), unpainted)).not.toBe(-1);
    const warm = readback.pixels;
    expect(warm?.data.length).toBe(whole);

    run([{ x: -100, y: -100 }]);
    expect(readback.pixels).toBe(warm);
  });

  it.each([
    // Written 90..110 by 65..85, sampled 30 right and 10 down of that.
    ['a near source', { x: 30, y: 10 }, 51 * 31 * 4],
    // Every sample clamps to the top right corner: columns 90..199 and rows 0..85.
    ['a source beyond a corner', { x: 1000, y: -1000 }, 110 * 86 * 4],
    ['a source under the dab', { x: 0, y: 0 }, square],
  ])('copies one rectangle, not the raster, for a Current Layer stroke with %s', (_, samplingOffset, area) => {
    const source = pixels(seeded(7), large);
    for (const args of [
      { ...dab, samplingOffset },
      { ...dab, samplingOffset, flow: undefined },
    ]) {
      const { copies, sized } = allocations(prepare(large, source, args, 'layer'));

      expect(sized.filter((length) => length === area)).toHaveLength(1);
      expect(copies.filter((length) => length === whole)).toHaveLength(0);
    }
  });

  it('keeps nothing for a Current Layer stroke whose dabs all miss the raster', () => {
    const source = pixels(seeded(7), large);
    const away = { ...dab, points: [{ x: -100, y: -100 }] };
    const { copies } = allocations(prepare(large, source, away, 'layer'));

    expect(copies.filter((length) => length === whole)).toHaveLength(0);
    // The read and the write of the whole raster are kept, so compare with the path that makes the same two.
    expect(firstDifference(stamp(large, source, away, 'layer'), stamp(large, source, away, 'composite'))).toBe(-1);
  });

  it.each([
    ['far past the left and bottom edges', { x: -500, y: 400 }],
    ['past the right edge', { x: 175, y: 0 }],
    ['a fraction of a pixel', { x: -2.5, y: 2.5 }],
    ['too large to be an exact integer', { x: 1e300, y: -1e300 }],
    ['not stored, as in older history', undefined],
  ])('paints what a composite of the same pixels paints when the offset is %s', (_, samplingOffset) => {
    const size = { width: 70, height: 50 };
    const source = pixels(seeded(2120), size);
    const points = [
      { x: 4, y: 4 },
      { x: 60, y: 30 },
      { x: 20, y: 44 },
      { x: 24, y: 40 },
    ];
    for (const flow of [40, undefined]) {
      const args = { ...dab, size: 13, source: { x: 9, y: 31 }, points, samplingOffset, flow };
      const painted = stamp(size, source, args, 'layer');

      expect(firstDifference(painted, source)).not.toBe(-1);
      expect(firstDifference(stamp(size, source, args, 'composite'), painted)).toBe(-1);
    }
  });
});
