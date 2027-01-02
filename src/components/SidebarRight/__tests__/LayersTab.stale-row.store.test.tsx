/**
 * A layer row, and a callback made from it, outlive their layer or their document until React renders again. A choice made
 * from one is refused before a text draft is committed, the tool is switched or its options are loaded, and what is loaded
 * for an accepted choice is read from the layer as the Store holds it (PEWORK-2154).
 *
 * The stale schedules are made with one `act`: the real Store accepts the removal or the replacement, and the event reaches
 * the row that is still on screen.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createElement, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { SaveDialogLiveStoreBridge } from '@/contexts/save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '@/contexts/StoreContext.tsx';
import { FileProvider } from '@/contexts/useFile.tsx';
import { useLayers } from '@/contexts/useLayer.ts';
import { resetDocumentGestures } from '@/hooks/document-gesture.ts';
import { defaultSettings } from '@/tools/settings.ts';
import { OPEN_DOCUMENT_ACTION } from '@/util/constants.ts';
import { MobileLayersDrawer } from '@/components/Mobile/MobileLayersDrawer.tsx';
import type { Layer, LayersRecord } from '@/contexts/layer-types.ts';
import LayersTab from '../LayersTab.tsx';

vi.mock('@/contexts/image-load-save-utils.ts', () => ({
  downloadBlob: vi.fn(),
  loadDocumentFile: vi.fn(),
  saveImageToDisk: vi.fn(),
}));
vi.mock('@/contexts/psd-utils.ts', () => ({ savePsd: vi.fn() }));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

const tool = vi.hoisted(() => ({ args: {} as Record<string, unknown>, set: vi.fn(), focus: vi.fn() }));
vi.mock('@/contexts/useCurrentTool.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/contexts/useCurrentTool.tsx')>()),
  useCurrentTool: () => ({
    toolArgs: tool.args,
    getToolArgs: () => tool.args,
    setToolArgs: tool.set,
    requestTextEditFocus: tool.focus,
  }),
}));

const switchTool = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useApp.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/hooks/useApp.ts')>();
  return {
    ...real,
    useApp: () => {
      const app = real.useApp();
      return {
        ...app,
        goToTool: (...args: Parameters<typeof app.goToTool>) => {
          switchTool(...args);
          return app.goToTool(...args);
        },
      };
    },
  };
});

const draftCommit = vi.hoisted(() => vi.fn());
vi.mock('@/contexts/useLayer.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/contexts/useLayer.ts')>();
  return {
    ...real,
    useLayers: () => {
      const layers = real.useLayers();
      return {
        ...layers,
        commitDirtyTool: (...args: Parameters<typeof layers.commitDirtyTool>) => {
          draftCommit();
          return layers.commitDirtyTool(...args);
        },
      };
    },
  };
});

const size = { width: 80, height: 60 };
const frame = { x: 0, y: 0, ...size };
const rect = { x1: 0, y1: 0, x2: 80, y2: 60 };

let editor: {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
};
function Harness({ mobile }: { mobile: boolean }) {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useEffect(() => {
    editor = { store, dispatch, layers };
  });
  return mobile ? <MobileLayersDrawer isOpen onClose={() => undefined} /> : <LayersTab />;
}

const live = () => editor.store.getCurrentState();

const toolLayer = (id: string, order: number, args: object) =>
  ({
    ...createMockLayer({ id, name: id, order, isBedrock: false, pos: frame }),
    source: { kind: 'tool' as const, args: args as never },
  }) as unknown as Layer;

const shape = (id: string, order: number, color: string) =>
  toolLayer(id, order, { ...defaultSettings.shape, toolName: 'shape', color, rect });
const textLayer = (id: string, order: number, text: string) =>
  toolLayer(id, order, { ...defaultSettings.text, toolName: 'text', text, rect });

const twoShapes = (): LayersRecord => ({ a: shape('a', 0, '#ff0000'), b: shape('b', 1, '#0000ff') });
const shapeAndText = (): LayersRecord => ({ a: shape('a', 0, '#ff0000'), b: textLayer('b', 1, 'words') });

const draftOnA = () => ({ toolName: 'text', rect, editingLayerId: 'a', text: 'draft' });

function load(documentId: string, layers: LayersRecord) {
  editor.dispatch({
    type: 'REPLACE_DOCUMENT',
    payload: {
      documentId,
      history: [
        {
          id: `${documentId}-open`,
          actionName: OPEN_DOCUMENT_ACTION,
          layerId: 'a',
          documentSource: { layers, size, frame },
        },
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
}

function open(layers: LayersRecord = twoShapes(), mobile = false) {
  render(
    createElement(
      FileProvider,
      null,
      createElement(StoreProvider, null, createElement(SaveDialogLiveStoreBridge), createElement(Harness, { mobile }))
    )
  );
  act(() => load('doc-first', layers));
}

const desktopName = (name: string) => screen.getByText(name, { selector: '[data-testid="layer-name"]' });
const thumbnail = (name: string) =>
  desktopName(name).closest('li')!.querySelector<HTMLElement>('[data-testid="layer-thumbnail"]')!;
const rowContent = (name: string) =>
  desktopName(name).closest('li')!.querySelector<HTMLElement>('[data-testid="layer-row-content"]')!;
const mobileName = (name: string) => screen.getByRole('button', { name });

/** Every way a row of the desktop panel chooses its layer. */
const GESTURES = [
  ['a click on the row', rowContent, (node: HTMLElement) => fireEvent.click(node)],
  ['a click on the name', desktopName, (node: HTMLElement) => fireEvent.click(node)],
  ['Enter on the name', desktopName, (node: HTMLElement) => fireEvent.keyDown(node, { key: 'Enter' })],
  ['Space on the name', desktopName, (node: HTMLElement) => fireEvent.keyDown(node, { key: ' ' })],
  [
    'a tap on the row',
    rowContent,
    (node: HTMLElement) => {
      fireEvent.pointerDown(node, { pointerType: 'touch', pointerId: 7, isPrimary: true });
      fireEvent.pointerUp(node, { pointerType: 'touch', pointerId: 7, isPrimary: true });
      fireEvent.click(node, { detail: 1 });
    },
  ],
] as const;

