/**
 * PLACE IN: src/contexts/__tests__/delete-cropped.units.test.ts (no registration needed under src/).
 *
 * The pure rules of Delete Cropped Pixels, each against a reference that shares no code with the module:
 *  - which raster pixels of a placed layer touch a frame, in exact integer arithmetic (a layer's place is a
 *    ratio of two whole numbers, so no float error is hidden by the reference), including non-dyadic ratios
 *  - the empty-step guard reads every strip outside the kept rectangle, any alpha above zero counts, colour
 *    alone does not, and an unreadable strip counts as holding pixels (a browser refuses a zero-size read, so
 *    the stand-in canvas here refuses it too)
 *  - the memory budget: a layer that loses pixels is counted twice, the limit itself is allowed
 *  - the raster that is trimmed is `tmpCanvas` when there is one
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clipLayersToFrame,
  deleteCroppedCropRefusal,
  deleteCroppedRefusal,
  hasCroppedPixels,
  keptRasterRect,
  reachesOutside,
} from '../delete-cropped.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { MAX_IMAGE_SIZE_PIXELS } from '../../util/raster-limits.ts';
import {
  PixelOffscreenCanvas,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

function rng(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return { int: (low: number, high: number) => low + Math.floor(next() * (high - low + 1)) };
}

/** Pixels 0..count-1 of a span placed at `start` (numerator) over `extent`, all in units of 1/denominator. */
function referenceSpan(start: number, extent: number, count: number, from: number, span: number): [number, number] {
  let first = -1;
  let last = -1;
  for (let index = 0; index < count; index += 1) {
    // Compared after multiplying by `count`: no division anywhere.
    const left = start * count + index * extent;
    const right = start * count + (index + 1) * extent;
    if (Math.min(right, (from + span) * count) - Math.max(left, from * count) > 0) {
      if (first < 0) first = index;
      last = index;
    }
  }
  return first < 0 ? [0, 0] : [first, last - first + 1];
}

describe('which raster pixels touch the frame', () => {
  it.each([
    ['quarter pixels', [4], 6000],
    ['thirds, sixths, sevenths, ninths', [3, 6, 7, 9], 6000],
    ['tenths and hundredths, which no binary float holds', [10, 100], 6000],
  ])('agrees with exact arithmetic for %s', (_name, denominators, cases) => {
    const random = rng(denominators.reduce((total, value) => total * 31 + value, 17));
    for (let run = 0; run < cases; run += 1) {
      const denominator = denominators[random.int(0, denominators.length - 1)]!;
      const startX = random.int(-60, 200);
      const extentX = random.int(1, 200);
      const startY = random.int(-60, 200);
      const extentY = random.int(1, 200);
      const columns = random.int(1, 60);
      const rows = random.int(1, 60);
      const frame = {
        x: random.int(-10, 30),
        y: random.int(-10, 30),
        width: random.int(1, 30),
        height: random.int(1, 30),
      };
      const [x, width] = referenceSpan(startX, extentX, columns, frame.x * denominator, frame.width * denominator);
      const [y, height] = referenceSpan(startY, extentY, rows, frame.y * denominator, frame.height * denominator);
      const kept = keptRasterRect(
        {
          x: startX / denominator,
          y: startY / denominator,
          width: extentX / denominator,
          height: extentY / denominator,
        },
        { width: columns, height: rows },
        frame
      );
      // A frame that takes nothing leaves an empty rectangle; where it sits does not matter.
      expect({ ...(width ? { x } : {}), width }, `columns, case ${run}`).toEqual({
        ...(kept.width ? { x: kept.x } : {}),
        width: kept.width,
      });
      expect({ ...(height ? { y } : {}), height }, `rows, case ${run}`).toEqual({
        ...(kept.height ? { y: kept.y } : {}),
        height: kept.height,
      });
    }
  });

  it('keeps a whole raster when only its edge touches the frame from outside the layer', () => {
    const kept = keptRasterRect(
      { x: 0, y: 0, width: 4, height: 4 },
      { width: 8, height: 8 },
      { x: -3, y: -3, width: 20, height: 20 }
    );
    expect(kept).toEqual({ x: 0, y: 0, width: 8, height: 8 });
  });

  it('takes nothing from a layer that touches the frame only along an edge', () => {
    expect(
      keptRasterRect({ x: 5, y: 0, width: 4, height: 4 }, { width: 4, height: 4 }, { x: 0, y: 0, width: 5, height: 4 })
    ).toMatchObject({ width: 0 });
    expect(
      keptRasterRect({ x: -4, y: 0, width: 4, height: 4 }, { width: 4, height: 4 }, { x: 0, y: 0, width: 5, height: 4 })
    ).toMatchObject({ width: 0 });
  });

  it.each([
    ['left', { x: -1, y: 1, width: 3, height: 2 }, true],
    ['top', { x: 1, y: -1, width: 3, height: 2 }, true],
    ['right', { x: 3, y: 1, width: 3, height: 2 }, true],
    ['bottom', { x: 1, y: 3, width: 3, height: 3 }, true],
    ['nowhere (equal to the frame)', { x: 0, y: 0, width: 5, height: 5 }, false],
    ['nowhere (inside)', { x: 1, y: 1, width: 3, height: 3 }, false],
  ])('a layer %s of a 5x5 frame reaches outside: %s', (_name, pos, expected) => {
    expect(reachesOutside(pos, { x: 0, y: 0, width: 5, height: 5 })).toBe(expected);
  });
});

