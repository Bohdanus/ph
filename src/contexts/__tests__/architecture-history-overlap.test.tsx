/**
 * PEWORK-277 (diagnostic) and PEWORK-297 (H-I1 repair): what legacy history navigation does when a second Undo
 * starts before the first one has been accepted, and the draw of the second one fails.
 *
 * THE SEQUENCE. `useHistory` navigates by dispatching `APPLY_HISTORY_REPLAY` (the cursor moves at once), then
 * awaiting the presentation publish, painting, and only then accepting. Its rollback target, `previousReplay`, was
 * captured from the store's CURRENT state when the navigation started. Two Undo calls in the same turn from cursor 3
 * (state C): Undo #1 moves to B and is superseded before it paints; Undo #2 starts with `current` = B, moves to A and
 * its draw fails. Rolling back to B restored a state that was never painted: the canvas still shows C.
 *
 * THE REPAIR (PEWORK-297, from the Drive candidate `01-anchor.patch` of PH-Hardening-v6, sha256 386aeda0...858e,
 * adapted): the provider keeps a `replayAnchor` ref holding the rollback payload of the oldest navigation that has
 * not been accepted. A newer navigation that starts while the store still equals that attempt's target reuses the
 * anchor's rollback payload, so a refused draw restores the last ACCEPTED state. The anchor is dropped when its
 * attempt is accepted, cancelled, finalized or superseded by a replaced document, and a stale attempt is fenced
 * before it can paint or roll back.
 *
 * Groups:
 *   - CONTROL: schedules that must keep working (serial Undos, accepted overlap, a single refused Undo).
 *   - CONTRACT: the repaired behaviour, including the three cases that were `it.fails` markers under PEWORK-277
 *     (rollback to C for a refused and a thrown draw, and the next Undo going from C to B).
 *   - SCHEDULES: held publication (the navigation is parked at its publish step with an explicit gate, never a
 *     sleep), so a late completion of an older attempt arrives after a newer one has finished.
 *
 * ORACLE KEPT. The pre-repair outcome (cursor 2, opacity 0.8, never painted) is the negative control: with the
 * anchor reuse removed (mutation in the card evidence) the CONTRACT cases fail with `[2, 2, 0.8]`.
 *
 * NOT COVERED (each needs something a jsdom unit harness does not have):
 *   - Real pixels. `drawLayersToCanvas` is mocked, so no canvas bytes, exported pixels or Info value are observed.
 *     The kit's earlier Chromium run (browser-before.log, base 0d7d215a) recorded cursor 2, opacity 0.8 and visible
 *     alpha 179 (0.7); a browser spec with a pinned pixel fixture is the place for that and is not part of this file.
 *   - The durable composition path itself (`publishDurableNavigationPresentation` is replaced by a gate or left on its
 *     legacy fallback). A held publish is the hook's `await`, not the compositor.
 *   - A normal edit after the failure, and the downstream consumers (autosave: PEWORK-281 checkpoint 4).
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as renderer from '../layer-renderer.ts';
import * as storeModule from '../StoreContext.tsx';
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

const IDS = ['O', 'A', 'B', 'C'];

/** Loads a document of rows O, A, B, C (row `i` sets the layer opacity to `1 - i / 10`) with the cursor at C. */
function loadDocument(api: { dispatch: (action: never) => void }, documentId: string, opacityOffset = 0) {
  const layer = baseLayer();
  const history: HistoryItem[] = [
    {
      id: IDS[0] + documentId,
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: { layers: { L: layer }, size, frame },
    },
  ];
  for (let i = 1; i < IDS.length; i++) {
    history.push({
      id: IDS[i] + documentId,
      layerId: 'L',
      actionName: SET_LAYER_OPACITY_ACTION,
      args: { opacity: 1 - i / 10 - opacityOffset },
    });
  }
  act(() =>
    api.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history,
        historyIndex: 3,
        updates: {
          layers: { L: { ...layer, opacity: 0.7 - opacityOffset } },
          totalSize: size,
          documentFrame: frame,
          activeLayerId: 'L',
        },
      },
    } as never)
  );
}

/** Mounts the provider with three `useHistory` consumers on it and loads document D at C (cursor 3, opacity 0.7). */
function mount() {
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, a: useHistory(), b: useHistory(), c: useHistory() };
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
  loadDocument(api, 'D');
  return Object.assign(() => api, {
    load: (documentId: string, opacityOffset = 0) => loadDocument(api, documentId, opacityOffset),
  });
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

