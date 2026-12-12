/**
 * PEWORK-277 (ARCH-12-H01): what legacy history navigation does when a second Undo starts before the first
 * one has been accepted, and the draw of the second one fails.
 *
 * THE SEQUENCE. `useHistory` navigates by dispatching `APPLY_HISTORY_REPLAY` (the cursor moves at once), then
 * painting, and only then accepting. Its rollback target, `previousReplay`, is captured from the store's
 * CURRENT state when the navigation starts. Two Undo calls in the same turn from cursor 3 (state C):
 *   1. Undo #1 moves the cursor to 2 (state B) and is superseded before it paints;
 *   2. Undo #2 starts with `current` = B, so its rollback target is B, moves the cursor to 1 (state A), and
 *      its draw fails.
 * Rollback therefore restores B, a state that was never painted. The canvas still shows C, the last state the
 * user saw, so the cursor and the layer opacity describe pixels that are not on screen.
 *
 * Same shape as `architecture-history-identity.test.tsx` (PEWORK-275):
 *   - CONTROL: schedules that must keep working whatever happens to the defect.
 *   - BASELINE: what the code does today, asserted exactly, including the consequence for the next Undo.
 *   - DESIRED: the contract (roll back to the last ACCEPTED state, C), written as `it.fails` so it turns red the
 *     day the behaviour arrives and whoever changes it removes the marker. Nothing here picks the fix: the
 *     candidate on Drive (`01-anchor.patch` in PH-Hardening-v6, sha256 386aeda0...858e, a `replayAnchor` ref in
 *     `StoreContext.tsx` and `useHistory.ts`) was only compared in a disposable worktree and is not applied.
 *
 * EVIDENCE BEHIND THIS FILE (12 Dec 2026, base fc4a4dc77 with `StoreContext.tsx` blob d4208feb and
 * `useHistory.ts` blob 61519bfa, the blobs the Drive review `39-PEWORK-277` names for public head 65cbc1626):
 * the kit's unchanged `replay-overlap.test.tsx` (sha256 64bff589...f71b9f9e) gives 5 failed and 2 passed; the
 * two overlapping-Undo cases (`false`, `throw`) fail with `[2, 2, 0.8]` where `[3, 3, 0.7]` is required, and the
 * candidate patch applies cleanly and turns exactly those two green. The other three failures are the duplicate
 * row-ID group, which is `architecture-history-identity.test.tsx`.
 *
 * REACHABILITY. This file calls `undo()` twice in one turn on two `useHistory` consumers of one provider, with an
 * injected draw failure. That is a reachable API schedule, not a measured user frequency, and a draw refusal
 * (`drawLayersToCanvas` returning false or throwing) is the injected fault, not a captured production event.
 *
 * NOT COVERED, and why (each needs something a jsdom unit harness does not have):
 *   - Real pixels. `drawLayersToCanvas` is mocked, so no canvas bytes, exported pixels or Info value are
 *     observed. The kit's earlier Chromium run (browser-before.log, base 0d7d215a) recorded cursor 2, opacity 0.8
 *     and visible alpha 179 (0.7); a browser test is the place for that.
 *   - The durable presentation gate (`publishDurableNavigationPresentation`), late completion of an awaited
 *     publish, replacement of the document mid-navigation and a cleanup callback that throws after an accepted
 *     draw. The legacy path used here resolves its publish step immediately.
 *   - A normal edit after the failure: it would append at the rolled-back cursor and drop the accepted state C
 *     from the redo suffix. Driving an edit needs a tool, which this harness does not mount.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as renderer from '../layer-renderer.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';

afterEach(() => {
  vi.restoreAllMocks();
});

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };

const baseLayer = (): Layer => ({
  id: 'L',
  name: 'L',
  isBedrock: true,
  bitmap: null,
  tmpCanvas: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: frame,
  presentationBounds: null,
  operations: [],
  source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
});

/** Rows O, A, B, C with unique IDs; row `i` sets the layer opacity to `1 - i / 10`; the cursor starts at C. */
function mount() {
  const layer = baseLayer();
  const ids = ['O', 'A', 'B', 'C'];
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, a: useHistory(), b: useHistory() };
  }
  let api!: ReturnType<typeof useProbe>;
  function Probe() {
    const probe = useProbe();
    useLayoutEffect(() => {
      api = probe;
    });
    return <canvas ref={probe.store.canvasRef} />;
  }
  render(
    <StoreProvider>
      <Probe />
    </StoreProvider>
  );
  const history: HistoryItem[] = [
    {
      id: ids[0],
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: { layers: { L: layer }, size, frame },
    },
  ];
  for (let i = 1; i < ids.length; i++) {
    history.push({ id: ids[i], layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 1 - i / 10 } });
  }
  act(() =>
    api.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'D',
        history,
        historyIndex: 3,
        updates: {
          layers: { L: { ...layer, opacity: 0.7 } },
          totalSize: size,
          documentFrame: frame,
          activeLayerId: 'L',
        },
      },
    })
  );
  return () => api;
}

