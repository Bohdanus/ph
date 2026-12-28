/**
 * PEWORK-1664 (PEMSG-7632): a canvas a selection copy makes inside and gives back itself never reaches the caller, so when the
 * give-back cannot be confirmed (the sides are not both zero afterwards) the copy hands that exact canvas to the sink it was
 * given. A give-back that holds reports nothing, and a copy given no sink behaves as it always did.
 *
 * Fails if: a canvas whose reset did not take is not handed over, is handed over twice or when it did reset, the sink changes
 * the copy's own answer (the original error is rethrown; no context still answers null), or a scratch is left out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  copyFeatheredPolygonSelectionToCanvas,
  copyPolygonContoursSelectionToCanvas,
  copyPolygonSelectionToCanvas,
  copyRectSelectionToCanvas,
  copySelectionToCanvas,
  createCommittedRectangleSelection,
  type ClipboardCanvas,
} from '../selection.ts';

const SIZE = { width: 16, height: 16 };
const BOOM = new Error('boom');
const square = (at: number) => [
  { x: at, y: at },
  { x: at + 4, y: at },
  { x: at + 4, y: at + 4 },
  { x: at, y: at + 4 },
];
const source = { width: SIZE.width, height: SIZE.height } as unknown as OffscreenCanvas;

type Fault = 'none' | 'no-context' | 'getContext' | 'drawImage';

const made: { width: number; height: number }[] = [];

/** Every canvas whose index is in `stuck` accepts writes to its sides and changes nothing. */
function stubCanvas(fault: Fault, stuck: readonly number[] = []) {
  made.length = 0;
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      private w: number;
      private h: number;
      private readonly isStuck: boolean;
      constructor(width: number, height: number) {
        this.w = width;
        this.h = height;
        this.isStuck = stuck.includes(made.length);
        made.push(this as never);
      }
      get width() {
        return this.w;
      }
      set width(value: number) {
        if (!this.isStuck) this.w = value;
      }
      get height() {
        return this.h;
      }
      set height(value: number) {
        if (!this.isStuck) this.h = value;
      }
      getContext() {
        if (fault === 'getContext') throw BOOM;
        if (fault === 'no-context') return null;
        const nothing = () => undefined;
        return {
          save: nothing,
          restore: nothing,
          beginPath: nothing,
          moveTo: nothing,
          lineTo: nothing,
          closePath: nothing,
          clip: nothing,
          fill: nothing,
          clearRect: nothing,
          putImageData: nothing,
          getImageData: (_x: number, _y: number, width: number, height: number) => ({
            data: new Uint8ClampedArray(width * height * 4),
          }),
          drawImage: () => {
            if (fault === 'drawImage') throw BOOM;
          },
        };
      }
    }
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const rectangle = createCommittedRectangleSelection({
  id: 'rect',
  rect: { x1: 2, y1: 2, x2: 6, y2: 6 },
  imageSize: SIZE,
})!;
const feathered = {
  ...rectangle,
  metadata: { ...rectangle.metadata, featherRadius: 1 },
};

type Copy = (stranded?: (canvas: ClipboardCanvas) => void) => { bitmap: unknown } | null;
const copies: [string, Copy][] = [
  [
    'rectangle',
    (stranded) => copyRectSelectionToCanvas(source, { x1: 2, y1: 2, x2: 6, y2: 6 }, SIZE, undefined, stranded),
  ],
  ['polygon', (stranded) => copyPolygonSelectionToCanvas(source, square(2), { imageSize: SIZE, stranded })],
  [
    'several contours',
    (stranded) => copyPolygonContoursSelectionToCanvas(source, [square(1), square(8)], { imageSize: SIZE, stranded }),
  ],
  [
    'one valid contour among several (it delegates to the polygon copy)',
    (stranded) => copyPolygonContoursSelectionToCanvas(source, [square(1), []], { imageSize: SIZE, stranded }),
  ],
  [
    'feathered polygon',
    (stranded) =>
      copyFeatheredPolygonSelectionToCanvas(source, square(4), { imageSize: SIZE, featherRadius: 1, stranded }),
  ],
  ['selection (rectangle)', (stranded) => copySelectionToCanvas(source, rectangle, SIZE, undefined, stranded)],
  ['selection (feathered)', (stranded) => copySelectionToCanvas(source, feathered, SIZE, undefined, stranded)],
];

