import { describe, expect, it, vi } from 'vitest';

import {
  addPlane,
  createPerspectiveWarpModel,
  enterWarpMode,
  quadFromRect,
  renderPerspectiveWarp,
  type PerspectiveWarpModel,
} from '../perspective-warp.ts';

const width = 40;
const height = 20;

function fixture() {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data.set([(x * 7 + y) % 256, (x + y * 11) % 256, (x * 3 + y * 5) % 256, 255], (y * width + x) * 4);
    }
  }
  const image = { width, height, data, colorSpace: 'srgb' } as ImageData;
  let layout = createPerspectiveWarpModel(width, height);
  for (const [id, x] of [
    ['A', 2],
    ['B', 10],
    ['C', 25],
  ] as const) {
    const edit = addPlane(layout, id, quadFromRect(x, 2, 8, 8));
    if (!edit.ok) throw new Error(edit.reason);
    layout = edit.model;
  }
  const edit = enterWarpMode(layout);
  if (!edit.ok) throw new Error(edit.reason);
  return { image, layout, warp: edit.model };
}

const alphaAt = (image: ImageData, x: number, y: number) => image.data[(y * width + x) * 4 + 3];

function assertRefusalBeforePixelWork(image: ImageData, invalid: PerspectiveWarpModel) {
  const before = image.data.slice();
  let reads = 0;
  let allocations = 0;
  const source = {
    width,
    height,
    colorSpace: 'srgb',
    get data() {
      reads++;
      return image.data;
    },
  } as ImageData;
  const OriginalBytes = globalThis.Uint8ClampedArray;
  const OriginalFloats = globalThis.Float64Array;
  try {
    vi.stubGlobal(
      'Uint8ClampedArray',
      new Proxy(OriginalBytes, {
        construct(target, args, newTarget) {
          allocations++;
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    vi.stubGlobal(
      'Float64Array',
      new Proxy(OriginalFloats, {
        construct(target, args, newTarget) {
          allocations++;
          return Reflect.construct(target, args, newTarget);
        },
      })
    );
    expect(() => renderPerspectiveWarp(source, invalid, { blendWidth: 8 })).toThrow(RangeError);
    expect(reads).toBe(0);
    expect(allocations).toBe(0);
  } finally {
    vi.unstubAllGlobals();
  }
  expect(image.data).toEqual(before);
}

describe('perspective render model preflight', () => {
  it('keeps the independent plane free edge and preserves the input in layout and warp', () => {
    const { image, layout, warp } = fixture();
    const before = image.data.slice();
    const result = renderPerspectiveWarp(image, warp, { blendWidth: 8 });
    expect(alphaAt(result, 32, 5)).toBe(255);
    expect(alphaAt(result, 33, 5)).toBe(0);
    expect(renderPerspectiveWarp(image, layout).data).toEqual(before);
    expect(image.data).toEqual(before);
  });

  it('refuses duplicate IDs before reading or allocating pixels and permits a valid retry', () => {
    const { image, warp } = fixture();
    const duplicate = {
      ...warp,
      planes: warp.planes.map((plane, index) => (index === 2 ? { ...plane, id: 'A' } : plane)),
    };
    assertRefusalBeforePixelWork(image, duplicate);
    expect(alphaAt(renderPerspectiveWarp(image, warp, { blendWidth: 8 }), 32, 5)).toBe(255);
  });

  it('refuses an unknown runtime mode before reading or allocating pixels and permits a valid retry', () => {
    const { image, warp } = fixture();
    const invalid = { ...warp, mode: 'invalid' } as unknown as PerspectiveWarpModel;
    assertRefusalBeforePixelWork(image, invalid);
    expect(alphaAt(renderPerspectiveWarp(image, warp, { blendWidth: 8 }), 32, 5)).toBe(255);
  });
});
