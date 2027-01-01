/**
 * `rasterizePolygonMask` draws into a scratch canvas and returns a copy of its alpha, so it gives that canvas back on
 * every way out, and before the CPU fallback loop (PEWORK-1562). It is private, so these tests go through its callers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Point } from '../../contexts/general-types.ts';
import { copyFeatheredPolygonSelectionToCanvas, createSelectionAlphaMask } from '../selection.ts';
import type { SelectionCanvasAllocator } from '../selection.ts';

const SIZE = { width: 4, height: 3 };
const PIXELS = SIZE.width * SIZE.height;

/** Coverage a canvas reads back, chosen so no value can be mistaken for the CPU fallback's 0 or 255. */
const ALPHA = [0, 1, 37, 64, 127, 128, 129, 200, 254, 255, 2, 99];

/** The CPU fallback's answer for `rectangle`: the four pixels whose centres lie inside it. */
const CPU_MASK = [0, 0, 0, 0, 0, 255, 255, 0, 0, 255, 255, 0];

type Fault = 'none' | 'no-context' | 'getContext' | 'draw' | 'readback';
type Side = 'width' | 'height';

/** Canvas events and contour reads, in the order they happened. */
const log: string[] = [];

/** A rectangle over columns 1-2 of rows 1-2, whose every coordinate read is logged: the fallback loop reads them. */
const rectangle = (): Point[] =>
  [
    [1, 1],
    [3, 1],
    [3, 3],
    [1, 3],
  ].map(([x, y]) => ({
    get x() {
      log.push('read-point');
      return x!;
    },
    get y() {
      return y!;
    },
  }));

/** A scratch canvas that logs each dimension write and each canvas fault, and can refuse to reset one side. */
class Scratch {
  private readonly size: { width: number; height: number };
  private readonly fault: Fault;
  private readonly stuck?: Side;
  readonly error = new Error('scratch canvas fault');

  constructor(width: number, height: number, fault: Fault, stuck?: Side) {
    this.size = { width, height };
    this.fault = fault;
    this.stuck = stuck;
  }

  get width() {
    return this.size.width;
  }

  set width(value: number) {
    this.write('width', value);
  }

  get height() {
    return this.size.height;
  }

  set height(value: number) {
    this.write('height', value);
  }

  getContext() {
    if (this.fault === 'getContext') throw this.error;
    if (this.fault === 'no-context') return null;

    const noop = () => {};
    return {
      save: noop,
      restore: noop,
      clearRect: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      closePath: noop,
      fill: () => {
        if (this.fault === 'draw') this.fail();
      },
      getImageData: () => {
        if (this.fault === 'readback') this.fail();
        log.push('readback');
        const data = new Uint8ClampedArray(PIXELS * 4);
        ALPHA.forEach((alpha, index) => (data[index * 4 + 3] = alpha));
        return { data };
      },
    };
  }

  private fail(): never {
    log.push('fault');
    throw this.error;
  }

  private write(side: Side, value: number) {
    log.push(`${side}=${value}`);
    if (this.stuck === side) throw new Error(`${side} refused`);
    this.size[side] = value;
  }
}

function stubScratch(fault: Fault, stuck?: Side) {
  const made: Scratch[] = [];
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Scratch {
      constructor(width: number, height: number) {
        super(width, height, fault, stuck);
        made.push(this);
      }
    }
  );
  return made;
}

const released = (canvas: Scratch) => [canvas.width, canvas.height];

/** The first contour read at or after `from` must come once both sides are reset. */
const expectReleaseBeforeLoop = (from: number) => {
  const loop = log.indexOf('read-point', from);
  expect(loop).toBeGreaterThan(-1);
  expect(log.slice(from, loop).filter((event) => event !== 'read-point')).toEqual(['width=0', 'height=0']);
};

