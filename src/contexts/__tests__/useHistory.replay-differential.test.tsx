/**
 * Seeded sequences of 3 to 15 edits, undo, redo, jumps and switched-off entries over the real hooks, each compared with
 * a straight session that only did what is still in force (PEWORK-1308), with the durable replay of the history
 * compared with the live layers as well. Every sequence is also checked against a plain list-and-cursor model of the
 * history, which does not know about replay.
 *
 * It is cheap by default; set PIXEL_HISTORY_SEEDS (per mode) and PIXEL_HISTORY_FIRST for a longer run, e.g.
 * PIXEL_HISTORY_SEEDS=1200 npx vitest run src/contexts/__tests__/useHistory.replay-differential.test.tsx
 *
 * What it leaves out has its own tests: a smudge or a selection move recorded after a move that is switched off later
 * (useHistory.smudge-switched-off-move), and a layer resized smaller on one side before a raster edit
 * (useHistory.resized-layer-replay-size).
 * Lives under src/, so no meta-test registration is needed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as P from './pixel-history.harness.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

const SEEDS = Number(process.env.PIXEL_HISTORY_SEEDS ?? 12);
const FIRST = Number(process.env.PIXEL_HISTORY_FIRST ?? 1);

beforeEach(() => {
  P.installCanvasGlobals();
  P.installPaintStubs();
});
afterEach(() => {
  P.releaseAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('a navigated session shows what a straight one shows', () => {
  it.each(['layers', 'frame'] as const)(
    'in mode %s',
    async (mode) => {
      const failures: string[] = [];
      for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
        const { params, actions } = P.generate(seed, mode);
        const why = await P.disagreement(params, actions, true);
        if (!why) continue;
        const small = await P.shrink(params, actions, true);
        failures.push(
          `seed ${seed} ${JSON.stringify(params)}\n  shrunk: ${JSON.stringify(small)}\n  ${why.split('\n').join('\n  ')}`
        );
      }
      expect(failures).toEqual([]);
    },
    600_000
  );
});

describe('the sequences cover what they are for', () => {
  it('reach every kind of edit and every way of moving through history', () => {
    const seen = new Set<string>();
    for (const mode of ['layers', 'frame'] as const)
      for (let seed = 1; seed <= 60; seed++)
        for (const action of P.generate(seed, mode).actions) seen.add(action.a === 'do' ? action.spec.k : action.a);
    expect([...seen].sort()).toEqual(
      [
        'crop',
        'deleteCropped',
        'filter',
        'flip',
        'grow',
        'imageSize',
        'jump',
        'move',
        'newBlank',
        'newDraw',
        'newImage',
        'paint',
        'redo',
        'remove',
        'select',
        'selmove',
        'smudge',
        'toggle',
        'undo',
      ].sort()
    );
  });

  it('tells two different documents apart', async () => {
    const params = { density: 1, base: { x: 10, y: 8, w: 6, h: 5 } };
    const a = P.open('control-a', params);
    const b = P.open('control-b', params);
    await P.exec(a, { a: 'do', spec: { k: 'paint', tool: 'brush', value: 200, index: 3 } });
    await P.exec(b, { a: 'do', spec: { k: 'paint', tool: 'brush', value: 201, index: 3 } });
    expect(P.sameDoc(P.docSnap(a.hook), P.docSnap(b.hook))).not.toBeNull();
    await P.exec(b, { a: 'undo' });
    await P.exec(b, { a: 'do', spec: { k: 'paint', tool: 'brush', value: 200, index: 3 } });
    expect(P.sameDoc(P.docSnap(a.hook), P.docSnap(b.hook))).toBeNull();
  });

  it('the history model follows undo, a new edit after undo, jumps and switching off', async () => {
    const session = P.open('model', { density: 1, base: { x: 10, y: 8, w: 6, h: 5 } });
    const specs: P.Spec[] = [
      { k: 'paint', tool: 'brush', value: 100, index: 1 },
      { k: 'move', x: 20, y: 20 },
      { k: 'flip' },
    ];
    for (const spec of specs) await P.exec(session, { a: 'do', spec });
    await P.exec(session, { a: 'undo' });
    await P.exec(session, { a: 'undo' });
    await P.exec(session, { a: 'do', spec: { k: 'filter' } });
    expect(session.model.entries.map(({ spec }) => spec.k)).toEqual(['paint', 'filter']);
    await P.exec(session, { a: 'toggle', n: 0 });
    await P.exec(session, { a: 'jump', n: 1 });
    expect(session.model.disagreement(session.hook)).toBeNull();
    expect(session.model.active().map(({ k }) => k)).toEqual([]);
  });
});
