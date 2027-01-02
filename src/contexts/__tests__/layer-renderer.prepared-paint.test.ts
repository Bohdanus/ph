/**
 * PEWORK-1672 (P6.2), the transactional paint: `prepareLayersPaint` paints like `drawLayersToCanvas` but keeps the ONE private
 * copy of the previous presentation in a receipt, so the owner that judges the paint afterwards can accept it or put the old
 * pixels, geometry, ratio and paint mark back from that same copy, without drawing or copying anything again.
 *
 * Real pixels: the visible canvas is BLUE and 4x3, the document a RED 2x2 crop. Expected values are written out by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  prepareLayersPaint,
  drawLayersToCanvas,
  type FailedPaint,
  type PaintAdmission,
  type PreparedPaint,
} from '../layer-renderer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { markPaintedDocument, paintedDocument } from '../painted-document.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import { bitmapFrom, imageDataFrom, installPixelCanvasElement } from '../../__tests__/fixtures/pixelCanvas.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { createLayerOperation } from '../layer-utils.ts';
import type { LayerOperation } from '../layer-types.ts';

const create = document.createElement.bind(document);

/** A paint that stood or left nothing behind: one that failed after it began to write is not the case under test here. */
function prepare(...args: Parameters<typeof prepareLayersPaint>): PreparedPaint | null {
  const result = prepareLayersPaint(...args);
  if (result?.kind === 'failed') throw new Error('The paint failed after it began to write the target');
  return result;
}

/** A paint that failed after it began to write the target and could not put the old presentation back. */
function failedPaint(...args: Parameters<typeof prepareLayersPaint>): FailedPaint {
  const result = prepareLayersPaint(...args);
  if (result?.kind !== 'failed') throw new Error(`expected a failed paint, got ${result ? result.kind : 'null'}`);
  return result;
}
const BLUE = [0, 0, 255, 255];
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];

const solid = (width: number, height: number, [r, g, b]: readonly number[]) => {
  const rows: [number, number, number, number, number][] = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.push([x, y, r!, g!, b!]);
  return imageDataFrom(width, height, rows);
};

function layerOf(width: number, height: number, colour: readonly number[], overrides: Partial<Layer> = {}): Layer {
  return {
    id: 'layer',
    name: 'layer',
    isBedrock: false,
    bitmap: bitmapFrom(solid(width, height, colour)),
    tmpCanvas: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width, height },
    presentationBounds: null,
    operations: [],
    ...overrides,
  };
}

function targetOf(width: number, height: number, colour: readonly number[]) {
  // Made without the recording spy: `made` lists what the renderer allocates, never the target.
  const canvas = create('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  context.fillStyle = `rgb(${colour[0]},${colour[1]},${colour[2]})`;
  context.fillRect(0, 0, width, height);
  return canvas;
}

/** Every pixel of the canvas has this colour. */
const isAll = (canvas: HTMLCanvasElement, colour: readonly number[]) => {
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let index = 0; index < data.length; index += 4) {
    if (colour.some((value, channel) => data[index + channel] !== value)) return false;
  }
  return true;
};

/** Every write of a dimension of the canvas, in order, as `axis:value`. */
function trackResizes(canvas: HTMLCanvasElement) {
  const writes: string[] = [];
  let width = canvas.width;
  let height = canvas.height;
  Object.defineProperties(canvas, {
    width: {
      configurable: true,
      get: () => width,
      set: (value: number) => {
        writes.push(`width:${value}`);
        width = value;
      },
    },
    height: {
      configurable: true,
      get: () => height,
      set: (value: number) => {
        writes.push(`height:${value}`);
        height = value;
      },
    },
  });
  return writes;
}

const fault = { emptying: false };
/** A test's hand on each surface the renderer makes, by order: 0 is the staging canvas, 1 the copy. */
let onCreated: ((element: HTMLCanvasElement, index: number) => void) | null = null;
/** The surfaces the renderer made through `document.createElement`, in order: the staging canvas, then the snapshot. */
const made: HTMLCanvasElement[] = [];

function refuseEmptying(surface: HTMLCanvasElement) {
  for (const axis of ['width', 'height'] as const) {
    const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
    Object.defineProperty(surface, axis, {
      configurable: true,
      get: () => real.get!.call(surface),
      set: (value: number) => {
        if (value === 0 && fault.emptying) return;
        real.set!.call(surface, value);
      },
    });
  }
}

