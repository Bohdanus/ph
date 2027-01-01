import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  FaultCanvas,
  installFaultCanvas,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import {
  createSelectionMaskCanvas,
  drawPaintWithSelection,
  type DrawToolArgs,
  type PaintSelectionSnapshot,
} from '../draw.ts';

const size = { width: 6, height: 4 };
const maskBounds = { x: 1, y: 1, width: 3, height: 2 };
const selection: PaintSelectionSnapshot = {
  points: [],
  rasterMask: { ...encodeRasterSelectionMask(new Uint8Array(6).fill(1), 3, 2, maskBounds)!, ...maskBounds },
  antiAlias: false,
  featherRadius: 0,
};
const args: DrawToolArgs = {
  toolName: 'draw',
  penType: 'pen',
  color: '#ff0000',
  alpha: 1,
  lineWidth: 2,
  points: [
    { x: 1, y: 2 },
    { x: 5, y: 2 },
  ],
};
let made: readonly TrackedCanvas[];

beforeEach(() => {
  made = installFaultCanvas();
  class DrawCanvas extends FaultCanvas {
    constructor(width: number, height: number) {
      super(width, height);
      Object.assign(this.ctx, { createRadialGradient: () => ({ addColorStop: () => {} }) });
    }
  }
  vi.stubGlobal('OffscreenCanvas', DrawCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Draw canvas custody', () => {
  it.each(['pen', 'pen-dashed', 'spray'] as const)('transfers exactly one %s output per invocation', (penType) => {
    const source = new TrackedCanvas(12, 8);
    const bitmap = source as unknown as BitmapSource;
    const tool = { ...args, penType, lineDash: [2, 1] };
    for (const withSelection of [false, true]) {
      for (const asProcessor of [false, true]) {
        const mark = made.length;
        const params = asProcessor ? { bitmap, size, backingScale: 2 } : { size, backingScale: 2 };
        const [result] = drawPaintWithSelection(params, tool, withSelection ? selection : undefined);
        const allocated = made.slice(mark);
        const output = allocated.at(asProcessor ? -1 : 0)!;

        expect(allocated).toHaveLength(withSelection ? (asProcessor ? 3 : 2) : 1);
        expect(result).toBe(output);
        expect(output).toMatchObject({ width: 12, height: 8 });
        expect(releaseAttempts(output)).toEqual({ width: 0, height: 0 });
        for (const scratch of allocated.filter((canvas) => canvas !== output)) {
          expect(releasedOncePerSide(scratch)).toBe(true);
          expect(scratch).toMatchObject({ width: 0, height: 0 });
        }
        expect(usesAfterRelease(allocated)).toEqual([]);
      }
    }
    expect(releaseAttempts(source)).toEqual({ width: 0, height: 0 });
  });

  it.each([
    [{ kind: 'construct', ordinal: 0 }, 0, 'too large'],
    [{ kind: 'nullContext', ordinal: 0 }, 1, '2D canvas context'],
    [{ kind: 'construct', ordinal: 1 }, 1, 'too large'],
    [{ kind: 'nullContext', ordinal: 1 }, 2, 'selection mask'],
    [{ kind: 'write', ordinal: 1 }, 2, 'write refused'],
    [{ kind: 'draw', ordinal: 0 }, 2, 'draw refused'],
    [{ kind: 'construct', ordinal: 2 }, 2, 'too large'],
    [{ kind: 'contextThrows', ordinal: 2 }, 3, 'context refused'],
    [{ kind: 'draw', ordinal: 2 }, 3, 'draw refused'],
  ] satisfies Array<[CanvasFault, number, string]>)('retires all allocations on %j', (fault, count, expected) => {
    const source = new TrackedCanvas(size.width, size.height);
    const params = { bitmap: source as unknown as BitmapSource, size };
    armCanvasFaults([fault]);

    expect(() => drawPaintWithSelection(params, args, selection)).toThrow(expected);
    const failed = made.slice(1);
    expect(failed).toHaveLength(count);
    expect(failed.every(releasedOncePerSide)).toBe(true);
    expect(usesAfterRelease(failed)).toEqual([]);
    expect(releaseAttempts(source)).toEqual({ width: 0, height: 0 });

    armCanvasFaults([]);
    const [next] = drawPaintWithSelection(params, args, selection);
    expect(next).toMatchObject(size);
  });

  it('retires the mask when coverage or ImageData preparation throws', () => {
    const coverageFault = new Error('coverage refused');
    const badSelection = {
      ...selection,
      get points(): never {
        throw coverageFault;
      },
    };
    expect(() => createSelectionMaskCanvas(badSelection, size)).toThrow(coverageFault);
    expect(releasedOncePerSide(made[0]!)).toBe(true);

    const imageFault = new Error('createImageData refused');
    class UnusableMask extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        this.ctx.createImageData = () => {
          throw imageFault;
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', UnusableMask);
    expect(() => createSelectionMaskCanvas(selection, size)).toThrow(imageFault);
    expect(releasedOncePerSide(made[1]!)).toBe(true);
  });

  it('keeps the mask it hands directly to its caller', () => {
    const mask = createSelectionMaskCanvas(selection, size);
    expect(mask).toBe(made[0]);
    expect(mask).toMatchObject(size);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 0, height: 0 });
  });

  it('attempts both axes on every failed allocation even when individual resets refuse', () => {
    const source = new TrackedCanvas(size.width, size.height);
    armCanvasFaults([
      { kind: 'draw', ordinal: 2 },
      { kind: 'badBoth', ordinal: 1 },
      { kind: 'badWidth', ordinal: 2 },
    ]);
    expect(() => drawPaintWithSelection({ bitmap: source as unknown as BitmapSource, size }, args, selection)).toThrow(
      'draw refused'
    );

    const failed = made.slice(1);
    expect(failed).toHaveLength(3);
    expect(failed.map(releaseAttempts)).toEqual(Array(3).fill({ width: 1, height: 1 }));
    expect(failed.map(({ width, height }) => [width, height])).toEqual([
      [0, 0],
      [6, 4],
      [6, 0],
    ]);
  });

  it('keeps a successful output when scratch reset fails', () => {
    armCanvasFaults([{ kind: 'badBoth', ordinal: 1 }]);

    const [result] = drawPaintWithSelection({ size }, args, selection);

    expect(result).toBe(made[0]);
    expect(result).toMatchObject(size);
    expect(releaseAttempts(made[0]!)).toEqual({ width: 0, height: 0 });
    expect(releasedOncePerSide(made[1]!)).toBe(true);
    expect(made[1]).toMatchObject(size);
  });

  it('cleans up when writing the stroke fails after the destination has copied the source', () => {
    const source = new TrackedCanvas(size.width, size.height);
    const fault = new Error('stroke copy refused');
    class UnusableDestination extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (this.ordinal !== 2) return;
        const copy = this.ctx.drawImage.bind(this.ctx);
        this.ctx.drawImage = (image, ...coordinates) => {
          if (image === source) copy(image, ...coordinates);
          else throw fault;
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', UnusableDestination);
    expect(() => drawPaintWithSelection({ bitmap: source as unknown as BitmapSource, size }, args, selection)).toThrow(
      fault
    );

    const failed = made.slice(1);
    expect(failed).toHaveLength(3);
    expect(failed.every(releasedOncePerSide)).toBe(true);
    expect(releaseAttempts(source)).toEqual({ width: 0, height: 0 });
  });

  it.each(['transform', 'stroke', 'restore'] as const)('keeps the primary %s error', (stage) => {
    const primary = new Error(`${stage} refused`);
    class UnusableCanvas extends FaultCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        if (stage === 'transform')
          this.ctx.setTransform = () => {
            throw primary;
          };
        if (stage === 'stroke')
          this.ctx.stroke = () => {
            throw primary;
          };
        this.ctx.restore = () => {
          throw stage === 'restore' ? primary : new Error('restore also refused');
        };
      }
    }
    vi.stubGlobal('OffscreenCanvas', UnusableCanvas);
    expect(() => drawPaintWithSelection({ size }, args)).toThrow(primary);
    expect(made).toHaveLength(1);
    expect(releasedOncePerSide(made[0]!)).toBe(true);
  });
});
