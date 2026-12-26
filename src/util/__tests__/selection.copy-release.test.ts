/**
 * Each selection copy draws into a canvas of its own. When the drawing fails nobody receives that canvas, so the copy
 * gives it back itself (PEWORK-1538, the same rule as `cloneBitmapToCanvas`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  copyFeatheredPolygonSelectionToCanvas,
  copyPolygonContoursSelectionToCanvas,
  copyPolygonSelectionToCanvas,
  copyRectSelectionToCanvas,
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

function stubCanvas(fault: Fault) {
  made.length = 0;
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        made.push(this);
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

const copies: [string, () => { bitmap: unknown } | null][] = [
  ['rectangle', () => copyRectSelectionToCanvas(source, { x1: 2, y1: 2, x2: 6, y2: 6 }, SIZE)],
  ['polygon', () => copyPolygonSelectionToCanvas(source, square(2), { imageSize: SIZE })],
  ['several contours', () => copyPolygonContoursSelectionToCanvas(source, [square(1), square(8)], { imageSize: SIZE })],
  [
    'feathered polygon',
    () => copyFeatheredPolygonSelectionToCanvas(source, square(4), { imageSize: SIZE, featherRadius: 1 }),
  ],
];

describe.each(copies)('the %s copy', (_name, copy) => {
  /** The canvas the copy would have returned: the first one it made. */
  const destination = () => made[0]!;

  it('control: returns its canvas, at its size, when the drawing works', () => {
    stubCanvas('none');

    const snapshot = copy();

    expect(snapshot?.bitmap).toBe(destination());
    expect(destination().width).toBeGreaterThan(0);
    expect(destination().height).toBeGreaterThan(0);
  });

  it.each<Fault>(['getContext', 'drawImage'])('gives the canvas back and rethrows when %s throws', (fault) => {
    stubCanvas(fault);

    expect(copy).toThrow(BOOM);

    expect(destination()).toMatchObject({ width: 0, height: 0 });
  });

  it('gives the canvas back, after naming its size, when there is no context', () => {
    stubCanvas('no-context');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    expect(copy()).toBeNull();

    expect(destination()).toMatchObject({ width: 0, height: 0 });
    expect(String(logged.mock.calls[0]?.[0])).not.toMatch(/\b0x0\b/);
  });
});
