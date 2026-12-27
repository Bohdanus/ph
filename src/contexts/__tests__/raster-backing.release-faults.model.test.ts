/**
 * Custody of the canvases a backing capture and a backing restoration make, over the REAL `captureRasterBacking`,
 * `restoreRasterBacking` and `restoreToolRasterBacking` (with the real Eraser), tracked canvases, and one failing step
 * at a time.
 *
 * The books, stated on their own and checked after every call: a canvas the call made is either what the caller
 * receives or has each side reset exactly once; what the caller receives is never reset; an input the call only
 * borrows (the layer's raster, the backing, the processed output, the coverage) is never resized; nothing is used after
 * it was given back; the value that stopped the call is the value the caller gets, by identity, even when every reset
 * is refused; and a call that no fault reached answers the same bytes as a call whose resets are refused.
 *
 * A step fails on a canvas the call makes (counted from the first canvas it makes) or on an input it borrows. The sweep
 * is 32 seeds by default, which is every combination of growth, coverage and bitmap-or-canvas inputs; set
 * RASTER_BACKING_FAULT_SEEDS for a longer run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armSentinel,
  disarmSentinel,
  installSentinelCanvas,
  resetAttempts,
  sentinel,
  sentinelFired,
  wasResized,
  type SentinelCleanup,
  type SentinelStep,
} from '../../__tests__/fixtures/sentinelCanvas.ts';
import { usesAfterRelease, type TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { findToolProcessor } from '../../tools/toolProcessors.ts';
import type { ToolArgs } from '../tool-types.ts';
import { captureRasterBacking, restoreRasterBacking } from '../raster-backing.ts';
import { restoreToolRasterBacking } from '../raster-processor-backing.ts';

const SEEDS = Number(process.env.RASTER_BACKING_FAULT_SEEDS ?? '32');
const STEPS: readonly SentinelStep[] = ['construct', 'nullContext', 'contextThrows', 'read', 'draw', 'write'];
const CLEANUPS: readonly SentinelCleanup[] = ['none', 'both'];

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  made = installSentinelCanvas();
});
afterEach(() => {
  disarmSentinel();
  vi.unstubAllGlobals();
});

const mulberry = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const painted = (width: number, height: number, rand: () => number, density = 0.85) => {
  const canvas = new OffscreenCanvas(width, height) as unknown as TrackedCanvas;
  for (let index = 0; index < width * height; index++) {
    const alpha = rand() > density ? 0 : rand() < 0.5 ? 255 : 30 + Math.floor(rand() * 200);
    if (alpha) canvas.ctx.pixels.set([Math.floor(rand() * 255), Math.floor(rand() * 255), 7, alpha], index * 4);
  }
  return canvas;
};
const asBitmap = (canvas: TrackedCanvas) =>
  ownedBitmapFrom({
    data: new Uint8ClampedArray(canvas.ctx.pixels),
    width: canvas.width,
    height: canvas.height,
  } as ImageData);
const bytes = (source: unknown) => {
  const read = source ? readPixelSource(source) : null;
  return read ? `${read.width}x${read.height}:${Array.from(read.data).join(',')}` : 'none';
};

type Scene = {
  call: () => unknown;
  /** What the caller keeps from an answer. */
  held: (answer: unknown) => TrackedCanvas[];
  /** Inputs the call only borrows: never resized, and the places an input step may fail. */
  borrowed: TrackedCanvas[];
  answer: (answer: unknown) => string;
};

const restoreScene = (seed: number): Scene => {
  const rand = mulberry(seed * 7919 + 1);
  const size = { width: 4 + 2 * (seed % 2), height: 4 };
  const scale = [2, 3, 1.5][seed % 3]!;
  const original = painted(size.width * scale, size.height * scale, rand);
  const logical = painted(size.width, size.height, rand);
  const backing = captureRasterBacking(original as never, logical as never, size, undefined, false)!;
  // 0: none, 1: grows on the left, 2: grows on the right, 3: both
  const grow = seed % 4;
  const left = grow === 1 || grow === 3 ? 1 : 0;
  const right = grow === 2 || grow === 3 ? 1 : 0;
  const processed = painted(size.width + left + right, size.height, rand, rand() < 0.2 ? 0 : 0.9);
  const withCoverage = (seed >> 2) % 2 === 1;
  const coverage = withCoverage ? painted(processed.width, processed.height, rand, 0.7) : null;
  const processedBitmap = (seed >> 3) % 2 === 1;
  const coverageBitmap = (seed >> 4) % 2 === 1;
  // One seed in seven hands back the original pixels in place: the restoration changes nothing and answers early.
  if (seed % 7 === 3) {
    for (let y = 0; y < size.height; y++) {
      for (let x = 0; x < size.width; x++) {
        const from = (y * size.width + x) * 4;
        processed.ctx.pixels.set(backing.baseline.data.subarray(from, from + 4), (y * processed.width + x + left) * 4);
      }
    }
  }
  const borrowed = [
    original,
    logical,
    backing.canvas as unknown as TrackedCanvas,
    processed,
    ...(coverage ? [coverage] : []),
  ];
  return {
    call: () =>
      restoreRasterBacking(
        backing,
        (processedBitmap ? asBitmap(processed) : processed) as never,
        { x: 0, y: 0, ...size },
        left ? { x: -left } : undefined,
        (coverage ? (coverageBitmap ? asBitmap(coverage) : coverage) : undefined) as never
      ),
    held: (answer) => [answer as TrackedCanvas],
    borrowed,
    answer: bytes,
  };
};

