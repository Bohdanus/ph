/**
 * PEWORK-1672 (P6.3): what the paint callback of a History command is shown. The plain metadata of the layers is detached and
 * frozen, so a drawing that writes to it changes nothing the Store keeps; the native rasters are borrowed, not copied; and a
 * source object is detached once, so the renderer's "this bitmap holds exactly this source" cache still hits from paint to paint.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { detachLayersForPaint, sourceIdentity } from '../paint-view.ts';
import { drawLayerSource, drawLayersToCanvas } from '../layer-renderer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createAffineLayerOperation } from '../layer-utils.ts';
import { bitmapFrom, imageDataFrom, installPixelCanvasElement } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { Layer, LayerOperation, LayersRecord } from '../layer-types.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const raster = () => document.createElement('canvas');

function strokeLayer(overrides: Partial<Layer> = {}): Layer {
  return {
    id: 'stroke',
    name: 'Stroke',
    isBedrock: false,
    bitmap: null,
    tmpCanvas: raster(),
    visible: true,
    opacity: 1,
    fillOpacity: 0.8,
    lastHistoryId: 'history-7',
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 1, y: 2, width: 30, height: 20 },
    presentationBounds: { x: 0, y: 0, width: 40, height: 30 },
    grownFrame: { x: -2, y: -3, width: 34, height: 26, baseWidth: 30, baseHeight: 20 },
    source: {
      kind: 'tool',
      pos: { x: 1, y: 2, width: 30, height: 20 },
      args: {
        toolName: 'pencil',
        color: '#112233',
        lineWidth: 3,
        alpha: 1,
        points: [
          { x: 1, y: 1 },
          { x: 5, y: 7 },
        ],
      },
    },
    operations: [
      { id: 'move', kind: 'affine-transform', enabled: true, transform: { a: 1, b: 0, c: 0, d: 1, e: 4, f: 5 } },
      { id: 'blur-1', enabled: true, args: { toolName: 'blur', radius: 2 } },
    ] as unknown as readonly LayerOperation[],
    ...overrides,
  } as unknown as Layer;
}

const recordOf = (...layers: Layer[]): LayersRecord => Object.fromEntries(layers.map((layer) => [layer.id, layer]));

/** A write to a frozen value throws in strict mode, which every module is. */
const refuses = (write: () => void) => expect(write).toThrow(TypeError);

