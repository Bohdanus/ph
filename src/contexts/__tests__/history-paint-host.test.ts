/**
 * PEWORK-1672 (P6.5a), the canvas half of a History command: the Store draws through `paint`, and the command settles with the
 * Store's answer before it releases the page. Real renderer, real pixels: the visible canvas is BLUE and 4x3, the document a RED
 * 2x2 crop; expected values are written out by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHistoryPaint, type HistoryPaintPorts } from '../history-paint-host.ts';
import type { PaintAdmission } from '../layer-renderer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import { markPaintedDocument, paintedDocument } from '../painted-document.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { Layer, LayerOperation, LayersRecord } from '../layer-types.ts';
import { bitmapFrom, imageDataFrom, installPixelCanvasElement } from '../../__tests__/fixtures/pixelCanvas.ts';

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

const recordOf = (...layers: Layer[]): LayersRecord => Object.fromEntries(layers.map((layer) => [layer.id, layer]));
const frameOf = (width: number, height: number): DocumentFrame => documentFrameFromSize({ width, height });
const crop = () => frameOf(2, 2);

function targetOf(width: number, height: number, colour: readonly number[]) {
  const canvas = create('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d')!;
  context.fillStyle = `rgb(${colour[0]},${colour[1]},${colour[2]})`;
  context.fillRect(0, 0, width, height);
  return canvas;
}

const isAll = (canvas: HTMLCanvasElement, colour: readonly number[]) => {
  const data = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let index = 0; index < data.length; index += 4) {
    if (colour.some((value, channel) => data[index + channel] !== value)) return false;
  }
  return true;
};

/**
 * A canvas whose setter for one axis ignores writes while `on` is set, the next `next` writes, and every write after the first
 * `after` that took, as a native port may; reads stay honest.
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

/** Surfaces that will not be emptied while `fault.emptying` is set: a copy that cannot be given back. */
const fault = { emptying: false };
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

/** The surfaces the renderer made through `document.createElement`, in order: the staging canvas, then the copy. */
const made: HTMLCanvasElement[] = [];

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
  fault.emptying = false;
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  made.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function hostOver(canvas: HTMLCanvasElement | null, extra: Partial<HistoryPaintPorts> = {}) {
  const state = { holds: true };
  const host = createHistoryPaint({
    canvas: () => canvas,
    devicePixelRatio: () => 1,
    holdsTarget: () => state.holds,
    ...extra,
  });
  return { host, state };
}

