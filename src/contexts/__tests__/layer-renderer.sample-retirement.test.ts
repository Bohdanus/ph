import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { composeDocumentSample } from '../layer-renderer.ts';
import { pageView } from '../open-physical-scope.ts';
import type { Layer } from '../layer-types.ts';
import { CanvasFilterUnsupportedError, FilterArgumentUnrenderableError } from '../../util/canvas-filter.ts';
import { faults, RefusingPixelCanvas, resetFaults } from '../../__tests__/fixtures/refusingPixelCanvas.ts';

/**
 * PEWORK-1542: `composeDocumentSample` makes the surface it returns. Until it hands that surface to its caller the
 * surface is the function's own, so the two exits that return no sample (no 2D context, a layer that fails to draw)
 * give it back (one returns null, the other throws), and a browser that refuses the release must not replace the
 * failure being thrown. The sample it does
 * return belongs to the caller from then on and is never reset here.
 */

const FRAME = { x: 0, y: 0, width: 8, height: 6 };
const SAMPLE = 0;

const layer = (id: string): Layer => {
  const bitmap = { width: 4, height: 4, pixels: new Uint8ClampedArray(4 * 4 * 4).fill(255) } as unknown as ImageBitmap;
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: 4, height: 4 },
    presentationBounds: null,
    operations: [],
    source: { kind: 'image' as const, bitmap, pos: { x: 0, y: 0, width: 4, height: 4 } },
  } as unknown as Layer;
};

beforeEach(() => {
  resetFaults();
  vi.stubGlobal('OffscreenCanvas', RefusingPixelCanvas as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  // A reset this test refused is owed to the page, which refuses the next sample: heal the canvas and settle it here.
  resetFaults();
  expect(pageView().retryUnsettledMemory()).toBe(false);
  vi.unstubAllGlobals();
});

describe('composeDocumentSample scratch retirement (PEWORK-1542)', () => {
  it('control: a sample that drew is returned live, never reset by its producer', () => {
    const sample = composeDocumentSample([layer('a')], FRAME);

    expect(sample).not.toBeNull();
    expect(sample!.bitmap).toBe(RefusingPixelCanvas.made[SAMPLE]);
    expect(RefusingPixelCanvas.made[SAMPLE].wasReset).toBe(false);
  });

  it('no 2D context: returns null and gives back the surface it made', () => {
    faults.noContext.add(SAMPLE);

    expect(composeDocumentSample([layer('a')], FRAME)).toBeNull();
    expect(RefusingPixelCanvas.made).toHaveLength(1);
    expect(RefusingPixelCanvas.made[SAMPLE].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[SAMPLE].heightWrites).toEqual([0]);
  });

  it('no 2D context and both resets refused: still just null, both sides attempted', () => {
    faults.noContext.add(SAMPLE);
    faults.refuseEveryReset = true;

    expect(composeDocumentSample([layer('a')], FRAME)).toBeNull();
    expect(RefusingPixelCanvas.made[SAMPLE].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[SAMPLE].heightWrites).toEqual([0]);
  });

  it('a layer that fails to draw: the failure is thrown as it was and the surface is given back', () => {
    const primary = new Error('layer draw failed');
    faults.drawRefused.set(SAMPLE, primary);

    let thrown: unknown;
    try {
      composeDocumentSample([layer('a')], FRAME);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(primary);
    expect(RefusingPixelCanvas.made[SAMPLE].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[SAMPLE].heightWrites).toEqual([0]);
  });

  it('a layer that fails to draw while both resets are refused: the thrown error is still the draw failure', () => {
    const primary = new Error('layer draw failed');
    faults.drawRefused.set(SAMPLE, primary);
    faults.refuseEveryReset = true;

    let thrown: unknown;
    try {
      composeDocumentSample([layer('a')], FRAME);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBe(primary);
    expect(RefusingPixelCanvas.made[SAMPLE].widthWrites).toEqual([0]);
    expect(RefusingPixelCanvas.made[SAMPLE].heightWrites).toEqual([0]);
  });

  it.each([
    ['an unrenderable filter argument', () => new FilterArgumentUnrenderableError('blur', 'radius', 'x')],
    ['a browser without canvas filters', () => new CanvasFilterUnsupportedError('Blur')],
  ])('%s skips the layers it cannot draw: the sample is returned live and nothing is reset', (_name, makeError) => {
    faults.drawRefused.set(SAMPLE, makeError());
    faults.refuseEveryReset = true;

    const sample = composeDocumentSample([layer('a'), layer('b')], FRAME);

    expect(sample).not.toBeNull();
    expect(sample!.bitmap).toBe(RefusingPixelCanvas.made[SAMPLE]);
    expect(RefusingPixelCanvas.made[SAMPLE].wasReset).toBe(false);
  });
});