describe('the layers a paint callback is shown', () => {
  it('say what the state says: the same keys, order and values', () => {
    const state = recordOf(strokeLayer({ id: 'a', order: 0 }), strokeLayer({ id: 'b', order: 1 }));
    const shown = detachLayersForPaint(state);

    expect(shown).toEqual(state);
    expect(Object.keys(shown)).toEqual(['a', 'b']);
    expect(shown).not.toBe(state);
    expect(Object.isFrozen(shown)).toBe(true);
    expect(Object.keys(shown.a!)).toEqual(expect.arrayContaining(Object.keys(state.a!)));
  });

  it('keep a layer with no source key without one, and every optional field the state carries', () => {
    const { source: _source, ...withoutSource } = strokeLayer();
    const shown = detachLayersForPaint(recordOf(withoutSource as Layer)).stroke!;
    expect('source' in shown).toBe(false);
    expect(shown.fillOpacity).toBe(0.8);
    expect(shown.lastHistoryId).toBe('history-7');
    expect(shown.grownFrame).toEqual({ x: -2, y: -3, width: 34, height: 26, baseWidth: 30, baseHeight: 20 });
  });

  it('do not throw for a legacy record that carries no operations list', () => {
    const legacy = { ...strokeLayer(), operations: undefined } as unknown as Layer;
    const shown = detachLayersForPaint(recordOf(legacy)).stroke!;
    expect(shown.operations).toBeUndefined();
  });

  it('keep a source that a layer says it does not have, as not having one', () => {
    const shown = detachLayersForPaint(recordOf(strokeLayer({ source: undefined })));
    expect('source' in shown.stroke!).toBe(true);
    expect(shown.stroke!.source).toBeUndefined();
  });

  // The five writes a drawing must not make good on (Dot, 11714): each one is refused, and the state's own value is untouched.
  it('cannot move the position of a layer', () => {
    const state = strokeLayer();
    const shown = detachLayersForPaint(recordOf(state)).stroke!;
    expect(shown.pos).not.toBe(state.pos);
    refuses(() => {
      shown.pos.x = 999;
    });
    refuses(() => {
      (shown as { pos: unknown }).pos = null;
    });
    expect(state.pos).toEqual({ x: 1, y: 2, width: 30, height: 20 });
  });

  it('cannot move the presentation bounds or the grown frame', () => {
    const state = strokeLayer();
    const shown = detachLayersForPaint(recordOf(state)).stroke!;
    expect(shown.presentationBounds).not.toBe(state.presentationBounds);
    expect(shown.grownFrame).not.toBe(state.grownFrame);
    refuses(() => {
      shown.presentationBounds!.width = 1;
    });
    refuses(() => {
      (shown.grownFrame as { baseWidth: number }).baseWidth = 1;
    });
    expect(state.presentationBounds).toEqual({ x: 0, y: 0, width: 40, height: 30 });
    expect(state.grownFrame).toEqual({ x: -2, y: -3, width: 34, height: 26, baseWidth: 30, baseHeight: 20 });
  });

  it('cannot change the arguments or the stroke points of a source', () => {
    const state = strokeLayer();
    const shown = detachLayersForPaint(recordOf(state)).stroke!;
    const args = (shown.source as { args: { points: { x: number }[]; color: string } }).args;
    const original = (state.source as { args: { points: { x: number }[] } }).args;
    expect(args).not.toBe(original);
    expect(args.points).not.toBe(original.points);
    expect(args.points[0]).not.toBe(original.points[0]);
    refuses(() => {
      args.points[0]!.x = 999;
    });
    refuses(() => {
      args.points.push({ x: 1 });
    });
    refuses(() => {
      args.color = '#ffffff';
    });
    expect(original.points).toEqual([
      { x: 1, y: 1 },
      { x: 5, y: 7 },
    ]);
  });

  it('cannot change the transform or the arguments of an operation, or the list of them', () => {
    const state = strokeLayer();
    const shown = detachLayersForPaint(recordOf(state)).stroke!;
    const affine = shown.operations[0] as unknown as { transform: { e: number } };
    const filter = shown.operations[1] as unknown as { args: { radius: number } };
    expect(affine.transform).not.toBe((state.operations[0] as unknown as { transform: object }).transform);
    refuses(() => {
      affine.transform.e = 999;
    });
    expect(filter.args).not.toBe((state.operations[1] as unknown as { args: object }).args);
    refuses(() => {
      filter.args.radius = 99;
    });
    refuses(() => {
      (shown.operations as LayerOperation[]).push({} as LayerOperation);
    });
    expect((state.operations[0] as unknown as { transform: { e: number } }).transform.e).toBe(4);
    expect((state.operations[1] as unknown as { args: { radius: number } }).args.radius).toBe(2);
  });

  it('refuse a write to a layer itself and to the record', () => {
    const shown = detachLayersForPaint(recordOf(strokeLayer()));
    refuses(() => {
      shown.stroke!.opacity = 0;
    });
    refuses(() => {
      delete (shown as Record<string, unknown>).stroke;
    });
    refuses(() => {
      shown.other = strokeLayer({ id: 'other' });
    });
  });
});

describe('the rasters a paint callback is shown', () => {
  it('are the state’s own objects: borrowed, not copied, not frozen, and still named by the layer', () => {
    const bitmap = raster();
    const tmpCanvas = raster();
    const state = strokeLayer({ bitmap, tmpCanvas });
    const shown = detachLayersForPaint(recordOf(state)).stroke!;
    expect(shown.bitmap).toBe(bitmap);
    expect(shown.tmpCanvas).toBe(tmpCanvas);
    expect(Object.isFrozen(bitmap) || Object.isFrozen(tmpCanvas)).toBe(false);
    const none = detachLayersForPaint(recordOf(strokeLayer({ bitmap: null, tmpCanvas: null }))).stroke!;
    expect(none.bitmap).toBeNull();
    expect(none.tmpCanvas).toBeNull();
  });

  it('include the bitmap of an image source, which is kept even when it is made of plain parts', () => {
    const plainLooking = { width: 4, height: 3, close() {} } as unknown as ImageBitmap;
    const state = strokeLayer({ source: { kind: 'image', bitmap: plainLooking, name: 'photo' } as Layer['source'] });
    const shown = detachLayersForPaint(recordOf(state)).stroke!;
    expect((shown.source as { bitmap: unknown }).bitmap).toBe(plainLooking);
    expect(Object.isFrozen(plainLooking)).toBe(false);
    expect((shown.source as { name: string }).name).toBe('photo');
    expect(shown.source).not.toBe(state.source);
  });
});

