/** PEWORK-2406: old retouch Alt-clicks must not change the newly accepted photo or tool. */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { createLayerSource } from '../../../contexts/layer-utils.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { createHistoryItem } from '../../../contexts/history-utils.ts';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { DEFAULT_VIEW_STATE, viewStateRef } from '../../../contexts/view-state.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../../util/constants.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { CloneStampToolArea } from '../CloneStampToolArea.tsx';
import { HealingBrushToolArea } from '../HealingBrushToolArea.tsx';

type Tool = 'clone-stamp' | 'healing-brush';
type Payload = Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'];
const SIZE = { width: 40, height: 30 };
const FRAME = documentFrameFromSize(SIZE);
const A = 'retouch-photo-a';
const B = 'retouch-photo-b';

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
    },
  };
}

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
  owner: ReturnType<typeof useEditorWorkspace>;
};
function Harness({ kind }: { kind: Tool }) {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    editor = { store, dispatch, tool, owner };
  });
  const Area = kind === 'clone-stamp' ? CloneStampToolArea : HealingBrushToolArea;
  return (
    <Area key={`${store.documentId}:${store.documentRevision}`} className="area" overlayCtxRef={{ current: null }} />
  );
}
const live = () => editor.store.getCurrentState();
const args = () => structuredClone(editor.store.currentArgs.current);
let savedClone: (typeof lastSavedSettings)['clone-stamp'];
let savedHealing: (typeof lastSavedSettings)['healing-brush'];
let area: () => HTMLElement;
let viewport: HTMLDivElement;
function mount(kind: Tool) {
  const view = render(
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <Harness kind={kind} />
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => {
    editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) });
    editor.dispatch({ type: 'SET_TOOL_NAME', payload: kind });
  });
  act(() =>
    editor.tool.setToolArgs(
      {
        ...structuredClone(defaultSettings[kind]),
        source: { x: 4, y: 5 },
        alignedOffset: { x: 2, y: 3 },
        ...(kind === 'clone-stamp' ? { alpha: 0 } : { opacity: 0 }),
      },
      { persistSettings: false }
    )
  );
  viewport = document.createElement('div');
  viewport.getBoundingClientRect = () => new DOMRect(0, 0, SIZE.width, SIZE.height);
  for (const [key, value] of [
    ['clientWidth', SIZE.width],
    ['clientHeight', SIZE.height],
    ['offsetWidth', SIZE.width],
    ['offsetHeight', SIZE.height],
  ] as const)
    Object.defineProperty(viewport, key, { value });
  editor.store.containerRef.current = viewport;
  area = () => view.container.querySelector('.area') as HTMLElement;
}
const altClick = (target: HTMLElement) =>
  fireEvent.pointerDown(target, { button: 0, buttons: 1, pointerId: 1, clientX: 20, clientY: 15, altKey: true });

beforeEach(() => {
  savedClone = structuredClone(lastSavedSettings['clone-stamp']);
  savedHealing = structuredClone(lastSavedSettings['healing-brush']);
  viewStateRef.current = DEFAULT_VIEW_STATE;
});
afterEach(() => {
  cleanup();
  lastSavedSettings['clone-stamp'] = savedClone;
  lastSavedSettings['healing-brush'] = savedHealing;
  resetDocumentGestures();
  viewStateRef.current = DEFAULT_VIEW_STATE;
  getAssetRegistry().disposeDocument(A);
  getAssetRegistry().disposeDocument(B);
});

