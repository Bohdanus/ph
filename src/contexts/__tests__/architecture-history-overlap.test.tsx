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
 *   - FAILURE BEFORE DISPATCH: the newer navigation fails while it composes its layers, so it never gets an attempt of
 *     its own; the accepted state is restored and the parked one is fenced.
 *   - ROLLBACK FAILURE: the rollback dispatch throws; the attempt stays pending and keeps the accepted rollback target.
 *     An edit committed on top of that state is kept, but only an accepted paint ends the attempt (PEWORK-1435).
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
 *   - The downstream consumers: Save is in `save-dialog-pending-history.test.tsx`, autosave in
 *     `AutoSaveContext.real-store-navigation.test.tsx`. Here only the pending flag they read is asserted.
 */
import { act, cleanup, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as renderer from '../layer-renderer.ts';
import * as historyReplayModule from '../history-replay.ts';
import * as storeModule from '../StoreContext.tsx';
import { StoreProvider, useStore, type StoreDispatch } from '../StoreContext.tsx';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import { HistoryReplayEntryError } from '../history-replay.ts';
import { useHistory } from '../useHistory.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { defaultSettings } from '../../tools/settings.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import {
  armCanvasFaults,
  disarmCanvasFaults,
  firedCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { usesAfterRelease, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { NEW_LAYER_ACTION, OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION, TOOL_ACTION } from '../../util/constants.ts';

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

/** Loads one raster-tool entry between the opening state and two later layer-opacity states. */
function loadRasterDocument(api: { dispatch: (action: never) => void }, documentId: string) {
  const bitmap = new OffscreenCanvas(size.width, size.height);
  const layer: Layer = {
    ...baseLayer(),
    bitmap,
    source: { kind: 'image', bitmap, isBedrock: true, size },
  };
  const history: HistoryItem[] = [
    {
      id: `${documentId}-open`,
      layerId: 'L',
      actionName: OPEN_DOCUMENT_ACTION,
      documentSource: { layers: { L: layer }, size, frame },
    },
    { id: `${documentId}-paint`, layerId: 'L', actionName: TOOL_ACTION, args: { toolName: 'shape' } },
    { id: `${documentId}-B`, layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.8 } },
    { id: `${documentId}-C`, layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.7 } },
    { id: `${documentId}-redo`, layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.6 } },
  ];
  act(() =>
    api.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history,
        historyIndex: 3,
        updates: {
          layers: { L: { ...layer, opacity: 0.7 } },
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
    loadRaster: (documentId: string) => loadRasterDocument(api, documentId),
  });
}

type Probe = ReturnType<typeof mount>;

/** What the store says: the logical cursor, what the hook consumers see, and the layer opacity of that cursor. */
const view = (p: Probe) => {
  const s = p().store.getCurrentState();
  return [s.historyIndex, p().store.historyIndex, s.layers.L.opacity] as const;
};