describe('a source object and the renderer’s cache of "this bitmap holds exactly this source"', () => {
  const position = { x: 4, y: 6, width: 100, height: 50 };
  /** An `ImageBitmap` stand-in that may be cached by the renderer: it has close(), and is frozen so no write goes unseen. */
  const cachedBitmap = () => Object.freeze({ width: 100, height: 50, close() {} }) as unknown as ImageBitmap;

  const shapeLayer = (bitmap: ImageBitmap, overrides: Partial<Layer> = {}): Layer =>
    ({
      id: 'shape',
      name: 'Shape',
      isBedrock: false,
      bitmap,
      tmpCanvas: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: position,
      presentationBounds: null,
      operations: [],
      source: {
        kind: 'tool',
        pos: position,
        args: {
          toolName: 'shape',
          figure: 'rectangle',
          alpha: 1,
          color: '#000000',
          backgroundColor: null,
          lineWidth: 2,
          start: { x: 0, y: 0 },
          end: { x: 100, y: 50 },
        },
      },
      ...overrides,
    }) as Layer;

  /** Counts the surfaces the renderer makes; each is a canvas-shaped object with a context that reads back zeros. */
  function countSurfaces() {
    const made: unknown[] = [];
    const surface = (width: number, height: number) => {
      const ctx = makeMockCtx();
      Object.assign(ctx, {
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      });
      const created = { width, height, getContext: () => ctx };
      made.push(created);
      return created;
    };
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor(width: number, height: number) {
          return surface(width, height);
        }
      }
    );
    return made;
  }

  const paint = (layer: Layer) => drawLayerSource(makeMockCtx(), layer);

  it('still hits from one paint to the next: the same source object is detached once', () => {
    const made = countSurfaces();
    const state = shapeLayer(cachedBitmap());

    paint(detachLayersForPaint(recordOf(state)).shape!);
    const cold = made.length;
    expect(cold, 'the first comparison allocates its surfaces').toBeGreaterThan(0);

    paint(detachLayersForPaint(recordOf(state)).shape!);
    const warm = made.length - cold;

    expect(warm, 'no comparison surface the second time').toBeLessThan(cold);
  });

  it('is the same detached source for the same source object, and a new one for an equal but new source object', () => {
    const state = shapeLayer(cachedBitmap());
    const first = detachLayersForPaint(recordOf(state)).shape!.source;
    const second = detachLayersForPaint(recordOf(state)).shape!.source;
    expect(second).toBe(first);

    const equalButNew = shapeLayer(state.bitmap as ImageBitmap, {
      source: structuredClone(state.source) as Layer['source'],
    });
    const third = detachLayersForPaint(recordOf(equalButNew)).shape!.source;
    expect(third, 'never a structural match, never a token: an equal source is a new source').not.toBe(first);
    expect(third).toEqual(first);
  });

  it('reads one entry for the layer and for the view a paint was shown of it, in either order', () => {
    const made = countSurfaces();
    const bitmap = cachedBitmap();
    const state = shapeLayer(bitmap);
    const view = () => detachLayersForPaint(recordOf(state)).shape!;

    paint(view());
    const afterCold = made.length;
    paint(view());
    const hit = made.length - afterCold;

    const beforeOriginal = made.length;
    paint(state);
    expect(made.length - beforeOriginal, 'the state’s own layer finds what the paint left').toBe(hit);
    const beforeView = made.length;
    paint(view());
    expect(made.length - beforeView, 'and the paint finds what the layer left').toBe(hit);
    expect(sourceIdentity(view().source!), 'the view and the state’s source have the one token').toBe(
      sourceIdentity(state.source!)
    );
  });

  it('gives a source, its view and a view of a view one token, and an equal but new source another', () => {
    const state = shapeLayer(cachedBitmap());
    const once = detachLayersForPaint(recordOf(state));
    const twice = detachLayersForPaint(once);
    const token = sourceIdentity(state.source!);
    expect(sourceIdentity(once.shape!.source!)).toBe(token);
    expect(sourceIdentity(twice.shape!.source!)).toBe(token);
    const equalButNew = shapeLayer(state.bitmap as ImageBitmap, {
      source: structuredClone(state.source) as Layer['source'],
    });
    expect(sourceIdentity(equalButNew.source!), 'never a structural match').not.toBe(token);
  });

  it('gives a host that is handed the view nothing to reach the state’s source with', () => {
    const state = shapeLayer(cachedBitmap());
    const args = (state.source as { args: { color: string } }).args;
    const view = detachLayersForPaint(recordOf(state)).shape!;

    const token = sourceIdentity(view.source!) as Record<string, unknown>;

    expect(token, 'not the state’s source, and not the view').not.toBe(state.source);
    expect(token).not.toBe(view.source);
    expect(Object.isFrozen(token)).toBe(true);
    expect(Reflect.ownKeys(token)).toEqual([]);
    expect(Object.getPrototypeOf(token)).toBe(Object.prototype);
    refuses(() => {
      token.args = { color: '#ff0000' };
    });
    expect(args.color, 'the state’s source is as it was').toBe('#000000');
    expect((view.source as { args: { color: string } }).args.color).toBe('#000000');
    expect(JSON.stringify(token)).toBe('{}');
  });

  it('misses when the source object is new, which is the comparison a new source needs', () => {
    const made = countSurfaces();
    const bitmap = cachedBitmap();
    const state = shapeLayer(bitmap);
    paint(detachLayersForPaint(recordOf(state)).shape!);
    const afterFirst = made.length;
    paint(detachLayersForPaint(recordOf(state)).shape!);
    const hit = made.length - afterFirst;

    const renewed = shapeLayer(bitmap, { source: structuredClone(state.source) as Layer['source'] });
    const before = made.length;
    paint(detachLayersForPaint(recordOf(renewed)).shape!);
    const miss = made.length - before;
    expect(miss, 'a new source object compares again').toBeGreaterThan(hit);
  });
});

