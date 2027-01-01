/**
 * New and the tool switch take destructive steps before their write reaches the Store. While the releases of an accepted
 * transition run the Store refuses that write, so both are refused before the first of those steps (PEWORK-1664).
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { OPEN_DOCUMENT_ACTION, SET_LAYER_OPACITY_ACTION } from '../../util/constants.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../document-gesture.ts';
import { registerFilterGalleryDraftOwner } from '../filter-gallery-draft.ts';
import { documentImportRevision, useApp } from '../useApp.ts';
import { getAssetRegistry } from '../../contexts/asset-registry.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';

const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const NEW_DOCUMENT = { color: '#ffffff', opacity: 1, size: { width: 120, height: 90 }, isBedrock: true } as const;

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, app: useApp(), selection: useSelectionHistory() };
}

function open() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  const canvas = document.createElement('canvas');
  Object.assign(canvas, size);
  const layers = {
    a: {
      ...createMockLayer({ id: 'a', order: 0, isBedrock: false, pos: frame }),
      source: { kind: 'blank' as const, color: '#ffffff', opacity: 1, isBedrock: false as const, pos: frame },
    },
  };
  act(() => {
    const { canvasRef } = result.current.store;
    canvasRef.current = canvas;
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-app',
        history: [
          { id: 'open', actionName: OPEN_DOCUMENT_ACTION, layerId: 'a', documentSource: { layers, size, frame } },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'a',
          hasImage: true,
          totalSize: size,
          documentFrame: frame,
          fileName: 'a.png',
        },
      },
    });
  });
  const live = () => result.current.store.getCurrentState();
  const switchTo = (tool: Parameters<ReturnType<typeof useApp>['goToTool']>[0]) => {
    let answer: boolean | undefined;
    act(() => {
      answer = result.current.app.goToTool(tool);
    });
    return answer;
  };
  /** Runs `work` from the synchronous release of an accepted edit. */
  const duringRelease = (work: () => void) => {
    const raster = createMockImageBitmap(3, 3);
    const close = vi.mocked(raster.close).mockImplementation(work);
    act(() => {
      result.current.store.adoptLayerBitmaps([raster]);
      result.current.dispatch({
        type: 'COMMIT_DOCUMENT_EDIT',
        payload: {
          updates: { layers: { a: { ...live().layers.a!, opacity: 0.5 } } },
          historyItem: { id: 'outer', actionName: SET_LAYER_OPACITY_ACTION, layerId: 'a', args: { opacity: 0.5 } },
        },
      });
    });
    expect(close).toHaveBeenCalledOnce();
  };
  return { app: () => result.current.app, live, canvas, switchTo, duringRelease, result };
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  vi.restoreAllMocks();
});

it('New resizes no canvas and overtakes no import when a release refuses it', () => {
  const editor = open();
  const revision = documentImportRevision();
  editor.duringRelease(() => editor.app().setBlankImage(NEW_DOCUMENT));
  expect([editor.canvas.width, editor.canvas.height]).toEqual([size.width, size.height]);
  expect(documentImportRevision()).toBe(revision);
  expect(editor.live().documentId).toBe('doc-app');

  act(() => editor.app().setBlankImage(NEW_DOCUMENT));
  expect(editor.live().documentId).not.toBe('doc-app');
  expect(editor.live().totalSize).toEqual(NEW_DOCUMENT.size);
});

describe('a tool switch refused by a release', () => {
  it('keeps the Filter Gallery draft', () => {
    const editor = open();
    expect(editor.switchTo('filter')).toBe(true);
    const discard = vi.fn();
    const unregister = registerFilterGalleryDraftOwner({ discard, preview: () => null });
    let answer: boolean | undefined;
    editor.duringRelease(() => {
      answer = editor.app().goToTool('brush');
    });
    expect(answer).toBe(false);
    expect(discard).not.toHaveBeenCalled();
    expect(editor.live().toolName).toBe('filter');

    expect(editor.switchTo('brush')).toBe(true);
    expect(discard).toHaveBeenCalledOnce();
    unregister();
  });

  it('answers false while a document gesture is open, and true for the tool already active', () => {
    const editor = open();
    expect(editor.switchTo('brush')).toBe(true);
    expect(claimDocumentGesture('rectangular-selection', 1)).toBe(true);
    const answers: unknown[] = [];
    editor.duringRelease(() => {
      answers.push(editor.app().goToTool('eraser'), editor.app().goToTool('brush'));
    });
    expect(answers).toEqual([false, true]);
    expect(editor.live().toolName).toBe('brush');
    expect(editor.switchTo('eraser')).toBe(true);
  });
});

describe('switch to a selection-unaware tool when the Store refuses the selection clear', () => {
  function seedSelection() {
    const editor = open();
    expect(editor.switchTo('rectangular-selection')).toBe(true);
    const selection = createCommittedRectangleSelection({
      id: 's',
      rect: { x1: 10, y1: 10, x2: 30, y2: 40 },
      imageSize: size,
    });
    act(() => {
      editor.result.current.selection.commitSelection(selection!, 'replace');
    });
    expect(editor.live().activeSelectionId).toBe('s');
    return editor;
  }

  it.each(['smudge', 'healing-brush'] as const)('switches to %s once the selection has cleared', (tool) => {
    const editor = seedSelection();
    const entries = editor.live().history.length;
    expect(editor.switchTo(tool)).toBe(true);
    expect(editor.live().toolName).toBe(tool);
    expect(editor.live().activeSelectionId).toBeNull();
    expect(editor.live().history).toHaveLength(entries + 1);
  });

  it.each(['smudge', 'healing-brush'] as const)(
    'stays on the selection tool, not %s, when a write in between makes the Store decline the clear',
    (tool) => {
      const editor = seedSelection();
      const registry = getAssetRegistry();
      const original = registry.beginDocumentAssetTransaction.bind(registry);
      const before = editor.live();
      let fired = false;
      const begin = vi.spyOn(registry, 'beginDocumentAssetTransaction').mockImplementation((id) => {
        const transaction = original(id);
        if (!fired && id === before.documentId) {
          fired = true;
          editor.result.current.dispatch({ type: 'SET_COLOR', payload: '#123456' });
        }
        return transaction;
      });
      let answer: boolean | undefined;
      try {
        answer = editor.switchTo(tool);
      } finally {
        begin.mockRestore();
      }
      expect(fired).toBe(true);
      expect(editor.live().color).toBe('#123456');
      expect(editor.live().history).toEqual(before.history);
      expect(editor.live().activeSelectionId).toBe('s');
      expect(editor.live().toolName).toBe('rectangular-selection');
      expect(answer).toBe(false);

      expect(editor.switchTo(tool)).toBe(true);
      expect(editor.live().toolName).toBe(tool);
      expect(editor.live().activeSelectionId).toBeNull();
      expect(editor.live().history).toHaveLength(before.history.length + 1);
    }
  );
});