describe.each(copies)('the %s copy', (_name, copy) => {
  it.each<Fault>(['getContext', 'drawImage'])(
    'hands over its destination, once, and rethrows the original error, when %s throws and the reset does not take',
    (fault) => {
      stubCanvas(fault, [0]);
      const stranded = vi.fn();

      expect(() => copy(stranded)).toThrow(BOOM);

      expect(stranded).toHaveBeenCalledTimes(1);
      expect(stranded.mock.calls[0]![0]).toBe(made[0]);
      expect(made[0]!.width).toBeGreaterThan(0);
    }
  );

  it('hands over its destination, once, and answers null, when there is no context and the reset does not take', () => {
    stubCanvas('no-context', [0]);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stranded = vi.fn();

    expect(copy(stranded)).toBeNull();

    expect(stranded).toHaveBeenCalledTimes(1);
    expect(stranded.mock.calls[0]![0]).toBe(made[0]);
  });

  it.each<Fault>(['getContext', 'drawImage', 'no-context'])(
    'reports nothing when the reset takes (%s), and answers as it did without a sink',
    (fault) => {
      stubCanvas(fault);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const stranded = vi.fn();

      if (fault === 'no-context') expect(copy(stranded)).toBeNull();
      else expect(() => copy(stranded)).toThrow(BOOM);

      expect(stranded).not.toHaveBeenCalled();
      expect(made[0]).toMatchObject({ width: 0, height: 0 });
    }
  );

  it('behaves as before when it is given no sink and the reset does not take', () => {
    stubCanvas('drawImage', [0]);

    expect(() => copy()).toThrow(BOOM);
  });
});

describe('the scratch a masked copy makes', () => {
  it.each([
    ['feathered polygon', copies[4]![1]],
    ['selection (feathered)', copies[6]![1]],
  ] as const)('%s: hands over a scratch whose reset does not take, and still returns its snapshot', (_name, copy) => {
    // The destination is the first canvas; the scratch that rasterizes the mask is the second.
    stubCanvas('none', [1]);
    const stranded = vi.fn();

    const snapshot = copy(stranded);

    expect(snapshot).not.toBeNull();
    expect(made.length).toBeGreaterThanOrEqual(2);
    expect(stranded).toHaveBeenCalledTimes(1);
    expect(stranded.mock.calls[0]![0]).toBe(made[1]);
    expect(snapshot!.bitmap).toBe(made[0]);
  });

  it('reports nothing when the scratch resets', () => {
    stubCanvas('none');
    const stranded = vi.fn();

    expect(copies[6]![1](stranded)).not.toBeNull();

    expect(stranded).not.toHaveBeenCalled();
  });
});

describe('a canvas whose sizing is refused while it is made (no OffscreenCanvas)', () => {
  it('hands over that canvas when the reset does not take, and rethrows the sizing error', () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    const refused = new Error('the size is refused');
    const element = {
      get width() {
        return 8;
      },
      set width(_value: number) {
        throw refused;
      },
      get height() {
        return 8;
      },
      set height(_value: number) {
        // Accepted and ignored: this side cannot be reset either.
      },
    };
    vi.spyOn(document, 'createElement').mockReturnValue(element as unknown as HTMLCanvasElement);
    const stranded = vi.fn();

    expect(() => copyRectSelectionToCanvas(source, { x1: 2, y1: 2, x2: 6, y2: 6 }, SIZE, undefined, stranded)).toThrow(
      refused
    );

    expect(stranded).toHaveBeenCalledTimes(1);
    expect(stranded.mock.calls[0]![0]).toBe(element);
  });
});
