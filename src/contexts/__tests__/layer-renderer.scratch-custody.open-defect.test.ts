/**
 * PEWORK-1952: the renderer empties its temporary canvases and used to drop them without looking. One that would not
 * empty still holds its pixels, so it stays owed to the page as an exact receipt, verified on both axes: an Open does not
 * decode beside it, and no second surface is allocated beside a snapshot surface that is still held.
 *
 * The NEXT draw of a renderer that nobody admitted is refused before it makes anything while the page owes memory that one
 * retry does not settle (it asks the page once, as every allocating producer does first): no staging canvas, no copy of the
 * target, the last accepted display left as it was. A presentation of the same owner that is already admitted and holds
 * reserved backings is not told apart from an independent draw here: none is made beside a debt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createOpenDecodeLane } from '../open-decode-lane.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { ImageUploadResponse } from '../useFile.tsx';

const frame = documentFrameFromSize({ width: 4, height: 3 });

/** How a canvas answers being emptied while the fault holds. */
type Fault = 'throw' | 'are ignored';
const fault = { on: null as Fault | null };
const made: HTMLCanvasElement[] = [];

function refuseEmptying(surface: object) {
  for (const axis of ['width', 'height'] as const) {
    const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, axis)!;
    Object.defineProperty(surface, axis, {
      configurable: true,
      get: () => real.get!.call(surface),
      set: (value: number) => {
        if (value === 0 && fault.on === 'throw') throw new Error('cannot empty');
        if (value === 0 && fault.on === 'are ignored') return;
        real.set!.call(surface, value);
      },
    });
  }
}

const create = document.createElement.bind(document);
let target: HTMLCanvasElement;

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', undefined);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const calls = { setTransform: vi.fn(), clearRect: vi.fn(), drawImage: vi.fn(), save: vi.fn(), restore: vi.fn() };
    return { canvas: this, ...calls } as never;
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  target = create('canvas');
  target.width = 4;
  target.height = 3;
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
  fault.on = null;
  openPhysicalScope().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  made.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const draw = () => drawLayersToCanvas(target, [], frame);
const held = () => made.filter((canvas) => canvas.width > 0 || canvas.height > 0).length;

/** An independent Open: how many times it got as far as the decoder. */
async function openStarts() {
  const starts = vi.fn(async () => ({ image: { removeAttribute: vi.fn() } }) as unknown as ImageUploadResponse);
  const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() };
  const lane = createOpenDecodeLane(starts, reports, openPhysicalScope());
  lane.mount();
  const claim = await lane.enter(new File(['x'], 'next.png'), () => true);
  claim?.release('refused');
  lane.unmount();
  return starts.mock.calls.length;
}

describe('temporary canvases of a draw', () => {
  it('are all emptied when nothing fails', () => {
    expect(draw()).toBe(true);
    expect(made.length).toBeGreaterThan(0);
    expect(held()).toBe(0);
  });

  it.each(['throw', 'are ignored'] as const)(
    'an Open does not decode beside a canvas whose setters %s on emptying, and the page owes the exact surface',
    async (how) => {
      fault.on = how;
      expect(draw()).toBe(true);
      expect(held()).toBeGreaterThan(0);
      expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
      expect(await openStarts()).toBe(0);
      // Once the canvas empties, the retry settles what it owes and an Open decodes again.
      fault.on = null;
      expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
      expect(held()).toBe(0);
      expect(await openStarts()).toBe(1);
    }
  );

  it.each(['throw', 'are ignored'] as const)(
    'PEWORK-1952: the next draw allocates nothing beside a canvas whose setters %s on emptying',
    (how) => {
      fault.on = how;
      expect(draw()).toBe(true);
      const first = made.length;
      expect(draw()).toBe(false);
      expect(made.length).toBe(first);
      // Once the canvas empties, one retry settles it and the next draw is made again.
      fault.on = null;
      expect(openPhysicalScope().retryUnsettledMemory()).toBe(false);
      expect(draw()).toBe(true);
      expect(made.length).toBeGreaterThan(first);
    }
  );
});

/** A snapshot surface that gives no context, and empties only once the fault is lifted, so the DOM fallback is taken. */
function stubDeadSnapshotSurface() {
  const surfaces: { width: number; height: number }[] = [];
  class Dead {
    #width: number;
    #height: number;
    constructor(width: number, height: number) {
      this.#width = width;
      this.#height = height;
      surfaces.push(this);
    }
    get width() {
      return this.#width;
    }
    set width(value: number) {
      if (value || fault.on === null) this.#width = value;
    }
    get height() {
      return this.#height;
    }
    set height(value: number) {
      if (value || fault.on === null) this.#height = value;
    }
    getContext() {
      return null;
    }
  }
  vi.stubGlobal('OffscreenCanvas', Dead);
  return surfaces;
}

describe('the DOM fallback of a snapshot surface that will not empty', () => {
  /** The fallback would be a second DOM canvas beside the staging one: it is not made while the dead surface is held. */
  function fallBack() {
    fault.on = 'are ignored';
    const surfaces = stubDeadSnapshotSurface();
    const published = draw();
    expect(surfaces.map(({ width, height }) => [width, height])).toEqual([[4, 3]]);
    return { published, domCanvases: made.length, surfaces };
  }

  it('is not allocated until that surface has been emptied: the snapshot is refused and the display keeps what it shows', () => {
    const { published, domCanvases, surfaces } = fallBack();
    expect(domCanvases, 'only the staging canvas').toBe(1);
    expect(published).toBe(false);
    expect(openPhysicalScope().hasUnsettledMemory(), 'the surface that would not empty is owed to the page').toBe(true);
    expect(openPhysicalScope().retirementStarted(surfaces[0]!), 'and it is that exact surface').toBe(true);
  });
});