const captureScene = (seed: number): Scene => {
  const rand = mulberry(seed * 104729 + 3);
  const size = { width: 4 + 2 * (seed % 2), height: 4 + 2 * ((seed >> 1) % 2) };
  const scale = [2, 3, 1.5, 2][seed % 4]!;
  const original = painted(size.width * scale, size.height * scale, rand);
  const logical = painted(size.width, size.height, rand);
  const originalBitmap = (seed >> 2) % 4 === 3;
  const logicalBitmap = (seed >> 3) % 2 === 1;
  const owned = (seed >> 2) % 2 === 1;
  return {
    call: () =>
      captureRasterBacking(
        (originalBitmap ? asBitmap(original) : original) as never,
        (logicalBitmap ? asBitmap(logical) : logical) as never,
        size,
        undefined,
        owned
      ),
    // An owned canvas original becomes the backing and stays with its owner.
    held: (answer) => {
      const backing = answer as ReturnType<typeof captureRasterBacking>;
      return backing && (backing.canvas as unknown) !== original ? [backing.canvas as unknown as TrackedCanvas] : [];
    },
    borrowed: [original, logical],
    answer: (answer) => {
      const backing = answer as NonNullable<ReturnType<typeof captureRasterBacking>>;
      return `${bytes(backing.canvas)}|${Array.from(backing.baseline.data).join(',')}`;
    },
  };
};

const toolScene = (seed: number): Scene => {
  const rand = mulberry(seed * 31337 + 5);
  const size = { width: 6, height: 4 };
  const scale = [2, 3, 1.5][seed % 3]!;
  const original = painted(size.width * scale, size.height * scale, rand);
  const logical = painted(size.width, size.height, rand);
  const backing = captureRasterBacking(original as never, logical as never, size, undefined, false)!;
  const args = {
    toolName: 'eraser',
    mode: ['brush', 'pencil', 'block'][seed % 3],
    lineWidth: 2 + (seed % 3),
    alpha: 0.5 + 0.1 * (seed % 5),
    hardness: 30 + 10 * (seed % 5),
    spacing: 25,
    ...(seed % 2 ? { flow: 100 } : {}),
    color: '#000000',
    points: [
      { x: 1 + rand() * 4, y: 1 + rand() * 2 },
      { x: 1 + rand() * 4, y: 1 + rand() * 2 },
    ],
  } as unknown as ToolArgs;
  // A processed raster one column wider, with a position patch, makes the restoration grow and refuse the coverage.
  const grows = seed % 5 === 4;
  const processed = painted(size.width + (grows ? 1 : 0), size.height, rand);
  return {
    call: () =>
      restoreToolRasterBacking(
        backing,
        processed as never,
        { x: 0, y: 0, ...size },
        grows ? { x: -1 } : undefined,
        findToolProcessor('eraser')!,
        args,
        size
      ),
    held: (answer) => [answer as TrackedCanvas],
    borrowed: [original, logical, backing.canvas as unknown as TrackedCanvas, processed],
    answer: bytes,
  };
};

const attempt = (call: () => unknown): { value?: unknown; thrown?: unknown; threw: boolean } => {
  try {
    return { value: call(), threw: false };
  } catch (error) {
    return { thrown: error, threw: true };
  }
};

type Fault = { step: SentinelStep | null; ordinal: number; target?: number; cleanup: SentinelCleanup };