// ---------------------------------------------------------------------------------------------
// layers and rasters
// ---------------------------------------------------------------------------------------------
const FRAME = { x: 4, y: 4, width: 4, height: 4 };

function raster(
  width: number,
  height: number,
  paint: (column: number, row: number) => readonly [number, number, number, number]
) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  const data = new Uint8ClampedArray(width * height * 4);
  for (let row = 0; row < height; row += 1)
    for (let column = 0; column < width; column += 1) data.set(paint(column, row), (row * width + column) * 4);
  context.putImageData({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData, 0, 0);
  return canvas;
}

function layerOf(id: string, pos: Layer['pos'], bitmap: Layer['bitmap'], extra: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos,
    presentationBounds: null,
    operations: [],
    ...extra,
  };
}

const CLEAR = [0, 0, 0, 0] as const;

beforeEach(() => {
  stubPixelOffscreenCanvas();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('hasCroppedPixels reads every strip outside what the frame keeps', () => {
  // A 12x12 layer whose kept rectangle is columns 4..7, rows 4..7. One pixel, set anywhere else, is a pixel to lose.
  const layerWith = (pixel: readonly [number, number, number, number] | null, at: [number, number]) =>
    layerOf(
      'l',
      { x: 0, y: 0, width: 12, height: 12 },
      raster(12, 12, (column, row) => (pixel && column === at[0] && row === at[1] ? pixel : CLEAR))
    );
  const has = (layer: Layer) => hasCroppedPixels({ l: layer } as LayersRecord, FRAME);

  it.each([
    ['the top strip, first row', [6, 0]],
    ['the top strip, last row', [6, 3]],
    ['the bottom strip, first row', [6, 8]],
    ['the bottom strip, last row', [6, 11]],
    ['the left strip, first column', [0, 6]],
    ['the left strip, last column', [3, 6]],
    ['the right strip, first column', [8, 6]],
    ['the right strip, last column', [11, 6]],
    ['a corner', [0, 0]],
    ['the other corner', [11, 11]],
    ['the top strip, next to the kept rectangle on its first column', [4, 3]],
    ['the top strip, next to the kept rectangle on its last column', [7, 3]],
    ['the bottom strip, next to the kept rectangle on its first column', [4, 8]],
    ['the bottom strip, next to the kept rectangle on its last column', [7, 8]],
    ['the left strip, on its first row', [3, 4]],
    ['the left strip, on its last row', [3, 7]],
    ['the right strip, on its first row', [8, 4]],
    ['the right strip, on its last row', [8, 7]],
  ] as const)('finds one faint pixel in %s', (_name, at) => {
    // Black and nearly clear: only its alpha says that it is there.
    expect(has(layerWith([0, 0, 0, 1], [at[0], at[1]]))).toBe(true);
  });

  it('does not find the same pixel inside the kept rectangle, or find colour without alpha', () => {
    expect(has(layerWith([9, 9, 9, 255], [4, 4]))).toBe(false);
    expect(has(layerWith([9, 9, 9, 255], [7, 7]))).toBe(false);
    expect(has(layerWith([200, 0, 0, 0], [0, 0]))).toBe(false);
    expect(has(layerWith(null, [0, 0]))).toBe(false);
  });

  it('counts a layer that cannot be read as holding pixels, and finds nothing in a layer wholly inside', () => {
    const inside = layerOf(
      'l',
      { x: 4, y: 4, width: 4, height: 4 },
      raster(4, 4, () => [1, 2, 3, 255])
    );
    expect(has(inside)).toBe(false);
    // The stand-in is replaced by one whose contexts cannot be had, or cannot read.
    const Working = PixelOffscreenCanvas;
    for (const kind of ['no context', 'read fails'] as const) {
      stubPixelOffscreenCanvas();
      const source = layerWith(null, [0, 0]);
      vi.stubGlobal(
        'OffscreenCanvas',
        class extends Working {
          override getContext() {
            if (kind === 'no context') return null as never;
            const context = super.getContext() as unknown as Record<string, unknown>;
            return {
              ...context,
              drawImage: context.drawImage,
              getImageData: () => {
                throw new Error('unreadable');
              },
            } as never;
          }
        } as never
      );
      expect(has(source), kind).toBe(true);
    }
  });

  it('never reads a strip of no size: a browser refuses a zero-size read, and that would look like pixels', () => {
    const Working = PixelOffscreenCanvas;
    const sizes: [number, number][] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Working {
        constructor(width: number, height: number) {
          super(width, height);
          sizes.push([width, height]);
        }
        override getContext() {
          const context = super.getContext() as unknown as Record<string, (...args: number[]) => unknown>;
          const read = context.getImageData!.bind(context);
          return Object.assign(context, {
            getImageData: (left: number, top: number, across: number, down: number) => {
              if (across <= 0 || down <= 0) throw new RangeError('The source width is 0');
              return read(left, top, across, down);
            },
          }) as never;
        }
      } as never
    );
    // The kept rectangle touches the layer's left and top edges: those strips have no size.
    const layer = layerOf(
      'l',
      { x: 4, y: 4, width: 8, height: 8 },
      raster(8, 8, (column, row) => (column < 4 && row < 4 ? [1, 1, 1, 255] : CLEAR))
    );
    expect(hasCroppedPixels({ l: layer } as LayersRecord, FRAME)).toBe(false);
    expect(sizes.every(([width, height]) => width > 0 && height > 0)).toBe(true);
  });
});

describe('hasCroppedPixels on a large layer', () => {
  // 2600 x 2100 with a 4 x 4 layer corner kept: every strip past it is larger than one tile.
  const PLACE = { x: 4, y: 4, width: 2600, height: 2100 };

  it.each([
    ['nothing', null, false],
    ['one pixel in the last tile of the bottom strip', [2599, 2099], true],
    ['one pixel past the first tile of the right strip', [1500, 2], true],
  ] as const)('reads it in bounded tiles and finds %s', (_name, at, expected) => {
    const layer = layerOf(
      'l',
      PLACE,
      raster(PLACE.width, PLACE.height, (column, row) =>
        at && column === at[0] && row === at[1] ? [0, 0, 0, 1] : CLEAR
      )
    );
    const Working = PixelOffscreenCanvas;
    const sizes: number[] = [];
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Working {
        constructor(width: number, height: number) {
          super(width, height);
          sizes.push(width, height);
        }
      } as never
    );

    expect(hasCroppedPixels({ l: layer } as LayersRecord, FRAME)).toBe(expected);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1024);
  });
});

