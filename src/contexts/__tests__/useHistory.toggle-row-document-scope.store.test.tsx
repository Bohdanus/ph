/**
 * PEWORK-2284: the History panel's eye button hands `toggleDisabled` a row id and nothing else, so the command acts on
 * whatever document holds that id when it runs. A click meant for one photo can switch a step off in another one.
 *
 * `it.fails` marks what the command does not do yet: it passes while the defect is there and fails once it is fixed,
 * when it becomes an ordinary test. The other tests are controls that must hold before and after the fix. A stale click
 * is the eye button's own handler, kept from an earlier render, so a fix may bind the intent in any shape it likes.
 *
 * The two photos share their row ids on purpose. `createHistoryItem` gives every row a new uuid, so this is a
 * controlled collision and not a reported live bug.
 *
 * Replaced: the raster draw, and `useLayers`, whose only use in `useHistory` is committing a live Text draft.
 */
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HistoryTab from '../../components/SidebarRight/HistoryTab.tsx';
import * as renderer from '../layer-renderer.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';

const text = vi.hoisted(() => ({ flush: (): string | null => 'committed', calls: 0 }));
vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({
    commitDirtyTool: () => {
      text.calls += 1;
      return text.flush();
    },
  }),
}));

const size = { width: 8, height: 8 };
const frame = { x: 0, y: 0, ...size };

const layer = (opacity: number): Layer => ({
  id: 'L',
  name: 'L',
  isBedrock: true,
  bitmap: null,
  tmpCanvas: null,
  visible: true,
  opacity,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: frame,
  presentationBounds: null,
  operations: [],
  source: { kind: 'blank', color: '#ffffff', opacity: 1, size, isBedrock: true },
});

/** Both photos have rows `open`, `r1`, `r2`; each row sets its own opacity, so a switched-off row shows in the layer. */
const PHOTOS = { A: [0.9, 0.8], B: [0.4, 0.3] } as const;
type Photo = keyof typeof PHOTOS;

const rowsOf = (photo: Photo): HistoryItem[] => [
  {
    id: 'open',
    layerId: 'L',
    actionName: OPEN_DOCUMENT_ACTION,
    documentSource: { layers: { L: layer(1) }, size, frame },
  },
  { id: 'r1', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: PHOTOS[photo][0] } },
  { id: 'r2', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: PHOTOS[photo][1] } },
];

function mount() {
  function useProbe() {
    const [store, dispatch] = useStore();
    return { store, dispatch, history: useHistory() };
  }
  let api!: ReturnType<typeof useProbe>;
  function Probe() {
    const probe = useProbe();
    useLayoutEffect(() => {
      api = probe;
    });
    return <canvas ref={probe.store.canvasRef} />;
  }
  const view = render(
    <StoreProvider>
      <Probe />
      <HistoryTab />
    </StoreProvider>
  );
  const open = (photo: Photo) =>
    act(() =>
      api.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: photo,
          history: rowsOf(photo),
          historyIndex: 2,
          updates: {
            layers: { L: layer(PHOTOS[photo][1]) },
            totalSize: size,
            documentFrame: frame,
            activeLayerId: 'L',
          },
        },
      })
    );
  const eye = (rowId: string) =>
    view.container.querySelector<HTMLButtonElement>(`li[data-history-id="${rowId}"] button`)!;
  return { api: () => api, open, eye };
}
type Panel = ReturnType<typeof mount>;

const state = (panel: Panel) => {
  const s = panel.api().store.getCurrentState();
  return {
    photo: s.documentId,
    cursor: s.historyIndex,
    branch: s.branchRevision ?? 0,
    off: s.history.filter((row) => row.disabled).map((row) => row.id),
    rows: s.history.map((row) => row.id),
    opacity: s.layers.L!.opacity,
  };
};

const click = (panel: Panel, rowId: string) =>
  act(async () => {
    panel.eye(rowId).click();
  });

/** The eye button's handler as this render made it: what a click delivered late still carries. */
function keptEye(panel: Panel, rowId: string) {
  const node = panel.eye(rowId);
  const key = Object.keys(node).find((name) => name.startsWith('__reactProps$'))!;
  const { onClick } = (node as unknown as Record<string, { onClick: (event: unknown) => void }>)[key]!;
  return () => act(async () => onClick({ stopPropagation: () => undefined }));
}

