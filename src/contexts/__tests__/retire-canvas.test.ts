import { describe, expect, it } from 'vitest';

import { retireCanvas } from '../retire-canvas.ts';

/** A canvas stand-in whose sides can be told to refuse a reset, recording every write. */
function sides(refuse: { width?: boolean; height?: boolean } = {}) {
  const writes: string[] = [];
  const canvas = {} as { width: number; height: number };
  let width = 8;
  let height = 6;
  Object.defineProperties(canvas, {
    width: {
      get: () => width,
      set: (value: number) => {
        writes.push(`width=${value}`);
        if (refuse.width) throw new Error('width refused');
        width = value;
      },
    },
    height: {
      get: () => height,
      set: (value: number) => {
        writes.push(`height=${value}`);
        if (refuse.height) throw new Error('height refused');
        height = value;
      },
    },
  });
  return { canvas, writes };
}

describe('retireCanvas', () => {
  it('empties both sides of a canvas', () => {
    const { canvas, writes } = sides();

    retireCanvas(canvas);

    expect([canvas.width, canvas.height, writes]).toEqual([0, 0, ['width=0', 'height=0']]);
  });

  it.each([
    ['the width', { width: true }, [8, 0]],
    ['the height', { height: true }, [0, 6]],
    ['both sides', { width: true, height: true }, [8, 6]],
  ])('does not throw when %s is refused, and still tries the other side', (_label, refuse, left) => {
    const { canvas, writes } = sides(refuse);

    expect(() => retireCanvas(canvas)).not.toThrow();

    expect([canvas.width, canvas.height]).toEqual(left);
    expect(writes).toEqual(['width=0', 'height=0']);
  });

  it('lets a loop over several canvases reach all of them when an early one refuses', () => {
    const first = sides({ width: true, height: true });
    const second = sides();

    [first.canvas, second.canvas].forEach(retireCanvas);

    expect([second.canvas.width, second.canvas.height]).toEqual([0, 0]);
  });
});
