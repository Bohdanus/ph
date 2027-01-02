/**
 * PEWORK-2189: Clear on the Ruler and Color Sampler bars removes only the marks of the photo the bar was drawn for.
 *
 * The seam is deterministic: inside one `act` the Store or the marks change while the old button is still wired to what the bar
 * last drew. The Store, the Workspace and both measurement stores are the real ones; only the tool arguments, the viewport
 * rectangle and the canvas are controlled.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { useEditorWorkspace, WorkspaceProvider } from '../../../contexts/WorkspaceContext.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createHistoryItem } from '../../../contexts/history-utils.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../../contexts/view-state.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../../util/constants.ts';
import {
  addColorSampler,
  captureColorSamplers,
  resetColorSamplersForTest,
  restoreColorSamplers,
} from '../../../tools/color-sampler-store.ts';
import {
  captureRulerMeasurement,
  resetRulerMeasurementForTest,
  restoreRulerMeasurement,
  setRulerMeasurement,
} from '../../../tools/ruler-measurement-store.ts';
import ColorSampler from '../ColorSampler/ColorSampler.tsx';
import Ruler from '../Ruler/Ruler.tsx';

const mode = vi.hoisted(() => ({ toolName: 'color-sampler' }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    getToolArgs: (name: string) => (name === mode.toolName ? { sampleSize: 1 } : null),
    patchToolArgs: vi.fn(),
  }),
}));

type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];

const SIZE = { width: 40, height: 30 };
const FRAME = documentFrameFromSize(SIZE);
const A = 'annotated-a';
const B = 'annotated-b';

function payload(id: string): Payload {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: { ...SIZE, close: vi.fn() } as unknown as ImageBitmap,
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId: id,
    history: [
      {
        id: `open-${id}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
      selectionDraft: { status: 'idle' },
      selectionCleared: null,
    },
  };
}

type Mine = 'mine' | 'theirs';
const BARS = [
  {
    tool: 'color-sampler',
    button: 'color-sampler-clear',
    mark: (whose: Mine) => {
      addColorSampler(whose === 'mine' ? { x: 5, y: 5 } : { x: 9, y: 9 }, whose === 'mine' ? '#ff0000' : '#0000ff');
    },
    marks: () => captureColorSamplers().samplers.map((sampler) => sampler.color),
    expected: (whose: Mine) => [whose === 'mine' ? '#ff0000' : '#0000ff'],
    none: [] as unknown,
    capture: captureColorSamplers,
    restore: restoreColorSamplers as (snapshot: never) => void,
  },
  {
    tool: 'ruler',
    button: 'ruler-clear',
    mark: (whose: Mine) => {
      setRulerMeasurement({ start: { x: 0, y: 0 }, end: { x: whose === 'mine' ? 10 : 20, y: 0 } });
    },
    marks: () => captureRulerMeasurement().measurement?.end.x ?? null,
    expected: (whose: Mine) => (whose === 'mine' ? 10 : 20),
    none: null as unknown,
    capture: captureRulerMeasurement,
    restore: restoreRulerMeasurement as (snapshot: never) => void,
  },
] as const;

let editor: { store: ReturnType<typeof useStore>[0]; dispatch: ReturnType<typeof useStore>[1] };
let owner: ReturnType<typeof useEditorWorkspace>;
let container: HTMLElement;

function Harness() {
  const [store, dispatch] = useStore();
  const workspace = useEditorWorkspace();
  useLayoutEffect(() => {
    editor = { store, dispatch };
    owner = workspace;
  });
  return (
    <>
      <ColorSampler />
      <Ruler />
    </>
  );
}

const live = () => editor.store.getCurrentState();
const documentState = () => {
  const state = live();
  return {
    documentId: state.documentId,
    history: state.history.map((item) => item.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
  };
};

function mount() {
  ({ container } = render(
    <StoreProvider>
      <WorkspaceProvider>
        <Harness />
      </WorkspaceProvider>
    </StoreProvider>
  ));
  act(() => editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) }));
  const canvas = document.createElement('canvas');
  editor.store.canvasRef.current = canvas;
  const viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, SIZE.width, SIZE.height);
  Object.defineProperty(viewport, 'clientWidth', { value: SIZE.width });
  Object.defineProperty(viewport, 'clientHeight', { value: SIZE.height });
  editor.store.containerRef.current = viewport;
}

const button = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement;

async function switchTo(documentId: string) {
  const session = owner.workspace.getSnapshot().sessions.find((entry) => entry.data.documentId === documentId)!;
  await act(async () => {
    expect((await owner.workspace.switchTo(session.id)).ok).toBe(true);
  });
}

function reset() {
  resetColorSamplersForTest();
  resetRulerMeasurementForTest();
  viewStateRef.current = DEFAULT_VIEW_STATE;
}

beforeEach(reset);

afterEach(() => {
  cleanup();
  reset();
  getAssetRegistry().disposeDocument(A);
  getAssetRegistry().disposeDocument(B);
});

describe.each(BARS)('Clear on the $tool bar', ({ tool, button: id, mark, marks, expected, none, capture, restore }) => {
  beforeEach(() => {
    mode.toolName = tool;
    mount();
    act(() => mark('mine'));
  });

  it("removes the photo's own marks and leaves its document alone", () => {
    const before = documentState();
    act(() => {
      fireEvent.click(button(id));
    });
    expect(marks()).toEqual(none);
    expect(documentState()).toEqual(before);
    expect(button(id).disabled).toBe(true);
  });

  it('keeps the marks of a photo accepted before the bar was redrawn, and those of the photo left behind', async () => {
    const old = button(id);
    act(() => {
      expect(owner.addPhoto({ label: 'b.png', payload: payload(B) })).toMatchObject({ ok: true });
      mark('theirs');
      fireEvent.click(old);
      expect(marks()).toEqual(expected('theirs'));
    });

    await switchTo(A);
    expect(marks()).toEqual(expected('mine'));
    act(() => {
      fireEvent.click(button(id));
    });
    expect(marks()).toEqual(none);
  });

  it('refuses when only the accepted frame moved', () => {
    const old = button(id);
    act(() => {
      editor.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { documentFrame: { ...FRAME, x: 2 }, totalSize: SIZE },
          historyItem: createHistoryItem({
            layerId: 'background',
            actionName: RENAME_LAYER_ACTION,
            args: { layerName: 'moved' },
          }),
        },
      });
      fireEvent.click(old);
      expect(marks()).toEqual(expected('mine'));
    });
  });

  it('refuses a click drawn for an earlier activation of the same marks, then serves the next one', () => {
    const old = button(id);
    act(() => {
      const mine = capture();
      restore(undefined as never);
      mark('theirs');
      restore(mine as never);
      fireEvent.click(old);
      expect(marks()).toEqual(expected('mine'));
    });

    act(() => {
      fireEvent.click(button(id));
    });
    expect(marks()).toEqual(none);
  });

  it('is not left dead by marks restored unchanged: the next click clears them', () => {
    act(() => restore(capture() as never));
    act(() => {
      fireEvent.click(button(id));
    });
    expect(marks()).toEqual(expected('mine'));
    act(() => {
      fireEvent.click(button(id));
    });
    expect(marks()).toEqual(none);
  });
});