describe('overlapping Undo with a refused draw: CONTRACT (was it.fails under PEWORK-277)', () => {
  it.each(['false', 'throw'] as const)('draw %s: rolls back to C, the last accepted state', async (mode) => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await overlappingUndos(p, mode);
    expect(r.cursorAfterCall).toEqual([2, 1]);
    expect(r.draws).toBe(1); // only the second Undo reached the canvas, and it was refused
    // Oracle kept from the pre-repair behaviour: [2, 2, 0.8] was the unpainted B.
    expect(view(p)).toEqual([3, 3, 0.7]);
  });

  it.each(['false', 'throw'] as const)(
    'after the refused overlap (draw %s) the next Undo goes from C to B, one step from what the user last saw',
    async (mode) => {
      const p = mount();
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await overlappingUndos(p, mode);
      draw('ok');
      await act(async () => {
        await p().a.undo();
      });
      expect(view(p)).toEqual([2, 2, 0.8]);
    }
  );

  it('three rapid Undos with the last draw refused still roll back to C', async () => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = draw('false');
    const trace: number[] = [];
    await act(async () => {
      const calls = [p().a.undo(), p().b.undo(), p().c.undo()];
      trace.push(p().store.getCurrentState().historyIndex);
      await Promise.all(calls);
    });
    expect(trace).toEqual([0]); // all three moved the cursor before any paint
    expect(spy).toHaveBeenCalledTimes(1);
    expect(view(p)).toEqual([3, 3, 0.7]);
  });

  it('a refused navigation holds the durable consumers (status unavailable) instead of claiming the rollback is verified', async () => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await overlappingUndos(p, 'false');
    expect(p().store.getCurrentState().durableStatus).toBe('unavailable');
  });
});

type Held = { release: () => void; attempt: number | undefined };

/**
 * Parks the next `count` navigations at their publish step (the `await` in `useHistory`) until released,
 * in call order. Everything else about the provider is real: the gate wraps the provider's own publish function.
 */
function holdPublishes(count: number) {
  const realUseStore = storeModule.useStore;
  const held: Held[] = [];
  let remaining = count;
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [state, dispatch] = realUseStore();
    return [
      {
        ...state,
        publishDurableNavigationPresentation: (attemptId?: number) => {
          if (remaining <= 0) return state.publishDurableNavigationPresentation(attemptId);
          remaining -= 1;
          return new Promise((resolve) => {
            held.push({
              attempt: attemptId,
              release: () => resolve(state.publishDurableNavigationPresentation(attemptId)),
            });
          });
        },
      },
      dispatch,
    ];
  });
  return held;
}

describe('held publication: an older attempt completes after a newer one', () => {
  it('B parked before paint, A refused, then B completes late: the store stays at C and B paints nothing', async () => {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = draw('false');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B, parked
      await p().b.undo(); // A, refused and rolled back
    });
    expect(held).toHaveLength(1);
    expect(view(p)).toEqual([3, 3, 0.7]);
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(view(p)).toEqual([3, 3, 0.7]);
    expect(spy).toHaveBeenCalledTimes(1); // only A ever reached the canvas
    // The late B left nothing behind: the next Undo starts from C.
    draw('ok');
    await act(async () => {
      await p().c.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
  });

  it('B parked before paint, A accepted, then B completes late: A stays and B paints nothing', async () => {
    const held = holdPublishes(1);
    const p = mount();
    const spy = draw('ok');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo();
      await p().b.undo();
    });
    expect(view(p)).toEqual([1, 1, 0.9]);
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(view(p)).toEqual([1, 1, 0.9]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('B accepted before A starts: a refused A then rolls back to B, not to the older C', async () => {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = draw('ok');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo();
      held[0]?.release();
      await Promise.resolve();
    });
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(view(p)).toEqual([2, 2, 0.8]); // B painted and accepted
    spy.mockImplementation(() => false);
    await act(async () => {
      await p().b.undo(); // A, refused
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
  });

  it('a document replaced while B is parked: B completes late and touches nothing of the new document', async () => {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = draw('ok');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B on document D, parked
    });
    p.load('D2', 0.05); // a different document: its own rows and layers, cursor 3
    const replaced = p().store.getCurrentState();
    expect([replaced.documentId, replaced.historyIndex]).toEqual(['D2', 3]);
    await act(async () => {
      held[0].release();
      await first;
    });
    const after = p().store.getCurrentState();
    expect([after.documentId, after.historyIndex, after.layers.L.opacity]).toEqual([
      'D2',
      3,
      replaced.layers.L.opacity,
    ]);
    expect(spy).not.toHaveBeenCalled();
    // The new document rolls back to ITS OWN state: the old document's anchor is not reused.
    draw('false');
    await act(async () => {
      await p().b.undo();
    });
    const rolledBack = p().store.getCurrentState();
    expect([rolledBack.documentId, rolledBack.historyIndex]).toEqual(['D2', 3]);
    expect(rolledBack.layers.L.opacity).toBeCloseTo(0.65, 10);
  });
});

