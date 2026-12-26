import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  disarmCanvasFaults,
  installFaultCanvas,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { createAllLayersFillMask, magicEraser, paintBucket, type FillToolArgs } from '../fill.ts';

/**
 * The scratch surface a fill reads its pixels through is given back after the read, each side once, and a surface that
 * cannot be resized neither replaces the pixels the read found nor the error that stopped it.
 */

const SIZE = { width: 4, height: 3 };
let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installFaultCanvas();
});
afterEach(() => {
  disarmCanvasFaults();
  vi.unstubAllGlobals();
});

const source = (rgba = [200, 30, 30, 255]) => {
  const bitmap = new TrackedCanvas(SIZE.width, SIZE.height);
  const paint = bitmap.getContext()!;
  paint.fillStyle = `rgba(${rgba.join(',')})`;
  paint.fillRect(0, 0, SIZE.width, SIZE.height);
  return bitmap;
};

const args = (overrides: Partial<FillToolArgs> = {}): ToolArgs =>
  ({
    toolName: 'paint-bucket',
    tolerance: 0,
    contiguous: true,
    alpha: 1,
    color: '#0000ff',
    pos: { x: 1, y: 1 },
    ...overrides,
  }) as unknown as ToolArgs;

const RESIZE = [
  ['the width', 'badWidthAll'],
  ['the height', 'badHeightAll'],
  ['both sides', 'badAll'],
] as const;

const fillPixels = (result: [TrackedCanvas]) =>
  Array.from(result[0].getContext()!.getImageData(0, 0, SIZE.width, SIZE.height).data);

describe.each([
  ['Paint Bucket', paintBucket, args()],
  ['Magic Eraser', magicEraser, args({ toolName: 'magic-eraser' })],
] as const)('%s reading the layer', (_name, tool, fillArgs) => {
  const run = (faults: readonly CanvasFault[]) => {
    const bitmap = source();
    const mark = made.length;
    armCanvasFaults(faults);
    let outcome: { result: [TrackedCanvas] } | { error: unknown };
    try {
      outcome = { result: tool({ bitmap: bitmap as never, size: SIZE })(fillArgs) as unknown as [TrackedCanvas] };
    } catch (error) {
      outcome = { error };
    }
    disarmCanvasFaults();
    return { bitmap, outcome, mine: made.slice(mark) };
  };

  it('gives its scratch surface back once per side, after the read, and keeps the canvas it answers', () => {
    const { outcome, mine, bitmap } = run([]);

    expect('result' in outcome).toBe(true);
    const [answer] = (outcome as { result: [TrackedCanvas] }).result;
    expect(mine).toHaveLength(2);
    expect(mine[0]).toBe(answer);
    expect(releaseAttempts(answer)).toEqual({ width: 0, height: 0 });
    expect(releasedOncePerSide(mine[1]!)).toBe(true);
    expect(usesAfterRelease(made)).toEqual([]);
    expect(releaseAttempts(bitmap)).toEqual({ width: 0, height: 0 });
  });

  it.each(RESIZE)('still answers the same pixels when it cannot resize %s', (_label, resize) => {
    const clean = fillPixels((run([]).outcome as { result: [TrackedCanvas] }).result);

    const { outcome, mine } = run([{ kind: resize }]);

    expect('result' in outcome).toBe(true);
    expect(fillPixels((outcome as { result: [TrackedCanvas] }).result)).toEqual(clean);
    expect(releaseAttempts(mine[1]!)).toEqual({ width: 1, height: 1 });
  });

  it.each(RESIZE)('throws the error that stopped the read, not the one from resizing %s', (_label, resize) => {
    const { outcome, mine } = run([{ kind: 'draw', ordinal: 1 }, { kind: resize }]);

    expect(outcome).toEqual({ error: expect.objectContaining({ message: 'draw refused' }) });
    expect(releaseAttempts(mine[1]!)).toEqual({ width: 1, height: 1 });
  });

  it.each([
    ['a read that throws', { kind: 'read', ordinal: 1 }],
    ['no 2D context', { kind: 'nullContext', ordinal: 1 }],
    ['a context that throws', { kind: 'contextThrows', ordinal: 1 }],
  ] as const)('gives the scratch surface back once per side when it meets %s', (_label, fault) => {
    const { outcome, mine } = run([fault]);

    expect('error' in outcome).toBe(true);
    expect(releasedOncePerSide(mine[1]!)).toBe(true);
  });
});

describe('createAllLayersFillMask reading the composite', () => {
  const run = (faults: readonly CanvasFault[]) => {
    const sample = {
      bitmap: { width: 4, height: 3, pixels: new Uint8ClampedArray(4 * 3 * 4).fill(255) } as unknown as ImageBitmap,
      x: 0,
      y: 0,
    };
    const mark = made.length;
    armCanvasFaults(faults);
    let outcome: { match: ReturnType<typeof createAllLayersFillMask> } | { error: unknown };
    try {
      outcome = {
        match: createAllLayersFillMask(sample, { x: 0, y: 0, ...SIZE }, SIZE, {
          pos: { x: 1, y: 1 },
          tolerance: 0,
          contiguous: true,
        }),
      };
    } catch (error) {
      outcome = { error };
    }
    disarmCanvasFaults();
    return { outcome, mine: made.slice(mark) };
  };

  it('gives its readback surface back once per side and answers the whole region', () => {
    const { outcome, mine } = run([]);

    expect(outcome).toEqual({ match: expect.objectContaining({ bounds: { left: 0, top: 0, right: 3, bottom: 2 } }) });
    expect(mine).toHaveLength(1);
    expect(releasedOncePerSide(mine[0]!)).toBe(true);
  });

  it.each(RESIZE)('still answers the region when it cannot resize %s', (_label, resize) => {
    const { outcome, mine } = run([{ kind: resize }]);

    expect(outcome).toEqual({ match: expect.objectContaining({ bounds: { left: 0, top: 0, right: 3, bottom: 2 } }) });
    expect(releaseAttempts(mine[0]!)).toEqual({ width: 1, height: 1 });
  });

  it.each(RESIZE)('throws the error that stopped the read when it cannot resize %s', (_label, resize) => {
    const { outcome, mine } = run([{ kind: 'draw', ordinal: 0 }, { kind: resize }]);

    expect(outcome).toEqual({ error: expect.objectContaining({ message: 'draw refused' }) });
    expect(releaseAttempts(mine[0]!)).toEqual({ width: 1, height: 1 });
  });
});
