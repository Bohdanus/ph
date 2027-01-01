/**
 * PEWORK-1672 (P6.5a), the canvas half of a History command: the Store draws through `paint`, and the command settles with the
 * Store's answer before it releases the page. Real renderer, real pixels: the visible canvas is BLUE and 4x3, the document a RED
 * 2x2 crop; expected values are written out by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHistoryPaint, type HistoryPaintPorts } from '../history-paint-host.ts';
import type { PaintAdmission } from '../layer-renderer.ts';
import { documentFrameFromSize, type DocumentFrame } from '../document-frame.ts';
import {
  markPaintedDocument,
  markPresentationUnavailable,
  paintedDocument,
  presentationUnavailable,
} from '../painted-document.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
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
const fault = { emptying: false, configure: null as null | ((surface: HTMLCanvasElement, index: number) => void) };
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
      fault.configure?.(element, made.length - 1);
    }
    return element;
  }) as typeof document.createElement);
});
afterEach(() => {
  fault.emptying = false;
  fault.configure = null;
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
    stamp: () => ({}),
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

  it('is the same answer however often the command asks: the first settlement is the settlement, and only a kept one is retried', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect(host.settle(true), 'a later yes does not turn a refusal into an acceptance').toEqual({ state: 'restored' });
    expect(host.retry(), 'nothing is kept, so there is nothing to retry').toBeNull();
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

  it('refuses a second paint while a copy is held even when the canvas has gone, and a canvas that has gone is not written over', () => {
    const first = targetOf(4, 3, BLUE);
    const state: { canvas: HTMLCanvasElement | null } = { canvas: first };
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
    });
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    state.canvas = null;

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(host.held(), 'the receipt of the first is not lost').toBe(true);
    expect(host.settle(false), 'the canvas is no longer the one the paint was made on').toEqual({
      state: 'left',
      restore: 'not-current',
    });
    expect(isAll(first, RED), 'and it is not written over').toBe(true);
    expect(host.held()).toBe(false);
  });

  it('does not say it drew when there is no canvas, allocates nothing, and has nothing to settle', () => {
    const { host } = hostOver(null);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(made).toHaveLength(0);
    expect(host.held()).toBe(false);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
    expect(host.settle(true)).toEqual({ state: 'nothing-painted' });
  });

  it('is one attempt: after a refusal for no canvas, a canvas that appears is not painted on', () => {
    const state: { canvas: HTMLCanvasElement | null } = { canvas: null };
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
    });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    state.canvas = targetOf(4, 3, BLUE);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(made).toHaveLength(0);
    expect(isAll(state.canvas, BLUE)).toBe(true);
  });

  it.each([
    ['accepted', true],
    ['restored', false],
  ])('is one attempt: after a paint that was %s, another paint allocates and writes nothing', (_name, published) => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    host.settle(published);
    const allocated = made.length;
    const shown = [target.width, target.height];

    expect(host.paint(recordOf(layerOf(3, 3, BLUE)), frameOf(3, 3))).toBe(false);

    expect(made).toHaveLength(allocated);
    expect([target.width, target.height]).toEqual(shown);
    expect(isAll(target, published ? RED : BLUE)).toBe(true);
  });

  it('is one attempt even when the only thing that happened was a settlement: a paint after it has no one to put it back', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(made).toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('does not accept a paint the Store was told no about, whatever is later said to have been published', () => {
    const target = targetOf(4, 3, BLUE);
    const other = targetOf(4, 3, BLUE);
    const state: { canvas: HTMLCanvasElement } = { canvas: target };
    const context = target.getContext('2d')!;
    const blit = context.drawImage.bind(context);
    context.drawImage = ((...args: Parameters<typeof blit>) => {
      blit(...args);
      state.canvas = other;
    }) as typeof context.drawImage;
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
    });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    state.canvas = target;

    expect(
      host.settle(true),
      "told no, so never an acceptance: the canvas is the command's again, and the old pixels return"
    ).toEqual({
      state: 'restored',
    });
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('puts nothing back by being asked early: retry before the Store has answered does nothing, and the paint is then accepted', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());

    expect(host.retry()).toBeNull();

    expect(isAll(target, RED), 'the prepared paint stands').toBe(true);
    expect(host.held()).toBe(true);
    expect(host.settle(true)).toEqual({ state: 'accepted', copyGivenBack: true });
    expect(isAll(target, RED)).toBe(true);
  });

  it("starts nothing for a canvas that is not the command's at entry, and not the one captured later", () => {
    const target = targetOf(4, 3, BLUE);
    const other = targetOf(4, 3, BLUE);
    const admit = vi.fn((_needed: PaintAdmission) => true);
    const state: { canvas: HTMLCanvasElement } = { canvas: target };
    const revoking = vi.fn((_needed: PaintAdmission) => {
      state.canvas = other;
      return true;
    });

    const stale = hostOver(target, { admit });
    stale.state.holds = false;
    expect(stale.host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(admit, 'nothing is reserved for a paint that cannot be made').not.toHaveBeenCalled();
    expect(made).toHaveLength(0);

    const revoked = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
      admit: revoking,
    });
    expect(revoked.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(revoking).toHaveBeenCalledTimes(1);
    expect(made, 'a reservation that ended the paint it was for makes no surface').toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
    expect(isAll(other, BLUE)).toBe(true);
    expect(revoked.held()).toBe(false);
  });

  it('makes no copy and writes nothing when the canvas is replaced while the layers are drawn on the staging surface', () => {
    const target = targetOf(4, 3, BLUE);
    const other = targetOf(4, 3, BLUE);
    const state: { canvas: HTMLCanvasElement } = { canvas: target };
    const layer = layerOf(2, 2, RED);
    const bitmap = layer.bitmap;
    Object.defineProperty(layer, 'bitmap', {
      configurable: true,
      get: () => {
        state.canvas = other;
        return bitmap;
      },
    });
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
    });

    expect(host.paint(recordOf(layer), crop())).toBe(false);

    expect(made, 'the staging surface only: no copy of the canvas was made').toHaveLength(1);
    expect(isAll(target, BLUE)).toBe(true);
    expect(isAll(other, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
  });

  it('refuses a paint whose canvas was replaced at the last moment, keeps its receipt, and puts nothing over the successor', () => {
    const target = targetOf(4, 3, BLUE);
    const other = targetOf(4, 3, BLUE);
    const state: { canvas: HTMLCanvasElement } = { canvas: target };
    const context = target.getContext('2d')!;
    const blit = context.drawImage.bind(context);
    // The target is replaced by the very write that shows the paint: after the renderer's last look and before it returned.
    context.drawImage = ((...args: Parameters<typeof blit>) => {
      blit(...args);
      state.canvas = other;
    }) as typeof context.drawImage;
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
    });

    expect(
      host.paint(recordOf(layerOf(2, 2, RED)), crop()),
      'the Store is told it is not on the canvas it asked for'
    ).toBe(false);

    expect(host.held(), 'the receipt is kept, so that no copy is lost').toBe(true);
    expect(host.settle(false)).toEqual({ state: 'left', restore: 'not-current' });
    expect(isAll(other, BLUE), 'the successor is not written').toBe(true);
    expect(host.held()).toBe(false);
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
    expect(host.retry(), 'and there is nothing left to retry').toBeNull();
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

    expect(host.settle(true), 'not an acceptance, and not a retry either: only retry() acts on a kept copy').toEqual({
      state: 'kept',
    });
    expect(host.held()).toBe(true);
    expect(host.retry()).toEqual({ state: 'restored' });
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

describe('a report that cannot be made changes neither the paint nor the way back', () => {
  const hostile = () =>
    vi.spyOn(console, 'error').mockImplementation(() => {
      throw new Error('the logger is gone');
    });

  it('hands out the failed paint and keeps the only copy when the logger throws on a write that failed and could not be put back', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const height = ignoreAxis(target, 'height');
    height.on = true;
    hostile();
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop()), 'the Store is refused, not thrown at').toBe(false);
    expect(host.held(), 'and it heard of the copy').toBe(true);
    const allocated = made.length;

    expect(host.settle(false)).toEqual({ state: 'kept' });
    width.after = Infinity;
    height.on = false;
    expect(host.retry()).toEqual({ state: 'restored' });

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(made, 'no new allocation to put it back').toHaveLength(allocated);
  });

  it('still hands out the prepared paint when the page cannot take the receipt of the staging surface and the logger throws', () => {
    const target = targetOf(4, 3, BLUE);
    hostile();
    const { host } = hostOver(target);
    const retire = vi.spyOn(pageView(), 'retire').mockImplementationOnce(() => {
      throw new Error('the page could not take the receipt');
    });

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(retire).toHaveBeenCalled();
    retire.mockRestore();

    expect(isAll(target, RED)).toBe(true);
    expect(host.held()).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('refuses, and puts the old pixels back, when a write fails and is put back while the logger throws', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const context = target.getContext('2d')!;
    const blit = context.drawImage.bind(context);
    let failed = false;
    // The write that shows the paint fails once; the write that puts the old pixels back does not.
    context.drawImage = ((...args: Parameters<typeof blit>) => {
      if (!failed) {
        failed = true;
        throw new Error('the write failed');
      }
      blit(...args);
    }) as typeof context.drawImage;
    hostile();
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);

    expect(failed).toBe(true);
    // The write had begun: the host holds the receipt, and the old pixels come back through it when the Store has answered.
    expect(host.held()).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'restored' });
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
    expect(host.held()).toBe(false);
  });

  it('refuses a composition that cannot be made, untouched, when the logger throws', () => {
    const target = targetOf(4, 3, BLUE);
    const layer = layerOf(2, 2, RED);
    Object.defineProperty(layer, 'bitmap', {
      configurable: true,
      get: () => {
        throw new Error('the layer cannot be drawn');
      },
    });
    hostile();
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layer), crop())).toBe(false);

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('refuses, and leaves the canvas as it was, when the private copy cannot take the size it keeps and the logger throws', () => {
    const target = targetOf(4, 3, BLUE);
    // The second surface the renderer makes is the copy of the canvas: it ignores the size it is given.
    fault.configure = (surface, index) => {
      if (index === 1) ignoreAxis(surface, 'width').on = true;
    };
    hostile();
    const { host } = hostOver(target);

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);

    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
  });

  it('still puts the old pixels back when the logger throws while it does', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target);
    host.paint(recordOf(layerOf(2, 2, RED)), crop());
    const width = ignoreAxis(target, 'width');
    width.on = true;
    hostile();

    expect(host.settle(false), 'a failed putting back is reported, not thrown').toEqual({ state: 'kept' });
    width.on = false;
    expect(host.retry()).toEqual({ state: 'restored' });
    expect(isAll(target, BLUE)).toBe(true);
  });
});

describe('the right to put back is asked apart from the right to start', () => {
  it("writes nothing while the target is not the command's, yet puts BLUE back under the rollback authority alone", () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const state = { forward: true, rollback: true };
    const { host } = hostOver(target, { holdsTarget: () => state.forward, holdsRollback: () => state.rollback });

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    state.forward = false;

    expect(host.settle(false), 'the command ended, the page did not').toEqual({ state: 'restored' });
    expect([target.width, target.height]).toEqual([4, 3]);
    expect(isAll(target, BLUE)).toBe(true);
    expect(paintedDocument(target)).toBe(before);
  });

  it('does not put back when the rollback authority is gone, whatever the forward one says, and retires the copy', () => {
    const target = targetOf(4, 3, BLUE);
    const state = { forward: true, rollback: true };
    const { host } = hostOver(target, { holdsTarget: () => state.forward, holdsRollback: () => state.rollback });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    state.rollback = false;

    expect(host.settle(false)).toEqual({ state: 'left', restore: 'not-current' });
    expect([target.width, target.height], 'the paint stays where it was written').toEqual([2, 2]);
    expect(host.held()).toBe(false);
    expect(
      made.every((surface) => surface.width === 0 && surface.height === 0),
      'the copy is retired'
    ).toBe(true);
  });

  it('starts nothing under the rollback authority: a forward refusal ends the paint before anything is made', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target, { holdsTarget: () => false, holdsRollback: () => true });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(made, 'nothing was made').toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
  });

  it('asks the forward authority for the way back when no rollback authority is given', () => {
    const target = targetOf(4, 3, BLUE);
    const state = { forward: true };
    const { host } = hostOver(target, { holdsTarget: () => state.forward });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    state.forward = false;
    expect(host.settle(false)).toEqual({ state: 'left', restore: 'not-current' });
  });

  it('still requires the canvas to be the one it captured, whatever the rollback authority says', () => {
    const first = targetOf(4, 3, BLUE);
    const second = targetOf(6, 5, BLUE);
    const state = { canvas: first };
    const host = createHistoryPaint({
      canvas: () => state.canvas,
      devicePixelRatio: () => 1,
      stamp: () => ({}),
      holdsTarget: () => true,
      holdsRollback: () => true,
    });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    state.canvas = second;
    expect(host.settle(false)).toEqual({ state: 'left', restore: 'not-current' });
    expect([second.width, second.height], 'the other canvas was not written').toEqual([6, 5]);
  });
});

describe('giving up a copy that cannot be put back', () => {
  it('gives the copy up without writing, says the owner is gone, and is final', () => {
    const target = targetOf(4, 3, BLUE);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const { host } = hostOver(target);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'kept' });
    width.after = Infinity;

    expect(host.giveUp()).toEqual({ state: 'left', restore: 'not-current' });

    expect(host.held()).toBe(false);
    expect(host.retry(), 'nothing left to retry').toBeNull();
    expect(host.settle(true), 'the answer is final').toEqual({ state: 'left', restore: 'not-current' });
    expect(
      made.every((surface) => surface.width === 0 && surface.height === 0),
      'the copy is retired'
    ).toBe(true);
    expect(host.giveUp(), 'and there is nothing to give up').toBeNull();
  });

  it('gives up a failed paint too, and says null when nothing was held', () => {
    const target = targetOf(4, 3, BLUE);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const height = ignoreAxis(target, 'height');
    height.on = true;
    const { host } = hostOver(target);
    expect(host.giveUp(), 'before any paint').toBeNull();
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(host.held()).toBe(true);

    expect(host.giveUp()).toEqual({ state: 'left', restore: 'not-current' });
    expect(host.held()).toBe(false);
  });
});

describe('a putting back that cannot be confirmed leaves the canvas explicitly unavailable', () => {
  it('marks it, with the stamp the owner gave before anything was written, when both the putting back and its retry are refused', () => {
    const target = targetOf(4, 3, BLUE);
    markPaintedDocument(target, 'doc');
    const before = paintedDocument(target);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const expected = { accepted: 'the state the canvas was meant to show' };
    const seen: number[] = [];
    const { host } = hostOver(target, {
      stamp: () => {
        seen.push(target.width);
        return expected;
      },
    });
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(seen, 'asked once, before the first write').toEqual([4]);
    expect(presentationUnavailable(target), 'nothing is owed while the Store has not answered').toBeNull();

    expect(host.settle(false)).toEqual({ state: 'kept' });

    expect(presentationUnavailable(target)?.expected).toBe(expected);
    expect(paintedDocument(target)).toBeNull();
    const record = presentationUnavailable(target);

    expect(host.retry(), 'still refused').toEqual({ state: 'kept' });
    expect(presentationUnavailable(target), 'the first mark stays').toBe(record);

    width.after = Infinity;
    expect(host.retry()).toEqual({ state: 'restored' });
    expect(presentationUnavailable(target), 'the rollback that put the old pixels back ends it').toBeNull();
    expect(paintedDocument(target), 'and reinstates the exact mark that preceded').toBe(before);
  });

  it('marks a failed paint too: a write that began and could not be put back', () => {
    const target = targetOf(4, 3, BLUE);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const height = ignoreAxis(target, 'height');
    height.on = true;
    const { host } = hostOver(target);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);
    expect(presentationUnavailable(target)).toBeNull();

    expect(host.settle(false)).toEqual({ state: 'kept' });

    expect(presentationUnavailable(target)).not.toBeNull();
  });

  it("marks nothing when the old pixels are back at once, when the paint is accepted, or when the canvas is no longer the command's", () => {
    const restored = targetOf(4, 3, BLUE);
    const one = hostOver(restored).host;
    expect(one.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(one.settle(false)).toEqual({ state: 'restored' });
    expect(presentationUnavailable(restored)).toBeNull();

    const accepted = targetOf(4, 3, BLUE);
    const two = hostOver(accepted).host;
    expect(two.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(two.settle(true)).toMatchObject({ state: 'accepted' });
    expect(presentationUnavailable(accepted)).toBeNull();

    const gone = targetOf(4, 3, BLUE);
    const state = { current: true };
    const three = hostOver(gone, { holdsTarget: () => state.current }).host;
    expect(three.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    state.current = false;
    expect(three.settle(false)).toEqual({ state: 'left', restore: 'not-current' });
    expect(presentationUnavailable(gone), 'a canvas that belongs to a successor is not marked').toBeNull();
  });

  it('refuses the paint, untouched, when the owner cannot say what the canvas is meant to show', () => {
    const target = targetOf(4, 3, BLUE);
    const { host } = hostOver(target, {
      stamp: () => {
        throw new Error('no stamp');
      },
    });

    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(false);

    expect(made, 'nothing was made').toHaveLength(0);
    expect(isAll(target, BLUE)).toBe(true);
    expect(host.held()).toBe(false);
    expect(host.settle(false)).toEqual({ state: 'nothing-painted' });
    expect(presentationUnavailable(target)).toBeNull();
  });

  it('reinstates an earlier unavailability exactly when a paint on such a canvas is put back', () => {
    const target = targetOf(4, 3, BLUE);
    const earlier = markPresentationUnavailable(target, { earlier: true });
    const { host } = hostOver(target);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(presentationUnavailable(target), 'a paint does not end it').toBe(earlier);

    expect(host.settle(false)).toEqual({ state: 'restored' });

    expect(presentationUnavailable(target)).toBe(earlier);
  });

  it('keeps the mark when the copy is given up: the canvas is still not the accepted presentation', () => {
    const target = targetOf(4, 3, BLUE);
    const width = ignoreAxis(target, 'width');
    width.after = 1;
    const { host } = hostOver(target);
    expect(host.paint(recordOf(layerOf(2, 2, RED)), crop())).toBe(true);
    expect(host.settle(false)).toEqual({ state: 'kept' });
    const record = presentationUnavailable(target);

    expect(host.giveUp()).toEqual({ state: 'left', restore: 'not-current' });

    expect(presentationUnavailable(target)).toBe(record);
  });
});
