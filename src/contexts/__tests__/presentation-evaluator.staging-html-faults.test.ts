import { afterEach, describe, expect, it, vi } from 'vitest';

import { stageProcessorInput } from '../presentation-evaluator.ts';
import type { Layer } from '../layer-types.ts';

/**
 * PEWORK-1794: staging where there is no OffscreenCanvas, so the surface is a `<canvas>` element that exists before it
 * has a size. The injected faults are on its size setters and on its context. What these show is which resets are
 * attempted and which error comes out; they say nothing about memory a browser has actually reclaimed.
 */

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type Faults = { width?: number; height?: number; draw?: Error; restore?: Error; context?: boolean };

/** Elements with tracked sizes. A size fault is for one write of a non-zero value: the release writes 0 and succeeds. */
const installElements = (faults: Faults = {}) => {
  vi.stubGlobal('OffscreenCanvas', undefined);
  const made: { width: number; height: number }[] = [];
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
    if (tag !== 'canvas') return createElement(tag);
    const size = { width: 300, height: 150 };
    const sizeProperty = (side: 'width' | 'height') => ({
      get: () => size[side],
      set: (value: number) => {
        if (value !== 0 && faults[side] === made.length) throw new RangeError(`${side} refused`);
        size[side] = value;
      },
    });
    const context = {
      save: vi.fn(),
      restore: vi.fn(() => {
        if (faults.restore) throw faults.restore;
      }),
      setTransform: vi.fn(),
      drawImage: vi.fn(() => {
        if (faults.draw) throw faults.draw;
      }),
    };
    const canvas = { getContext: () => (faults.context === false ? null : context) };
    Object.defineProperty(canvas, 'width', sizeProperty('width'));
    Object.defineProperty(canvas, 'height', sizeProperty('height'));
    made.push(canvas as unknown as { width: number; height: number });
    return canvas as unknown as HTMLCanvasElement;
  });
  return made;
};

const layer = {
  id: 'layer',
  pos: { x: 0, y: 0, width: 20, height: 10 },
  tmpCanvas: null,
  bitmap: null,
  presentationBounds: null,
  operations: [],
} as unknown as Layer;

/** Larger than the layer, so staging has to make a surface. */
const bitmap = { width: 40, height: 20 } as ImageBitmap;
const sizes = (made: { width: number; height: number }[]) => made.map((c) => [c.width, c.height]);
const thrownBy = (run: () => unknown): unknown => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
};

describe('staging on an HTML canvas element', () => {
  it('hands over one sized element', () => {
    const made = installElements();

    const staged = stageProcessorInput(layer, bitmap);

    expect(staged.bitmap).toBe(made[0]);
    expect(sizes(made)).toEqual([[20, 10]]);
  });

  it.each([
    ['the draw', { draw: new Error('draw failed') }, 'draw failed'],
    ['the context restore', { restore: new Error('restore failed') }, 'restore failed'],
    ['the context lookup', { context: false }, 'A 2D canvas context is required'],
  ])('gives the element back when %s fails, and can stage again', (_name, faults: Faults, message) => {
    const made = installElements(faults);

    expect(() => stageProcessorInput(layer, bitmap)).toThrow(message);
    expect(sizes(made)).toEqual([[0, 0]]);

    Object.assign(faults, { draw: undefined, restore: undefined, context: true });
    expect(stageProcessorInput(layer, bitmap).bitmap).toBe(made[1]);
    expect(sizes(made)).toEqual([
      [0, 0],
      [20, 10],
    ]);
  });

  it.each(['width', 'height'] as const)('reports the refusal when setting the %s throws', (side) => {
    installElements({ [side]: 1 });

    expect(() => stageProcessorInput(layer, bitmap)).toThrow(`${side} refused`);
  });

  // Known defects, reported to the owner of the staging code. Each test passes once its defect is fixed.
  it.fails.each(['width', 'height'] as const)(
    'gives the element back when setting its %s throws (it is tracked only after both sizes are set)',
    (side) => {
      const made = installElements({ [side]: 1 });

      thrownBy(() => stageProcessorInput(layer, bitmap));

      expect(sizes(made)).toEqual([[0, 0]]);
    }
  );

  it.fails('reports the draw error when the restore that follows it fails too', () => {
    const draw = new Error('draw failed');
    installElements({ draw, restore: new Error('restore failed') });

    expect(thrownBy(() => stageProcessorInput(layer, bitmap))).toBe(draw);
  });
});
