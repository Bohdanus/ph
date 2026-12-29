// PEWORK-1391: what the Perspective Warp reference does where planes meet, and the limits on a render. The reference is
// not wired into the app; docs/PERSPECTIVE-WARP.md lists the gaps. None of this is a measurement of Photoshop.
import { describe, expect, it } from 'vitest';

import { applyHomography, invertHomography } from '../homography.ts';
import {
  addPlane,
  createPerspectiveWarpModel,
  enterWarpMode,
  MAX_PERSPECTIVE_WARP_PIXELS,
  MAX_PERSPECTIVE_WARP_PLANES,
  moveWarpCorner,
  quadFromRect,
  quadHomography,
  renderPerspectiveWarp,
  type ModelEdit,
  type PerspectiveWarpModel,
  type Quad,
  type WarpPlane,
} from '../perspective-warp.ts';

type Rgba = [number, number, number, number];

function expectOk(edit: ModelEdit): PerspectiveWarpModel {
  if (!edit.ok) throw new Error(`edit rejected: ${edit.reason}`);
  return edit.model;
}

function image(width: number, height: number, fill: (x: number, y: number) => Rgba): ImageData {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(fill(x, y), (y * width + x) * 4);
  }
  return { data, width, height, colorSpace: 'srgb' } as ImageData;
}

const pixel = (source: ImageData, x: number, y: number) =>
  Array.from(source.data.subarray((y * source.width + x) * 4, (y * source.width + x) * 4 + 4));

/** A model in warp mode with one plane per rectangle. */
function warping(width: number, height: number, rects: ReadonlyArray<readonly [string, Quad]>) {
  let model = createPerspectiveWarpModel(width, height);
  for (const [id, quad] of rects) model = expectOk(addPlane(model, id, quad));
  return expectOk(enterWarpMode(model));
}

describe('a plane that is only moved or turned', () => {
  const checker = image(64, 64, (x, y) => ((x + y) % 2 ? [255, 255, 255, 255] : [0, 0, 0, 255]));
  const model = warping(64, 64, [['p', quadFromRect(8, 8, 24, 24)]]);
  const rendered = (destination: Quad) =>
    renderPerspectiveWarp(checker, { ...model, planes: [{ ...model.planes[0]!, destination }] });
  /** Interior pixels of the plane that are not the source pixel `from` names. */
  const changed = (out: ImageData, left: number, top: number, from: (x: number, y: number) => [number, number]) => {
    let count = 0;
    for (let y = 1; y < 23; y++) {
      for (let x = 1; x < 23; x++) {
        const [sourceX, sourceY] = from(x, y);
        if (pixel(out, left + x, top + y)[0] !== pixel(checker, sourceX, sourceY)[0]) count++;
      }
    }
    return count;
  };

  it.each([
    [1, 1],
    [4, 0],
    [0, 7],
    [13, 11],
    [16, 16],
  ])('is copied exactly when moved by %i, %i whole pixels', (dx, dy) => {
    const out = rendered(quadFromRect(8 + dx, 8 + dy, 24, 24));

    expect(changed(out, 8 + dx, 8 + dy, (x, y) => [8 + x, 8 + y])).toBe(0);
  });

  it('is copied exactly when turned a quarter', () => {
    const [topLeft, topRight, bottomRight, bottomLeft] = quadFromRect(8, 8, 24, 24);

    const out = rendered([topRight, bottomRight, bottomLeft, topLeft]);

    expect(changed(out, 8, 8, (x, y) => [8 + y, 8 + 23 - x])).toBe(0);
  });
});

