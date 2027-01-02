/**
 * PEWORK-2128: Copy feathers the coverage it has just rasterized into itself, so a masked copy holds one region-sized
 * byte plane instead of two. The pixels are those of the detached feather: the selection's own region mask, which is
 * checked against it in `selection.owned-alpha.test.ts`, is the oracle here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { copySelectionToCanvas, createSelectionRegionMask } from '../selection.ts';
import { encodeRasterSelectionMask } from '../selection-mask.ts';
import type { Point, Selection, Size } from '../../contexts/general-types.ts';

const IMAGE: Size = { width: 48, height: 40 };

const sourceByte = (x: number, y: number, channel: number) => (x * 31 + y * 17 + channel * 71) % 256;

/** Only the first canvas, the copy's own, has a context, so outlines are rasterized on the CPU. */
const stubCanvas = () => {
  const written: Uint8ClampedArray[] = [];
  let made = 0;
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      private readonly first = made++ === 0;
      readonly width: number;
      readonly height: number;

      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
      }

      getContext() {
        if (!this.first) return null;
        const nothing = () => undefined;
        return {
          save: nothing,
          restore: nothing,
          beginPath: nothing,
          rect: nothing,
          moveTo: nothing,
          lineTo: nothing,
          closePath: nothing,
          clip: nothing,
          fill: nothing,
          drawImage: nothing,
          getImageData: (_x: number, _y: number, width: number, height: number) => ({
            width,
            height,
            data: Uint8ClampedArray.from({ length: width * height * 4 }, (_, i) =>
              sourceByte((i >> 2) % width, Math.floor((i >> 2) / width), i % 4)
            ),
          }),
          putImageData: (image: { data: Uint8ClampedArray }) => written.push(image.data.slice()),
        };
      }
    }
  );
  return written;
};

afterEach(() => vi.unstubAllGlobals());

/** The byte planes of `length` that `work` allocates. */
const planesOf = <T>(length: () => number, work: () => T): [T, number] => {
  const Base = globalThis.Uint8Array;
  const lengths: number[] = [];
  vi.stubGlobal(
    'Uint8Array',
    new Proxy(Base, {
      construct(target, args, newTarget) {
        const array = Reflect.construct(target, args, newTarget) as Uint8Array;
        lengths.push(array.length);
        return array;
      },
    })
  );
  try {
    const result = work();
    return [result, lengths.filter((made) => made === length()).length];
  } finally {
    vi.stubGlobal('Uint8Array', Base);
  }
};

const square = (x: number, y: number, side: number): Point[] => [
  { x, y },
  { x: x + side, y },
  { x: x + side, y: y + side },
  { x, y: y + side },
];

const selection = (
  partial: Partial<Selection> & Pick<Selection, 'points'>,
  featherRadius: number,
  antiAlias: boolean
): Selection => ({
  id: 'copy',
  isActive: true,
  pos: { x: 5, y: 4, width: 20, height: 18 },
  geometry: 'polygon',
  metadata: { featherRadius, antiAlias },
  ...partial,
});

const packedMask = () => {
  const width = 20;
  const height = 18;
  const bits = Uint8Array.from({ length: width * height }, (_, i) => ((i * 7) % 11 < 7 ? 1 : 0));
  return encodeRasterSelectionMask(bits, width, height, { x: 0, y: 0, width, height })!;
};

type Case = [name: string, make: (antiAlias: boolean) => Selection];

const CASES: Case[] = [
  ['a hard packed mask', (antiAlias) => selection({ points: [], rasterMask: packedMask() }, 0, antiAlias)],
  ['a feathered packed mask', (antiAlias) => selection({ points: [], rasterMask: packedMask() }, 3, antiAlias)],
  [
    'a single lasso',
    (antiAlias) => selection({ points: [square(0, 0, 15)], sourceTool: 'freehand-lasso' }, 0, antiAlias),
  ],
  [
    'a feathered outline with a hole',
    (antiAlias) => selection({ points: [square(0, 0, 18), square(5, 5, 6)] }, 2.5, antiAlias),
  ],
  ['a feathered rectangle', (antiAlias) => selection({ points: [], geometry: 'rectangle' }, 4, antiAlias)],
];

describe.each(CASES)('PEWORK-2128 copying %s', (_name, make) => {
  it.each([true, false])('writes the selection region alpha over the source (aa %s)', (antiAlias) => {
    const chosen = make(antiAlias);
    const written = stubCanvas();
    let area = -1;
    const [snapshot, planes] = planesOf(
      () => area,
      () => {
        const made = copySelectionToCanvas({} as ImageBitmap, chosen, IMAGE);
        area = made ? made.pos.width * made.pos.height : -1;
        return made;
      }
    );

    const { x, y, width, height } = snapshot!.pos;
    const contours =
      chosen.geometry === 'rectangle'
        ? [square(0, 0, 0).map((_, i) => ({ x: i === 1 || i === 2 ? 25 : 5, y: i >= 2 ? 22 : 4 }))]
        : chosen.points.map((contour) => contour.map((p) => ({ x: p.x + chosen.pos.x, y: p.y + chosen.pos.y })));
    vi.unstubAllGlobals();
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        getContext() {
          return null;
        }
      }
    );
    const region = createSelectionRegionMask(
      {
        points: contours,
        ...(chosen.rasterMask ? { rasterMask: { ...chosen.rasterMask, x: chosen.pos.x, y: chosen.pos.y } } : {}),
        featherRadius: chosen.metadata!.featherRadius!,
        antiAlias,
      },
      IMAGE
    )!;

    expect(written).toHaveLength(1);
    const output = written[0]!;
    let soft = 0;
    let selected = 0;
    const differing: string[] = [];
    for (let row = 0; row < height; row++) {
      for (let column = 0; column < width; column++) {
        const inRegionX = x + column - region.bounds.x;
        const inRegionY = y + row - region.bounds.y;
        const alpha =
          inRegionX >= 0 && inRegionY >= 0 && inRegionX < region.bounds.width && inRegionY < region.bounds.height
            ? region.alpha[inRegionY * region.bounds.width + inRegionX]!
            : 0;
        if (alpha > 0) selected++;
        if (alpha > 0 && alpha < 255) soft++;
        for (let channel = 0; channel < 4; channel++) {
          const source = sourceByte(column, row, channel);
          const expected = channel === 3 ? Math.round((source * alpha) / 255) : source;
          const actual = output[(row * width + column) * 4 + channel];
          if (actual !== expected) differing.push(`${column},${row},${channel}: ${actual} not ${expected}`);
        }
      }
    }
    expect(differing.slice(0, 3)).toEqual([]);
    expect(selected).toBeGreaterThan(40);
    if (chosen.metadata!.featherRadius! > 0) expect(soft).toBeGreaterThan(0);
    // The coverage, and for a feather the result beside it (PEWORK-2249).
    expect(planes).toBe(chosen.metadata!.featherRadius! > 0 ? 2 : 1);
  });
});

describe('PEWORK-2128 repeating a copy', () => {
  it('gives the same pixels twice and leaves the packed selection as it was', () => {
    const chosen = selection({ points: [], rasterMask: packedMask() }, 3, true);
    const before = { ...chosen.rasterMask! };
    const first = stubCanvas();
    copySelectionToCanvas({} as ImageBitmap, chosen, IMAGE);
    const second = stubCanvas();
    copySelectionToCanvas({} as ImageBitmap, chosen, IMAGE);
    expect(second[0]).toEqual(first[0]);
    expect(chosen.rasterMask).toEqual(before);
  });
});