const logicalState = (p: Probe) => {
  const state = p().store.getCurrentState();
  return {
    documentId: state.documentId,
    documentRevision: state.documentRevision,
    branchRevision: state.branchRevision,
    history: state.history,
    historyIndex: state.historyIndex,
    layers: state.layers,
    deletedLayers: state.deletedLayers,
    activeLayerId: state.activeLayerId,
    totalSize: state.totalSize,
    documentFrame: state.documentFrame,
    selections: state.selections,
    activeSelectionId: state.activeSelectionId,
    hasUnsavedChanges: state.hasUnsavedChanges,
  };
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

describe('PEDEC-51 target, not met yet (PEWORK-2020): History is first-wins', () => {
  // Today the newer press wins (the control above). Turn this into an ordinary test when the runtime refuses the second
  // press, and rewrite the "newer Undo" cases here and in `e2e/history-overlap-rollback.spec.ts` with it.
  it.fails('a second Undo pressed while the first is pending changes nothing', async () => {
    const p = mount();
    const r = await overlappingUndos(p, 'ok');
    // The second press moves nothing, whether the first one moves the cursor before or after its publication.
    expect(r.cursorAfterCall[1]).toBe(r.cursorAfterCall[0]);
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
    // One composition holds the page at a time: #2 is refused one while #1 composes, and #1 is superseded. Neither
    // publishes, and #2 paints the Store's own layers.
    await overlappingUndos(p, 'ok');
    expect(statuses).toEqual(['stale', 'stale']);
    statuses.length = 0;
    await act(async () => {
      await p().a.redo(); // the page was given back
    });
    expect(statuses).toEqual(['durable']);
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
function holdPublishes(count: number, wrapDispatch: (dispatch: StoreDispatch) => StoreDispatch = (d) => d) {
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
      wrapDispatch(dispatch),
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

describe('PEWORK-1631: Text draft admission during History replay', () => {
  const draft = {
    ...defaultSettings.text,
    text: 'Pending Text',
    kind: 'paragraph',
    fontSize: 4,
    rect: { x1: 1, y1: 1, x2: 7, y2: 7 },
    placeholderUntouched: false,
  } as const;
  const textSourceRows = (history: readonly HistoryItem[]) =>
    history.filter(
      (row) =>
        row.layerSource?.kind === 'tool' &&
        row.layerSource.args.toolName === 'text' &&
        row.layerSource.args.text === draft.text
    );
  const activateText = (p: Probe) => act(() => p().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  const setDraft = (p: Probe) =>
    act(() => {
      p().store.currentArgs.current = draft;
    });

  it('commits Text once before an ordinary Undo and keeps the new Text row available for Redo', async () => {
    const p = mount();
    const paint = draw('ok');
    activateText(p);
    setDraft(p);

    await act(async () => {
      await p().a.undo();
    });

    const state = logicalState(p);
    expect(state.historyIndex).toBe(2);
    expect(state.history.map((entry) => entry.id).slice(0, 4)).toEqual(['OD', 'AD', 'BD', 'CD']);
    expect(textSourceRows(state.history)).toHaveLength(1);
    expect(state.history).toHaveLength(5);
    expect(p().store.currentArgs.current).toMatchObject({ toolName: 'text', rect: null, text: '' });
    expect(pending(p)).toBe(false);
    expect(paint).toHaveBeenCalled();

    await act(async () => {
      await p().a.redo();
      await p().a.redo();
    });
    const restored = logicalState(p);
    expect(restored.historyIndex).toBe(4);
    const [textRow] = textSourceRows(restored.history);
    expect(textRow).toBeDefined();
    expect(restored.layers[textRow!.layerId]?.source).toMatchObject({
      kind: 'tool',
      args: { toolName: 'text', text: draft.text },
    });
  });

  it.each([
    ['Undo', (p: Probe) => p().b.undo()],
    ['Redo', (p: Probe) => p().b.redo()],
    [
      'direct row',
      (p: Probe) => {
        const { documentId, documentRevision } = logicalState(p);
        return p().b.resetHistoryTo({ historyId: 'OD', documentId, documentRevision });
      },
    ],
    ['toggle disabled', (p: Probe) => p().b.toggleDisabled('AD')],
  ] as const)(
    'baseline: %s commits a draft at the provisional cursor before resolving the navigation',
    async (route, navigate) => {
      const actions: string[] = [];
      const held = holdPublishes(2, (dispatch) => (action) => {
        actions.push(action.type);
        dispatch(action);
      });
      const p = mount();
      const paint = draw('ok');
      activateText(p);
      let first: Promise<void> | undefined;
      let second: Promise<void> | undefined;
      try {
        await act(async () => {
          first = p().a.undo();
        });
        const owner = held[0]?.attempt;
        if (owner === undefined) throw new Error('First Undo did not reach the held presentation');
        expect(held).toHaveLength(1);
        expect(pending(p)).toBe(true);
        expect(p().store.isHistoryReplayPresentationCurrent(owner)).toBe(true);
        expect(logicalState(p).historyIndex).toBe(2);
        expect(logicalState(p).history.map((entry) => entry.id)).toEqual(['OD', 'AD', 'BD', 'CD']);
        expect(paint).not.toHaveBeenCalled();

        setDraft(p);
        expect(p().store.currentArgs.current).toBe(draft);
        actions.length = 0;
        await act(async () => {
          second = navigate(p);
        });

        // The Text commit appends against provisional B and prunes the accepted C redo row.
        // PEWORK-1643 should refuse before this commitment, even when Redo later rejects its target.
        const history = logicalState(p).history;
        const textRows = textSourceRows(history);
        expect(actions[0]).toBe('COMMIT_DOCUMENT_EDIT');
        expect(actions.filter((action) => action === 'COMMIT_DOCUMENT_EDIT')).toHaveLength(1);
        expect(actions.includes('APPLY_HISTORY_REPLAY')).toBe(route !== 'Redo');
        expect(textRows).toHaveLength(1);
        expect(history.map((entry) => entry.id)).toEqual(['OD', 'AD', 'BD', textRows[0]?.id]);
        expect(p().store.currentArgs.current).toMatchObject({ toolName: 'text', rect: null, text: '' });
      } finally {
        await act(async () => {
          for (const slot of held) slot.release();
          await Promise.all([first, second]);
        });
      }
    }
  );
});

describe('PEWORK-1631: custody across replay rows', () => {
  it('baseline: a second blank context failure leaves both private surfaces unretired but the accepted document intact', async () => {
    const made = installFaultCanvas();
    try {
      const p = mount();
      const borrowed = new OffscreenCanvas(size.width, size.height);
      const bedrock: Layer = {
        ...baseLayer(),
        bitmap: borrowed,
        source: { kind: 'image', bitmap: borrowed, isBedrock: true, size },
      };
      const blank = (id: string, color: string): HistoryItem => ({
        id,
        layerId: id,
        actionName: NEW_LAYER_ACTION,
        layerSource: { kind: 'blank', pos: { x: 1, y: 1, width: 2, height: 2 }, color, opacity: 1 },
      });
      const history: HistoryItem[] = [
        {
          id: 'open',
          layerId: 'L',
          actionName: OPEN_DOCUMENT_ACTION,
          documentSource: { layers: { L: bedrock }, size, frame },
        },
        blank('red', '#ff0000'),
        blank('blue', '#0000ff'),
        { id: 'redo', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.6 } },
      ];
      act(() =>
        p().dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'two-blank-rows',
            history,
            historyIndex: 0,
            updates: { layers: { L: bedrock }, activeLayerId: 'L', totalSize: size, documentFrame: frame },
          },
        })
      );
      const accepted = logicalState(p);
      const paint = draw('ok');
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const target = {
        historyId: 'blue',
        documentId: accepted.documentId,
        documentRevision: accepted.documentRevision,
      };
      const start = made.length;
      armCanvasFaults([{ kind: 'contextThrows', ordinal: 1 }]);
      await act(async () => {
        await p().a.resetHistoryTo(target);
      });
      expect(firedCanvasFaults()).toEqual(['contextThrows#1']);
      disarmCanvasFaults();
      expect(errors).toHaveBeenCalledWith(
        'History replay is unavailable',
        expect.objectContaining({ message: 'context refused' })
      );
      expect(logicalState(p)).toEqual(accepted);
      expect(pending(p)).toBe(false);
      expect(paint).not.toHaveBeenCalled();
      const abandoned = made.slice(start);
      expect(abandoned.map((c) => c.constructedAs)).toEqual([
        [2, 2],
        [2, 2],
      ]);
      const live = reachableCanvases(p().store);
      for (const canvas of abandoned) expect(live.has(canvas)).toBe(false);
      expect(Array.from(abandoned[0]!.ctx.pixels.slice(0, 4))).toEqual([255, 0, 0, 255]);
      // PEWORK-1643 must retire both the earlier row and the canvas that never returned.
      expect(abandoned.map(zeroings)).toEqual(['0w/0h', '0w/0h']);
      expect(logicalState(p).layers.L.bitmap).toBe(borrowed);
      expect([borrowed.width, borrowed.height]).toEqual([8, 8]);

      await act(async () => {
        await p().b.resetHistoryTo(target);
      });
      const restored = logicalState(p);
      expect(restored.historyIndex).toBe(2);
      expect(restored.history[3]?.id).toBe('redo');
      expect(restored.layers.L.bitmap).toBe(borrowed);
      expect(paint).toHaveBeenCalledTimes(1);
      expect(pending(p)).toBe(false);
      for (const [id, pixel] of [
        ['red', [255, 0, 0, 255]],
        ['blue', [0, 0, 255, 255]],
      ] as const) {
        const bitmap = restored.layers[id]!.bitmap;
        const canvas = made.find((c) => Object.is(c, bitmap));
        expect(canvas).toBeDefined();
        expect(abandoned).not.toContain(canvas);
        expect(Array.from(canvas!.ctx.pixels.slice(0, 4))).toEqual(pixel);
        expect(zeroings(canvas!)).toBe('0w/0h');
      }
      expect(usesAfterRelease(made)).toEqual([]);
    } finally {
      disarmCanvasFaults();
      vi.unstubAllGlobals();
    }
  });
});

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

describe('failure before the newer navigation publishes', () => {
  it('an allocation rejection after A rasterizes provisional data restores C and fences parked B from a late paint', async () => {
    const held = holdPublishes(1);
    const p = mount();
    p.loadRaster('raster-replay');
    const accepted = logicalState(p);
    expect([accepted.historyIndex, accepted.history.length]).toEqual([3, 5]); // C is accepted with one redo row
    const spy = draw('ok');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const allocations: OffscreenCanvas[] = [];
    const paintMarker = vi.fn();
    const rasterProcessor = vi
      .spyOn(toolProcessors.shape, 'imageProcessor')
      .mockImplementation(({ size: rasterSize }) => () => {
        const provisional = new OffscreenCanvas(rasterSize.width, rasterSize.height);
        const context = provisional.getContext('2d');
        if (!context) throw new Error('injected raster context unavailable');
        context.fillRect = paintMarker;
        context.fillStyle = '#e02020';
        context.fillRect(0, 0, rasterSize.width, rasterSize.height);
        allocations.push(provisional);
        return [provisional];
      });

    let parkedUndo!: Promise<void>;
    await act(async () => {
      parkedUndo = p().a.undo(); // C to B, held before publication reaches the canvas
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(allocations).toHaveLength(1);
    expect(p().store.getCurrentState().layers.L.tmpCanvas).toBe(allocations[0]);
    expect(spy).not.toHaveBeenCalled();

    const realReplay = historyReplayModule.replayHistory;
    const discarded: unknown[] = [];
    const failedReplay = vi
      .spyOn(historyReplayModule, 'replayHistory')
      .mockImplementation((history, targetIndex, initialSize, dependencies, initialFrame) => {
        return realReplay(
          history,
          targetIndex,
          initialSize,
          {
            ...dependencies,
            applyRasterTool: (layer, args, context) => {
              // The real callback has allocated and painted a raster by now; replay wraps this throw in its typed
              // entry error. Recorded, not asserted here: replay would catch a failed assertion.
              discarded.push(dependencies.applyRasterTool(layer, args, context).tmpCanvas);
              throw new Error('injected allocation rejection after provisional raster output');
            },
          },
          initialFrame
        );
      });

    await act(async () => {
      await p().b.undo(); // newer B to A fails after the actual raster processor returns provisional output
    });
    expect(failedReplay).toHaveBeenCalledTimes(1);
    expect(rasterProcessor).toHaveBeenCalledTimes(2);
    expect(allocations).toHaveLength(2);
    expect(discarded).toHaveLength(1);
    expect(discarded[0]).toBe(allocations[1]);
    expect(paintMarker).toHaveBeenCalledTimes(2);
    expect(paintMarker).toHaveBeenCalledWith(0, 0, size.width, size.height);
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
    expect(p().store.getCurrentState().durableStatus).toBe('unavailable');
    expect(errors).toHaveBeenCalledWith('History replay is unavailable', expect.any(HistoryReplayEntryError));
    expect(spy).not.toHaveBeenCalled();

    await act(async () => {
      held[0].release();
      await parkedUndo;
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(spy).not.toHaveBeenCalled();

    failedReplay.mockRestore();
    await act(async () => {
      await p().c.redo(); // the restored redo row is usable and retries the raster entry
    });
    expect(view(p)).toEqual([4, 4, 0.6]);
    expect(allocations).toHaveLength(3);
    expect(spy).toHaveBeenCalledTimes(1);

    const beforeEdit = p().store.getCurrentState();
    await act(async () => {
      p().dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { L: { ...beforeEdit.layers.L, opacity: 0.4 } } },
          historyItem: {
            id: 'post-recovery-edit',
            layerId: 'L',
            actionName: SET_LAYER_OPACITY_ACTION,
            args: { opacity: 0.4 },
          },
        },
      } as never);
    });
    expect(view(p)).toEqual([5, 5, 0.4]);
    expect(p().store.getCurrentState().hasUnsavedChanges).toBe(true);
  });

  it('a replay-entry allocation failure after B was accepted preserves B', async () => {
    const held = holdPublishes(1);
    const p = mount();
    const spy = draw('ok');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let parkedUndo!: Promise<void>;
    await act(async () => {
      parkedUndo = p().a.undo(); // C to B, held before publication reaches the canvas
    });
    held[0].release();
    await act(async () => {
      await parkedUndo;
    });
    const acceptedB = logicalState(p);
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(pending(p)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);

    const realReplay = historyReplayModule.replayHistory;
    const composed: number[] = [];
    const failedReplay = vi.spyOn(historyReplayModule, 'replayHistory').mockImplementation((...args) => {
      composed.push(realReplay(...args).layers.L.opacity);
      throw new HistoryReplayEntryError('AD', SET_LAYER_OPACITY_ACTION, new Error('injected allocation rejection'));
    });

    await act(async () => {
      await p().b.undo(); // newer B to A fails before dispatch, after B was already accepted
    });
    expect(failedReplay).toHaveBeenCalledTimes(1);
    expect(composed).toEqual([0.9]);
    expect(logicalState(p)).toEqual(acceptedB);
    expect(pending(p)).toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

/**
 * Parks the next `held` publishes and makes chosen store actions throw, as a throwing reducer would. `replaysAllowed`
 * counts the `APPLY_HISTORY_REPLAY` dispatches that still go through: with 1, a navigation moves the store and its
 * rollback throws.
 */
function failDispatches(held = 0) {
  const control = { replaysAllowed: Number.POSITIVE_INFINITY, statusThrows: false };
  const parked = holdPublishes(held, (dispatch) => (action) => {
    if (action.type === 'SET_DURABLE_STATUS' && control.statusThrows) throw new Error('status dispatch failed');
    if (action.type === 'APPLY_HISTORY_REPLAY') {
      if (control.replaysAllowed <= 0) throw new Error('rollback dispatch failed');
      control.replaysAllowed -= 1;
    }
    return dispatch(action);
  });
  return Object.assign(control, { parked });
}

/** Runs a navigation and returns what it rejected with, or null. */
async function rejection(navigate: () => Promise<void>) {
  let error: unknown = null;
  await act(async () => {
    await navigate().catch((reason: unknown) => {
      error = reason;
    });
  });
  return error;
}

describe('a Save completes while the navigation composes, which makes only its durable projection stale', () => {
  /** Undo from C, with the metadata batch Save sends landing before the provider's real publish has finished. */
  async function undoDuringSave(mode: DrawMode) {
    const statuses = observePublishStatuses();
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    act(() => p().dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    const accepted = logicalState(p);
    const spy = draw(mode);
    await act(async () => {
      const navigation = p().a.undo();
      p().dispatch({ type: 'BATCH_UPDATES', payload: { fileName: 'saved.png', hasUnsavedChanges: false } });
      await navigation;
    });
    expect(statuses).toEqual(['stale']);
    expect(p().store.getCurrentState().fileName).toBe('saved.png');
    return { p, accepted, spy };
  }

  it('the Undo is kept: B is painted from the layers in the store and accepted', async () => {
    const { p, spy } = await undoDuringSave('ok');
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(spy.mock.calls.map(([, layers]) => layers[0].opacity)).toEqual([0.8]);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });

  it.each(['false', 'throw'] as const)('a refused draw (%s) restores exactly C and ends the attempt', async (mode) => {
    const { p, accepted, spy } = await undoDuringSave(mode);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(logicalState(p)).toEqual(accepted); // C, still marked unsaved: the safe direction
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });
});

describe('a rollback that throws: the unpainted state is never taken for an accepted one', () => {
  /** C accepted, the Undo to B refused, and its rollback throws: the store is stuck at the unpainted B. */
  async function stuckAtB() {
    const control = failDispatches();
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accepted = logicalState(p);
    draw('false');
    control.replaysAllowed = 1;
    expect(await rejection(() => p().a.undo())).toEqual(new Error('rollback dispatch failed'));
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(pending(p)).toBe(true); // Save and autosave refuse while this holds
    control.replaysAllowed = Number.POSITIVE_INFINITY;
    return { p, accepted };
  }

  it('the next refused navigation restores exactly C and ends the attempt', async () => {
    const { p, accepted } = await stuckAtB();
    await act(async () => {
      await p().b.undo(); // to A, refused
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });

  it('a navigation that fails before it dispatches also restores exactly C and ends the attempt', async () => {
    const { p, accepted } = await stuckAtB();
    vi.spyOn(historyReplayModule, 'replayHistory').mockImplementation(() => {
      throw new Error('injected allocation rejection');
    });
    await act(async () => {
      await p().b.undo();
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
  });

  it('an ordinary edit does not end the attempt, because it is built on the unpainted B; an accepted navigation does', async () => {
    const { p } = await stuckAtB();
    const { layers } = p().store.getCurrentState();
    act(() =>
      p().dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { L: { ...layers.L, opacity: 0.4 } } },
          historyItem: { id: 'E', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.4 } },
        },
      })
    );
    expect(view(p)).toEqual([3, 3, 0.4]); // the edit is kept
    expect(pending(p)).toBe(true);
    draw('ok');
    await act(async () => {
      await p().b.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]); // B, now painted
    expect(pending(p)).toBe(false);
  });

  it('B parked, A fails before it dispatches and the restore throws: B stays fenced and C is still the rollback target', async () => {
    const control = failDispatches(1);
    const held = control.parked;
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accepted = logicalState(p);
    const spy = draw('ok');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B, parked
    });
    const failedReplay = vi.spyOn(historyReplayModule, 'replayHistory').mockImplementation(() => {
      throw new Error('injected allocation rejection');
    });
    control.replaysAllowed = 0;
    expect(await rejection(() => p().b.undo())).toEqual(new Error('rollback dispatch failed'));
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(pending(p)).toBe(true);
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(spy).not.toHaveBeenCalled(); // the late B painted nothing
    expect(pending(p)).toBe(true); // and did not end the newer attempt
    control.replaysAllowed = Number.POSITIVE_INFINITY;
    failedReplay.mockRestore();
    draw('false');
    await act(async () => {
      await p().c.undo(); // refused
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
  });
});

describe('an edit on top of a failed rollback is never a verified rollback target', () => {
  const commitEdit = (p: Probe, id: string, opacity: number) =>
    act(() => {
      const { layers } = p().store.getCurrentState();
      p().dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { L: { ...layers.L, opacity } } },
          historyItem: { id, layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity } },
        },
      });
    });

  /**
   * C accepted, the Undo to B refused, its rollback throws: the store stays on the unpainted B. With `parkNext`, the
   * publication after that one is held for the test to release.
   */
  async function stuckOnB(parkNext = false) {
    const control = failDispatches(parkNext ? 2 : 0);
    const holds = control.parked;
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    draw('false');
    control.replaysAllowed = 1;
    const stuck = () => {
      const run = p().a.undo();
      holds[0]?.release(); // the failing Undo itself is never left parked
      return run;
    };
    expect(await rejection(stuck)).toEqual(new Error('rollback dispatch failed'));
    control.replaysAllowed = Number.POSITIVE_INFINITY;
    return { p, holds };
  }

  /** The same, then edit E is committed on the unpainted B. */
  async function editedOnStuckB(parkNext = false) {
    const stuck = await stuckOnB(parkNext);
    commitEdit(stuck.p, 'E', 0.4);
    return { ...stuck, edited: logicalState(stuck.p) };
  }

  it.each(['false', 'throw'] as const)(
    'a later draw %s keeps the edit, its history and the dirty flag, and stays pending',
    async (mode) => {
      const { p, edited } = await editedOnStuckB();
      expect(edited.hasUnsavedChanges).toBe(true);
      draw(mode);
      for (const consumer of ['b', 'c'] as const) {
        await act(async () => {
          await p()[consumer].undo(); // refused: E was never painted, so restoring it proves nothing
        });
        expect(logicalState(p)).toEqual(edited);
        expect(pending(p)).toBe(true);
      }
      draw('ok');
      await act(async () => {
        await p().a.undo(); // accepted: this is what settles it
      });
      expect(view(p)).toEqual([2, 2, 0.8]);
      expect(pending(p)).toBe(false);
      expect(anchorOf(p)).toBeNull();
    }
  );

  it('a navigation made stale by another edit does not settle it either', async () => {
    const { p, holds } = await editedOnStuckB(true);
    const spy = draw('ok');
    spy.mockClear();
    let parked!: Promise<void>;
    await act(async () => {
      parked = p().b.undo();
    });
    expect(holds).toHaveLength(2);
    commitEdit(p, 'F', 0.3);
    const edited = p().store.getCurrentState();
    await act(async () => {
      holds[1].release();
      await parked;
    });
    expect(spy).not.toHaveBeenCalled();
    const after = p().store.getCurrentState();
    expect([after.history, after.historyIndex, after.layers.L.opacity, after.hasUnsavedChanges]).toEqual([
      edited.history,
      edited.historyIndex,
      0.3,
      true,
    ]);
    expect(pending(p)).toBe(true);
  });

  it.each(['it resumes', 'a third Undo is refused'] as const)(
    'a second Undo parked over the stuck state keeps the thrown rollback: an edit lands, then %s, stays pending',
    async (next) => {
      const { p, holds } = await stuckOnB(true);
      draw('ok');
      let parked!: Promise<void>;
      await act(async () => {
        parked = p().b.undo(); // A, parked on a new anchor
      });
      expect(holds).toHaveLength(2);
      commitEdit(p, 'F', 0.3); // on the unpainted A
      const edited = logicalState(p);
      if (next === 'a third Undo is refused') {
        draw('false');
        await act(async () => {
          await p().c.undo();
        });
        expect(pending(p)).toBe(true);
      }
      await act(async () => {
        holds[1].release();
        await parked;
      });
      expect(logicalState(p).history).toEqual(edited.history);
      expect(p().store.getCurrentState().layers.L.opacity).toBe(0.3);
      expect(pending(p)).toBe(true);
    }
  );

  it('control: an edit superseding a healthy parked replay is settled by that replay ending, not by the edit', async () => {
    const held = holdPublishes(1);
    const p = mount();
    const spy = draw('ok');
    let parked!: Promise<void>;
    await act(async () => {
      parked = p().a.undo();
    });
    commitEdit(p, 'E', 0.4);
    const edited = logicalState(p);
    expect(pending(p)).toBe(true); // the edit alone settles nothing
    await act(async () => {
      held[0].release();
      await parked;
    });
    expect(spy).not.toHaveBeenCalled();
    const after = p().store.getCurrentState();
    expect([after.history, after.historyIndex, after.layers.L.opacity, after.hasUnsavedChanges]).toEqual([
      edited.history,
      edited.historyIndex,
      0.4,
      true,
    ]);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });
});

describe('a completed rollback always ends its attempt', () => {
  it('the status report throws after C is restored: nothing stays pending', async () => {
    const control = failDispatches();
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accepted = logicalState(p);
    draw('false');
    control.statusThrows = true;
    expect(await rejection(() => p().a.undo())).toBeNull();
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });

  it('the finalizer throws after C is restored: the attempt is cancelled', async () => {
    observeFinalize({
      finalizeHistoryReplayPresentation: () => {
        throw new Error('finalize failed');
      },
    });
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accepted = logicalState(p);
    draw('false');
    expect(await rejection(() => p().a.undo())).toBeNull();
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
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

/**
 * Added after an independent review of PEWORK-297 (a read-only subagent reviewer, directed by claude-paid-ship). Terminal
 * state after an accepted paint, the early-failure restore guards, the stale-publish branch, and a toggled navigation's own
 * rows. Mutants of the production lines these pin, each of which survived every test before: the finalizer's answer after an
 * accepted paint, no cancel when the finalizer says false, the anchor entries taken from the wrong list, the post-draw fence
 * reduced to one of its two checks, and the three guards of the early-failure restore (store unchanged, attempt current,
 * anchor identity). The five fence and guard tests defend against re-entrancy that no shipped caller produces, so they are
 * defence in depth, not user scenarios.
 */
describe('PEWORK-297 review additions: terminal state after an accepted paint', () => {
  it('the finalizer throws after an accepted paint: the attempt is cancelled, nothing stays pending, the anchor is gone', async () => {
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
    expect(pending(p)).toBe(false); // the existing test of this name stops at the anchor, which is already null by then
    expect(anchorOf(p)).toBeNull();
  });

  it('the finalizer answers false after an accepted paint: the attempt is cancelled, nothing stays pending', async () => {
    observeFinalize({ finalizeHistoryReplayPresentation: () => false });
    const p = mount();
    draw('ok');
    await act(async () => {
      await p().a.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });
});

describe('PEWORK-297 review additions: the fence after the newer navigation draws', () => {
  it('an edit committed from inside the draw is kept: the refused navigation does not roll back over it', async () => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let edited = false;
    vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => {
      if (!edited) {
        edited = true;
        const { layers } = p().store.getCurrentState();
        p().dispatch({
          type: 'COMMIT_DOCUMENT_EDIT',
          payload: {
            updates: { layers: { L: { ...layers.L, opacity: 0.4 } } },
            historyItem: { id: 'E', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.4 } },
          },
        } as never);
      }
      return false; // refused
    });
    await act(async () => {
      await p().a.undo();
    });
    const after = p().store.getCurrentState();
    expect(after.history.map((h) => h.id)).toEqual(['OD', 'AD', 'BD', 'E']);
    expect([after.historyIndex, after.layers.L.opacity]).toEqual([3, 0.4]);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });

  it('an attempt superseded inside its own draw is not rolled back by its refusal', async () => {
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let superseded = false;
    vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => {
      if (!superseded) {
        superseded = true;
        const { documentId, documentRevision } = p().store.getCurrentState();
        p().store.beginHistoryReplayPresentation(documentId, documentRevision); // a newer attempt, the timeline untouched
      }
      return false; // refused
    });
    await act(async () => {
      await p().a.undo();
    });
    expect(view(p)).toEqual([2, 2, 0.8]); // B stays: the newer attempt owns the outcome
    expect(pending(p)).toBe(true); // and it was not ended by the superseded one
  });
});

describe('PEWORK-297 review additions: a replay that fails before it dispatches, while the store or the attempt moved under it', () => {
  /** B parked, then a newer Undo whose replay runs `disturb` and throws. Returns what the store holds right after. */
  async function failingReplay(disturb: (p: Probe) => void) {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = draw('ok');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B, parked; the anchor names C
    });
    vi.spyOn(historyReplayModule, 'replayHistory').mockImplementation(() => {
      disturb(p);
      throw new Error('injected allocation rejection');
    });
    await act(async () => {
      await p().b.undo(); // fails before it dispatches
    });
    return { p, held, spy, first };
  }

  it('a replay that fails after an edit landed: the edit is kept and the anchor is not applied over it', async () => {
    const { p, held, spy, first } = await failingReplay((probe) => {
      const { layers } = probe().store.getCurrentState();
      probe().dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { L: { ...layers.L, opacity: 0.4 } } },
          historyItem: { id: 'E', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.4 } },
        },
      } as never);
    });
    const after = p().store.getCurrentState();
    expect(after.history.map((h) => h.id)).toEqual(['OD', 'AD', 'BD', 'E']);
    expect([after.historyIndex, after.layers.L.opacity]).toEqual([3, 0.4]);
    await act(async () => {
      held[0].release();
      await first;
    });
    const settled = p().store.getCurrentState();
    expect(settled.history.map((h) => h.id)).toEqual(['OD', 'AD', 'BD', 'E']);
    expect(settled.layers.L.opacity).toBe(0.4);
    expect(spy).not.toHaveBeenCalled(); // the late B painted nothing
    expect(pending(p)).toBe(false);
  });

  it('a replay that fails after another attempt began: nothing is restored over the newer attempt', async () => {
    const { p } = await failingReplay((probe) => {
      const { documentId, documentRevision } = probe().store.getCurrentState();
      probe().store.beginHistoryReplayPresentation(documentId, documentRevision);
    });
    expect(view(p)).toEqual([2, 2, 0.8]); // still B, not the anchor's C
    expect(pending(p)).toBe(true);
  });

  it('a replay that fails after the anchor was replaced: nothing is restored from the old anchor', async () => {
    const { p } = await failingReplay((probe) => {
      const anchor = probe().store.replayAnchor!.current!;
      probe().store.replayAnchor!.current = { ...anchor }; // another owner re-recorded the anchor
    });
    expect(view(p)).toEqual([2, 2, 0.8]);
    expect(pending(p)).toBe(true);
  });
});

