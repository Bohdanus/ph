/**
 * OPEN DEFECT (PEWORK-1484): `cloneBitmapToCanvas` allocates its surface first and can then throw (no 2D context, or a
 * draw that the browser refuses). Nothing hands the surface back, and the paste cannot, because it is not returned. The
 * paste retires its temporary surface only after the clone returned. Each case is an `it.fails`: it passes while the
 * surface is left at its size, and starts failing (so this file must be turned into plain tests) once the clone gives
 * its surface back before it throws.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cloneBitmapToCanvas } from '../selection.ts';

type Surface = { width: number; height: number };

function stubSurfaces(getContext: () => unknown) {
  const made: Surface[] = [];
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
        return getContext();
      }
    }
  );
  return made;
}

const source = { width: 4, height: 3 } as unknown as ImageBitmap;

describe('cloneBitmapToCanvas gives its surface back when it cannot finish (open defect)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.fails('when the surface has no 2D context', () => {
    const made = stubSurfaces(() => null);
    expect(() => cloneBitmapToCanvas(source)).toThrow();
    expect(made).toHaveLength(1);
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
  });

  it.fails('when the draw is refused', () => {
    const made = stubSurfaces(() => ({
      drawImage: () => {
        throw new DOMException('The image source is detached', 'InvalidStateError');
      },
    }));
    expect(() => cloneBitmapToCanvas(source)).toThrow();
    expect(made).toHaveLength(1);
    expect([made[0]!.width, made[0]!.height]).toEqual([0, 0]);
  });

  it('control: a clone that finishes keeps its size for the caller', () => {
    const made = stubSurfaces(() => ({ drawImage: vi.fn() }));
    const copy = cloneBitmapToCanvas(source);
    expect(copy).toBe(made[0]);
    expect([copy.width, copy.height]).toEqual([4, 3]);
  });
});
