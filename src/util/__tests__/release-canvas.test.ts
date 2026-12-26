import { describe, expect, it } from 'vitest';

import { keepForCache, releaseCanvas } from '../release-canvas.ts';

/** A canvas-shaped object that records every assignment and can refuse either side. */
const surface = (refuses: { width?: boolean; height?: boolean } = {}) => {
  const log: string[] = [];
  let width = 12;
  let height = 8;
  return {
    log,
    canvas: {
      get width() {
        return width;
      },
      set width(value: number) {
        log.push(`width=${value}`);
        if (refuses.width) throw new Error('width refused');
        width = value;
      },
      get height() {
        return height;
      },
      set height(value: number) {
        log.push(`height=${value}`);
        if (refuses.height) throw new Error('height refused');
        height = value;
      },
    },
  };
};

describe('releaseCanvas', () => {
  it('sets each side to 0 once', () => {
    const { canvas, log } = surface();

    releaseCanvas(canvas);

    expect(log).toEqual(['width=0', 'height=0']);
    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it.each([
    ['the width', { width: true }, [12, 0]],
    ['the height', { height: true }, [0, 8]],
    ['both sides', { width: true, height: true }, [12, 8]],
  ])('never throws when it cannot resize %s, and still tries the other side once', (_name, refuses, size) => {
    const { canvas, log } = surface(refuses);

    expect(() => releaseCanvas(canvas)).not.toThrow();

    expect(log).toEqual(['width=0', 'height=0']);
    expect([canvas.width, canvas.height]).toEqual(size);
  });

  it('never throws for something that is not a canvas at all', () => {
    expect(() => releaseCanvas(undefined as never)).not.toThrow();
    expect(() => releaseCanvas(null as never)).not.toThrow();
    expect(() => releaseCanvas(Object.freeze({ width: 3, height: 3 }) as never)).not.toThrow();
  });

  it('leaves a second release harmless', () => {
    const { canvas } = surface();

    releaseCanvas(canvas);
    releaseCanvas(canvas);

    expect([canvas.width, canvas.height]).toEqual([0, 0]);
  });

  it('leaves a canvas a cache keeps', () => {
    const { canvas, log } = surface();
    expect(keepForCache(canvas)).toBe(canvas);
    releaseCanvas(canvas);
    expect(log).toEqual([]);
    expect([canvas.width, canvas.height]).toEqual([12, 8]);
  });
});
