/**
 * PEWORK-2380: a thumbnail copy whose backing will not reset stays owed to the page.
 *
 * Fails if: a refused reset is forgotten; it is attempted while an encode still reads the copy; the page admits a new copy
 * while one is owed; or a retry touches anything but the owed copy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { markPaintedDocument } from '../../../contexts/painted-document.ts';
import { Derivatives, thumbnailKey } from '../useWorkspaceThumbnails.ts';

const a = { id: 'session-a', data: { documentId: 'doc-a' } };

type Side = 'width' | 'height';
type Fault = 'ignored' | 'thrown' | 'effective then thrown';

/** Makes writing zero to `sides` of `canvas` misbehave, until the returned function is called. */
function jam(canvas: HTMLCanvasElement, sides: readonly Side[], fault: Fault): () => void {
  for (const side of sides) {
    const real = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, side)!;
    Object.defineProperty(canvas, side, {
      configurable: true,
      get: () => real.get!.call(canvas) as number,
      set: (value: number) => {
        if (value !== 0) return void real.set!.call(canvas, value);
        if (fault === 'effective then thrown') real.set!.call(canvas, value);
        if (fault !== 'ignored') throw new Error('reset refused');
      },
    });
  }
  return () => {
    for (const side of sides) delete (canvas as unknown as Record<string, unknown>)[side];
  };
}

const sizeOf = (canvas: HTMLCanvasElement) => [canvas.width, canvas.height];

let source: HTMLCanvasElement;
let derivatives: Derivatives;

const request = () => derivatives.getSnapshot().get(thumbnailKey(a));
const copy = () => request()?.source as HTMLCanvasElement | undefined;

/** A new paint of the photo, offered to the copier. */
function paint(): HTMLCanvasElement | undefined {
  markPaintedDocument(source, a.data.documentId);
  derivatives.update([a], a, source, a.data.documentId);
  return copy();
}

beforeEach(() => {
  source = document.createElement('canvas');
  source.width = 1000;
  source.height = 500;
  derivatives = new Derivatives();
});

afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

const SIDES: readonly (readonly Side[])[] = [['width'], ['height'], ['width', 'height']];
const refusals = SIDES.flatMap((sides) => (['ignored', 'thrown'] as const).map((fault) => [sides, fault] as const));

describe('retirement of a replaced thumbnail copy (PEWORK-2380)', () => {
  it.each(refusals)('owes a copy nothing reads when %s reset is %s, and takes no other meanwhile', (sides, fault) => {
    const first = paint()!;
    const unjam = jam(first, sides, fault);

    const second = paint()!;

    expect(sizeOf(second)).toEqual([256, 128]);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(paint()).toBe(second);

    unjam();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizeOf(first)).toEqual([0, 0]);
    expect(sizeOf(second)).toEqual([256, 128]);
    expect(sizeOf(source)).toEqual([1000, 500]);
    expect(paint()).not.toBe(second);
  });

  it.each(refusals)('asks for nothing until the last reader is done when %s reset is %s', (sides, fault) => {
    const first = paint()!;
    const giveBack = request()!.borrow!()!;
    const other = request()!.borrow!()!;
    const unjam = jam(first, sides, fault);

    paint();
    giveBack();
    expect(sizeOf(first)).toEqual([256, 128]);
    expect(pageView().hasUnsettledMemory()).toBe(false);

    other();
    other();
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('next')).toBeNull();

    unjam();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizeOf(first)).toEqual([0, 0]);
  });

  it('owes nothing when a reset takes effect and then throws', () => {
    const first = paint()!;
    jam(first, ['width', 'height'], 'effective then thrown');

    paint();

    expect(sizeOf(first)).toEqual([0, 0]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('asks the caller again once the owed copy is given back', async () => {
    const freed = vi.fn();
    derivatives = new Derivatives(freed);
    const first = paint()!;
    const unjam = jam(first, ['width'], 'ignored');
    const second = paint();
    paint();

    unjam();
    pageView().retryUnsettledMemory();
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(freed).toHaveBeenCalledTimes(1);
    expect(copy()).toBe(second);
  });
});

describe('a copy that could not be made (PEWORK-2380)', () => {
  /** Runs `fail` on the next copy at the moment its context is asked for. */
  function onNextContext(fail: () => unknown, sides: readonly Side[] | null) {
    const made: { canvas?: HTMLCanvasElement; unjam?: () => void } = {};
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementationOnce(function (this: HTMLCanvasElement) {
      made.canvas = this;
      if (sides) made.unjam = jam(this, sides, 'ignored');
      return fail() as never;
    });
    return made;
  }

  const faults: [string, () => unknown][] = [
    ['no context', () => null],
    [
      'a failed draw',
      () => ({
        drawImage: () => {
          throw new Error('draw refused');
        },
      }),
    ],
  ];

  it.each(faults)('empties it after %s', (_name, fail) => {
    const made = onNextContext(fail, null);

    expect(paint()).toBeUndefined();

    expect(sizeOf(made.canvas!)).toEqual([0, 0]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it.each(faults)('owes it after %s when it will not reset', (_name, fail) => {
    const made = onNextContext(fail, ['width', 'height']);

    expect(paint()).toBeUndefined();

    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(paint()).toBeUndefined();
    made.unjam!();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizeOf(made.canvas!)).toEqual([0, 0]);
    expect(paint()).toBeDefined();
  });

  /** The next canvas made, with `side` refusing any size but the one it was born with. */
  function onNextCanvas(side: Side, fault: 'ignored' | 'thrown') {
    const create = document.createElement.bind(document);
    const made: { canvas?: HTMLCanvasElement; unjam?: () => void } = {};
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(document, 'createElement').mockImplementationOnce(() => {
      const canvas = create('canvas');
      const born = canvas[side];
      Object.defineProperty(canvas, side, {
        configurable: true,
        get: () => born,
        set: () => {
          if (fault === 'thrown') throw new Error('allocation refused');
        },
      });
      made.unjam = () => delete (canvas as unknown as Record<string, unknown>)[side];
      return (made.canvas = canvas);
    });
    return made;
  }

  it.each([
    ['width', 'ignored'],
    ['width', 'thrown'],
    ['height', 'ignored'],
    ['height', 'thrown'],
  ] as const)('publishes no copy whose %s was %s when sized, and owes it', (side, fault) => {
    const made = onNextCanvas(side, fault);

    expect(paint()).toBeUndefined();

    expect(pageView().hasUnsettledMemory()).toBe(true);
    made.unjam!();
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizeOf(made.canvas!)).toEqual([0, 0]);
    expect(sizeOf(paint()!)).toEqual([256, 128]);
  });
});
