/**
 * PEWORK-1672 (P6.2), the transactional paint: `prepareLayersPaint` paints like `drawLayersToCanvas` but keeps the ONE private
 * copy of the previous presentation in a receipt, so the owner that judges the paint afterwards can accept it or put the old
 * pixels, geometry, ratio and paint mark back from that same copy, without drawing or copying anything again.
 *
 * Real pixels: the visible canvas is BLUE and 4x3, the document a RED 2x2 crop. Expected values are written out by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { prepareLayersPaint, drawLayersToCanvas, type PaintAdmission } from '../layer-renderer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { markPaintedDocument, paintedDocument } from '../painted-document.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import { bitmapFrom, imageDataFrom, installPixelCanvasElement } from '../../__tests__/fixtures/pixelCanvas.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { createLayerOperation } from '../layer-utils.ts';
import type { LayerOperation } from '../layer-types.ts';

const create = document.createElement.bind(document);
const BLUE = [0, 0, 255, 255];
const RED = [255, 0, 0, 255];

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
    }
    return element;
  }) as typeof document.createElement);
});
afterEach(() => {
  overrideCanvasFilterSupport(null);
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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;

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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
    const receipt = prepareLayersPaint(b, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    receipt.accept();
    expect([a.width, a.height]).toEqual([b.width, b.height]);
    expect(isAll(a, RED)).toBe(true);
    expect(isAll(b, RED)).toBe(true);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it('keeps the copy when putting back fails, and puts back on the next ask', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => {
        throw new Error('gone');
      },
    });
    // It threw before the first write: the target was never touched.
    expect(receipt).toBeNull();
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('does not paint at all when the target is already not the owner’s', () => {
    const target = targetOf(4, 3, BLUE);
    const writes = trackResizes(target);
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => false,
    });
    expect(receipt).toBeNull();
    expect(writes, 'the target was never resized').toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });
});

describe('what a paint asks before it allocates', () => {
  it('states staging, the private copy and the larger of the two resizes, before anything is made', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const asked: PaintAdmission[] = [];
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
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
    expect(
      prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, { admit: () => false })
    ).toBeNull();
    expect(made).toHaveLength(0);
    expect(writes).toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('counts a refusal that throws as a refusal', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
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
    const receipt = prepareLayersPaint(target, [layerOf(300, 150, RED)], frameOf(300, 150), undefined, 1, true, {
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
  const GREEN = [0, 255, 0, 255];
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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED), make()], crop(), undefined, 1, true);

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
      const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED), make()], crop(), undefined, 1, false)!;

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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED), hidden], crop(), undefined, 1, true)!;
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
  const GREEN = [0, 255, 0, 255];

  it('puts back once: the second ask has nothing to put back', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    expect(receipt.restore()).toBe('restored');
    expect(receipt.restore()).toBe('given-back');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('says again what accept said: a copy that would not empty is not emptied by asking twice', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
    const first = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const later = prepareLayersPaint(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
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
    const first = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
    const first = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
    const first = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const second = prepareLayersPaint(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
    expect(second.restore()).toBe('restored');
    expect(isAll(target, RED)).toBe(true);
    expect(first.restore()).toBe('restored');
    expect(isAll(target, BLUE)).toBe(true);
    expect([target.width, target.height]).toEqual([4, 3]);
  });

  it('says when the later paint left a layer out, and that a target the renderer never painted is unknown', () => {
    const corrupt = layerOf(2, 2, GREEN, {
      id: 'corrupt',
      operations: [
        { id: 'blur-1', args: { toolName: 'blur', radius: 'wide' }, enabled: true } as unknown as LayerOperation,
      ],
    });
    const target = targetOf(4, 3, BLUE);
    const first = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const later = prepareLayersPaint(target, [layerOf(2, 2, RED), corrupt], crop(), undefined, 1, false)!;
    expect(later.complete).toBe(false);
    expect(first.restore()).toBe('superseded-partial');
    expect(later.restore()).toBe('restored');
  });

  it('answers not-current before superseded: a foreign mount is not a newer paint', () => {
    const target = targetOf(4, 3, BLUE);
    let current = true;
    const first = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
      stillCurrent: () => current,
    })!;
    prepareLayersPaint(target, [layerOf(2, 2, GREEN)], crop(), undefined, 1, true)!;
    current = false;
    expect(first.restore()).toBe('not-current');
    expect(isAll(target, GREEN)).toBe(true);
  });

  it('treats a stillCurrent that throws when putting back as not current', () => {
    const target = targetOf(4, 3, BLUE);
    let throws = false;
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true, {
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
    expect(prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, Number.NaN, true, { admit })).toBeNull();
    expect(admit).not.toHaveBeenCalled();
    expect(made).toHaveLength(0);
    expect([target.width, target.height]).toEqual([4, 3]);
  });
});

describe('putting back after a crop', () => {
  it('goes back width first, through 4x2, which is smaller than the 4x3 it returns to', () => {
    const target = targetOf(4, 3, BLUE);
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
    const writes = trackResizes(target);
    expect(receipt.restore()).toBe('restored');
    expect(writes).toEqual(['width:4', 'height:3']);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('goes back height first when the width grows and the height shrinks', () => {
    // The target was 400x100 (wide), the document is 100x400 (tall); coming back the width grows while the height shrinks.
    const target = targetOf(400, 100, BLUE);
    const receipt = prepareLayersPaint(target, [layerOf(100, 400, RED)], frameOf(100, 400), undefined, 1, true)!;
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

describe('a surface the paint could not empty', () => {
  it('leaves the paint on screen but owed: the owner judges that, and puts BLUE back from the same copy', () => {
    const target = targetOf(4, 3, BLUE);
    made.length = 0;
    fault.emptying = true;
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
    const receipt = prepareLayersPaint(target, [layerOf(2, 2, RED)], crop(), undefined, 1, true)!;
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