const frameOf = (width: number, height: number): DocumentFrame => documentFrameFromSize({ width, height });
const crop = () => frameOf(2, 2);

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', undefined);
  installPixelCanvasElement();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
    const element = create(tag);
    if (element instanceof HTMLCanvasElement) {
      made.push(element);
      refuseEmptying(element);
      onCreated?.(element, made.length - 1);
    }
    return element;
  }) as typeof document.createElement);
});
afterEach(() => {
  overrideCanvasFilterSupport(null);
  onCreated = null;
  fault.emptying = false;
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  made.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a prepared paint', () => {
  it('paints the crop, holds the one private copy, and gives it back when the paint is accepted', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;

    expect(receipt).not.toBeNull();
    expect([target.width, target.height]).toEqual([2, 2]);
    expect(isAll(target, RED)).toBe(true);
    expect(receipt.held).toBe(true);
    // Staging and the copy are the only two surfaces; the copy is not empty while the receipt holds it.
    expect(made).toHaveLength(2);
    expect([made[1]!.width, made[1]!.height]).toEqual([4, 3]);

    expect(receipt.accept()).toBe(true);
    expect(receipt.held).toBe(false);
    expect(made.map((surface) => [surface.width, surface.height])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect([target.width, target.height]).toEqual([2, 2]);
    expect(isAll(target, RED)).toBe(true);
    expect(receipt.restore(), 'an accepted paint cannot be put back').toBe('given-back');
    expect(isAll(target, RED)).toBe(true);
  });

  it('puts the BLUE pixels, the 4x3 geometry and the paint mark back from the same copy, drawing and copying nothing', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    expect(paintedDocument(target), 'the paint forgot the old mark while it stands').toBeNull();
    const copy = made[1]!;
    const allocated = made.length;

    expect(receipt.restore()).toBe('restored');

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(made, 'no surface was made to put the old pixels back').toHaveLength(allocated);
    expect([copy.width, copy.height], 'the copy is given back once it has been used').toEqual([0, 0]);
    expect(receipt.held).toBe(false);
    expect(receipt.accept(), 'nothing is left to give back').toBe(true);
  });

  it('is the paint the ordinary draw makes, and the ordinary draw still gives everything back', () => {
    const a = targetOf(4, 3, BLUE);
    const b = targetOf(4, 3, BLUE);
    expect(drawLayersToCanvas(a, [layerOf(2, 2, RED)], crop(), undefined, 1, true)).toBe(true);
    const receipt = prepare(b, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    receipt.accept();
    expect([a.width, a.height]).toEqual([b.width, b.height]);
    expect(isAll(a, RED)).toBe(true);
    expect(isAll(b, RED)).toBe(true);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it('keeps the copy when putting back fails, and puts back on the next ask', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const context = target.getContext('2d')!;
    const drawImage = context.drawImage.bind(context) as (...args: unknown[]) => void;
    let refuse = true;
    (context as unknown as { drawImage: (...args: unknown[]) => void }).drawImage = (...args) => {
      if (refuse) throw new Error('blit refused');
      drawImage(...args);
    };

    expect(receipt.restore()).toBe('kept');
    expect(receipt.held, 'the copy is still held').toBe(true);
    expect([made[1]!.width, made[1]!.height]).toEqual([4, 3]);

    refuse = false;
    expect(receipt.restore()).toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(receipt.held).toBe(false);
  });

  it('writes nothing when the target is no longer the owner’s, and gives the copy back', () => {
    const target = targetOf(4, 3, BLUE);
    let current = true;
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    })!;
    current = false;

    expect(receipt.restore()).toBe('not-current');

    // The fresh target keeps what it has: the crop is still there, untouched by the old owner.
    expect([target.width, target.height]).toEqual([2, 2]);
    expect(isAll(target, RED)).toBe(true);
    expect(receipt.held).toBe(false);
    expect([made[1]!.width, made[1]!.height]).toEqual([0, 0]);
  });

  it('treats a stillCurrent that throws as not current', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => {
        throw new Error('gone');
      },
    });
    // It threw before the first write: the target was never touched.
    expect(receipt).toBeNull();
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('does not paint at all when the target is already not the owner’s: nothing is reserved, made or drawn', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const writes = trackResizes(target);
    const admit = vi.fn((_needed: PaintAdmission) => true);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => false,
      admit,
    });
    expect(receipt).toBeNull();
    expect(admit, 'no reservation is asked for a paint that cannot be made').not.toHaveBeenCalled();
    expect(made, 'no staging surface and no copy').toHaveLength(0);
    expect(writes, 'the target was never resized').toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('makes no surface when the reservation itself ended what it was for', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    let current = true;
    const admit = vi.fn((_needed: PaintAdmission) => {
      current = false;
      return true;
    });

    expect(
      prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, { stillCurrent: () => current, admit })
    ).toBeNull();

    expect(admit).toHaveBeenCalledTimes(1);
    expect(made, 'the owner that admitted it is no longer there: no staging surface').toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('makes no copy of the target when it was lost while the layers were drawn', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const writes = trackResizes(target);
    let current = true;
    const layer = layerOf(2, 2, RED);
    const bitmap = layer.bitmap;
    Object.defineProperty(layer, 'bitmap', {
      configurable: true,
      get: () => {
        current = false;
        return bitmap;
      },
    });

    expect(prepare(target, [layer], crop(), undefined, 1, true, { stillCurrent: () => current })).toBeNull();

    expect(
      made,
      'the staging surface was already made; the target is not copied for a paint that cannot be shown'
    ).toHaveLength(1);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
    expect(writes).toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
  });
});

describe('what a paint asks before it allocates', () => {
  it('states staging, the private copy and the larger of the two resizes, before anything is made', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const asked: PaintAdmission[] = [];
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      admit: (needed) => {
        expect(made, 'nothing is allocated before the answer').toHaveLength(0);
        asked.push(needed);
        return true;
      },
    });
    expect(receipt).not.toBeNull();
    // Staging 2x2. Copy 4x3. Going 4x3 -> 2x2 passes through 2x3 (24 bytes); coming back 2x2 -> 4x3 through 2x3 when the
    // height goes first (24) and not 4x2 (32); the new backing 4x3 is 48.
    expect(asked).toEqual([{ staging: 16, snapshot: 48, resizePeak: 48 }]);
  });

  it('refuses without allocating, resizing or drawing anything', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const writes = trackResizes(target);
    expect(prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, { admit: () => false })).toBeNull();
    expect(made).toHaveLength(0);
    expect(writes).toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('counts a refusal that throws as a refusal', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      admit: () => {
        throw new Error('ledger gone');
      },
    });
    expect(receipt).toBeNull();
    expect(made).toHaveLength(0);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('writes the height first when the width grows and the height shrinks, and asks for what the two directions pass through', () => {
    // 100x400 -> 300x150. Width first would pass through 300x400 (480000 bytes); height first through 100x150 (60000).
    const target = targetOf(100, 400, BLUE);
    const writes = trackResizes(target);
    const asked: PaintAdmission[] = [];
    const receipt = prepare(target, [layerOf(300, 150, RED)], frameOf(300, 150), undefined, 1, true, {
      admit: (needed) => {
        asked.push(needed);
        return true;
      },
    })!;
    expect(receipt).not.toBeNull();
    expect(writes).toEqual(['height:150', 'width:300']);
    // Forward peak: the new backing, 300x150 = 180000. Back: 300x150 -> 100x400 passes through 100x150 (width first) and
    // ends at 100x400 = 160000.
    expect(asked).toEqual([{ staging: 180000, snapshot: 160000, resizePeak: 180000 }]);

    writes.length = 0;
    expect(receipt.restore()).toBe('restored');
    expect(writes, 'coming back goes through the smaller backing too').toEqual(['width:100', 'height:400']);
    expect([target.width, target.height]).toEqual([100, 400]);
    expect(isAll(target, BLUE)).toBe(true);
  });
});