describe('the renderer reads the layers it is shown and writes none of them', () => {
  const solid = (width: number, height: number, [r, g, b]: readonly number[]) => {
    const rows: [number, number, number, number, number][] = [];
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.push([x, y, r!, g!, b!]);
    return imageDataFrom(width, height, rows);
  };
  const imageLayer = (
    id: string,
    order: number,
    width: number,
    height: number,
    colour: number[],
    more: Partial<Layer> = {}
  ) =>
    ({
      id,
      name: id,
      isBedrock: false,
      bitmap: bitmapFrom(solid(width, height, colour)),
      tmpCanvas: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order,
      pos: { x: 0, y: 0, width, height },
      presentationBounds: null,
      operations: [],
      ...more,
    }) as Layer;

  it('paints the same pixels from the frozen detached layers as from the state’s own', () => {
    installPixelCanvasElement();
    const layers = recordOf(
      imageLayer('below', 0, 6, 6, [255, 0, 0]),
      imageLayer('above', 1, 2, 2, [0, 255, 0], {
        pos: { x: 1, y: 1, width: 2, height: 2 },
        opacity: 0.5,
        blendMode: 'multiply',
        operations: [createAffineLayerOperation({ a: 1, b: 0, c: 0, d: 1, e: 2, f: 1 })],
      })
    );
    const frame = documentFrameFromSize({ width: 6, height: 6 });
    const render = (record: LayersRecord) => {
      const target = document.createElement('canvas');
      expect(drawLayersToCanvas(target, Object.values(record), frame, undefined, 1, true)).toBe(true);
      return Array.from(target.getContext('2d')!.getImageData(0, 0, 6, 6).data);
    };

    const shown = detachLayersForPaint(layers);

    expect(render(shown)).toEqual(render(layers));
    expect(render(layers), 'the layer above contributes').not.toEqual(render(recordOf(layers.below!)));
  });
});