describe('the memory budget', () => {
  const sized = (width: number, height: number) => ({ width, height }) as unknown as NonNullable<Layer['bitmap']>;
  // One layer reaching outside the frame: it is counted twice, the old raster and its trimmed copy.
  const reaching = (width: number, height: number) => ({
    r: layerOf('r', { x: 0, y: 0, width, height }, sized(width, height)),
  });

  it('allows exactly the limit and refuses one pixel more', () => {
    const half = MAX_IMAGE_SIZE_PIXELS / 2;
    expect(deleteCroppedRefusal(reaching(half, 1), FRAME)).toBeNull();
    expect(deleteCroppedRefusal(reaching(half + 1, 1), FRAME)).toMatch(/too much memory/);
  });

  it('counts a layer that loses nothing once, and a layer that loses pixels twice', () => {
    // Wholly inside the frame: one copy only, so the whole limit is available to it.
    const inside = { i: layerOf('i', { ...FRAME }, sized(FRAME.width, MAX_IMAGE_SIZE_PIXELS / FRAME.width)) };
    expect(deleteCroppedRefusal(inside, FRAME)).toBeNull();
    // Reaching outside, the same number of pixels is counted for the old raster and for its trimmed copy.
    expect(deleteCroppedRefusal(reaching(MAX_IMAGE_SIZE_PIXELS, 1), FRAME)).toMatch(/too much memory/);
  });

  it('counts a raster with no height, or no width, as no pixels', () => {
    const flat = (width: number, height: number) =>
      ({ f: layerOf('f', { x: 0, y: 0, width: 9, height: 9 }, sized(width, height)) }) as LayersRecord;
    expect(deleteCroppedRefusal(flat(5, 0), FRAME)).toBe('Layer "f" has no pixels to delete.');
    expect(deleteCroppedRefusal(flat(0, 5), FRAME)).toBe('Layer "f" has no pixels to delete.');
    expect(deleteCroppedRefusal(flat(5, 5), FRAME)).toBeNull();
  });

  it('refuses a layer with no raster only when it reaches outside, and names it', () => {
    const empty = (pos: Layer['pos']) => ({ e: layerOf('e', pos, null) }) as LayersRecord;
    expect(deleteCroppedRefusal(empty({ x: 0, y: 0, width: 9, height: 9 }), FRAME)).toBe(
      'Layer "e" has no pixels to delete.'
    );
    expect(deleteCroppedRefusal(empty({ ...FRAME }), FRAME)).toBeNull();
    expect(deleteCroppedRefusal(empty({ x: 5, y: 5, width: 2, height: 2 }), FRAME)).toBeNull();
  });

  it('refuses a rotated crop for every angle that is not a whole turn', () => {
    for (const angle of [0, 360, -360, 720])
      expect(deleteCroppedCropRefusal(FRAME, angle, {}), String(angle)).toBeNull();
    for (const angle of [0.5, 10, -10, 180, 359])
      expect(deleteCroppedCropRefusal(FRAME, angle, {}), String(angle)).toMatch(/rotated crop/);
  });
});