type Probe = ReturnType<typeof mount>;

/** What the store says: the logical cursor, what the hook consumers see, and the layer opacity of that cursor. */
const view = (p: Probe) => {
  const s = p().store.getCurrentState();
  return [s.historyIndex, p().store.historyIndex, s.layers.L.opacity] as const;
};

type DrawMode = 'ok' | 'false' | 'throw';
const draw = (mode: DrawMode) =>
  vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => {
    if (mode === 'throw') throw new Error('forced draw failure');
    return mode === 'ok';
  });

/**
 * Two Undo calls in one turn: the first is not awaited before the second starts. Returns the cursor after each
 * call returns control (so the fixture is shown to really overlap) and the number of draws.
 */
async function overlappingUndos(p: Probe, mode: DrawMode) {
  const spy = draw(mode);
  const cursorAfterCall: number[] = [];
  await act(async () => {
    const first = p().a.undo();
    cursorAfterCall.push(p().store.getCurrentState().historyIndex);
    const second = p().b.undo();
    cursorAfterCall.push(p().store.getCurrentState().historyIndex);
    await Promise.all([first, second]);
  });
  return { cursorAfterCall, draws: spy.mock.calls.length };
}

describe('control: schedules that must keep working', () => {
  it('the fixture starts at C: cursor 3, opacity 0.7, on every consumer', () => {
    expect(view(mount())).toEqual([3, 3, 0.7]);
  });

  it('two overlapping Undos whose draw succeeds end at A (cursor 1) with one draw: the first is superseded', async () => {
    const p = mount();
    const r = await overlappingUndos(p, 'ok');
    expect(r.cursorAfterCall).toEqual([2, 1]); // the second call really started before the first was accepted
    expect(r.draws).toBe(1);
    expect(view(p)).toEqual([1, 1, 0.9]);
  });

  it('one Undo whose draw is refused, with nothing overlapping, rolls back to C', async () => {
    for (const mode of ['false', 'throw'] as const) {
      const p = mount();
      draw(mode);
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await act(async () => {
        await p().a.undo();
      });
      expect(view(p), mode).toEqual([3, 3, 0.7]);
    }
  });

  it('serial Undos: the first is accepted, the second is refused, and rollback lands on the accepted B', async () => {
    const p = mount();
    const spy = vi
      .spyOn(renderer, 'drawLayersToCanvas')
      .mockImplementation(() => p().store.getCurrentState().historyIndex === 2);
    await act(async () => {
      await p().a.undo(); // C -> B, painted and accepted
    });
    await act(async () => {
      await p().b.undo(); // B -> A, refused
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(view(p)).toEqual([2, 2, 0.8]);
  });
});

describe('overlapping Undo with a refused draw: BASELINE (what the code does today)', () => {
  it.each(['false', 'throw'] as const)(
    'draw %s: rolls back to B, a state that was never painted (cursor 2, opacity 0.8)',
    async (mode) => {
      const p = mount();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const r = await overlappingUndos(p, mode);
      expect(r.cursorAfterCall).toEqual([2, 1]);
      expect(r.draws).toBe(1); // only the second Undo reached the canvas, and it was refused
      expect(view(p)).toEqual([2, 2, 0.8]); // the store says B; the canvas was never painted past C (0.7), which a mocked draw cannot show
    }
  );

  it('the next Undo then goes from B to A: two states away from the last one the user saw (C), skipping B', async () => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await overlappingUndos(p, 'false');
    draw('ok');
    await act(async () => {
      await p().a.undo();
    });
    expect(view(p)).toEqual([1, 1, 0.9]);
  });
});

describe('overlapping Undo with a refused draw: DESIRED (contract, red today)', () => {
  it.fails.each(['false', 'throw'] as const)('draw %s: rolls back to C, the last accepted state', async (mode) => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await overlappingUndos(p, mode);
    expect(view(p)).toEqual([3, 3, 0.7]);
  });

  it.fails(
    'after the refused overlap the next Undo goes from C to B, one step from what the user last saw',
    async () => {
      const p = mount();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await overlappingUndos(p, 'false');
      draw('ok');
      await act(async () => {
        await p().a.undo();
      });
      expect(view(p)).toEqual([2, 2, 0.8]);
    }
  );
});
