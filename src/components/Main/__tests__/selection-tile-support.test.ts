import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Point, Selection } from '../../../contexts/general-types.ts';
import {
  capturePaintSelectionSnapshot,
  createSelectionMaskCanvas,
  rebasePaintSelectionSnapshot,
} from '../../../tools/draw.ts';
import { encodeRasterSelectionMask } from '../../../util/selection-mask.ts';
import { isTileOutsideSupport, paintSelectionSupport, type SelectionSupport } from '../selection-tile-support.ts';

/** Keeps what `createSelectionMaskCanvas` writes. It has no path API, so polygons take the CPU rasterizer. */
class AlphaCanvas {
  data: Uint8ClampedArray | null = null;
  width: number;
  height: number;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    return {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: (image: { data: Uint8ClampedArray }) => {
        this.data = image.data;
      },
    };
  }
}

const square = (x: number, y: number, size: number): Point[] => [
  { x, y },
  { x: x + size, y },
  { x: x + size, y: y + size },
  { x, y: y + size },
];

function selection(
  contours: Point[][],
  { pos = { x: 0, y: 0 }, featherRadius = 0, antiAlias = true, packed = false } = {}
): Selection {
  const side = 21;
  const bits = new Uint8Array(side * side);
  for (let y = 0; y < side; y += 1) {
    for (let x = 0; x < side; x += 1) bits[y * side + x] = (x * 7 + y * 3) % 5 === 0 ? 1 : 0;
  }
  return {
    id: 's',
    isActive: true,
    points: contours,
    pos: { ...pos, width: side, height: side },
    metadata: { featherRadius, antiAlias },
    ...(packed
      ? { rasterMask: encodeRasterSelectionMask(bits, side, side, { x: 0, y: 0, width: side, height: side })! }
      : {}),
  };
}

const TILE = 16;

/** The strongest alpha the real tile mask builder puts in a tile whose document origin is `origin`. */
function maskPeak(captured: ReturnType<typeof capturePaintSelectionSnapshot>, origin: Point): number {
  const canvas = createSelectionMaskCanvas(rebasePaintSelectionSnapshot(captured, origin), {
    width: TILE,
    height: TILE,
  }) as unknown as AlphaCanvas;
  let peak = 0;
  for (let index = 3; index < canvas.data!.length; index += 4) peak = Math.max(peak, canvas.data![index]);
  return peak;
}

/** Tiles straddling each side of the support, plus its corners, at whole and fractional origins. */
function originsAround({ left, top, right, bottom }: SelectionSupport): Point[] {
  const middle = { x: (left + right) / 2 - TILE / 2, y: (top + bottom) / 2 - TILE / 2 };
  const xs = [left - TILE - 0.75, left - TILE, middle.x + 0.25, right, right + 0.5];
  const ys = [top - TILE - 0.75, top - TILE, middle.y + 0.25, bottom, bottom + 0.5];
  return xs.flatMap((x) => ys.map((y) => ({ x, y })));
}

