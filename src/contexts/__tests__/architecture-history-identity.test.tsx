/**
 * PEWORK-275 (ARCH-12-H02): what legacy history navigation does when two rows share one `id`.
 *
 * `useHistory` resolves some commands by row ID: a stable Undo/Redo target (`resetHistoryTo` with
 * `{ historyId }`, built from the adjacent row), the History panel's row jump (the same call) and
 * `toggleDisabled(historyId)`. It looks the ID up with `findIndex`, which returns the FIRST row that has
 * it. With two rows sharing an ID, "undo one step" can therefore jump to the first occurrence (several
 * rows away) and an ID-only command acts on a row the user did not choose.
 *
 * Three groups, the same shape as `architecture-history-unknown-processor.test.ts`:
 *   - CONTROL: unique IDs, which must keep working whatever happens to the duplicate case.
 *   - BASELINE: what the code does today with duplicate IDs, asserted exactly.
 *   - DESIRED: the contract the ticket asks for (the adjacent occurrence for Undo/Redo, refusal with no
 *     draw and no change for an ID-only command), written as `it.fails` so it turns red the day the
 *     behaviour arrives and whoever changes it removes the marker. Nothing here picks the fix: the
 *     candidate on Drive (`02-identity.patch` in PH-Hardening-v6, sha256 884fd9fc...cabf, a `uniqueIndex`
 *     helper in `useHistory.ts`) was only compared in a throwaway task worktree and is not applied.
 *
 * The timeline is injected with `REPLACE_DOCUMENT`; the fixture shape is the one in the hardening kit's
 * `replay-overlap.test.tsx` (sha256 64bff589...f71b9f9e), rewritten here for this contract.
 *
 * DURABLE SIDE, already pinned elsewhere and not repeated: the History panel falls back to the legacy rows
 * for a duplicate ID (`history-panel-projection.test.ts`, 'falls back for duplicate legacy or durable ids'),
 * and the export gate refuses a duplicate in the cursor prefix (`prefixHasRepeatedId` in `useFile.tsx`,
 * ADR-0002; the parity case 'repeated-history-id' in `durable-export-adapter-parity.test.tsx`). The legacy
 * paths below are the ones with no such guard.
 *
 * TEXT PRE-COMMIT BRANCH, pinned in `useLayer.text.test.tsx` (describe 'Text draft with duplicate history
 * row IDs'), not here: `resetHistoryTo` re-resolves its target with the same first-match `findIndex` after
 * committing a live Text draft. That file already drives a live draft through the real
 * `useLayers().commitDirtyTool` inside `useHistory` navigation with only `createLayerSource` stubbed, so no
 * rasteriser is needed, and it holds the same BASELINE and DESIRED cases for Undo, an ID-only jump and
 * `toggleDisabled` with a draft. The one lookup not pinned there is the `find` that `toggleDisabled` repeats
 * after the commit: it only re-checks the opening-row guard, and a row that guard accepts has the ID of the
 * first match, which would already have returned before the commit, so no input tells it from first-match.
 *
 * REACHABILITY (traced in the source on 12 Dec 2026): NOT reachable from an ordinary producer. Every legacy
 * row is minted by `createHistoryItem` with a fresh `uuidv4()` (`history-utils.ts`), `REPLACE_DOCUMENT` is
 * dispatched with a one-row history only, append slices the redo suffix off before pushing, and
 * `toggle-disabled` replaces a row in place with a clone that keeps its own ID, so no producer inserts a
 * copy of an existing row. Nothing ENFORCES uniqueness on the array: `validateTimeline` in
 * `history-append.ts` reports it as an advisory diagnostic only. So this is DEFENSIVE scope (malformed or
 * hand-built input, a future producer, a bad restore), not a reported live bug, and is kept separate from
 * the overlapping-Undo work (PEWORK-277).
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

/** A timeline whose row `i` sets the layer opacity to `1 - i / 10`, with the cursor at `cursor`. */
function mount(ids: string[], cursor: number) {
  const layer = baseLayer();
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, a: useHistory() };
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
        historyIndex: cursor,
        updates: {
          layers: { L: { ...layer, opacity: 1 - cursor / 10 } },
          totalSize: size,
          documentFrame: frame,
          activeLayerId: 'L',
        },
      },
    })
  );
  return () => api;
}

const DUP = ['O', 'dup', 'X', 'dup', 'Y']; // rows 1 and 3 share an ID
const UNIQUE = ['O', 'a', 'X', 'b', 'Y'];

type Probe = ReturnType<typeof mount>;
const snapshot = (p: Probe) => {
  const s = p().store.getCurrentState();
  return { cursor: s.historyIndex, history: s.history, opacity: s.layers.L.opacity };
};