describe('the anchor is only reused while the world still matches the attempt it came from', () => {
  it('an edit committed while B is parked: a later refused Undo rolls back to the edited state, not to the old C', async () => {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    draw('false');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B, parked; the anchor names C
    });
    const layers = p().store.getCurrentState().layers;
    await act(async () => {
      p().dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { L: { ...layers.L, opacity: 0.4 } } },
          historyItem: {
            id: 'E',
            layerId: 'L',
            actionName: SET_LAYER_OPACITY_ACTION,
            args: { opacity: 0.4 },
          },
        },
      });
    });
    const edited = p().store.getCurrentState();
    expect(edited.history.map((h) => h.id)).toEqual(['OD', 'AD', 'BD', 'E']);
    await act(async () => {
      await p().b.undo(); // refused: must restore the edited state
    });
    const after = p().store.getCurrentState();
    expect(after.history.map((h) => h.id)).toEqual(['OD', 'AD', 'BD', 'E']);
    expect([after.historyIndex, after.layers.L.opacity]).toEqual([edited.historyIndex, 0.4]);
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(
      p()
        .store.getCurrentState()
        .history.map((h) => h.id)
    ).toEqual(['OD', 'AD', 'BD', 'E']);
  });

  it('a document replaced under the same id with the same history items: a refused Undo restores the replacement', async () => {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    draw('false');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B on document D, parked
    });
    const parked = p().store.getCurrentState();
    await act(async () => {
      p().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: parked.documentId,
          history: parked.history, // the very same row objects, at the same cursor
          historyIndex: parked.historyIndex,
          updates: {
            layers: { L: { ...parked.layers.L, opacity: 0.55 } },
            totalSize: size,
            documentFrame: frame,
            activeLayerId: 'L',
          },
        },
      });
    });
    expect(p().store.getCurrentState().layers.L.opacity).toBe(0.55);
    await act(async () => {
      await p().b.undo(); // refused: must restore the replacement, not the old C
    });
    const after = p().store.getCurrentState();
    expect([after.historyIndex, after.layers.L.opacity]).toEqual([parked.historyIndex, 0.55]);
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(p().store.getCurrentState().layers.L.opacity).toBe(0.55);
  });

  it('a navigation started from inside the refused draw of another: the inner one is not rolled back by the outer one', async () => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let inner: Promise<void> | null = null;
    let calls = 0;
    vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => {
      calls += 1;
      if (calls === 1) {
        inner = p().b.undo(); // re-entrant: begins while the outer attempt is still inside its draw
        return false; // the outer draw is refused
      }
      return true;
    });
    await act(async () => {
      await p().a.undo();
      await inner;
    });
    // The inner navigation (to A) was accepted; the refused outer one must not roll it back to C.
    expect(view(p)).toEqual([1, 1, 0.9]);
  });
});

describe('cleanup after an accepted paint cannot undo the accepted result', () => {
  it.each(['finalizeHistoryReplayPresentation', 'clearPreviewLayers'] as const)(
    '%s throws after the draw was accepted: the navigation stays at A',
    async (name) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const realUseStore = storeModule.useStore;
      vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
        const [state, dispatch] = realUseStore();
        return [
          {
            ...state,
            [name]: () => {
              throw new Error('cleanup failed');
            },
          },
          dispatch,
        ];
      });
      const p = mount();
      draw('ok');
      await act(async () => {
        await p().a.undo();
      });
      expect(view(p)).toEqual([2, 2, 0.8]);
    }
  );
});