/** One call under one fault; the problems found, as readable lines. */
function judge(build: () => Scene, fault: Fault, reference: string | null, label: string): string[] {
  const scene = build();
  const mark = made.length;
  armSentinel({
    step: fault.step,
    ordinal: fault.ordinal,
    cleanup: fault.cleanup,
    ...(fault.target === undefined ? {} : { target: scene.borrowed[fault.target]! }),
  });
  const outcome = attempt(scene.call);
  const marker = sentinel();
  const fired = sentinelFired();
  disarmSentinel();
  const problems: string[] = [];
  const say = (text: string) => problems.push(`${label}: ${text}`);
  const fresh = made.slice(mark);
  const held = new Set(outcome.threw ? [] : scene.held(outcome.value));

  if (marker && !outcome.threw) say('a failing step was swallowed');
  if (marker && outcome.threw && outcome.thrown !== marker)
    say(`the stopping value was replaced by ${String(outcome.thrown)}`);
  if (outcome.threw && outcome.thrown instanceof Error && outcome.thrown.message === 'The canvas cannot be resized') {
    say('a refused reset replaced the stopping error');
  }
  for (const canvas of fresh) {
    const seen = resetAttempts(canvas);
    const want = held.has(canvas) ? { width: 0, height: 0 } : { width: 1, height: 1 };
    if (seen.width !== want.width || seen.height !== want.height) {
      say(`canvas #${canvas.index} reset ${seen.width}w/${seen.height}h, wanted ${want.width}w/${want.height}h`);
    }
  }
  scene.borrowed.forEach((canvas, index) => {
    if (wasResized(canvas)) say(`borrowed input ${index} was resized`);
  });
  const reuse = usesAfterRelease(fresh);
  if (reuse.length) say(`used after release: ${reuse.join(', ')}`);
  if (!outcome.threw && !fired && reference !== null && scene.answer(outcome.value) !== reference) {
    say('the answer changed although no step failed');
  }
  return problems;
}

/** Every step of every canvas the call makes, and of every input it borrows, with and without refused resets. */
function sweep(build: () => Scene): string[] {
  const problems: string[] = [];
  // A call with no fault: how many canvases it makes, and the bytes it answers.
  const probe = build();
  const mark = made.length;
  const clean = attempt(probe.call);
  const count = made.length - mark;
  const reference = clean.threw ? null : probe.answer(clean.value);
  const name = (fault: Fault) => `${fault.step ?? 'no fault'}@${fault.target ?? fault.ordinal} reset ${fault.cleanup}`;

  const faults: Fault[] = [];
  for (const cleanup of ['none', 'both', 'width', 'height'] as const) faults.push({ step: null, ordinal: -1, cleanup });
  for (const cleanup of CLEANUPS) {
    for (const step of STEPS) {
      for (let ordinal = 0; ordinal <= count; ordinal++) faults.push({ step, ordinal, cleanup });
      for (let target = 0; target < probe.borrowed.length; target++)
        faults.push({ step, ordinal: -1, target, cleanup });
    }
  }
  for (const fault of faults) problems.push(...judge(build, fault, reference, name(fault)));
  return problems;
}

describe('restoreRasterBacking, one failing step at a time', () => {
  it.each(Array.from({ length: SEEDS }, (_, seed) => seed))('keeps the books (seed %i)', (seed) => {
    expect(sweep(() => restoreScene(seed))).toEqual([]);
  });
});

describe('captureRasterBacking, one failing step at a time', () => {
  it.each(Array.from({ length: SEEDS }, (_, seed) => seed))('keeps the books (seed %i)', (seed) => {
    expect(sweep(() => captureScene(seed))).toEqual([]);
  });
});

describe('restoreToolRasterBacking with the real Eraser, one failing step at a time', () => {
  it.each(Array.from({ length: Math.min(SEEDS, 15) }, (_, seed) => seed))('keeps the books (seed %i)', (seed) => {
    expect(sweep(() => toolScene(seed))).toEqual([]);
  });
});

describe('captureRasterBacking, who owns the original', () => {
  it('turns an owned canvas original into the backing itself and makes nothing', () => {
    const rand = mulberry(11);
    const original = painted(8, 8, rand);
    const logical = painted(4, 4, rand);
    const mark = made.length;

    const backing = captureRasterBacking(
      original as never,
      logical as never,
      { width: 4, height: 4 },
      undefined,
      true
    )!;

    expect(backing.canvas as unknown).toBe(original);
    expect(made.slice(mark)).toHaveLength(0);
    expect(wasResized(original)).toBe(false);
  });

  it('copies an original it does not own, and gives the copy back when the logical raster cannot be read', () => {
    const rand = mulberry(12);
    const original = painted(8, 8, rand);
    const logical = painted(4, 4, rand);
    const mark = made.length;
    armSentinel({ step: 'read', ordinal: -1, target: logical });

    const outcome = attempt(() => captureRasterBacking(original as never, logical as never, { width: 4, height: 4 }));
    const marker = sentinel();
    disarmSentinel();

    expect(outcome.thrown).toBe(marker);
    const fresh = made.slice(mark);
    expect(fresh).toHaveLength(1);
    expect(resetAttempts(fresh[0]!)).toEqual({ width: 1, height: 1 });
    expect(wasResized(original)).toBe(false);
  });
});
