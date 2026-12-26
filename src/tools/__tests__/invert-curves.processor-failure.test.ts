import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  disarmCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { IDENTITY_CURVES } from '../../util/curves-adjust.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { curves } from '../curves.ts';
import { invert } from '../invert.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

/**
 * Invert and Curves hand their caller one canvas. When they throw, the caller never receives it, so the processor gives
 * it back itself, each side once, and the error that stopped it is the error the caller sees: a surface that cannot be
 * resized neither replaces it nor hides it. A processor that finishes keeps its canvas.
 */

const SIZE = { width: 6, height: 4 };
const lift = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.8],
    [1, 1],
  ],
};

let made: readonly TrackedCanvas[] = [];
beforeEach(() => {
  made = installFaultCanvas({ cpuSelectionMask: true });
});
afterEach(() => {
  disarmCanvasFaults();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const source = () => {
  const bitmap = new TrackedCanvas(SIZE.width, SIZE.height);
  const paint = bitmap.getContext()!;
  paint.fillStyle = '#5a5a5a';
  paint.fillRect(0, 0, SIZE.width, SIZE.height);
  return bitmap;
};

const selection = () =>
  getSelectionProcessorSnapshot(
    createCommittedRectangleSelection({ id: 'sel', rect: { x1: 1, y1: 1, x2: 4, y2: 3 }, imageSize: SIZE })!,
    { x: 0, y: 0 }
  );

const COMMANDS = [
  [
    'Invert',
    (params: ProcessorToolParams) => invert(params),
    (withSelection: boolean) =>
      ({ toolName: 'invert', ...(withSelection ? { selection: selection() } : {}) }) as ToolArgs,
  ],
  [
    'Curves',
    (params: ProcessorToolParams) => curves(params),
    (withSelection: boolean) =>
      ({
        toolName: 'curves',
        curves: lift,
        ...(withSelection ? { selection: selection() } : {}),
      }) as unknown as ToolArgs,
  ],
] as const;

describe.each(COMMANDS)('%s', (_name, processor, argsFor) => {
  const run = (withSelection: boolean, faults: readonly CanvasFault[]) => {
    const bitmap = source();
    const mark = made.length;
    armCanvasFaults(faults);
    let outcome: { result: ReturnType<ReturnType<typeof processor>> } | { error: unknown };
    try {
      outcome = { result: processor({ bitmap: bitmap as never, size: SIZE })(argsFor(withSelection)) };
    } catch (error) {
      outcome = { error };
    }
    disarmCanvasFaults();
    return { bitmap, outcome, mine: made.slice(mark) };
  };

  it('returns its canvas, untouched, when it finishes', () => {
    const { outcome, mine, bitmap } = run(false, []);

    expect('result' in outcome).toBe(true);
    const [canvas] = (outcome as unknown as { result: [TrackedCanvas] }).result;
    expect(mine[0]).toBe(canvas);
    expect(releaseAttempts(canvas)).toEqual({ width: 0, height: 0 });
    expect([bitmap.width, bitmap.height]).toEqual([SIZE.width, SIZE.height]);
  });

  it('returns its canvas untouched when it has nothing to do', () => {
    const [canvas] = processor({ size: SIZE } as never)(argsFor(false)) as unknown as [TrackedCanvas];

    expect(releaseAttempts(canvas)).toEqual({ width: 0, height: 0 });
  });

  it.each([
    ['no 2D context', { kind: 'nullContext', ordinal: 0 }],
    ['a context that throws', { kind: 'contextThrows', ordinal: 0 }],
    ['a draw that throws', { kind: 'draw', ordinal: 0 }],
    ['a read that throws', { kind: 'read', ordinal: 0 }],
    ['a write that throws', { kind: 'write', ordinal: 0 }],
  ] as const)('gives its canvas back, each side once, when it meets %s', (_label, fault) => {
    const { outcome, mine } = run(false, [fault]);

    expect('error' in outcome).toBe(true);
    expect(mine[0]!.constructedAs).toEqual([SIZE.width, SIZE.height]);
    expect(releasedOncePerSide(mine[0]!)).toBe(true);
  });

  it.each([
    ['the width', 'badWidthAll'],
    ['the height', 'badHeightAll'],
    ['both sides', 'badAll'],
  ] as const)('throws the error that stopped it, not the one from resizing %s', (_label, resize) => {
    const { outcome, mine } = run(false, [{ kind: 'read', ordinal: 0 }, { kind: resize }]);

    expect(outcome).toEqual({ error: expect.objectContaining({ message: 'read refused' }) });
    expect(releaseAttempts(mine[0]!)).toEqual({ width: 1, height: 1 });
  });

  it('gives back the canvas the selection mask drew into as well as its own, when the write that follows throws', () => {
    const { outcome, mine } = run(true, [{ kind: 'write', ordinal: 0 }]);

    expect('error' in outcome).toBe(true);
    expect(mine.length).toBeGreaterThanOrEqual(1);
    expect(mine.filter((canvas) => !releasedOncePerSide(canvas))).toEqual([]);
  });

  it('never gives back the raster it was handed', () => {
    const { bitmap } = run(false, [{ kind: 'read', ordinal: 0 }]);

    expect(releaseAttempts(bitmap)).toEqual({ width: 0, height: 0 });
    expect([bitmap.width, bitmap.height]).toEqual([SIZE.width, SIZE.height]);
  });
});
