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
 *   - GUARDS: the anchor is reused only while the attempt, cursor, branch and every history row still match, one
 *     test per guard (each moves exactly the one thing that guard checks), and it is released on every way a
 *     navigation can end (accepted, refused, cancelled, a throwing finalizer).
 *   - CLEANUP: a failing cleanup step after an accepted paint is reported, never rolls the paint back, and does
 *     not skip the steps after it.
 *
 * ORACLE KEPT. The pre-repair outcome (cursor 2, opacity 0.8, never painted) is the negative control: with the
 * anchor reuse removed (mutation in the card evidence) the CONTRACT cases fail with `[2, 2, 0.8]`.
 *
 * NOT COVERED (each needs something a jsdom unit harness does not have):
 *   - Real pixels. `drawLayersToCanvas` is mocked, so no canvas bytes, exported pixels or Info value are observed.
 *     The kit's earlier Chromium run (browser-before.log, base 0d7d215a) recorded cursor 2, opacity 0.8 and visible
 *     alpha 179 (0.7); a browser spec with a pinned pixel fixture is the place for that and is not part of this file.
 *   - The legacy fallback. Every navigation in this file runs through the provider's REAL
 *     `publishDurableNavigationPresentation` (a held publish only parks the hook's `await` and then calls it), and it
 *     resolves `durable` (the draw is made from the layers it composed) or, for an attempt that was superseded,
 *     `stale`. No case here reaches `legacy-fallback`, so the hook's `drawReplay` branch is not run: a fix to the
 *     rollback has to be checked on that path separately. The control "runs on the durable presentation gate" pins
 *     which path this file is on.
 *   - The durable compositor's own output. Its layers are drawn by the mocked `drawLayersToCanvas`, so it is only
 *     observed through the status the gate resolves with and the draws that follow, never through pixels.
 *   - A normal edit after the failure, and the downstream consumers (autosave: PEWORK-281 checkpoint 4).
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as renderer from '../layer-renderer.ts';
import * as storeModule from '../StoreContext.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { DocumentPresentationScope } from '../layer-presentation.ts';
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

describe('which presentation path this file is on', () => {
  it('runs on the durable presentation gate: a navigation resolves durable, a superseded one stale, none legacy-fallback', async () => {
    const statuses = observePublishStatuses();
    const p = mount();
    draw('ok');
    await act(async () => {
      await p().a.undo();
    });
    expect(statuses).toEqual(['durable']);
    statuses.length = 0;
    await overlappingUndos(p, 'ok'); // Undo #1 is superseded before it paints, #2 paints
    expect([...statuses].sort()).toEqual(['durable', 'stale']);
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

type Finalization = { token: { attemptId: number; historyIndex: number; branchRevision: number }; answer: boolean };

/**
 * Wraps the provider's finalizer so a test sees every call and its answer (the real finalizer still runs), and lets
 * a test replace store members, e.g. a `clearPreviewLayers` that throws, or the finalizer itself.
 */
function observeFinalize(overrides: Record<string, unknown> = {}) {
  const realUseStore = storeModule.useStore;
  const finalizations: Finalization[] = [];
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [state, dispatch] = realUseStore();
    return [
      {
        ...state,
        finalizeHistoryReplayPresentation: (token: Finalization['token']) => {
          const answer = state.finalizeHistoryReplayPresentation(token as never);
          finalizations.push({ token, answer });
          return answer;
        },
        ...overrides,
      },
      dispatch,
    ];
  });
  return finalizations;
}

/** Records the status each navigation's publish step resolves with; the provider's real publish still runs. */
function observePublishStatuses() {
  const realUseStore = storeModule.useStore;
  const statuses: string[] = [];
  vi.spyOn(storeModule, 'useStore').mockImplementation(() => {
    const [state, dispatch] = realUseStore();
    return [
      {
        ...state,
        publishDurableNavigationPresentation: async (attemptId?: number) => {
          const outcome = await state.publishDurableNavigationPresentation(attemptId);
          statuses.push(outcome.status);
          return outcome;
        },
      },
      dispatch,
    ];
  });
  return statuses;
}

const anchorOf = (p: Probe) => p().store.replayAnchor?.current ?? null;
const pending = (p: Probe) => {
  const s = p().store.getCurrentState();
  return p().store.hasPendingHistoryReplayPresentation(s.documentId, s.documentRevision);
};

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
    // The fenced attempt was cancelled, and cancelling releases the anchor (its rollback payload names the OLD document).
    expect(anchorOf(p)).toBeNull();
    expect(pending(p)).toBe(false);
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

describe('the anchor is reused only while EACH guard holds (one test per guard)', () => {
  /** Undo #1 (C to B) parked at its publish step: the store is at B and the anchor names the unpainted C rollback. */
  async function parkedAtB() {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = draw('false');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(anchorOf(p)).toMatchObject({ cursor: 2 });
    return { p, held, spy, first };
  }

  /** A replay dispatched from outside the navigation: no attempt begins, so the parked attempt stays current. */
  const externalReplay = (
    p: Probe,
    timeline: { entries: HistoryItem[]; cursor: number; branchRevision: number },
    opacity: number
  ) => {
    const state = p().store.getCurrentState();
    act(() =>
      p().dispatch({
        type: 'APPLY_HISTORY_REPLAY',
        payload: {
          updates: {
            layers: { L: { ...state.layers.L, opacity } },
            deletedLayers: state.deletedLayers,
            activeLayerId: state.activeLayerId,
            totalSize: state.totalSize,
            documentFrame: state.documentFrame,
            selections: state.selections,
            activeSelectionId: state.activeSelectionId,
          },
          timeline,
          preserveHasUnsavedChanges: true,
        },
      })
    );
  };

  /** The refused Undo that follows: it must roll back to what the store held when IT started, not to the anchor's C. */
  const refusedUndo = async (p: Probe) => {
    await act(async () => {
      await p().b.undo();
    });
  };

  const releaseParked = async (parked: Awaited<ReturnType<typeof parkedAtB>>) => {
    await act(async () => {
      parked.held[0].release();
      await parked.first;
    });
    expect(parked.spy).toHaveBeenCalledTimes(1); // only the second Undo ever reached the canvas
  };

  it('the attempt: when a newer attempt began without recording an anchor, the old anchor is not reused', async () => {
    const parked = await parkedAtB();
    const { p } = parked;
    const before = p().store.getCurrentState();
    act(() => void p().store.beginHistoryReplayPresentation(before.documentId, before.documentRevision));
    expect(anchorOf(p)).toMatchObject({ attempt: expect.any(Number) });
    await refusedUndo(p);
    expect(view(p)).toEqual([2, 2, 0.8]); // B, where the second Undo started; not the anchor's C
    await releaseParked(parked);
    expect(view(p)).toEqual([2, 2, 0.8]);
  });

  it('the cursor: a replay that moved the cursor under the parked attempt is not rolled back to the anchor', async () => {
    const parked = await parkedAtB();
    const { p } = parked;
    const state = p().store.getCurrentState();
    externalReplay(p, { entries: state.history, cursor: 1, branchRevision: state.branchRevision }, 0.85);
    expect(view(p)).toEqual([1, 1, 0.85]);
    await refusedUndo(p);
    expect(view(p)).toEqual([1, 1, 0.85]);
    await releaseParked(parked);
    expect(view(p)).toEqual([1, 1, 0.85]);
  });

  it('the branch: a replay that only moved the branch revision is not rolled back to the anchor', async () => {
    const parked = await parkedAtB();
    const { p } = parked;
    const state = p().store.getCurrentState();
    externalReplay(p, { entries: state.history, cursor: 2, branchRevision: state.branchRevision + 1 }, 0.85);
    expect(p().store.getCurrentState().branchRevision).toBe(state.branchRevision + 1);
    await refusedUndo(p);
    const after = p().store.getCurrentState();
    expect([after.historyIndex, after.branchRevision, after.layers.L.opacity]).toEqual([
      2,
      state.branchRevision + 1,
      0.85,
    ]);
    await releaseParked(parked);
  });

  it('the length: a history truncated to a prefix of the anchor rows is not rolled back to the anchor', async () => {
    const parked = await parkedAtB();
    const { p } = parked;
    const state = p().store.getCurrentState();
    externalReplay(p, { entries: state.history.slice(0, 3), cursor: 2, branchRevision: state.branchRevision }, 0.85);
    expect(p().store.getCurrentState().history).toHaveLength(3);
    await refusedUndo(p);
    const after = p().store.getCurrentState();
    expect(after.history.map((h) => h.id)).toEqual(['OD', 'AD', 'BD']); // the anchor's C row did not come back
    expect([after.historyIndex, after.layers.L.opacity]).toEqual([2, 0.85]);
    await releaseParked(parked);
  });

  it('the rows: same length, cursor and branch but a different row object is not rolled back to the anchor', async () => {
    const parked = await parkedAtB();
    const { p } = parked;
    const state = p().store.getCurrentState();
    const rewritten = state.history.map((row) => (row.id === 'BD' ? { ...row, args: { opacity: 0.85 } } : row));
    externalReplay(p, { entries: rewritten, cursor: 2, branchRevision: state.branchRevision }, 0.85);
    await refusedUndo(p);
    const after = p().store.getCurrentState();
    expect(after.history.find((h) => h.id === 'BD')?.args).toEqual({ opacity: 0.85 }); // not the anchor's original row
    expect([after.historyIndex, after.layers.L.opacity]).toEqual([2, 0.85]);
    await releaseParked(parked);
  });
});

describe('the anchor is released on every way a navigation ends', () => {
  it('an accepted paint whose finalizer throws is cancelled, which releases the anchor', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    observeFinalize({
      finalizeHistoryReplayPresentation: () => {
        throw new Error('finalize failed');
      },
    });
    const p = mount();
    draw('ok');
    await act(async () => {
      await p().a.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(anchorOf(p)).toBeNull();
  });

  it('a navigation started from inside the post-paint cleanup rolls back to the accepted paint, not to the anchor it replaced', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let inner: Promise<void> | null = null;
    const probe: { current?: Probe } = {};
    observeFinalize({
      clearPreviewLayers: () => {
        inner ??= probe.current!().b.undo(); // starts while the first attempt is accepted but not yet finalized
      },
    });
    const p = mount();
    probe.current = p;
    let draws = 0;
    vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => (draws += 1) === 1); // the first is accepted
    await act(async () => {
      await p().a.undo(); // C to B, painted and accepted
      await inner; // B to A, refused
    });
    expect(draws).toBe(2);
    // The user saw B. A rollback to the anchor's C would restore a state the accepted paint had already replaced.
    expect(view(p)).toEqual([2, 2, 0.8]);
  });

  it.each(['false', 'throw'] as const)(
    'a refused draw (%s) is finalized once at the restored cursor, which releases the anchor and the attempt',
    async (mode) => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const finalizations = observeFinalize();
      const p = mount();
      draw(mode);
      await act(async () => {
        await p().a.undo();
      });
      expect(view(p)).toEqual([3, 3, 0.7]);
      // Finalized at C (the restored cursor), not at B (the failed target): only then does the finalizer say yes.
      expect(finalizations.map((f) => [f.token.historyIndex, f.answer])).toEqual([[3, true]]);
      expect(anchorOf(p)).toBeNull();
      expect(pending(p)).toBe(false);
    }
  );
});

describe('cleanup after an accepted paint cannot undo the accepted result', () => {
  it('a throwing preview clear is reported, and the presentation is still finalized once and retired once', async () => {
    const reported = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const retire = vi.spyOn(DocumentPresentationScope.prototype, 'retireUnreferenced');
    const finalizations = observeFinalize({
      clearPreviewLayers: () => {
        throw new Error('preview clear failed');
      },
    });
    const p = mount();
    draw('ok');
    const retiredBefore = retire.mock.calls.length;
    await act(async () => {
      await p().a.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(reported).toHaveBeenCalledWith(
      expect.stringContaining('clearing the tool preview failed'),
      expect.any(Error)
    );
    expect(finalizations).toHaveLength(1);
    expect(finalizations[0]).toMatchObject({ token: { historyIndex: 2 }, answer: true });
    expect(retire.mock.calls.length - retiredBefore).toBe(1);
    expect(anchorOf(p)).toBeNull();
    expect(pending(p)).toBe(false);
  });

  it.each(['finalizeHistoryReplayPresentation', 'clearPreviewLayers'] as const)(
    '%s throws after the draw was accepted: the Undo from C stays at B (cursor 2, opacity 0.8)',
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
