import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  FaultCanvas,
  installFaultCanvas,
  releaseAttempts,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { smudge, type SmudgeToolArgs } from '../smudge.ts';
import { smudgeTool } from '../smudgeV2.ts';

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installFaultCanvas();
});
afterEach(() => {
  armCanvasFaults([]);
  vi.unstubAllGlobals();
});

const args: SmudgeToolArgs = {
  toolName: 'smudge',
  size: 6,
  hardness: 50,
  strength: 80,
  points: [
    { x: 2, y: 2 },
    { x: 9, y: 5 },
  ],
};

function failedStroke(faults: readonly CanvasFault[]) {
  armCanvasFaults([]);
  const layer = new TrackedCanvas(12, 8);
  const before = made.length;
  armCanvasFaults(faults);
  let thrown: unknown;
  try {
    smudge({ bitmap: layer as unknown as ImageBitmap, size: { width: 12, height: 8 } })(args);
  } catch (error) {
    thrown = error;
  }
  armCanvasFaults([]);
  return { thrown, made: made.slice(before), layer };
}

describe('version-1 Smudge result canvas custody', () => {
  it.each([
    ['contextThrows', 'context refused'],
    ['draw', 'draw refused'],
    ['read', 'read refused'],
    ['write', 'write refused'],
  ] as const)('retires the provisional result after %s refuses', (kind, message) => {
    const { thrown, made: scratch, layer } = failedStroke([{ kind, ordinal: 0 }]);
    expect(thrown).toEqual(new Error(message));
    expect(scratch).toHaveLength(1);
    expect(releaseAttempts(scratch[0]!)).toEqual({ width: 1, height: 1 });
    expect(releaseAttempts(layer)).toEqual({ width: 0, height: 0 });

    const [next] = smudge({ bitmap: layer as unknown as ImageBitmap, size: layer })({ ...args, points: [] });
    expect(next).not.toBe(layer);
    expect([next!.width, next!.height]).toEqual([12, 8]);
    expect(releaseAttempts(next as unknown as TrackedCanvas)).toEqual({ width: 0, height: 0 });
  });

  it('preserves the original thrown value even if one reset refuses', () => {
    const primary = Symbol('context failure');
    const getContext = vi.spyOn(FaultCanvas.prototype, 'getContext').mockImplementationOnce(() => {
      throw primary;
    });
    try {
      const { thrown, made: scratch } = failedStroke([{ kind: 'badWidth', ordinal: 0 }]);
      expect(thrown).toBe(primary);
      expect(releaseAttempts(scratch[0]!)).toEqual({ width: 1, height: 1 });
      expect([scratch[0]!.width, scratch[0]!.height]).toEqual([12, 0]);
    } finally {
      getContext.mockRestore();
    }
  });

  it('retires the legacy result when the unclipped over-budget fallback fails', () => {
    const layer = new TrackedCanvas(12, 8);
    const before = made.length;
    armCanvasFaults([{ kind: 'contextThrows', ordinal: 0 }]);
    expect(() =>
      smudgeTool({ bitmap: layer as unknown as ImageBitmap, size: { width: 5000, height: 5000 } })({
        ...args,
        algorithm: 2,
        points: [
          { x: 0, y: 0 },
          { x: 4999, y: 4999 },
        ],
      })
    ).toThrow('context refused');
    const scratch = made.slice(before);
    expect(scratch).toHaveLength(1);
    expect(releaseAttempts(scratch[0]!)).toEqual({ width: 1, height: 1 });
    expect(releaseAttempts(layer)).toEqual({ width: 0, height: 0 });
  });
});
