import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';
import type { SmudgeToolArgs } from '../smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP, smudgeLegacyClipped, smudgeTool } from '../smudgeV2.ts';

/**
 * PEWORK-1575 on the over-budget path. The pickup renderer hands a stroke whose working region is over the memory
 * budget to the version-1 renderer, through the same write window. The budget is lowered to one pixel here (the
 * product threshold is unchanged), so every stroke takes that path and the window it is given is what is under test:
 * it has to be computed from the extent the layer has in this replay, not the one the record saw.
 */
vi.mock('../smudgePickup.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../smudgePickup.ts')>()),
  SMUDGE_PICKUP_MAX_REGION_PIXELS: 1,
}));

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', PixelOffscreenCanvas);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

type Bitmap = { width: number; height: number; pixels: Uint8ClampedArray };

/** Every texel distinct and opaque, so any write is a byte change. */
const texture = (width: number, height: number): Bitmap => {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      pixels.set([(77 * x + 17 * y) % 256, (17 * x + 9 * y) % 256, (43 * x + 19 * y) % 256, 255], (y * width + x) * 4);
    }
  }
  return { width, height, pixels };
};

const asBitmap = (bitmap: Bitmap) => bitmap as unknown as ImageBitmap;

const pixelsOf = (canvas: unknown) => (canvas as PixelOffscreenCanvas).getContext().pixels;

/** Layer-local columns of the pixels that differ from the source, split at the first hidden column. */
const changedColumns = (before: Bitmap, after: Uint8ClampedArray, firstHidden: number) => {
  let visible = 0;
  let hidden = 0;
  for (let y = 0; y < before.height; y += 1) {
    for (let x = 0; x < before.width; x += 1) {
      const at = (y * before.width + x) * 4;
      const differs = [0, 1, 2, 3].some((channel) => before.pixels[at + channel] !== after[at + channel]);
      if (differs) {
        if (x < firstHidden) visible += 1;
        else hidden += 1;
      }
    }
  }
  return { visible, hidden };
};

/**
 * A 50 x 20 layer that sits at document x = 10 in this replay. The record was made against a layer 40 wide at x = 20
 * (an earlier entry, now switched off, had cut it), and the canvas is document x in [0, 44): layer columns 34 and up
 * are hidden.
 */
const STAGED = { x: 10, y: 0 };
const STAGED_EXTENT = { width: 50, height: 20 };
const FIRST_HIDDEN_COLUMN = 34;

const record: SmudgeToolArgs = {
  toolName: 'smudge',
  size: 8,
  hardness: 100,
  strength: 100,
  points: [
    { x: 18, y: 7 },
    { x: 40, y: 7 },
  ],
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  layerBounds: { x: 20, y: 0, width: 40, height: 20 },
  documentBounds: { x: 0, y: 0, width: 44, height: 20 },
  clipToDocument: true,
};

const replay = (source: Bitmap, layerExtent?: { width: number; height: number }) =>
  smudgeTool({
    bitmap: asBitmap(source),
    size: source,
    layerOrigin: STAGED,
    ...(layerExtent ? { layerExtent } : {}),
  })(record);

describe('the over-budget fallback replays a clipped stroke on the staged layer (PEWORK-1575)', () => {
  it('leaves the hidden columns alone when the staged extent is known, and agrees with the explicit window', () => {
    const source = texture(50, 20);

    const [canvas] = replay(source, STAGED_EXTENT);
    const { visible, hidden } = changedColumns(source, pixelsOf(canvas), FIRST_HIDDEN_COLUMN);

    expect(visible).toBe(117);
    expect(hidden).toBe(0);
    // The version-1 renderer on the same record with the inclusive window the canvas gives this layer.
    const [explicit] = smudgeLegacyClipped(
      { bitmap: asBitmap(source), size: source },
      { ...record, layerBounds: { x: 10, y: 0, width: 50, height: 20 } },
      { left: 0, top: 0, right: 33, bottom: 19 }
    );
    expect(Array.from(pixelsOf(canvas))).toEqual(Array.from(pixelsOf(explicit)));
  });

  it('control: with only the origin rebased the same stroke writes hidden columns', () => {
    const source = texture(50, 20);

    const [canvas] = replay(source);
    const { visible, hidden } = changedColumns(source, pixelsOf(canvas), FIRST_HIDDEN_COLUMN);

    expect(visible).toBe(117);
    expect(hidden).toBe(63);
  });

  it('returns a canvas of the staged layer size and no position patch', () => {
    const source = texture(50, 20);

    const [canvas, patch] = replay(source, STAGED_EXTENT);

    expect(patch).toBeUndefined();
    expect([
      (canvas as unknown as PixelOffscreenCanvas).width,
      (canvas as unknown as PixelOffscreenCanvas).height,
    ]).toEqual([50, 20]);
  });
});