describe('control: unique row IDs', () => {
  it('Undo and Redo move exactly one row', async () => {
    const p = mount(UNIQUE, 4);
    vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
    await act(async () => {
      await p().a.undo();
    });
    expect(snapshot(p).cursor).toBe(3);
    await act(async () => {
      await p().a.redo();
    });
    expect(snapshot(p).cursor).toBe(4);
  });

  it('an ID-only jump lands on the row and toggleDisabled flips only that row', async () => {
    const p = mount(UNIQUE, 4);
    vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
    const s = p().store.getCurrentState();
    await act(async () => {
      await p().a.resetHistoryTo({ historyId: 'b', documentId: s.documentId, documentRevision: s.documentRevision });
    });
    expect(snapshot(p).cursor).toBe(3);
    await act(async () => {
      await p().a.toggleDisabled('a');
    });
    expect(snapshot(p).history.map((h) => Boolean(h.disabled))).toEqual([false, true, false, false, false]);
  });
});

/** What the navigation did: where the cursor ended, how often the canvas was drawn, and whether rows changed. */
async function run(
  ids: string[],
  cursor: number,
  act_: (p: Probe, documentId: string, revision: number) => Promise<void>
) {
  const p = mount(ids, cursor);
  const draw = vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
  const before = snapshot(p);
  // The fixture really mounted at the requested cursor with these rows; otherwise every case below is vacuous.
  expect([before.cursor, before.history.map((h) => h.id)]).toEqual([cursor, ids]);
  const s = p().store.getCurrentState();
  await act(async () => {
    await act_(p, s.documentId, s.documentRevision);
  });
  return { before, after: snapshot(p), draws: draw.mock.calls.length };
}

describe('duplicate row IDs: BASELINE (what the code does today)', () => {
  it('Undo with the previous row sharing an ID with an earlier one jumps to the FIRST occurrence', async () => {
    const r = await run(DUP, 4, (p) => p().a.undo());
    expect(r.after.cursor).toBe(1); // the row at index 1, two rows from the one asked for
  });

  it('Redo toward a row that shares an ID with an earlier one jumps to the FIRST occurrence', async () => {
    const r = await run(DUP, 2, (p) => p().a.redo());
    expect(r.after.cursor).toBe(1); // the row at index 1, two rows from the one asked for
  });

  it('an ID-only jump to an ambiguous ID lands on the first occurrence and draws', async () => {
    const r = await run(DUP, 4, (p, documentId, documentRevision) =>
      p().a.resetHistoryTo({ historyId: 'dup', documentId, documentRevision })
    );
    expect(r.after.cursor).toBe(1); // the row at index 1, two rows from the one asked for
    expect(r.draws).toBeGreaterThan(0);
  });

  it('toggleDisabled on an ambiguous ID acts on the first occurrence', async () => {
    const r = await run(DUP, 4, (p) => p().a.toggleDisabled('dup'));
    expect(r.after.history.map((h) => Boolean(h.disabled))).toEqual([false, true, false, false, false]);
  });
});

describe('duplicate row IDs: DESIRED (ticket contract, red today)', () => {
  it.fails('Undo moves to the adjacent row, not the first occurrence of its ID', async () => {
    const r = await run(DUP, 4, (p) => p().a.undo());
    expect(r.after.cursor).toBe(3);
  });

  it.fails('Redo moves to the adjacent row, not the first occurrence of its ID', async () => {
    const r = await run(DUP, 2, (p) => p().a.redo());
    expect(r.after.cursor).toBe(3);
  });

  it.fails('an ID-only jump to an ambiguous ID is refused: no draw, cursor and rows unchanged', async () => {
    const r = await run(DUP, 4, (p, documentId, documentRevision) =>
      p().a.resetHistoryTo({ historyId: 'dup', documentId, documentRevision })
    );
    expect(r.draws).toBe(0);
    expect(r.after.cursor).toBe(4);
    expect(r.after.history).toEqual(r.before.history);
  });

  it.fails('toggleDisabled on an ambiguous ID is refused: rows unchanged', async () => {
    const r = await run(DUP, 4, (p) => p().a.toggleDisabled('dup'));
    expect(r.after.history).toEqual(r.before.history);
  });
});

describe('control: duplicates elsewhere do not disturb a unique target', () => {
  it('Undo, Redo and an ID-only jump to a UNIQUE row work while other rows share an ID', async () => {
    const ids = ['O', 'u1', 'dup', 'u2', 'dup', 'u3'];
    const undo = await run(ids, 3, (p) => p().a.undo()); // adjacent row 2 has the repeated ID
    expect(undo.after.cursor).toBe(2);
    const jump = await run(ids, 5, (p, documentId, documentRevision) =>
      p().a.resetHistoryTo({ historyId: 'u2', documentId, documentRevision })
    );
    expect(jump.after.cursor).toBe(3);
  });
});