describe('paintSelectionSupport', () => {
  beforeEach(() => vi.stubGlobal('OffscreenCanvas', AlphaCanvas));
  afterEach(() => vi.unstubAllGlobals());

  const cases: [string, Selection][] = [
    ['hard square', selection([square(40, 40, 32)])],
    ['aliased fractional square', selection([square(40.3, 41.7, 20)], { antiAlias: false })],
    ['feather 3 at negative coordinates', selection([square(-30.5, -12.25, 24)], { featherRadius: 3 })],
    ['feather 0.3', selection([square(10, 10, 12)], { featherRadius: 0.3 })],
    ['polygon with a hole', selection([square(0, 0, 60), square(20, 20, 20)], { featherRadius: 2 })],
    [
      'thin diagonal',
      selection([
        [
          { x: 0, y: 0 },
          { x: 70, y: 68 },
          { x: 68, y: 70 },
        ],
      ]),
    ],
    ['moved packed pattern', selection([], { pos: { x: 100.5, y: -2.5 }, packed: true })],
    ['feathered packed pattern', selection([], { pos: { x: 30.25, y: 40.75 }, featherRadius: 3, packed: true })],
  ];

  it.each(cases)('leaves no coverage in any tile it calls outside: %s', (_name, source) => {
    const captured = capturePaintSelectionSnapshot(source);
    const support = paintSelectionSupport(captured)!;
    expect(support).not.toBeNull();

    const outside = originsAround(support).filter((origin) =>
      isTileOutsideSupport(support, origin, { width: TILE, height: TILE })
    );
    // Nine of the twenty-five origins have both coordinates touching the support's own span or corners.
    expect(outside.length).toBeGreaterThanOrEqual(16);
    expect(outside.filter((origin) => maskPeak(captured, origin) > 0)).toEqual([]);
  });

  it('keeps a feather of 250 in every tile it can reach', () => {
    const captured = capturePaintSelectionSnapshot(selection([square(0, 0, 128)], { featherRadius: 250 }));
    const support = paintSelectionSupport(captured)!;
    expect(support).toEqual({ left: -251, top: -251, right: 379, bottom: 379 });
    // Real coverage most of the way out to the radius, and none past the support.
    expect(maskPeak(captured, { x: 128 + 200, y: 56 })).toBeGreaterThan(0);
    expect(maskPeak(captured, { x: support.right, y: 56 })).toBe(0);
  });

  it('is exactly the geometry grown by the mask padding and one guard pixel', () => {
    const support = (options: { featherRadius?: number; antiAlias?: boolean }) =>
      paintSelectionSupport(capturePaintSelectionSnapshot(selection([square(10.5, 20, 30)], options)));
    expect(support({})).toEqual({ left: 8, top: 18, right: 43, bottom: 52 });
    expect(support({ antiAlias: false })).toEqual({ left: 9, top: 19, right: 42, bottom: 51 });
    expect(support({ featherRadius: 2.5 })).toEqual({ left: 6, top: 16, right: 45, bottom: 54 });
  });

  it('uses the packed rectangle, not the contour, when the packed mask is canonical', () => {
    const captured = capturePaintSelectionSnapshot(
      selection([square(-500, -500, 1)], { pos: { x: 100.5, y: 200 }, packed: true })
    );
    expect(paintSelectionSupport(captured)).toEqual({ left: 98, top: 198, right: 124, bottom: 223 });
  });

  it('gives a tile that only touches the support as outside and one pixel more as inside', () => {
    const support = { left: 100, top: 100, right: 200, bottom: 200 };
    const size = { width: TILE, height: TILE };
    const outside = (x: number, y: number) => isTileOutsideSupport(support, { x, y }, size);
    expect([outside(100 - TILE, 150), outside(101 - TILE, 150)]).toEqual([true, false]);
    expect([outside(200, 150), outside(199, 150)]).toEqual([true, false]);
    expect([outside(150, 100 - TILE), outside(150, 101 - TILE)]).toEqual([true, false]);
    expect([outside(150, 200), outside(150, 199)]).toEqual([true, false]);
    expect(outside(Number.NEGATIVE_INFINITY, 150)).toBe(false);
    expect(outside(Number.NaN, 150)).toBe(false);
  });

  it.each([
    ['a non-finite point', { points: [[...square(0, 0, 4), { x: Number.NaN, y: 1 }]] }],
    ['a non-finite point in a degenerate contour', { points: [square(0, 0, 4), [{ x: Infinity, y: 0 }]] }],
    ['a point too far out to trust', { points: [square(2 ** 30, 0, 4)] }],
    ['a non-finite feather', { featherRadius: Number.NaN }],
    ['an unbounded feather', { featherRadius: 2 ** 20 }],
    ['no closed contour', { points: [[{ x: 1, y: 1 }]] }],
    ['a malformed packed mask', { rasterMask: { x: 0, y: 0, width: 8, height: 8, data: 'not base64' } }],
    ['a non-finite packed origin', { rasterMask: { x: Number.NaN, y: 0, width: 1, height: 1, data: 'AQ==' } }],
  ])('does not bound %s', (_name, override) => {
    const captured = capturePaintSelectionSnapshot(selection([square(0, 0, 4)]));
    expect(paintSelectionSupport(captured)).not.toBeNull();
    expect(paintSelectionSupport({ ...captured, ...override })).toBeNull();
  });
});