describe('the raster that is trimmed', () => {
  it('is tmpCanvas when there is one, and the result holds only pixels inside the kept rectangle', () => {
    const tmp = raster(12, 12, () => [10, 20, 30, 255]);
    const stale = raster(6, 6, () => [200, 200, 200, 255]);
    const layer = layerOf('l', { x: 0, y: 0, width: 12, height: 12 }, stale, { tmpCanvas: tmp });
    const trimmed = clipLayersToFrame({ l: layer } as LayersRecord, FRAME).l!;
    const read = readPixelSource(trimmed.tmpCanvas)!;
    expect({ width: read.width, height: read.height }).toEqual({ width: 12, height: 12 });
    const alphaAt = (column: number, row: number) => read.data[(row * 12 + column) * 4 + 3];
    expect([alphaAt(4, 4), alphaAt(7, 7), alphaAt(3, 4), alphaAt(8, 4), alphaAt(4, 3), alphaAt(4, 8)]).toEqual([
      255, 255, 0, 0, 0, 0,
    ]);
    expect([...read.data.slice((4 * 12 + 4) * 4, (4 * 12 + 4) * 4 + 3)]).toEqual([10, 20, 30]);
    // Both raster fields name the one trimmed canvas, no source is left to bring the old pixels back, and the layer's own place is kept.
    expect(trimmed.bitmap).toBe(trimmed.tmpCanvas);
    expect(trimmed.source).toBeUndefined();
    expect(trimmed.pos).toEqual(layer.pos);
    expect(trimmed.presentationBounds).toBeNull();
  });

  it('is returned as the same object for a layer that loses nothing', () => {
    const inside = layerOf(
      'i',
      { ...FRAME },
      raster(4, 4, () => [1, 2, 3, 255])
    );
    const layers = { i: inside } as LayersRecord;
    expect(clipLayersToFrame(layers, FRAME).i).toBe(inside);
  });
});