/** A Text draft still open over the current photo, which navigation commits first. */
function armDraft(panel: Panel, commit: () => void) {
  const { api } = panel;
  act(() => api().dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
  const args = api().store.currentArgs!;
  args.current = { toolName: 'text', text: 'draft', rect: { x: 0, y: 0, width: 4, height: 4 } } as never;
  text.flush = () => {
    args.current = null as never;
    commit();
    return 'committed';
  };
}

let draws: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  text.calls = 0;
  text.flush = () => 'committed';
  draws = vi.spyOn(renderer, 'drawLayersToCanvas').mockReturnValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('History eye button: controls', () => {
  it('switches off only the clicked row of the photo shown, and on again', async () => {
    const panel = mount();
    panel.open('A');

    await click(panel, 'r2');
    expect(state(panel)).toMatchObject({ photo: 'A', off: ['r2'], branch: 1, cursor: 2, opacity: 0.9 });

    await click(panel, 'r2');
    expect(state(panel)).toMatchObject({ off: [], branch: 2, cursor: 2, opacity: 0.8 });
  });

  it('after another photo is shown, a fresh click acts on that photo alone', async () => {
    const panel = mount();
    panel.open('A');
    panel.open('B');

    await click(panel, 'r2');

    expect(state(panel)).toMatchObject({ photo: 'B', off: ['r2'], branch: 1, opacity: 0.4 });
    panel.open('A');
    expect(state(panel)).toMatchObject({ off: [], opacity: 0.8 });
  });

  it('Undo and Redo still move one row with a step switched off', async () => {
    const panel = mount();
    panel.open('A');
    await click(panel, 'r1');

    await act(async () => panel.api().history.undo());
    expect(state(panel)).toMatchObject({ off: ['r1'], cursor: 1, opacity: 1 });

    await act(async () => panel.api().history.redo());
    expect(state(panel)).toMatchObject({ off: ['r1'], cursor: 2, opacity: 0.8 });
  });

  it('a kept click for a row the shown photo does not have changes nothing', async () => {
    const panel = mount();
    panel.open('A');
    const late = keptEye(panel, 'r2');
    act(() =>
      panel.api().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'C',
          history: rowsOf('B').slice(0, 2),
          historyIndex: 1,
          updates: { layers: { L: layer(0.4) }, totalSize: size, documentFrame: frame, activeLayerId: 'L' },
        },
      })
    );
    const before = state(panel);

    await late();

    expect(state(panel)).toEqual(before);
    expect(draws).not.toHaveBeenCalled();
  });

  it('refuses the opening row without drawing or committing a draft', async () => {
    const panel = mount();
    panel.open('A');
    armDraft(panel, () => undefined);
    const before = state(panel);

    await click(panel, 'open');

    expect(state(panel)).toEqual(before);
    expect(draws).not.toHaveBeenCalled();
    expect(text.calls).toBe(0);
  });

  it('a draft committed into the same photo does not stop the clicked row being switched', async () => {
    const panel = mount();
    panel.open('A');
    const revision = panel.api().store.getCurrentState().documentRevision;
    armDraft(panel, () => {
      const s = panel.api().store.getCurrentState();
      // An append, as a Text commit makes it: the photo and its revision stay the ones the click was for.
      panel.api().dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: s.layers },
          historyItem: { id: 'r3', layerId: 'L', actionName: SET_LAYER_OPACITY_ACTION, args: { opacity: 0.7 } },
        },
      });
    });

    await click(panel, 'r1');

    expect(text.calls).toBe(1);
    expect(state(panel)).toMatchObject({ photo: 'A', off: ['r1'], rows: ['open', 'r1', 'r2', 'r3'] });
    expect(panel.api().store.getCurrentState().documentRevision).toBe(revision);
  });
});

describe('History eye button: a click meant for a state that is gone', () => {
  it.fails('(open defect) a click kept from photo A changes nothing once photo B is shown', async () => {
    const panel = mount();
    panel.open('A');
    const late = keptEye(panel, 'r2');
    panel.open('B');
    const before = state(panel);

    await late();

    expect(state(panel)).toEqual(before);
    expect(draws).not.toHaveBeenCalled();
  });

  it.fails('(open defect) a click kept from an earlier revision of the same photo changes nothing', async () => {
    const panel = mount();
    panel.open('A');
    const revision = panel.api().store.getCurrentState().documentRevision;
    const late = keptEye(panel, 'r2');
    panel.open('A');
    expect(panel.api().store.getCurrentState().documentRevision).not.toBe(revision);
    const before = state(panel);

    await late();

    expect(state(panel)).toEqual(before);
    expect(draws).not.toHaveBeenCalled();
  });

  it.fails('(open defect) a stale click does not commit the draft open over another photo', async () => {
    const panel = mount();
    panel.open('A');
    const late = keptEye(panel, 'r2');
    panel.open('B');
    armDraft(panel, () => undefined);

    await late();

    expect(text.calls).toBe(0);
  });

  it.fails('(open defect) a draft commit that shows another photo stops the command there', async () => {
    const panel = mount();
    panel.open('A');
    armDraft(panel, () => {
      panel.api().dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'B',
          history: rowsOf('B'),
          historyIndex: 2,
          updates: { layers: { L: layer(0.3) }, totalSize: size, documentFrame: frame, activeLayerId: 'L' },
        },
      });
    });

    await click(panel, 'r2');

    expect(text.calls).toBe(1);
    expect(state(panel)).toMatchObject({ photo: 'B', off: [], branch: 0, opacity: 0.3 });
    expect(draws).not.toHaveBeenCalled();
  });
});
