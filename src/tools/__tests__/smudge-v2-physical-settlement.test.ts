/**
 * What Smudge version 2 may answer when a private canvas of its own cannot be used or given back (PEWORK-2188): never a
 * blank canvas passed off as the layer, and nothing new while an earlier surface is still held.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  armCanvasFaults,
  disarmCanvasFaults,
  FaultCanvas,
  installFaultCanvas,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../contexts/open-physical-scope.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { createSmudgePreviewSession, type SmudgePreviewSession } from '../smudge-preview-session.ts';
import { SmudgeSurfaceError, sampleRegionFromComposite, smudgeTool } from '../smudgeV2.ts';
import type { ProcessorToolParams } from '../toolProcessors.ts';

let made: readonly TrackedCanvas[] = [];

const filled = (width: number, height: number) => {
  const canvas = new TrackedCanvas(width, height);
  canvas.ctx.pixels.fill(255);
  return canvas;
};

const region = { x: 0, y: 0, width: 4, height: 3 };
const sampleOnce = (bitmap: TrackedCanvas) =>
  sampleRegionFromComposite({ bitmap: bitmap as unknown as ImageBitmap, x: 0, y: 0 }, { x: 0, y: 0 }, region);

const stroke = (extra: Partial<SmudgeToolArgs> = {}): SmudgeToolArgs => ({
  toolName: 'smudge',
  algorithm: 2,
  size: 4,
  hardness: 50,
  strength: 80,
  mode: 'normal',
  points: [
    { x: 1, y: 1 },
    { x: 6, y: 3 },
    { x: 7, y: 4 },
  ],
  ...extra,
});

const smudgeAll: Partial<SmudgeToolArgs> = {
  sampleAllLayers: true,
  layerBounds: { x: 0, y: 0, width: 8, height: 6 },
  documentBounds: { x: 0, y: 0, width: 8, height: 6 },
  clipToDocument: true,
};

const run = (args: SmudgeToolArgs, session?: SmudgePreviewSession) =>
  smudgeTool({
    bitmap: filled(8, 6) as unknown as ImageBitmap,
    size: { width: 8, height: 6 },
    documentSample: { bitmap: filled(8, 6) as unknown as ImageBitmap, x: 0, y: 0 },
    ...(session ? { smudgePreview: session } : {}),
  } as ProcessorToolParams)(args);

/** The canvases the code under test made; the fixtures' own rasters are plain tracked ones. */
const allocated = () => made.filter((canvas) => canvas instanceof FaultCanvas);

const held = (canvases: readonly TrackedCanvas[]) => canvases.filter((canvas) => canvas.width > 0 || canvas.height > 0);

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  made = installFaultCanvas();
});
afterEach(() => {
  // A refusal is remembered until the surface is given back: lift the fault and let one more call settle it.
  disarmCanvasFaults();
  sampleOnce(filled(4, 3));
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
});

describe('Smudge 0% answers the layer or nothing', () => {
  it('copies the layer pixels', () => {
    const [canvas] = run(stroke({ strength: 0 }));
    expect(Array.from(readPixelSource(canvas)!.data)).toEqual(Array(8 * 6 * 4).fill(255));
  });

  it.each(['nullContext', 'contextThrows', 'draw'] as const)('refuses on %s instead of answering blank', (kind) => {
    armCanvasFaults([{ kind, ordinal: 0 }]);
    expect(() => run(stroke({ strength: 0 }))).toThrow(
      kind === 'nullContext' ? SmudgeSurfaceError : `${kind === 'draw' ? 'draw' : 'context'} refused`
    );
    expect(held(allocated())).toEqual([]);
  });
});