describe('the paint of a History command', () => {
  it('paints the crop in one synchronous call and keeps one copy; accepted when the Store published', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);

    expect([target.width, target.height]).toEqual([2, 2]);
    expect(isAll(target, RED)).toBe(true);
    expect(host.held(), 'the copy is held until the Store has answered').toBe(true);
    expect(made, 'staging and the copy, nothing else').toHaveLength(2);

    expect(host.settle(true)).toEqual({ state: 'accepted', copyGivenBack: true });
    expect(host.held()).toBe(false);
    expect(isAll(target, RED)).toBe(true);
    expect(made.map((surface) => [surface.width, surface.height])).toEqual([
      [0, 0],
      [0, 0],
    ]);
  });

  it('puts the BLUE pixels, the 4x3 geometry and the paint mark back, from the same copy, when the Store did not publish', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const allocated = made.length;

    expect(host.settle(false)).toEqual({ state: 'restored' });

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(made, 'nothing was made to put the old pixels back').toHaveLength(allocated);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('is the same answer however often the command asks: a settled paint has nothing left to settle', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
    expect(host.settle(true)).toEqual({ state: 'nothing-painted' });
    expect(host.retry()).toEqual({ state: 'nothing-painted' });
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('writes nothing, and keeps nothing, when a visible layer cannot be drawn: strict, then nothing to settle', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED, { bitmap: null })), crop())).toBe(false);

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(host.held()).toBe(false);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
  });

  it('draws every visible layer or writes nothing: a layer whose arguments cannot be rendered refuses the paint', () => {
    const target = targetOf(4, 3, BLUE);
    const writes: string[] = [];
    const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
    Object.defineProperty(target, 'width', {
      configurable: true,
      get: () => real.get!.call(target),
      set: (value: number) => {
        writes.push(`width:${value}`);
        real.set!.call(target, value);
      },
    });
    const corrupt = layerOf(2, 2, RED, {
      id: 'corrupt',
      order: 1,
      operations: [
        { id: 'blur-1', args: { toolName: 'blur', radius: 'wide' }, enabled: true } as unknown as LayerOperation,
      ],
    });
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED), corrupt), crop())).toBe(false);

    expect(writes, 'the target was never resized').toEqual([]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('is refused before anything is allocated when the page cannot admit the paint, and the admission is asked once', () => {
    const target = targetOf(4, 3, BLUE);
    const admit = vi.fn((_needed: PaintAdmission) => false);
    const { host } = hostOver(target, { admit });

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);

    expect(admit).toHaveBeenCalledTimes(1);
    expect(admit.mock.calls[0]![0]).toMatchObject({ staging: expect.any(Number), snapshot: expect.any(Number) });
    expect(made, 'nothing was made').toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
  });

  it('writes nothing when the command no longer holds the canvas at the paint', () => {
    const target = targetOf(4, 3, BLUE);
    const { host, state } = hostOver(target);
    state.holds = false;

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
  });

  it('does not write the old pixels over a canvas the command no longer holds, and gives the copy back', () => {
    const target = targetOf(4, 3, BLUE);
    const { host, state } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    state.holds = false;

    expect(host.settle(false)).toEqual({ state: 'left', restore: 'not-current' });

    expect([target.width, target.height], 'the canvas is left as it is').toEqual([2, 2]);
    expect(isAll(target, RED)).toBe(true);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('refuses a second paint while a copy is held, writing nothing: the way back of the first is not lost', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const copy = made[1]!;

    expect(host.paint(recordOf(layerOf(3, 3, BLUE)), frameOf(3, 3))).toBe(false);

    expect([target.width, target.height]).toEqual([2, 2]);
    expect([copy.width, copy.height], 'the first copy is still the way back').toEqual([4, 3]);
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('refuses a second paint while a copy is held even when the canvas has gone: no receipt is lost', () => {
    const state: { canvas: HTMLCanvasElement | null } = { canvas: targetOf(4, 3, BLUE) };
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      holdsTarget: () => true,
    });
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    state.canvas = null;

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(host.held()).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'restored' });
  });

  it('says it drew when there is no canvas, and has nothing to settle', () => {
    const { host } = hostOver(null);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(made).toHaveLength(0);
    expect(host.held()).toBe(false);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
    expect(host.settle(true)).toEqual({ state: 'nothing-painted' });
  });

  it('asks the display ratio where it paints, and draws at it', () => {
    const target = targetOf(4, 3, BLUE);
    const ratio = vi.fn(() => 2);
    const { host } = hostOver(target, { devicePixelRatio: ratio });
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    expect(ratio).toHaveBeenCalledTimes(1);
    expect([target.width, target.height]).toEqual([4, 4]);
    expect(target.getAttribute('data-hidpi-ratio')).toBe('2');
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(target.getAttribute('data-hidpi-ratio')).toBeNull();
  });
});