/** What makes a row on screen stale, within the same `act` as the event on it. */
const STALE = [
  ['its layer was removed', () => editor.layers.removeLayer('b'), 'doc-first'],
  [
    'the document was replaced',
    () => load('doc-next', { c: shape('c', 0, '#00ff00'), a: shape('a', 1, '#111111') }),
    'doc-next',
  ],
  [
    'the document was replaced by one with the same layer ids',
    () => load('doc-next', { a: shape('a', 0, '#111111'), b: shape('b', 1, '#00ff00') }),
    'doc-next',
  ],
] as const;

/** Makes the row stale, uses it, and proves that nothing was accepted on the way. */
function useStaleRow(node: HTMLElement, makeStale: () => void, documentId: string, use: () => void) {
  act(() => {
    makeStale();
    expect(live().documentId).toBe(documentId);
    expect(node.isConnected).toBe(true);
    const before = live();
    const activeLayerId = before.activeLayerId;
    use();
    expect(live().activeLayerId).toBe(activeLayerId);
    expect(live().history).toBe(before.history);
    expect(live().layers).toBe(before.layers);
    expect(live().hasUnsavedChanges).toBe(before.hasUnsavedChanges);
    expect(draftCommit).not.toHaveBeenCalled();
    expect(switchTool).not.toHaveBeenCalled();
    expect(tool.set).not.toHaveBeenCalled();
    expect(tool.focus).not.toHaveBeenCalled();
  });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  tool.args = { toolName: 'shape' };
});

afterEach(() => {
  cleanup();
  resetDocumentGestures();
  tool.set.mockReset();
  tool.focus.mockReset();
  draftCommit.mockReset();
  switchTool.mockReset();
  vi.restoreAllMocks();
});

describe.each(STALE)('a stale row after %s', (_, makeStale, documentId) => {
  it.each(GESTURES)('takes nothing from %s', (__, find, use) => {
    open();
    const node = find('b');
    useStaleRow(node, makeStale, documentId, () => use(node));
  });

  it.each(GESTURES)('commits no text draft on %s', (__, find, use) => {
    tool.args = draftOnA();
    open();
    const node = find('b');
    useStaleRow(node, makeStale, documentId, () => use(node));
  });

  it('switches no tool on a double-click on the thumbnail of a text layer', () => {
    open(shapeAndText());
    const node = thumbnail('b');
    useStaleRow(node, makeStale, documentId, () => fireEvent.doubleClick(node));
  });

  it('commits no text draft on a double-click on the thumbnail of a text layer', () => {
    tool.args = draftOnA();
    open(shapeAndText());
    const node = thumbnail('b');
    useStaleRow(node, makeStale, documentId, () => fireEvent.doubleClick(node));
  });

  it('commits no text draft from the touch drawer', () => {
    tool.args = draftOnA();
    open(twoShapes(), true);
    const node = mobileName('b');
    useStaleRow(node, makeStale, documentId, () => fireEvent.click(node));
  });

  it('is refused by a saved setActiveLayer', () => {
    open();
    const saved = editor.layers.setActiveLayer;
    act(() => {
      makeStale();
      const { activeLayerId } = live();
      expect(saved('b')).toBe(false);
      expect(live().activeLayerId).toBe(activeLayerId);
    });
  });
});