describe('a paint that would leave a visible layer out', () => {
  const unrenderable = () =>
    layerOf(2, 2, GREEN, {
      id: 'corrupt',
      operations: [
        { id: 'blur-1', args: { toolName: 'blur', radius: 'wide' }, enabled: true } as unknown as LayerOperation,
      ],
    });
  const unsupported = () =>
    layerOf(2, 2, GREEN, {
      id: 'blurred',
      operations: [createLayerOperation({ toolName: 'blur', radius: 3 } as never)],
    });

  it.each([
    ['arguments that cannot be rendered', unrenderable, () => undefined],
    ['a filter this browser cannot apply', unsupported, () => overrideCanvasFilterSupport(false)],
  ])('refuses, before the target is touched, a strict paint with a layer whose %s', (_name, make, setup) => {
    setup();
    const target = targetOf(4, 3, BLUE);
    const writes = trackResizes(target);
    const receipt = prepare(target, [layerOf(2, 2, RED), make()], crop(), undefined, 1, true);

    expect(receipt).toBeNull();
    expect(writes, 'the target was never resized').toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it.each([
    ['arguments that cannot be rendered', unrenderable, () => undefined],
    ['a filter this browser cannot apply', unsupported, () => overrideCanvasFilterSupport(false)],
  ])(
    'paints the rest of a best-effort paint with a layer whose %s, and says it is not complete',
    (_name, make, setup) => {
      setup();
      const target = targetOf(4, 3, BLUE);
      const receipt = prepare(target, [layerOf(2, 2, RED), make()], crop(), undefined, 1, false)!;

      expect(receipt).not.toBeNull();
      expect(receipt.complete).toBe(false);
      expect(isAll(target, RED)).toBe(true);
      expect(receipt.restore()).toBe('restored');
      expect(isAll(target, BLUE)).toBe(true);
    }
  );

  it('is complete when every visible layer is drawn, and a hidden layer that cannot render does not matter', () => {
    const target = targetOf(4, 3, BLUE);
    const hidden = { ...unrenderable(), visible: false };
    const receipt = prepare(target, [layerOf(2, 2, RED), hidden], crop(), undefined, 1, true)!;
    expect(receipt.complete).toBe(true);
    expect(isAll(target, RED)).toBe(true);
  });

  it('leaves the ordinary draw as it was: it still skips the layer and publishes the rest', () => {
    const target = targetOf(4, 3, BLUE);
    expect(drawLayersToCanvas(target, [layerOf(2, 2, RED), unrenderable()], crop(), undefined, 1, false)).toBe(true);
    expect(isAll(target, RED)).toBe(true);
  });
});

describe('a receipt asked twice, or after another paint', () => {
  it('puts back once: the second ask has nothing to put back', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    expect(receipt.restore()).toBe('restored');
    expect(receipt.restore()).toBe('given-back');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('says again what accept said: a copy that would not empty is not emptied by asking twice', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    fault.emptying = true;
    expect(receipt.accept()).toBe(false);
    fault.emptying = false;
    expect(receipt.accept(), 'the page still owes it until a retry settles it').toBe(false);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
    expect([made[1]!.width, made[1]!.height]).toEqual([0, 0]);
  });

  it('does not put an older presentation over a later paint of the same target', () => {
    const target = targetOf(4, 3, BLUE);
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const later = prepare(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
    expect(isAll(target, GREEN)).toBe(true);

    expect(first.restore(), 'the target shows a later paint that drew every layer').toBe('superseded-complete');
    expect(isAll(target, GREEN)).toBe(true);
    expect(first.held).toBe(false);

    // The later receipt still puts back what it covered: the first paint.
    expect(later.restore()).toBe('restored');
    expect(isAll(target, RED)).toBe(true);
    expect([target.width, target.height]).toEqual([2, 2]);
  });

  it('still puts back after a later paint failed and restored itself: the target shows this receipt’s paint again', () => {
    const target = targetOf(4, 3, BLUE);
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const context = target.getContext('2d')!;
    const drawImage = context.drawImage.bind(context) as (...args: unknown[]) => void;
    let failOnce = true;
    (context as unknown as { drawImage: (...args: unknown[]) => void }).drawImage = (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('blit refused');
      }
      drawImage(...args);
    };

    // The second paint fails while publishing and puts the first paint back from its own copy.
    expect(drawLayersToCanvas(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)).toBe(false);
    expect(isAll(target, RED)).toBe(true);

    expect(first.restore()).toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('leaves a later paint that could not be put back as the paint shown: the earlier receipt does not write over it', () => {
    const target = targetOf(4, 3, BLUE);
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const context = target.getContext('2d')!;
    (context as unknown as { drawImage: () => void }).drawImage = () => {
      throw new Error('every blit refused');
    };
    // The publish fails and so does putting the first paint back: nobody knows what the target shows.
    expect(drawLayersToCanvas(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)).toBe(false);
    expect(first.restore()).toBe('superseded-unknown');
  });

  it('unwinds in order: the later receipt first, then the earlier one', () => {
    const target = targetOf(4, 3, BLUE);
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const second = prepare(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
    expect(second.restore()).toBe('restored');
    expect(isAll(target, RED)).toBe(true);
    expect(first.restore()).toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('says when the later paint left a layer out', () => {
    const corrupt = layerOf(2, 2, GREEN, {
      id: 'corrupt',
      operations: [
        { id: 'blur-1', args: { toolName: 'blur', radius: 'wide' }, enabled: true } as unknown as LayerOperation,
      ],
    });
    const target = targetOf(4, 3, BLUE);
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const later = prepare(target, [layerOf(2, 2, RED), corrupt], crop(), undefined, 1, false)!;
    expect(later.complete).toBe(false);
    expect(first.restore()).toBe('superseded-partial');
    expect(later.restore()).toBe('restored');
  });

  it('answers not-current before superseded: a foreign mount is not a newer paint', () => {
    const target = targetOf(4, 3, BLUE);
    let current = true;
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    })!;
    prepare(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
    current = false;
    expect(first.restore()).toBe('not-current');
    expect(isAll(target, GREEN)).toBe(true);
  });

  it('treats a stillCurrent that throws when putting back as not current', () => {
    const target = targetOf(4, 3, BLUE);
    let throws = false;
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => {
        if (throws) throw new Error('gone');
        return true;
      },
    })!;
    throws = true;
    expect(receipt.restore()).toBe('not-current');
    expect(isAll(target, RED)).toBe(true);
    expect(receipt.held).toBe(false);
  });

  it('refuses a size that is not a number before asking or allocating anything', () => {
    const target = targetOf(4, 3, BLUE);
    const admit = vi.fn(() => true);
    expect(prepare(target, [layerOf(2, 2, RED)], crop(), undefined, Number.NaN, true, { admit })).toBeNull();
    expect(admit).not.toHaveBeenCalled();
    expect(made).toHaveLength(0);
    expect([target.width, target.height]).toEqual([4, 3]);
  });
});

describe('putting back after a crop', () => {
  it('goes back width first, through 4x2, which is smaller than the 4x3 it returns to', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const writes = trackResizes(target);
    expect(receipt.restore()).toBe('restored');
    expect(writes).toEqual(['width:4', 'height:3']);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('goes back height first when the width grows and the height shrinks', () => {
    // The target was 400x100 (wide), the document is 100x400 (tall); coming back the width grows while the height shrinks.
    const target = targetOf(400, 100, BLUE);
    const receipt = prepare(target, [layerOf(100, 400, RED)], frameOf(100, 400), undefined, 1, true)!;
    expect(isAll(target, RED)).toBe(true);
    const writes = trackResizes(target);
    expect(receipt.restore()).toBe('restored');
    expect(writes, 'through 400x400 would be 4x the larger end; height first passes through 100x100').toEqual([
      'height:100',
      'width:400',
    ]);
    expect(isAll(target, BLUE)).toBe(true);
  });
});

/**
 * A canvas whose setter for one axis ignores writes while `ignoring.on` is set, the next `ignoring.next` writes, and every write
 * after the first `ignoring.after` that took, as a native port may; reads stay honest.
 */
function ignoreAxis(canvas: HTMLCanvasElement, axis: 'width' | 'height') {
  const ignoring = { on: false, next: 0, after: Infinity, taken: 0 };
  const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
  Object.defineProperty(canvas, axis, {
    configurable: true,
    get: () => real.get!.call(canvas),
    set: (value: number) => {
      if (ignoring.on) return;
      if (ignoring.next > 0) {
        ignoring.next -= 1;
        return;
      }
      if (ignoring.taken >= ignoring.after) return;
      ignoring.taken += 1;
      real.set!.call(canvas, value);
    },
  });
  return ignoring;
}

describe('putting back is verified, not assumed', () => {
  it('stops before the width grows when the height did not shrink, keeps the copy, and puts back once the port takes it', () => {
    const target = targetOf(400, 100, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const receipt = prepare(target, [layerOf(100, 400, RED)], frameOf(100, 400), undefined, 1, true)!;
    const height = ignoreAxis(target, 'height');
    const writes = trackAxisWrites(target);
    const allocated = made.length;
    height.on = true;

    expect(receipt.restore(), 'the ignored shrink is not a restoration').toBe('kept');

    expect(target.width, 'the width never grew through 400x400').toBe(100);
    expect(writes.filter((write) => write.startsWith('width'))).toEqual([]);
    expect(paintedDocument(target), 'no old mark over a backing that is not the old one').toBeNull();
    expect(receipt.held).toBe(true);
    expect(made).toHaveLength(allocated);

    height.on = false;
    expect(receipt.restore()).toBe('restored');
    expect([target.width, target.height]).toEqual([400, 100]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(made, 'the retry allocated nothing').toHaveLength(allocated);
  });

  it('does not call it restored when the width growth was ignored', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const width = ignoreAxis(target, 'width');
    width.on = true;

    expect(receipt.restore()).toBe('kept');
    expect(target.width).toBe(2);
    expect(receipt.held).toBe(true);

    width.on = false;
    expect(receipt.restore()).toBe('restored');
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('does not call it restored when the ratio did not take, and the transform is the old ratio once it does', () => {
    const target = targetOf(4, 3, BLUE);
    target.setAttribute('data-hidpi-ratio', '2');
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    expect(target.getAttribute('data-hidpi-ratio')).toBeNull();
    const realSet = target.setAttribute.bind(target);
    let ignoring = true;
    target.setAttribute = ((name: string, value: string) => {
      if (!ignoring) realSet(name, value);
    }) as typeof target.setAttribute;

    expect(receipt.restore()).toBe('kept');
    expect(receipt.held).toBe(true);

    ignoring = false;
    expect(receipt.restore()).toBe('restored');
    expect(target.getAttribute('data-hidpi-ratio')).toBe('2');
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('does not call it restored when the context kept another transform than the old ratio', () => {
    const target = targetOf(4, 3, BLUE);
    target.setAttribute('data-hidpi-ratio', '2');
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const context = target.getContext('2d')! as unknown as { getTransform: () => unknown };
    let kept: unknown = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
    context.getTransform = () => kept;

    expect(receipt.restore()).toBe('kept');

    kept = { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 };
    expect(receipt.restore()).toBe('restored');
  });

  it('accepts a ratio the context keeps in single precision: 1.1 reads back a hair off and is still 1.1', () => {
    const target = targetOf(4, 3, BLUE);
    target.setAttribute('data-hidpi-ratio', '1.1');
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const context = target.getContext('2d')! as unknown as { getTransform: () => unknown };
    const single = Math.fround(1.1);
    expect(single).not.toBe(1.1);
    context.getTransform = () => ({ a: single, b: 0, c: 0, d: single, e: 0, f: 0 });

    expect(receipt.restore()).toBe('restored');
    expect(target.getAttribute('data-hidpi-ratio')).toBe('1.1');
  });

  it('clears what the paint left when the size did not change, so a transparent part of the old pixels comes back transparent', () => {
    const target = create('canvas');
    target.width = 4;
    target.height = 3;
    const context = target.getContext('2d')!;
    context.fillStyle = 'rgb(0,0,255)';
    context.fillRect(0, 0, 2, 3);
    const receipt = prepare(target, [layerOf(4, 3, RED)], frameOf(4, 3), undefined, 1, true)!;
    expect(isAll(target, RED)).toBe(true);
    // A browser empties the bitmap on every write of a dimension, even to the value it holds; the fixture only on a change.
    const writes = trackAxisWrites(target);
    for (const axis of ['width', 'height'] as const) {
      const tracked = Object.getOwnPropertyDescriptor(target, axis)!;
      Object.defineProperty(target, axis, {
        configurable: true,
        get: tracked.get,
        set: (value: number) => {
          tracked.set!.call(target, value);
          target.getContext('2d')!.clearRect(0, 0, target.width, target.height);
        },
      });
    }

    expect(receipt.restore()).toBe('restored');

    expect(
      writes,
      'the size already held, and both axes are still written: that is what clears the partial paint'
    ).toEqual(['width:4', 'height:3']);
    const data = target.getContext('2d')!.getImageData(0, 0, 4, 3).data;
    const pixel = (x: number, y: number) => Array.from(data.slice((y * 4 + x) * 4, (y * 4 + x) * 4 + 4));
    expect(pixel(0, 0)).toEqual(BLUE);
    expect(pixel(3, 2), 'the right half was transparent and is transparent again, not RED').toEqual([0, 0, 0, 0]);
  });

  it('never blits a copy that is not the backing it goes back into, and writes nothing to the target', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const copy = made[1]!;
    Object.defineProperty(copy, 'width', { configurable: true, get: () => 300 });
    const writes = trackAxisWrites(target);

    expect(receipt.restore()).toBe('kept');

    expect(writes, 'the target was not resized, so nothing of the paint was lost for a copy that cannot fit').toEqual(
      []
    );
    expect(isAll(target, RED)).toBe(true);
    expect(receipt.held).toBe(true);
  });

  it('refuses a copy of the wrong size before the target is touched at all', () => {
    const target = targetOf(4, 3, BLUE);
    vi.mocked(document.createElement).mockImplementation(((tag: string) => {
      const element = create(tag);
      if (element instanceof HTMLCanvasElement) {
        made.push(element);
        refuseEmptying(element);
        // The second surface is the copy: an allocation that did not take leaves it at the default width, and it still empties.
        if (made.length === 2) {
          let emptied = false;
          Object.defineProperty(element, 'width', {
            configurable: true,
            get: () => (emptied ? 0 : 300),
            set: (value: number) => {
              if (value === 0) emptied = true;
            },
          });
        }
      }
      return element;
    }) as typeof document.createElement);

    expect(prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)).toBeNull();

    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });
});

/** Every write of a dimension of the canvas from now on, in order, as `axis:value`. */
function trackAxisWrites(canvas: HTMLCanvasElement) {
  const writes: string[] = [];
  for (const axis of ['width', 'height'] as const) {
    const real =
      Object.getOwnPropertyDescriptor(canvas, axis) ??
      Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
    Object.defineProperty(canvas, axis, {
      configurable: true,
      get: () => real.get!.call(canvas),
      set: (value: number) => {
        writes.push(`${axis}:${value}`);
        real.set!.call(canvas, value);
      },
    });
  }
  return writes;
}

describe('a paint that failed after it began to write the target', () => {
  /** The target's blits are refused while `refusing.on` is set: the paint's own and the way back alike. */
  function refuseBlits(canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d')!;
    const real = context.drawImage.bind(context) as (...args: unknown[]) => void;
    const refusing = { on: true };
    (context as unknown as { drawImage: (...args: unknown[]) => void }).drawImage = (...args) => {
      if (refusing.on) throw new Error('blit refused');
      real(...args);
    };
    return refusing;
  }

  it('is not a null: the one copy stays held, the target is not passed off as untouched, and the owner puts BLUE back later', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const refusing = refuseBlits(target);

    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);

    expect('accept' in failed, 'a failed presentation cannot be accepted').toBe(false);
    expect(failed.held).toBe(true);
    expect(made, 'staging and the copy').toHaveLength(2);
    expect([made[0]!.width, made[0]!.height], 'staging is given back on its own').toEqual([0, 0]);
    expect([made[1]!.width, made[1]!.height], 'the only copy is not retired').toEqual([4, 3]);
    expect(paintedDocument(target), 'the old mark stays forgotten until the old pixels are verified back').toBeNull();
    const allocated = made.length;

    expect(failed.restore(), 'still refused').toBe('kept');
    expect(failed.held).toBe(true);

    refusing.on = false;
    expect(failed.restore()).toBe('restored');
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(made, 'the retries allocated nothing').toHaveLength(allocated);
    expect(failed.held).toBe(false);
  });

  it('is the same when the target had no context after the resize and the restore found none either', () => {
    const target = targetOf(4, 3, BLUE);
    const real = target.getContext.bind(target);
    let missing = true;
    target.getContext = ((kind: string) =>
      missing && target.width === 2 && target.height === 2 ? null : real(kind)) as typeof target.getContext;

    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);
    expect(failed.held).toBe(true);
    expect(failed.restore()).toBe('kept');

    missing = false;
    expect(failed.restore()).toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('is put back in order with an earlier receipt beneath it', () => {
    const target = targetOf(4, 3, BLUE);
    const first = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const refusing = refuseBlits(target);
    const failed = failedPaint(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true);
    expect(first.restore(), 'nobody can vouch for what the target shows').toBe('superseded-unknown');
    refusing.on = false;
    expect(failed.restore()).toBe('restored');
    expect(isAll(target, RED)).toBe(true);
  });

  it('writes nothing over a later paint, and gives its copy back', () => {
    const target = targetOf(4, 3, BLUE);
    const refusing = refuseBlits(target);
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);
    refusing.on = false;
    expect(drawLayersToCanvas(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)).toBe(true);

    expect(failed.restore()).toBe('superseded-complete');

    expect(isAll(target, GREEN)).toBe(true);
    expect(failed.held).toBe(false);
    expect([made[1]!.width, made[1]!.height]).toEqual([0, 0]);
  });

  it('is not current when the owner says the target is no longer its own', () => {
    const target = targetOf(4, 3, BLUE);
    let current = true;
    refuseBlits(target);
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    });
    current = false;
    expect(failed.restore()).toBe('not-current');
    expect(failed.held).toBe(false);
  });

  it('is given up by a caller that repaints anyway, once, and says so if asked again', () => {
    const target = targetOf(4, 3, BLUE);
    refuseBlits(target);
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);

    expect(failed.abandon()).toBe(true);
    expect(failed.abandon()).toBe(true);
    expect(failed.held).toBe(false);
    expect([made[1]!.width, made[1]!.height]).toEqual([0, 0]);
    expect(failed.restore()).toBe('given-back');
  });

  it('is what the ordinary draw still gives back, as it always did: false, and nothing held', () => {
    const target = targetOf(4, 3, BLUE);
    refuseBlits(target);

    expect(drawLayersToCanvas(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)).toBe(false);

    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it('does not keep a copy for a failure before the first write: stale, refused, or a layer that cannot be drawn', () => {
    const stale = targetOf(4, 3, BLUE);
    expect(
      prepareLayersPaint(stale, [layerOf(2, 2, RED)], crop(), undefined, 1, true, { stillCurrent: () => false })
    ).toBeNull();
    const refused = targetOf(4, 3, BLUE);
    expect(
      prepareLayersPaint(refused, [layerOf(2, 2, RED)], crop(), undefined, 1, true, { admit: () => false })
    ).toBeNull();
    expect(isAll(stale, BLUE) && isAll(refused, BLUE)).toBe(true);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });
});

describe('the surfaces a paint is made on are read back before it is reported', () => {
  const LEFT = [10, 20, 30, 255];
  const RIGHT = [200, 100, 50, 255];
  /** A 3x2 picture whose left column and right column differ, drawn at scale 2 onto a 6x4 backing. */
  const asymmetric = () => {
    const rows: [number, number, number, number, number][] = [];
    for (let y = 0; y < 2; y++) {
      rows.push([0, y, LEFT[0]!, LEFT[1]!, LEFT[2]!], [1, y, LEFT[0]!, LEFT[1]!, LEFT[2]!]);
      rows.push([2, y, RIGHT[0]!, RIGHT[1]!, RIGHT[2]!]);
    }
    return layerOf(3, 2, LEFT, { bitmap: bitmapFrom(imageDataFrom(3, 2, rows)) });
  };
  const paintAt2 = (target: HTMLCanvasElement, preparation?: Parameters<typeof prepareLayersPaint>[6]) =>
    prepareLayersPaint(target, [asymmetric()], frameOf(3, 2), undefined, 2, true, preparation);
  const pixelAt = (canvas: HTMLCanvasElement, x: number, y: number) =>
    Array.from(canvas.getContext('2d')!.getImageData(x, y, 1, 1).data);

  it('paints a healthy 3x2 document at scale 2 onto 6x4 and says it is complete', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = paintAt2(target);
    expect(receipt?.kind).toBe('prepared');
    expect([target.width, target.height]).toEqual([6, 4]);
    expect(target.getAttribute('data-hidpi-ratio')).toBe('2');
    expect((receipt as PreparedPaint).complete).toBe(true);
  });

  it('paints the exact pixels of an asymmetric picture when nothing was ignored', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepare(target, [asymmetric()], frameOf(3, 2), undefined, 1, true)!;
    expect([target.width, target.height]).toEqual([3, 2]);
    expect(pixelAt(target, 0, 0)).toEqual(LEFT);
    expect(pixelAt(target, 1, 1)).toEqual(LEFT);
    expect(pixelAt(target, 2, 0)).toEqual(RIGHT);
    expect(pixelAt(target, 2, 1)).toEqual(RIGHT);
    expect(receipt.complete).toBe(true);
  });

  it.each(['width', 'height'] as const)(
    'refuses, before anything is drawn or the target is touched, a staging surface that ignored its %s',
    (axis) => {
      const target = targetOf(4, 3, BLUE);
      markPaintedDocument(target, 'doc');
      const before = paintedDocument(target);
      onCreated = (element, index) => {
        if (index === 0) ignoreAxis(element, axis).next = 1;
      };

      expect(paintAt2(target)).toBeNull();

      expect(made, 'no copy was made of a target nobody touches').toHaveLength(1);
      expect([target.width, target.height]).toEqual([4, 3]);
      expect(isAll(target, BLUE)).toBe(true);
      expect(paintedDocument(target)).toBe(before);
      expect([made[0]!.width, made[0]!.height], 'the staging surface is given back').toEqual([0, 0]);
    }
  );

  it('refuses a staging surface whose context does not draw at the ratio it was resized at', () => {
    const target = targetOf(4, 3, BLUE);
    onCreated = (element, index) => {
      if (index !== 0) return;
      (element.getContext('2d') as unknown as { getTransform: () => unknown }).getTransform = () => ({
        a: 1,
        b: 0,
        c: 0,
        d: 1,
        e: 0,
        f: 0,
      });
    };
    expect(paintAt2(target)).toBeNull();
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it.each(['width', 'height'] as const)(
    'puts BLUE and the mark back when the target ignored its %s before anything was drawn on it',
    (axis) => {
      const target = targetOf(4, 3, BLUE);
      markPaintedDocument(target, 'doc');
      const before = paintedDocument(target);
      ignoreAxis(target, axis).next = 1;

      // The write had begun: the paint is a failed receipt, and the old presentation comes back only through it.
      const failed = paintAt2(target);
      expect(failed?.kind, 'a failed paint, not null').toBe('failed');
      expect(failed!.held).toBe(true);
      expect(failed!.restore()).toBe('restored');

      expect([target.width, target.height]).toEqual([4, 3]);
      expect(isAll(target, BLUE)).toBe(true);
      expect(paintedDocument(target)).toBe(before);
      expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
    }
  );

  it('puts BLUE back when the target did not keep the ratio', () => {
    const target = targetOf(4, 3, BLUE);
    const realSet = target.setAttribute.bind(target);
    let ignore = 1;
    target.setAttribute = ((name: string, value: string) => {
      if (ignore > 0) {
        ignore -= 1;
        return;
      }
      realSet(name, value);
    }) as typeof target.setAttribute;

    const failed = paintAt2(target);
    expect(failed?.kind, 'the write had begun: a failed paint').toBe('failed');
    expect(failed!.restore()).toBe('restored');

    expect(isAll(target, BLUE)).toBe(true);
    expect(target.getAttribute('data-hidpi-ratio')).toBeNull();
  });

  it('holds the copy as a failed paint when the target keeps ignoring its size, and puts BLUE back once it takes it', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    // The width takes its first write (6) and then refuses, the height refuses throughout: the paint finds 6x3, and putting back
    // finds a width that will not come back to 4.
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const height = ignoreAxis(target, 'height');
    height.on = true;

    const failed = failedPaint(target, [asymmetric()], frameOf(3, 2), undefined, 2, true);

    expect(failed.held).toBe(true);
    expect(paintedDocument(target)).toBeNull();
    expect(failed.restore(), 'still refused').toBe('kept');
    width.after = Infinity;
    height.on = false;
    expect(failed.restore()).toBe('restored');
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
  });

  it('leaves the ordinary draw as it was: it does not read the surfaces back', () => {
    const target = targetOf(4, 3, BLUE);
    onCreated = (element, index) => {
      if (index === 0) ignoreAxis(element, 'width').next = 1;
    };
    // The ordinary draw keeps what it always did; only a paint an owner judges afterwards is refused for a size it did not get.
    expect(drawLayersToCanvas(target, [asymmetric()], frameOf(3, 2), undefined, 2, false)).toBe(true);
  });
});

describe('a copy that leaves by any way leaves once, and a copy that would not empty is never reported as given back', () => {
  const arrange = (terminal: 'restored' | 'not-current' | 'superseded-complete') => {
    const target = targetOf(4, 3, BLUE);
    let current = true;
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    })!;
    const copy = made[1]!;
    if (terminal === 'superseded-complete') {
      expect(drawLayersToCanvas(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)).toBe(true);
    }
    if (terminal === 'not-current') current = false;
    return { target, receipt, copy };
  };

  it.each(['restored', 'not-current', 'superseded-complete'] as const)(
    'stays false for accept after %s when the copy did not empty, and the page still owes it',
    (terminal) => {
      const { receipt, copy } = arrange(terminal);
      fault.emptying = true;

      expect(receipt.restore()).toBe(terminal);

      expect(openPhysicalScope().retirementStarted(copy), 'the copy is owed to the page').toBe(true);
      expect(receipt.accept(), 'not a true for a copy that is still there').toBe(false);
      expect(receipt.accept(), 'and the same answer again').toBe(false);
      fault.emptying = false;
      expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
      expect([copy.width, copy.height], 'the page settled it').toEqual([0, 0]);
      expect(receipt.accept(), 'the first answer stands').toBe(false);
    }
  );

  it.each(['restored', 'not-current', 'superseded-complete'] as const)(
    'says true for accept after %s when the copy emptied',
    (terminal) => {
      const { receipt, copy } = arrange(terminal);
      expect(receipt.restore()).toBe(terminal);
      expect([copy.width, copy.height]).toEqual([0, 0]);
      expect(receipt.accept()).toBe(true);
    }
  );
});

describe('a surface the paint could not empty', () => {
  it('leaves the paint on screen but owed: the owner judges that, and puts BLUE back from the same copy', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    fault.emptying = true;
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    expect(receipt, 'the paint itself succeeded').not.toBeNull();
    expect(isAll(target, RED)).toBe(true);
    // The staging canvas would not empty: that is the page's debt, which the owner sees before it commits.
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    expect(openPhysicalScope().retirementStarted(made[0]!)).toBe(true);
    const allocated = made.length;

    expect(receipt.restore()).toBe('restored');

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(made, 'the way back allocated nothing').toHaveLength(allocated);
    // The debt stays until the surface empties; a retry then settles it and nothing is owed.
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    fault.emptying = false;
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(false);
  });

  it('keeps an accepted paint when the copy will not empty: the exact copy stays owed and the pixels stay', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const receipt = prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const copy = made[1]!;
    fault.emptying = true;

    expect(receipt.accept(), 'the copy did not empty').toBe(false);

    expect(isAll(target, RED)).toBe(true);
    expect([target.width, target.height]).toEqual([2, 2]);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    expect(openPhysicalScope().retirementStarted(copy)).toBe(true);
    expect(receipt.restore(), 'an accepted paint is never rolled back').toBe('given-back');
    expect(isAll(target, RED)).toBe(true);
    fault.emptying = false;
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
    expect([copy.width, copy.height]).toEqual([0, 0]);
  });
});