describe.each(['clone-stamp', 'healing-brush'] as const)('%s source choice at the accepted-photo boundary', (kind) => {
  it('accepts a current Alt-click even with zero opacity', () => {
    mount(kind);
    const history = live().history;
    const dirty = live().hasUnsavedChanges;
    act(() => altClick(area()));
    expect(args()).toMatchObject({ toolName: kind, source: { x: 20, y: 15 }, alignedOffset: null });
    expect(live().history).toBe(history);
    expect(live().hasUnsavedChanges).toBe(dirty);
  });

  it('lets the freshly rendered photo choose a source and restores the parked source on return', async () => {
    mount(kind);
    act(() => altClick(area()));
    const sourceA = args();
    act(() => {
      expect(editor.owner.addPhoto({ label: 'b.png', payload: payload(B) })).toMatchObject({ ok: true });
    });
    act(() => {
      fireEvent.pointerDown(area(), { button: 0, buttons: 1, pointerId: 1, clientX: 9, clientY: 8, altKey: true });
    });
    expect(args()).toMatchObject({ toolName: kind, source: { x: 9, y: 8 }, alignedOffset: null });
    const idA = editor.owner.workspace.getSnapshot().sessions.find((session) => session.data.documentId === A)!.id;
    await act(async () => {
      expect((await editor.owner.workspace.switchTo(idA)).ok).toBe(true);
    });
    expect(live().documentId).toBe(A);
    expect(args()).toMatchObject({ toolName: kind, source: (sourceA as { source: unknown }).source });
  });

  it.fails('does not let an old area change source after another photo is accepted', () => {
    mount(kind);
    const old = area();
    act(() => {
      expect(editor.owner.addPhoto({ label: 'b.png', payload: payload(B) })).toMatchObject({ ok: true });
      expect(live().documentId).toBe(B);
      expect(old.isConnected).toBe(true);
      const before = args();
      altClick(old);
      expect(args()).toEqual(before);
    });
  });

  it.fails('does not let an old area change source after a same-id replacement', () => {
    mount(kind);
    const old = area();
    act(() => {
      const revision = live().documentRevision;
      editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(A) });
      expect(live().documentRevision).not.toBe(revision);
      const before = args();
      altClick(old);
      expect(args()).toEqual(before);
    });
  });

  it.fails('does not use an old document frame after the accepted frame moves', () => {
    mount(kind);
    const old = area();
    act(() => {
      editor.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { documentFrame: { ...FRAME, x: 7 }, totalSize: SIZE },
          historyItem: createHistoryItem({
            layerId: 'background',
            actionName: RENAME_LAYER_ACTION,
            args: { layerName: 'moved' },
          }),
        },
      });
      expect(live().documentFrame.x).toBe(7);
      const before = args();
      altClick(old);
      expect(args()).toEqual(before);
    });
  });

  it.fails('does not publish the source if viewport measurement accepts a different photo', () => {
    mount(kind);
    const old = area();
    let changed = false;
    let afterSwitch: ReturnType<typeof args> | null = null;
    viewport.getBoundingClientRect = () => {
      if (!changed) {
        changed = true;
        editor.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(B) });
        expect(live().documentId).toBe(B);
        afterSwitch = args();
      }
      return new DOMRect(0, 0, SIZE.width, SIZE.height);
    };
    act(() => {
      altClick(old);
      expect(changed).toBe(true);
      expect(live().documentId).toBe(B);
      expect(afterSwitch).not.toBeNull();
      expect(args()).toEqual(afterSwitch);
    });
  });

  it.fails('does not publish the source if viewport measurement accepts another tool', () => {
    mount(kind);
    const old = area();
    let changed = false;
    let afterSwitch: ReturnType<typeof args> | null = null;
    viewport.getBoundingClientRect = () => {
      if (!changed) {
        changed = true;
        editor.dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' });
        expect(live().toolName).toBe('draw');
        afterSwitch = args();
      }
      return new DOMRect(0, 0, SIZE.width, SIZE.height);
    };
    act(() => {
      altClick(old);
      expect(changed).toBe(true);
      expect(live().toolName).toBe('draw');
      expect(afterSwitch).not.toBeNull();
      expect(args()).toEqual(afterSwitch);
    });
  });

  it.fails('does not let an old area change args after another tool is accepted', () => {
    mount(kind);
    const old = area();
    act(() => {
      editor.dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' });
      expect(live().toolName).toBe('draw');
      const before = args();
      altClick(old);
      expect(args()).toEqual(before);
    });
  });
});