describe('putting back that cannot be confirmed at once', () => {
  it('is retried once at once, and the canvas is restored when that one attempt takes', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    // The first write of the putting back is ignored; the second attempt is taken.
    ignoreAxis(target, 'width').next = 1;

    expect(host.settle(false)).toEqual({ state: 'restored' });

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(host.held()).toBe(false);
    expect(made.every((surface) => surface.width === 0 && surface.height === 0)).toBe(true);
  });

  it('keeps the copy and the identity of the paint when the retry fails too, allocates nothing, and is restored by an explicit retry', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const allocated = made.length;
    const copy = made[1]!;
    const width = ignoreAxis(target, 'width');
    width.on = true;

    expect(host.settle(false)).toEqual({ state: 'kept' });

    expect(host.held(), 'the copy is the only way back').toBe(true);
    expect([copy.width, copy.height]).toEqual([4, 3]);
    expect(paintedDocument(target), 'the old mark is not claimed for a canvas that may show the new paint').toBeNull();
    expect(made).toHaveLength(allocated);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop()), 'and no paint is made over it').toBe(false);

    width.on = false;
    expect(host.retry()).toEqual({ state: 'restored' });
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(host.held()).toBe(false);
    expect([copy.width, copy.height]).toEqual([0, 0]);
    expect(host.retry(), 'and there is nothing left to retry').toEqual({ state: 'nothing-painted' });
  });

  it('is one attempt per explicit retry, not a loop: a retry that fails leaves the copy held and the same answer', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const width = ignoreAxis(target, 'width');
    width.on = true;
    expect(host.settle(false)).toEqual({ state: 'kept' });
    expect(host.retry()).toEqual({ state: 'kept' });
    expect(host.retry()).toEqual({ state: 'kept' });
    expect(host.held()).toBe(true);
    // One explicit retry is one attempt: its first write is ignored, so it is not confirmed, and it does not try again by itself.
    width.on = false;
    width.next = 1;
    expect(host.retry()).toEqual({ state: 'kept' });
    expect(host.held()).toBe(true);
    expect(host.retry()).toEqual({ state: 'restored' });
  });

  it('holds a paint that failed after it began to write, refuses, and restores it when the canvas takes its size again', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    // The width takes its first write (2) and then refuses; the height refuses throughout: the paint finds 2x3 and cannot go back.
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const height = ignoreAxis(target, 'height');
    height.on = true;
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop()), 'the Store is told it could not be drawn').toBe(false);
    expect(host.held(), 'but the copy is the way back of a canvas that was written').toBe(true);

    expect(host.settle(false), 'whatever the Store says, a failed paint is put back, and it cannot yet be').toEqual({
      state: 'kept',
    });
    width.after = Infinity;
    height.on = false;
    expect(host.retry()).toEqual({ state: 'restored' });
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(host.held()).toBe(false);
  });

  it('does not accept a paint the Store refused, whatever asks afterwards: the first answer is the answer', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const width = ignoreAxis(target, 'width');
    width.on = true;
    expect(host.settle(false)).toEqual({ state: 'kept' });
    width.on = false;

    expect(host.settle(true), 'not an acceptance: the copy is the way back, and it is used').toEqual({
      state: 'restored',
    });
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('does not accept a failed paint even when the Store says it published', () => {
    const target = targetOf(4, 3, BLUE);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const height = ignoreAxis(target, 'height');
    height.on = true;
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    width.after = Infinity;
    height.on = false;

    expect(host.settle(true), 'there is no acceptance to give: the canvas is put back').toEqual({ state: 'restored' });
    expect(isAll(target, BLUE)).toBe(true);
  });
});

describe('an accepted paint whose copy would not empty', () => {
  it('stays accepted, says the copy was not given back, and leaves it to the page to settle', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const copy = made[1]!;
    fault.emptying = true;

    expect(host.settle(true)).toEqual({ state: 'accepted', copyGivenBack: false });

    expect(isAll(target, RED)).toBe(true);
    expect([copy.width, copy.height], 'it did not empty').toEqual([4, 3]);
    expect(openPhysicalScope().retirementStarted(copy), 'and it is owed to the page').toBe(true);
    expect(host.held()).toBe(false);
    fault.emptying = false;
    expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
    expect([copy.width, copy.height], 'the page settled it').toEqual([0, 0]);
  });

  it('puts the old pixels back when the Store did not publish, with a copy that would not empty: restored, the copy still owed', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const copy = made[1]!;
    fault.emptying = true;

    expect(host.settle(false)).toEqual({ state: 'restored' });

    expect(isAll(target, BLUE)).toBe(true);
    expect(openPhysicalScope().retirementStarted(copy)).toBe(true);
    fault.emptying = false;
    openPhysicalScope().retryUnsettledMemory();
    expect([copy.width, copy.height]).toEqual([0, 0]);
  });
});