describe('a paint that fails after it began to write is put back only by the one guarded way back', () => {
  /** A target whose write that shows the paint fails once; the write that puts the old pixels back does not. */
  function failingBlit(target: HTMLCanvasElement) {
    const context = target.getContext('2d')!;
    const blit = context.drawImage.bind(context);
    const state = { failed: false };
    context.drawImage = ((...args: Parameters<typeof blit>) => {
      if (!state.failed) {
        state.failed = true;
        throw new Error('the write failed');
      }
      blit(...args);
    }) as typeof context.drawImage;
    return state;
  }

  it('hands out the failed paint with the copy held and the old pixels NOT yet back, and restore() puts BLUE, the geometry and the mark back', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const blit = failingBlit(target);

    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);

    expect(blit.failed).toBe(true);
    expect(failed.held, 'the only copy is held').toBe(true);
    expect(paintedDocument(target), 'the old mark is forgotten until the old pixels are back').toBeNull();
    expect([target.width, target.height], 'the target is where the failed write left it').toEqual([2, 2]);
    const allocated = made.length;

    expect(failed.restore()).toBe('restored');

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(made, 'nothing was allocated to put it back').toHaveLength(allocated);
    expect(failed.held).toBe(false);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it('writes nothing over a target whose owner has gone, and retires the copy', () => {
    const target = targetOf(4, 3, BLUE);
    failingBlit(target);
    let current = true;
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    });
    current = false;

    expect(failed.restore()).toBe('not-current');

    expect([target.width, target.height], 'the old rollback did not run').toEqual([2, 2]);
    expect(failed.held).toBe(false);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it('never restores over a newer complete paint of the same canvas, and leaves its mark alone', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const blit = failingBlit(target);
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);
    expect(blit.failed).toBe(true);
    // A later paint of the same canvas, complete, is what the target shows now.
    const later = prepare(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
    expect(later.complete).toBe(true);
    markPaintedDocument(target, 'later-doc');
    const mark = paintedDocument(target);

    expect(failed.restore()).toBe('superseded-complete');

    expect(isAll(target, GREEN), 'the later paint is untouched').toBe(true);
    expect(paintedDocument(target)).toBe(mark);
    expect(failed.held).toBe(false);
    expect(later.accept()).toBe(true);
  });

  it('keeps the right to put back apart from the right to start: rollbackCurrent restores while stillCurrent has ended, and starts nothing', () => {
    const target = targetOf(4, 3, BLUE);
    failingBlit(target);
    let forward = true;
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => forward,
      rollbackCurrent: () => true,
    });
    forward = false;

    expect(failed.restore(), 'the logical owner ended; the way back is still its own').toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);

    made.length = 0;
    const admit = vi.fn((_needed: PaintAdmission) => true);
    expect(
      prepare(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
        stillCurrent: () => false,
        rollbackCurrent: () => true,
        admit,
      }),
      'and it permits no start'
    ).toBeNull();
    expect(admit).not.toHaveBeenCalled();
    expect(made).toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('defaults the way back to stillCurrent: without a rollback authority of its own, an ended owner cannot put back', () => {
    const target = targetOf(4, 3, BLUE);
    failingBlit(target);
    let current = true;
    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    });
    current = false;
    expect(failed.restore()).toBe('not-current');
  });

  it('keeps the only copy and hands the failed paint out when the write fails, the old pixels cannot come back at once, and the logger throws', () => {
    const target = targetOf(4, 3, BLUE);
    failingBlit(target);
    const width = ignoreAxis(target, 'width');
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('the logger is gone');
    });

    const failed = failedPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true);
    width.on = true;
    expect(failed.restore()).toBe('kept');
    width.on = false;

    expect(failed.held).toBe(true);
    expect(failed.restore()).toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);
  });
});