describe('a sampling canvas that is not given back', () => {
  it.each(['badAll', 'badWidthAll', 'badHeightAll'] as const)('refuses the sample and the next one (%s)', (kind) => {
    const source = filled(8, 6);
    armCanvasFaults([{ kind }]);
    expect(() => sampleOnce(source)).toThrow(SmudgeSurfaceError);
    expect(held(allocated())).toHaveLength(1);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(pageView().holdHeavy('next')).toBeNull();

    expect(() => sampleOnce(source)).toThrow(SmudgeSurfaceError);
    expect(() => run(stroke())).toThrow(SmudgeSurfaceError);
    expect(allocated()).toHaveLength(1);

    disarmCanvasFaults();
    expect(sampleOnce(source)).toHaveLength(4 * 3 * 4);
    expect(held(allocated())).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('reports the read failure itself and still remembers the canvas', () => {
    const source = filled(8, 6);
    armCanvasFaults([{ kind: 'read', ordinal: 0 }, { kind: 'badAll' }] as CanvasFault[]);
    expect(() => sampleOnce(source)).toThrow('read refused');
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(() => sampleOnce(source)).toThrow(SmudgeSurfaceError);
  });

  it('refuses the stroke before anything is painted from the sample', () => {
    armCanvasFaults([{ kind: 'badAll' }]);
    expect(() => run(stroke(smudgeAll))).toThrow(SmudgeSurfaceError);
    // The work canvas and one sampling canvas; no output and no second sample.
    expect(allocated()).toHaveLength(2);
  });

  it('refuses a live preview without asking for a full render', () => {
    const session = createSmudgePreviewSession();
    armCanvasFaults([{ kind: 'badAll' }]);
    expect(() => run(stroke(smudgeAll), session)).toThrow(SmudgeSurfaceError);
    expect(allocated()).toHaveLength(2);
    session.release();
  });

  it('refuses the over-budget renderer too', () => {
    armCanvasFaults([{ kind: 'badAll' }]);
    expect(() => sampleOnce(filled(8, 6))).toThrow(SmudgeSurfaceError);
    const huge = { x: 0, y: 0, width: 6000, height: 5000 };
    expect(() =>
      smudgeTool({ bitmap: filled(1, 1) as unknown as ImageBitmap, size: huge } as ProcessorToolParams)(
        stroke({
          layerBounds: huge,
          documentBounds: huge,
          clipToDocument: true,
          points: [
            { x: 1, y: 1 },
            { x: 5990, y: 4990 },
          ],
        })
      )
    ).toThrow(SmudgeSurfaceError);
    expect(allocated()).toHaveLength(1);
  });
});

describe('a work canvas that is not given back', () => {
  it('stays owed, and the next stroke starts nothing until it is given back', () => {
    // The stroke reaches past the layer, so the work canvas is larger than the canvas that is returned.
    armCanvasFaults([{ kind: 'badAll' }]);
    const args = stroke({
      layerBounds: { x: 0, y: 0, width: 8, height: 6 },
      documentBounds: { x: 0, y: 0, width: 40, height: 30 },
      clipToDocument: true,
    });
    run(args);
    const afterFirst = allocated().length;
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(() => run(args)).toThrow(SmudgeSurfaceError);
    expect(allocated()).toHaveLength(afterFirst);

    disarmCanvasFaults();
    expect(() => run(args)).not.toThrow();
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });
});

describe('a required surface that cannot be used refuses instead of answering the layer unchanged', () => {
  /** Two opaque tones, so a stroke across them has something to move. */
  const toned = () => {
    const canvas = filled(8, 6);
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 4; x += 1) canvas.ctx.pixels.fill(0, (y * 8 + x) * 4, (y * 8 + x) * 4 + 3);
    }
    return canvas;
  };
  const reachingPast = (extra: Partial<SmudgeToolArgs> = {}) =>
    stroke({
      layerBounds: { x: 0, y: 0, width: 8, height: 6 },
      documentBounds: { x: 0, y: 0, width: 40, height: 30 },
      clipToDocument: true,
      ...extra,
    });
  const runToned = (args: SmudgeToolArgs) =>
    smudgeTool({ bitmap: toned() as unknown as ImageBitmap, size: { width: 8, height: 6 } } as ProcessorToolParams)(
      args
    );

  const breakWorkContext = (edit: (ctx: Record<string, unknown>) => void) => {
    const original = FaultCanvas.prototype.getContext;
    vi.spyOn(FaultCanvas.prototype, 'getContext').mockImplementation(function (this: FaultCanvas) {
      const ctx = original.call(this);
      if (this.ordinal === 0) edit(ctx as unknown as Record<string, unknown>);
      return ctx;
    });
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('paints, with a distinct cropped output, when nothing fails', () => {
    armCanvasFaults([]);
    const [canvas] = runToned(reachingPast());
    expect(Array.from(readPixelSource(canvas)!.data)).not.toEqual(Array.from(toned().ctx.pixels));
    // The work canvas and the cropped output, which is what the output case below fails.
    expect(allocated()).toHaveLength(2);
    expect(held(allocated())).toEqual([canvas]);
  });

  it.each<[string, () => void, RegExp]>([
    ['has no 2D context', () => armCanvasFaults([{ kind: 'nullContext', ordinal: 0 }]), /no 2D context/],
    ['cannot be read', () => breakWorkContext((ctx) => (ctx.getImageData = undefined)), /cannot be read/],
    ['cannot be written', () => breakWorkContext((ctx) => (ctx.putImageData = undefined)), /cannot be written/],
    [
      'reads back another shape',
      () =>
        breakWorkContext((ctx) => (ctx.getImageData = () => ({ width: 1, height: 1, data: new Uint8ClampedArray(4) }))),
      /wrong size/,
    ],
  ])('refuses when the work canvas %s', (_name, fail, reason) => {
    armCanvasFaults([]);
    fail();
    expect(() => runToned(reachingPast())).toThrow(
      expect.objectContaining({ name: 'SmudgeSurfaceError', message: expect.stringMatching(reason) })
    );
    // No second full copy is built to stand in for the stroke, and the one made is given back.
    expect(allocated()).toHaveLength(1);
    expect(held(allocated())).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('refuses when the painted result has no output canvas', () => {
    armCanvasFaults([{ kind: 'nullContext', ordinal: 1 }]);
    expect(() => runToned(reachingPast())).toThrow(/output/);
    expect(allocated()).toHaveLength(2);
    expect(held(allocated())).toEqual([]);
  });

  it('remembers a work canvas that is not given back and starts nothing next time', () => {
    armCanvasFaults([{ kind: 'nullContext', ordinal: 0 }, { kind: 'badAll' }] as CanvasFault[]);
    expect(() => runToned(reachingPast())).toThrow(SmudgeSurfaceError);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(() => runToned(reachingPast())).toThrow('has not been given back');
    expect(allocated()).toHaveLength(1);
  });
});