describe('two planes that see their shared edge differently', () => {
  // The right plane's top edge is shortened, so it is in perspective along the seam and the left one is not.
  const model = expectOk(
    moveWarpCorner(
      warping(100, 100, [
        ['left', quadFromRect(0, 0, 50, 100)],
        ['right', quadFromRect(50, 0, 50, 100)],
      ]),
      'right',
      1,
      { x: 75, y: 0 }
    )
  );
  const sourceOf = (plane: WarpPlane, x: number, y: number) => {
    const estimate = quadHomography(plane.source, plane.destination);
    if (!estimate.ok) throw new Error(estimate.reason);
    return applyHomography(invertHomography(estimate.matrix)!, { x, y })!;
  };

  it('take different source points for one destination point on the seam', () => {
    const [left, right] = model.planes;

    expect(sourceOf(left!, 50, 50).y).toBeCloseTo(50, 6);
    expect(sourceOf(right!, 50, 50).y).toBeCloseTo(200 / 3, 6);
  });

  it('show a jump of a sixth of the edge, cross-faded over the two seam pixels', () => {
    const ramp = image(100, 100, (_x, y) => [2 * y, 0, 0, 255]);

    const out = renderPerspectiveWarp(ramp, model);

    expect([40, 48, 49, 50, 51, 60].map((x) => pixel(out, x, 50)[0])).toEqual([100, 100, 108, 125, 133, 133]);
  });
});

describe('the vertex where four planes meet', () => {
  const squares = warping(
    64,
    64,
    (
      [
        ['topLeft', 8, 8],
        ['topRight', 32, 8],
        ['bottomRight', 32, 32],
        ['bottomLeft', 8, 32],
      ] as const
    ).map(([id, x, y]) => [id, quadFromRect(x, y, 24, 24)] as const)
  );
  const solid = image(64, 64, () => [200, 100, 50, 255]);
  const lowestAlphaAround = (model: PerspectiveWarpModel, blendWidth: number) => {
    const out = renderPerspectiveWarp(solid, model, { blendWidth });
    let lowest = 255;
    for (let y = 12; y < 52; y++) {
      for (let x = 12; x < 52; x++) lowest = Math.min(lowest, pixel(out, x, y)[3]!);
    }
    return lowest;
  };

  it('stays opaque while the planes are square to each other', () => {
    expect(lowestAlphaAround(squares, 2)).toBe(255);
    expect(lowestAlphaAround(squares, 8)).toBe(255);
  });

  it('lets an opaque image through slightly once the vertex is dragged, more with a wider blend', () => {
    const dragged = expectOk(moveWarpCorner(squares, 'topLeft', 2, { x: 40, y: 26 }));

    expect(lowestAlphaAround(dragged, 2)).toBe(248);
    expect(lowestAlphaAround(dragged, 8)).toBe(238);
  });
});

describe('render limits', () => {
  /** No pixels: a refusal has to come before any are read or allocated for. */
  const empty = (width: number, height: number) =>
    ({ data: new Uint8ClampedArray(0), width, height, colorSpace: 'srgb' }) as ImageData;
  const planes = (count: number, width: number, height: number): PerspectiveWarpModel => {
    const quad = quadFromRect(0, 0, width, height);
    return {
      ...createPerspectiveWarpModel(width, height),
      mode: 'warp',
      planes: Array.from({ length: count }, (_, index) => ({ id: `${index}`, source: quad, destination: quad })),
    };
  };

  it('refuses an image above the pixel limit', () => {
    const width = 5001;
    const height = MAX_PERSPECTIVE_WARP_PIXELS / 5000;

    expect(() => renderPerspectiveWarp(empty(width, height), planes(1, width, height))).toThrow(/pixels exceeds/);
  });

  it('refuses more planes than the limit', () => {
    expect(() => renderPerspectiveWarp(empty(8, 8), planes(MAX_PERSPECTIVE_WARP_PLANES + 1, 8, 8))).toThrow(
      /planes, more than/
    );
  });

  it('refuses planes whose tiles add up past the limit', () => {
    expect(() => renderPerspectiveWarp(empty(5000, 5000), planes(5, 5000, 5000))).toThrow(/plane tiles cover/);
  });

  it.each([0, 1, 5, 40])('stops with an AbortError when aborted after %i polls, returning nothing', (polls) => {
    let seen = 0;
    const signal = {
      get aborted() {
        return seen++ >= polls;
      },
    } as AbortSignal;

    expect(() =>
      renderPerspectiveWarp(
        image(16, 16, () => [1, 2, 3, 255]),
        planes(2, 16, 16),
        { signal }
      )
    ).toThrow(expect.objectContaining({ name: 'AbortError' }));
  });
});
