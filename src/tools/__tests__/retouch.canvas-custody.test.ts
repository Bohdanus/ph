import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { BitmapSource } from '../../contexts/general-types.ts';
import * as poisson from '../../util/poisson-blend.ts';
import type { HealingBrushToolArgs } from '../healingBrush.ts';
import type { PatchToolArgs } from '../patch.ts';
import type { SpotHealingToolArgs } from '../spotHealing.ts';
import { toolProcessors, type ToolResult } from '../toolProcessors.ts';

const size = { width: 7, height: 7 };
const point = { x: 3, y: 3 };
const patch: PatchToolArgs = {
  toolName: 'patch',
  sourceRect: { ...point, width: 2, height: 2 },
  donorPoint: { x: 0, y: 0 },
  diffusion: 0,
};
const spot: SpotHealingToolArgs = { toolName: 'spot-healing', size: 3, hardness: 100, opacity: 1, points: [point] };
const healing: HealingBrushToolArgs = {
  ...spot,
  toolName: 'healing-brush',
  source: { x: 1, y: 1 },
  aligned: false,
};
type Args = PatchToolArgs | SpotHealingToolArgs | HealingBrushToolArgs;
const pixelsOf = (canvas: TrackedCanvas) => canvas.ctx.getImageData(0, 0, size.width, size.height).data;
const paint = (bitmap: TrackedCanvas, args: Args): ToolResult =>
  toolProcessors[args.toolName].imageProcessor({ bitmap: bitmap as unknown as BitmapSource, size })(args);

let made: readonly TrackedCanvas[];
let source: TrackedCanvas;
let original: Uint8ClampedArray;
beforeEach(() => {
  made = installFaultCanvas();
  source = new TrackedCanvas(size.width, size.height);
  source.ctx.fillStyle = '#537fa1';
  source.ctx.fillRect(0, 0, size.width, size.height);
  source.ctx.fillStyle = '#9b310c';
  source.ctx.fillRect(point.x, point.y, 1, 1);
  original = pixelsOf(source);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  [patch, { ...patch, sourceRect: { ...patch.sourceRect, width: 0 } }],
  [spot, { ...spot, points: [] }],
  [healing, { ...healing, source: null }],
] satisfies [Args, Args][])('$toolName output custody', (args, empty) => {
  it('returns live deterministic pixels for the ordinary edit and a byte-exact no-op copy', () => {
    const [normal] = paint(source, args);
    const [repeat] = paint(source, args);
    const [noop] = paint(source, empty);
    expect([normal, repeat, noop]).toEqual(made.slice(1));
    expect(pixelsOf(made[1]!)).not.toEqual(original);
    expect(pixelsOf(made[2]!)).toEqual(pixelsOf(made[1]!));
    expect(pixelsOf(made[3]!)).toEqual(original);
    expect(made.every((canvas) => canvas.width === size.width && canvas.height === size.height)).toBe(true);
    expect(made.map(releaseAttempts)).toEqual(Array(4).fill({ width: 0, height: 0 }));
    expect(pixelsOf(source)).toEqual(original);
  });

  it.each([
    [{ kind: 'nullContext', ordinal: 0 }, '2D canvas context'],
    [{ kind: 'contextThrows', ordinal: 0 }, 'context refused'],
    [{ kind: 'draw', ordinal: 0 }, 'draw refused'],
    [{ kind: 'read', ordinal: 0 }, 'read refused'],
    [{ kind: 'write', ordinal: 0 }, 'write refused'],
  ] satisfies [CanvasFault, string][])('retires the unpublished output on %j and accepts a retry', (fault, reason) => {
    armCanvasFaults([fault]);

    expect(() => paint(source, args)).toThrow(reason);
    expect(made).toHaveLength(2);
    expect(releasedOncePerSide(made[1]!)).toBe(true);
    expect(made[1]).toMatchObject({ width: 0, height: 0 });

    armCanvasFaults([]);
    const [retry] = paint(source, args);
    expect(retry).toBe(made[2]);
    expect(retry).toMatchObject(size);
    expect(pixelsOf(made[2]!)).not.toEqual(original);
    expect(pixelsOf(source)).toEqual(original);
    expect(releaseAttempts(source)).toEqual({ width: 0, height: 0 });
  });

  it('preserves the solver error object even if the two reset operations both throw', () => {
    armCanvasFaults([{ kind: 'badBoth', ordinal: 0 }]);
    const fault = new Error('solver refused');
    vi.spyOn(poisson, 'solvePoissonCorrection').mockImplementationOnce(() => {
      throw fault;
    });

    let thrown: unknown;
    try {
      paint(source, args);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBe(fault);
    expect(made).toHaveLength(2);
    expect(made[1]).toMatchObject(size);
    expect(releasedOncePerSide(made[1]!)).toBe(true);
    expect(pixelsOf(source)).toEqual(original);
    expect(releaseAttempts(source)).toEqual({ width: 0, height: 0 });
  });

  it('preserves a constructor refusal before a private output exists', () => {
    armCanvasFaults([{ kind: 'construct', ordinal: 0 }]);
    expect(() => paint(source, args)).toThrow(RangeError);
    expect(made).toEqual([source]);
    expect(pixelsOf(source)).toEqual(original);
    expect(releaseAttempts(source)).toEqual({ width: 0, height: 0 });
  });
});
