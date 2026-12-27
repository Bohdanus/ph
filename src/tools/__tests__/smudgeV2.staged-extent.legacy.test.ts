import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP, smudgeTool } from '../smudgeV2.ts';

/**
 * PEWORK-1575 must not change how an older record replays. A version-2 stroke recorded before `clipToDocument`
 * "keeps its original window ... so it replays byte for byte" (see `smudgeWriteWindow`), and that includes the case
 * where its recorded bounds disagree with the raster it meets: it keeps its recorded size, and so it cannot grow.
 * Only a stroke stamped `clipToDocument` takes the staged extent.
 */
beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelOffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Bitmap = { width: number; height: number; pixels: Uint8ClampedArray };

const whiteLayer = (width: number, height: number): Bitmap => ({
  width,
  height,
  pixels: new Uint8ClampedArray(width * height * 4).fill(255),
});

const pixelsOf = (canvas: unknown) => Array.from((canvas as PixelOffscreenCanvas).getContext().pixels);

/** A 20 x 20 layer at document x = 20 that the record remembers as 30 wide, on an 80 wide canvas. */
const base: SmudgeToolArgs = {
  toolName: 'smudge',
  size: 8,
  hardness: 100,
  strength: 100,
  points: [
    { x: 15, y: 7 },
    { x: 28, y: 7 },
  ],
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  fingerPainting: true,
  color: '#ff0000',
  layerBounds: { x: 20, y: 0, width: 30, height: 20 },
  documentBounds: { x: 0, y: 0, width: 80, height: 20 },
};

const replay = (record: SmudgeToolArgs, extent?: { width: number; height: number }) => {
  const source = whiteLayer(20, 20);
  const [canvas, patch] = smudgeTool({
    bitmap: source as unknown as ImageBitmap,
    size: source,
    layerOrigin: { x: 20, y: 0 },
    ...(extent ? { layerExtent: extent } : {}),
  })(record);
  return { canvas, patch };
};

describe('a record without the clip stamp keeps replaying on its recorded size (PEWORK-1575)', () => {
  it('does not take the staged extent: same bytes, same size, no growth', () => {
    const withoutExtent = replay(base);
    const withExtent = replay(base, { width: 20, height: 20 });

    expect(withoutExtent.patch).toBeUndefined();
    expect(withExtent.patch).toBeUndefined();
    expect((withExtent.canvas as unknown as PixelOffscreenCanvas).width).toBe(20);
    expect(pixelsOf(withExtent.canvas)).toEqual(pixelsOf(withoutExtent.canvas));
  });

  it('control: the same stroke stamped clipToDocument takes the staged extent and grows into the canvas', () => {
    const stamped = { ...base, clipToDocument: true };

    const { patch } = replay(stamped, { width: 20, height: 20 });

    expect(patch).toMatchObject({ x: 20, width: 32 });
  });

  it('control: an extent that matches the recorded one changes nothing for either kind of record', () => {
    const matching = { ...base, layerBounds: { x: 20, y: 0, width: 20, height: 20 } };

    for (const record of [matching, { ...matching, clipToDocument: true }]) {
      const plain = replay(record);
      const given = replay(record, { width: 20, height: 20 });
      expect(given.patch).toEqual(plain.patch);
      expect(pixelsOf(given.canvas)).toEqual(pixelsOf(plain.canvas));
    }
  });
});
