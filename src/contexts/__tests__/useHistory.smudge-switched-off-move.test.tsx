// A Smudge that grows a layer is clipped, and samples the layers under it, where the layer sits in the replay (PEWORK-1478).
// With a Move recorded before it switched off the layer sits at its earlier place, not at the place the stroke was
// recorded at, and it has to grow by as much as in a session that never made the move (by 4 pixels, not 1). Passes on a
// tip that has that fix; on the tip the review of PEWORK-1308 started from (4f16c8e2e) it fails.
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

describe('a smudge replayed after its move was switched off', () => {
  it('grows the layer as it grows in a session that never made the move', async () => {
    const params = { density: 1, base: { x: 5, y: 13, w: 8, h: 4 } };
    const session = P.open('smudge-off-main', params);
    await P.exec(session, { a: 'do', spec: { k: 'move', x: 25.5, y: 0.25 } });
    await P.exec(session, { a: 'do', spec: { k: 'smudge', side: 'top' } });
    await P.toggle(session.hook, session.hook.result.current.store.history[1]!.id);

    const straight = P.open('smudge-off-straight', params);
    await P.exec(straight, { a: 'do', spec: { k: 'smudge', side: 'top' } });

    expect(P.sameDoc(P.docSnap(session.hook), P.docSnap(straight.hook))).toBeNull();
  });
});
