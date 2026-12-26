/**
 * OPEN DEFECT (not fixed): the version-1 Smudge renderer leaves its result canvas unreleased when the stroke throws.
 *
 * `smudge` (every stroke recorded without an algorithm, and the over-budget fallback of version 2 for an unclipped
 * stroke) makes the document-size result canvas first and returns it only on success. When the renderer throws,
 * the canvas is neither returned nor retired. Version 2 retires its canvases on this path; version 1 does not.
 *
 * The first test pins that the failure is the one injected, so the tripwire below cannot pass for another reason. The
 * tripwire is `it.fails`: when the canvas is retired on a failed stroke it starts failing, and should become a plain
 * test. Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { armCanvasFaults, installFaultCanvas, releaseAttempts } from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { smudge, type SmudgeToolArgs } from '../smudge.ts';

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

function failedStroke() {
  armCanvasFaults([]);
  const layer = new TrackedCanvas(12, 8);
  const before = made.length;
  armCanvasFaults([{ kind: 'read', ordinal: 0 }]);
  let thrown: unknown;
  try {
    smudge({ bitmap: layer as unknown as ImageBitmap, size: { width: 12, height: 8 } })(args);
  } catch (error) {
    thrown = error;
  }
  armCanvasFaults([]);
  return { thrown, made: made.slice(before) };
}

describe('version-1 Smudge result canvas of a stroke that throws', () => {
  it('fails with the injected error after making exactly one canvas', () => {
    const { thrown, made: scratch } = failedStroke();
    expect((thrown as Error).message).toBe('read refused');
    expect(scratch).toHaveLength(1);
  });

  it.fails('retires the result canvas it made and never handed over', () => {
    const { made: scratch } = failedStroke();
    expect(releaseAttempts(scratch[0]!)).toEqual({ width: 1, height: 1 });
  });
});
