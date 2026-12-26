// A layer resized to a rectangle that is smaller on one side than its raster (here shorter, and wider) keeps its raster, and
// a raster edit made then stages the raster at the logical size of the layer. Replaying that history (undo then redo, a
// jump, a switched-off entry) has to stage it the same way, so the stroke lands on a canvas of the size the live session
// had (12x3), not the larger of the raster and the layer on each side (12x9). Passes on a tip that has that fix; on the
// tip the review of PEWORK-1308 started from (4f16c8e2e) it fails. Seen with a stub canvas only.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as P from './pixel-history.harness.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

beforeEach(() => {
  P.installCanvasGlobals();
  P.installPaintStubs();
});
afterEach(() => {
  P.releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a stroke on a layer resized smaller on one side, replayed', () => {
  it('has the raster size the live layer had', async () => {
    const params = { density: 1, base: { x: 5, y: 15, w: 8, h: 9 } };
    const actions: P.Action[] = [
      { a: 'do', spec: { k: 'resize', x: 16.25, y: 14.5, w: 12, h: 3 } },
      { a: 'do', spec: { k: 'paint', tool: 'brush', value: 130, index: 20 } },
      { a: 'undo' },
      { a: 'redo' },
    ];
    expect(await P.disagreement(params, actions)).toBeNull();
  });
});