describe('the polygon mask gives its scratch canvas back', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    log.length = 0;
  });

  it('after the read-back alpha is copied, leaving the returned bytes exact', () => {
    const made = stubScratch('none');

    const mask = createSelectionAlphaMask([rectangle()], SIZE);

    expect(Array.from(mask)).toEqual(ALPHA);
    expect(made).toHaveLength(1);
    expect(released(made[0]!)).toEqual([0, 0]);
    expect(log.filter((event) => event !== 'read-point')).toEqual(['readback', 'width=0', 'height=0']);
  });

  it('before the CPU loop when there is no 2D context', () => {
    const made = stubScratch('no-context');

    const mask = createSelectionAlphaMask([rectangle()], SIZE);

    expect(Array.from(mask)).toEqual(CPU_MASK);
    expect(released(made[0]!)).toEqual([0, 0]);
    expectReleaseBeforeLoop(0);
  });

  it.each<Fault>(['draw', 'readback'])('before the CPU loop when the %s fails', (fault) => {
    const made = stubScratch(fault);

    const mask = createSelectionAlphaMask([rectangle()], SIZE);

    expect(Array.from(mask)).toEqual(CPU_MASK);
    expect(released(made[0]!)).toEqual([0, 0]);
    expectReleaseBeforeLoop(log.indexOf('fault') + 1);
  });

  it('when getContext itself throws, which still reaches the caller', () => {
    const made = stubScratch('getContext');
    let thrown: unknown;

    try {
      createSelectionAlphaMask([rectangle()], SIZE);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(made[0]!.error);
    expect(released(made[0]!)).toEqual([0, 0]);
  });

  it.each<[Fault, number[]]>([
    ['none', ALPHA],
    ['readback', CPU_MASK],
  ])('on the height even when the width reset throws (fault: %s)', (fault, expected) => {
    const made = stubScratch(fault, 'width');

    const mask = createSelectionAlphaMask([rectangle()], SIZE);

    expect(Array.from(mask)).toEqual(expected);
    expect(log).toContain('width=0');
    expect(made[0]!.height).toBe(0);
  });

  it('propagates nested custody refusal instead of falling back to CPU mask allocation', () => {
    const custodyFailure = new Error('mask backing authority changed');
    const allocations: Array<{ confirm: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }> = [];
    const allocate: SelectionCanvasAllocator = (width, height) => {
      const canvas = {
        width,
        height,
        getContext: () => ({
          save: () => undefined,
          restore: () => undefined,
          clearRect: () => undefined,
          beginPath: () => undefined,
          moveTo: () => undefined,
          lineTo: () => undefined,
          closePath: () => undefined,
          fill: () => undefined,
          drawImage: () => undefined,
          putImageData: () => undefined,
          getImageData: (_x: number, _y: number, w: number, h: number) => ({
            data: new Uint8ClampedArray(w * h * 4),
          }),
        }),
      } as unknown as HTMLCanvasElement;
      const isMask = allocations.length === 1;
      const confirm = vi.fn(() => {
        if (isMask) throw custodyFailure;
      });
      const release = vi.fn(() => {
        canvas.width = 0;
        canvas.height = 0;
      });
      allocations.push({ confirm, release });
      return { canvas, confirm, release };
    };

    expect(() =>
      copyFeatheredPolygonSelectionToCanvas({ width: SIZE.width, height: SIZE.height } as ImageBitmap, rectangle(), {
        antiAlias: false,
        allocate,
      })
    ).toThrow('mask backing authority changed');

    expect(allocations).toHaveLength(2);
    expect(allocations[1]!.confirm).toHaveBeenCalledOnce();
    expect(allocations[0]!.confirm).not.toHaveBeenCalled();
    expect(allocations.map((allocation) => allocation.release.mock.calls.length)).toEqual([1, 1]);
  });

  it('and never the destination of a copy that used the mask', () => {
    const made: { width: number; height: number }[] = [];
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
          const { width, height } = this;
          return {
            ...Object.fromEntries(
              'save restore clearRect beginPath moveTo lineTo closePath fill drawImage putImageData'
                .split(' ')
                .map((name) => [name, () => {}])
            ),
            getImageData: () => ({ data: new Uint8ClampedArray(width * height * 4) }),
          };
        }
      }
    );

    const snapshot = copyFeatheredPolygonSelectionToCanvas({} as ImageBitmap, rectangle(), { antiAlias: false });

    expect(made).toHaveLength(2);
    expect(snapshot!.bitmap).toBe(made[0]);
    expect([made[0]!.width, made[0]!.height]).toEqual([2, 2]);
    expect([made[1]!.width, made[1]!.height]).toEqual([0, 0]);
  });
});