describe('PEWORK-297 review additions: other public navigations over a parked Undo', () => {
  const parkedUndo = async (parks = 1) => {
    const held = holdPublishes(parks); // the Undo is parked; with 2, the next navigation is parked as well
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accepted = logicalState(p);
    draw('false');
    const runs: Promise<void>[] = [];
    await act(async () => {
      runs.push(p().a.undo()); // B, parked
    });
    return { p, held, accepted, runs };
  };

  it('toggleDisabled over a parked Undo, refused: C is restored', async () => {
    const { p, held, accepted, runs } = await parkedUndo();
    await act(async () => {
      await p().b.toggleDisabled('AD');
    });
    expect(logicalState(p)).toEqual(accepted);
    await act(async () => {
      held[0].release();
      await Promise.all(runs);
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
  });

  it('a History-panel jump (by row id) over a parked Undo, refused: C is restored', async () => {
    const { p, held, accepted, runs } = await parkedUndo();
    const { documentId, documentRevision } = p().store.getCurrentState();
    await act(async () => {
      await p().b.resetHistoryTo({ historyId: 'OD', documentId, documentRevision });
    });
    expect(logicalState(p)).toEqual(accepted);
    await act(async () => {
      held[0].release();
      await Promise.all(runs);
    });
    expect(logicalState(p)).toEqual(accepted);
  });

  it('a Redo over a parked Undo, refused: C is restored', async () => {
    const { p, held, accepted, runs } = await parkedUndo();
    await act(async () => {
      await p().b.redo();
    });
    expect(logicalState(p)).toEqual(accepted);
    await act(async () => {
      held[0].release();
      await Promise.all(runs);
    });
    expect(logicalState(p)).toEqual(accepted);
  });

  it('a toggled navigation records its own rows: a third Undo that is refused still rolls back to C', async () => {
    const { p, held, accepted, runs } = await parkedUndo(2);
    await act(async () => {
      runs.push(p().b.toggleDisabled('AD')); // replays other rows than the ones the anchor first recorded
    });
    expect(held).toHaveLength(2);
    await act(async () => {
      await p().c.undo(); // refused
    });
    expect(logicalState(p)).toEqual(accepted);
    await act(async () => {
      held[0].release();
      held[1].release();
      await Promise.all(runs);
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });
});

describe('PEWORK-297 review additions: a thrown draw while an older navigation is parked', () => {
  it('B parked before paint, A throws in its draw, then B completes late: the store stays at C and B paints nothing', async () => {
    const held = holdPublishes(1);
    const p = mount();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const accepted = logicalState(p);
    const spy = draw('throw');
    let first!: Promise<void>;
    await act(async () => {
      first = p().a.undo(); // B, parked
      await p().b.undo(); // A, its draw throws, rolled back
    });
    expect(held).toHaveLength(1);
    expect(logicalState(p)).toEqual(accepted);
    await act(async () => {
      held[0].release();
      await first;
    });
    expect(logicalState(p)).toEqual(accepted);
    expect(spy).toHaveBeenCalledTimes(1); // only A ever reached the canvas
    expect(pending(p)).toBe(false);
    expect(anchorOf(p)).toBeNull();
  });
});

/**
 * Every interleaving of n parked navigations (n = 2 with every Undo/Redo mix, n = 3 Undo only) times every draw outcome
 * (accepted, refused, thrown), checked after EVERY event against a four-line model:
 *   - a navigation moves the store cursor to its target at once and becomes the newest attempt;
 *   - when the newest attempt resumes: an accepted draw makes its target the accepted state; a refused or thrown draw puts the
 *     store back on the accepted state; either way nothing stays pending;
 *   - when an older attempt resumes it changes nothing and draws nothing.
 * The reviewer ran the same model over 5419 schedules (n = 3 with Undo/Redo mixes, and n = 4): no mismatch at the reviewed
 * commit. This smaller set keeps the run short. On its own it fails when the anchor is never reused, never recorded, when the
 * fence after the publish is removed, when no finalize follows a rollback, or when the finalizer keeps the anchor.
 */
type SweepEvent = { t: 'B' | 'R'; k: number };
function sweepInterleavings(n: number): SweepEvent[][] {
  const out: SweepEvent[][] = [];
  const rec = (begun: number, released: boolean[], acc: SweepEvent[]) => {
    if (acc.length === 2 * n) {
      out.push(acc);
      return;
    }
    if (begun < n) rec(begun + 1, released, [...acc, { t: 'B', k: begun }]);
    for (let k = 0; k < begun; k++) {
      if (!released[k]) {
        const next = released.slice();
        next[k] = true;
        rec(begun, next, [...acc, { t: 'R', k }]);
      }
    }
  };
  rec(0, [], []);
  return out;
}

const sweepOpacity = (cursor: number) => (cursor === 0 ? 1 : 1 - cursor / 10);

type SweepStep = { cursor: number; pending: boolean; draws: number };

/** The model: what the store cursor, the pending flag and the number of draws must be after each event. */
function sweepModel(ops: string[], events: SweepEvent[], outcomes: string[]): SweepStep[] | null {
  let cursor = 3;
  let accepted = 3;
  let newest: number | null = null;
  let draws = 0;
  const targets: number[] = [];
  const steps: SweepStep[] = [];
  for (const event of events) {
    if (event.t === 'B') {
      const target = ops[event.k] === 'undo' ? cursor - 1 : cursor + 1;
      if (target < 0 || target > 3) return null; // no navigation would start: not a schedule
      targets[event.k] = target;
      cursor = target;
      newest = event.k;
    } else if (newest === event.k) {
      draws += 1;
      if (outcomes[event.k] === 'ok') cursor = accepted = targets[event.k];
      else cursor = accepted;
      newest = null;
    }
    steps.push({ cursor, pending: newest !== null, draws });
  }
  return steps;
}

async function sweepRun(ops: string[], events: SweepEvent[], outcomes: string[]) {
  const held = holdPublishes(ops.length);
  const p = mount();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  let resuming = -1;
  let draws = 0;
  vi.spyOn(renderer, 'drawLayersToCanvas').mockImplementation(() => {
    draws += 1;
    if (outcomes[resuming] === 'throw') throw new Error('forced draw failure');
    return outcomes[resuming] === 'ok';
  });
  const runs: Promise<void>[] = [];
  const seen: SweepStep[] = [];
  const opacityMismatches: number[] = [];
  for (const event of events) {
    if (event.t === 'B') {
      await act(async () => {
        const consumer = (['a', 'b', 'c'] as const)[event.k];
        runs[event.k] = ops[event.k] === 'undo' ? p()[consumer].undo() : p()[consumer].redo();
      });
    } else {
      resuming = event.k;
      await act(async () => {
        held[event.k].release();
        await runs[event.k];
      });
    }
    const state = p().store.getCurrentState();
    if (Math.abs(state.layers.L.opacity - sweepOpacity(state.historyIndex)) > 1e-9) opacityMismatches.push(seen.length);
    seen.push({ cursor: state.historyIndex, pending: pending(p), draws });
  }
  const anchorLeft = anchorOf(p) !== null;
  cleanup();
  vi.restoreAllMocks();
  return { seen, anchorLeft, opacityMismatches };
}

describe('PEWORK-297 review additions: parked navigations against a model', () => {
  const combos = (n: number, set: string[]) => {
    let acc: string[][] = [[]];
    for (let i = 0; i < n; i++) acc = acc.flatMap((prefix) => set.map((value) => [...prefix, value]));
    return acc;
  };
  const cases = [...combos(2, ['undo', 'redo']).map((ops) => ({ ops, n: 2 })), { ops: ['undo', 'undo', 'undo'], n: 3 }];

  it("after every event the cursor, the pending flag and the draw count are the model's, and no anchor is left", async () => {
    const mismatches: string[] = [];
    let schedules = 0;
    for (const { ops, n } of cases) {
      for (const events of sweepInterleavings(n)) {
        for (const outcomes of combos(n, ['ok', 'false', 'throw'])) {
          const expected = sweepModel(ops, events, outcomes);
          if (!expected) continue;
          schedules += 1;
          const label = `${ops.join('/')} | ${events.map((e) => `${e.t}${e.k}`).join(' ')} | ${outcomes.join('/')}`;
          const { seen, anchorLeft, opacityMismatches } = await sweepRun(ops, events, outcomes);
          const bad = seen.findIndex(
            (step, i) =>
              step.cursor !== expected[i].cursor ||
              step.pending !== expected[i].pending ||
              step.draws !== expected[i].draws
          );
          if (bad >= 0)
            mismatches.push(`${label} @${bad}: want ${JSON.stringify(expected[bad])} got ${JSON.stringify(seen[bad])}`);
          if (opacityMismatches.length)
            mismatches.push(`${label}: layer opacity does not match the cursor @${opacityMismatches[0]}`);
          if (anchorLeft) mismatches.push(`${label}: anchor left over`);
        }
      }
    }
    expect(schedules).toBeGreaterThan(400);
    expect(mismatches).toEqual([]);
  }, 120_000);
});