describe('a saved setActiveLayer', () => {
  it('accepts the active layer, another layer and no layer of its document', () => {
    open();
    act(() => {
      const { setActiveLayer } = editor.layers;
      expect(setActiveLayer('a')).toBe(true);
      expect(setActiveLayer('b')).toBe(true);
      expect(live().activeLayerId).toBe('b');
      expect(setActiveLayer(null)).toBe(true);
      expect(live().activeLayerId).toBeNull();
    });
  });

  it('is still accepted after an edit of the same document', () => {
    open();
    const saved = editor.layers.setActiveLayer;
    act(() => editor.layers.removeLayer('a'));
    act(() => expect(saved('b')).toBe(true));
    expect(live().activeLayerId).toBe('b');
  });

  it('is refused for an id only the prototype of the layers has', () => {
    open();
    act(() => expect(editor.layers.setActiveLayer('toString')).toBe(false));
    expect(live().activeLayerId).toBe('a');
  });

  it('cannot choose no layer in a document it was not made for', () => {
    open();
    const saved = editor.layers.setActiveLayer;
    act(() => load('doc-next', twoShapes()));
    act(() => expect(saved(null)).toBe(false));
    expect(live().activeLayerId).toBe('a');
  });

  it('is refused once its editor has gone', () => {
    open();
    const saved = editor.layers.setActiveLayer;
    cleanup();
    expect(saved('b')).toBe(false);
  });
});

describe('a row whose layer is there', () => {
  it.each(GESTURES)('is chosen by %s and lends its options to the tool', (_, find, use) => {
    open();
    use(find('b'));
    expect(live().activeLayerId).toBe('b');
    expect(tool.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: '#0000ff' }));
  });

  it('is chosen after a refusal, from the row rendered since', () => {
    open();
    const old = desktopName('b');
    act(() => {
      load('doc-next', { a: shape('a', 0, '#111111'), b: shape('b', 1, '#00ff00') });
      fireEvent.click(old);
    });
    fireEvent.click(desktopName('b'));
    expect(live().activeLayerId).toBe('b');
    expect(tool.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: '#00ff00' }));
  });

  it('lends the options the layer has now, not the ones it was rendered with', () => {
    open();
    const node = rowContent('b');
    act(() => {
      editor.dispatch({ type: 'SET_LAYERS', payload: { ...live().layers, b: shape('b', 1, '#00ff00') } });
      fireEvent.click(node);
    });
    expect(tool.set).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ color: '#00ff00' }));
  });

  it('opens the text the layer has now on a thumbnail double-click', () => {
    open(shapeAndText());
    const node = thumbnail('b');
    act(() => {
      editor.dispatch({ type: 'SET_LAYERS', payload: { ...live().layers, b: textLayer('b', 1, 'newer words') } });
      fireEvent.doubleClick(node);
    });
    expect(tool.set).toHaveBeenLastCalledWith(expect.objectContaining({ editingLayerId: 'b', text: 'newer words' }));
  });

  it('hydrates a retained text row against the accepted frame after Canvas Size', () => {
    tool.args = { toolName: 'text' };
    open(shapeAndText());
    const node = rowContent('b');
    act(() => {
      expect(editor.layers.applyCanvasSize({ width: 68, height: 74 }, 'right')).toBe(true);
      expect(live().documentFrame).toEqual({ x: 12, y: -7, width: 68, height: 74 });
      fireEvent.click(node);
    });
    expect(tool.set).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        editingLayerId: 'b',
        rect: { x1: -12, y1: 7, x2: 68, y2: 67 },
      })
    );
  });

  it('enters text from a retained thumbnail using the accepted frame after Canvas Size', () => {
    open(shapeAndText());
    const node = thumbnail('b');
    act(() => {
      expect(editor.layers.applyCanvasSize({ width: 68, height: 74 }, 'right')).toBe(true);
      expect(live().documentFrame).toEqual({ x: 12, y: -7, width: 68, height: 74 });
      fireEvent.doubleClick(node);
    });
    expect(tool.set).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        editingLayerId: 'b',
        rect: { x1: -12, y1: 7, x2: 68, y2: 67 },
      })
    );
  });

  it('commits an open draft once and is chosen', () => {
    tool.args = draftOnA();
    open();
    fireEvent.click(desktopName('b'));
    expect(draftCommit).toHaveBeenCalledOnce();
    expect(live().activeLayerId).toBe('b');
  });

  it('enters its text from a thumbnail double-click', () => {
    open(shapeAndText());
    fireEvent.doubleClick(thumbnail('b'));
    expect(switchTool).toHaveBeenCalledWith('text');
    expect(live().activeLayerId).toBe('b');
    expect(tool.set).toHaveBeenLastCalledWith(expect.objectContaining({ editingLayerId: 'b', text: 'words' }));
    expect(tool.focus).toHaveBeenCalledWith({ kind: 'select-all', layerId: 'b' });
  });

  it('commits an open draft once and is chosen from the touch drawer', () => {
    tool.args = draftOnA();
    open(twoShapes(), true);
    fireEvent.click(mobileName('b'));
    expect(draftCommit).toHaveBeenCalledOnce();
    expect(live().activeLayerId).toBe('b');
  });
});
