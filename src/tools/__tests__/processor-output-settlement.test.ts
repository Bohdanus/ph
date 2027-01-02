/**
 * PEWORK-2386 / PEWORK-2387: the unpublished output of a failed tonal or focus processor stays owed to the page until
 * its reset is confirmed.
 *
 * Fails if: a refused reset is forgotten; it replaces the processor's own error; the page admits other heavy work while
 * the output is still allocated; or a retry touches the borrowed source.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { pageView } from '../../contexts/open-physical-scope.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { blur } from '../blur.ts';
import { burn, dodge } from '../dodgeBurn.ts';
import { sharpen } from '../sharpen.ts';
import { sponge } from '../sponge.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

const size = { width: 9, height: 9 };
const stroke = { points: [{ x: 4, y: 4 }], size: 6, hardness: 100 };
const focus = { ...stroke, strength: 100 };

type Stage = 'getContext' | 'no context' | 'drawImage' | 'getImageData' | 'putImageData';
const SHELL: readonly Stage[] = ['getContext', 'no context', 'drawImage'];
const READS: readonly Stage[] = [...SHELL, 'getImageData', 'putImageData'];

const processors: [string, readonly Stage[], (params: ProcessorToolParams) => unknown][] = [
  ['Dodge', READS, (p) => dodge(p)({ ...stroke, toolName: 'dodge', range: 'midtones', exposure: 100 })],
  ['Burn', READS, (p) => burn(p)({ ...stroke, toolName: 'burn', range: 'midtones', exposure: 100 })],
  [
    'Sponge',
    READS,
    (p) => sponge(p)({ ...stroke, toolName: 'sponge', mode: 'desaturate', flow: 100, vibrance: false }),
  ],
  ['legacy Blur', SHELL, (p) => blur(p)({ toolName: 'blur', radius: 2 })],
  ['brush Blur', READS, (p) => blur(p)({ toolName: 'blur', radius: 2, ...focus })],
  ['legacy Sharpen', READS, (p) => sharpen(p)({ toolName: 'sharpen', radius: 2, amount: 50 })],
  ['brush Sharpen', READS, (p) => sharpen(p)({ toolName: 'sharpen', radius: 2, amount: 50, ...focus })],
];

type Side = 'width' | 'height';
type Fault = 'ignored' | 'thrown' | 'effective then thrown';

/** What each case refused, undone afterwards: owed memory outlives a test unless it is given back. */
let refusing: boolean;

function jam(canvas: TrackedCanvas, sides: readonly Side[], fault: Fault): void {
  for (const side of sides) {
    const real = Object.getOwnPropertyDescriptor(canvas, side)!;
    Object.defineProperty(canvas, side, {
      configurable: true,
      get: real.get,
      set: (value: number) => {
        if (value !== 0 || !refusing) return real.set!.call(canvas, value);
        if (fault === 'effective then thrown') real.set!.call(canvas, value);
        if (fault !== 'ignored') throw new Error('reset refused');
      },
    });
  }
}

/** Runs `run` with its output failing at `stage`, and with `sides` of that output refusing to empty. */
function failing(run: (params: ProcessorToolParams) => unknown, stage: Stage, sides: readonly Side[], fault: Fault) {
  const canvases = installTrackedCanvas();
  const source = new OffscreenCanvas(size.width, size.height);
  source.getContext('2d')!.fillRect(0, 0, size.width, size.height);
  const primary = new Error(`${stage} failed`);
  const original = TrackedCanvas.prototype.getContext;
  const context = vi.spyOn(TrackedCanvas.prototype, 'getContext').mockImplementationOnce(function (
    this: TrackedCanvas
  ) {
    jam(this, sides, fault);
    if (stage === 'getContext') throw primary;
    if (stage === 'no context') return null as never;
    const ctx = original.call(this);
    vi.spyOn(ctx, stage).mockImplementationOnce(() => {
      throw primary;
    });
    return ctx;
  });
  let thrown: unknown;
  try {
    run({ size, bitmap: source });
  } catch (error) {
    thrown = error;
  }
  context.mockRestore();
  return { canvases, source, primary, thrown };
}

const sizeOf = (canvas: { width: number; height: number }) => [canvas.width, canvas.height];

beforeEach(() => {
  refusing = true;
  overrideCanvasFilterSupport(true);
});

afterEach(() => {
  refusing = false;
  expect(pageView().retryUnsettledMemory()).toBe(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  overrideCanvasFilterSupport(null);
});

const SIDES: readonly (readonly Side[])[] = [['width'], ['height'], ['width', 'height']];

describe.each(processors)('%s output after a failure', (_name, stages, run) => {
  it.each(stages)('is owed when %s fails and no side will empty, with the failure unchanged', (stage) => {
    const { canvases, source, primary, thrown } = failing(run, stage, ['width', 'height'], 'ignored');

    if (stage === 'no context') expect(thrown).toBeInstanceOf(Error);
    else expect(thrown).toBe(primary);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('next')).toBeNull();

    refusing = false;
    expect(pageView().retryUnsettledMemory()).toBe(false);
    expect(sizeOf(canvases[1]!)).toEqual([0, 0]);
    expect(sizeOf(source)).toEqual([size.width, size.height]);
  });

  it.each(SIDES.flatMap((sides) => (['ignored', 'thrown'] as const).map((fault) => [sides, fault] as const)))(
    'is owed when %s is %s',
    (sides, fault) => {
      failing(run, 'drawImage', sides, fault);

      expect(pageView().hasUnsettledMemory()).toBe(true);
    }
  );

  it('owes nothing when the reset takes effect and then throws', () => {
    const { canvases } = failing(run, 'drawImage', ['width', 'height'], 'effective then thrown');

    expect(sizeOf(canvases[1]!)).toEqual([0, 0]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});
