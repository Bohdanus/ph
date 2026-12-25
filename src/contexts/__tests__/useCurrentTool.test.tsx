import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolArgs } from '../tool-types.ts';
import type { Layer } from '../layer-types.ts';
import type { HistoryItem } from '../history-types.ts';
import {
  OPEN_DOCUMENT_ACTION,
  REPLACE_LAYER_SOURCE_ACTION,
  RENAME_LAYER_ACTION,
  SET_DOCUMENT_FRAME_ACTION,
} from '../../util/constants.ts';
import { CurrentToolProvider, useCurrentTool } from '../useCurrentTool.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';
import { scheduleExplicitToolSettingsStorageWrite } from '../../util/tool-settings-storage.ts';
import { saveTextToolPreferences } from '../../util/settings.ts';

const {
  lastSavedSettings,
  seedDrawSettings,
  seedBrushSettings,
  seedShapeSettings,
  seedTextSettings,
  seedCropSettings,
  savedDrawPerPen,
  seedDrawPresets,
} = vi.hoisted(() => {
  const makeSeedDrawSettings = () => ({
    toolName: 'draw',
    penType: 'pen',
    lineWidth: 5,
    alpha: 1,
    color: '#000000',
    lineDash: null,
  });

  const makeSeedDrawPresets = () => ({
    pen: { alpha: 1, lineWidth: 5, lineDash: null },
    'pen-dashed': { alpha: 1, lineWidth: 5, lineDash: [5, 30] },
    spray: { alpha: 0.5, lineWidth: 100, lineDash: null, flow: 50 },
  });

  const makeSeedBrushSettings = () => ({
    ...makeSeedDrawSettings(),
    toolName: 'brush',
    smoothing: 10,
    blendMode: 'source-over',
  });

  const makeSeedShapeSettings = () => ({
    toolName: 'shape',
    figure: 'rectangle',
    alpha: 1,
    color: '#000000',
    backgroundColor: '#ffffff',
    hasFill: false,
    lineWidth: 5,
    lineDash: null,
  });

  const makeSeedCropSettings = () => ({
    toolName: 'crop',
    aspectRatio: null,
    useOriginalAspectRatio: false,
    overlayType: 'ruleOfThirds',
    overlayOrientation: 0,
    overlayVisibility: 'always',
    gridDivisions: 10,
  });

  const makeSeedTextSettings = () => ({
    toolName: 'text',
    text: 'Hello',
    fontSize: 64,
    color: '#000000',
    lineHeight: 1.1,
    rect: null,
    bold: false,
    italic: false,
    fontFamily: 'Arial',
    align: 'left',
  });

  return {
    seedDrawSettings: makeSeedDrawSettings,
    seedBrushSettings: makeSeedBrushSettings,
    seedDrawPresets: makeSeedDrawPresets,
    seedShapeSettings: makeSeedShapeSettings,
    seedTextSettings: makeSeedTextSettings,
    seedCropSettings: makeSeedCropSettings,
    savedDrawPerPen: makeSeedDrawPresets(),
    lastSavedSettings: {
      draw: makeSeedDrawSettings(),
      brush: makeSeedBrushSettings(),
      shape: makeSeedShapeSettings(),
      text: makeSeedTextSettings(),
      crop: makeSeedCropSettings(),
      // A document replacement moves these two tools' sampling anchors out of the session.
      'clone-stamp': { toolName: 'clone-stamp', source: null, alignedOffset: null },
      'healing-brush': { toolName: 'healing-brush', source: null, alignedOffset: null },
    },
  };
});

const { saveLastSettingsMock } = vi.hoisted(() => ({ saveLastSettingsMock: vi.fn() }));
const { replayDurableDocumentMock } = vi.hoisted(() => ({ replayDurableDocumentMock: vi.fn() }));

vi.mock('../durable-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../durable-replay.ts')>();
  return {
    ...actual,
    replayDurableDocument: (...args: Parameters<typeof actual.replayDurableDocument>) => {
      replayDurableDocumentMock(...args);
      return actual.replayDurableDocument(...args);
    },
  };
});

type EditableTestToolLayerSource = {
  kind: 'tool';
  args: ToolArgs;
  pos: Layer['pos'];
  isBedrock: false;
};

vi.mock('../../tools/settings.ts', () => ({ lastSavedSettings, savedDrawPerPen }));

vi.mock('../../util/tool-settings-storage.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/tool-settings-storage.ts')>();
  return {
    ...actual,
    hydrateToolSettingsFromStorage: vi.fn(),
    scheduleExplicitToolSettingsStorageWrite: vi.fn(),
    scheduleToolSettingsStorageWrite: vi.fn(),
  };
});

vi.mock('../../util/settings.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/settings.ts')>();
  return {
    ...actual,
    // Record the raw commit and then delegate to the real persistence layer, so the
    // spy still proves what the provider passed while the settings store receives it.
    saveLastSettings: (args: ToolArgs) => {
      saveLastSettingsMock(args);
      return actual.saveLastSettings(args);
    },
  };
});

const shapeArgs = {
  toolName: 'shape',
  alpha: 1,
  color: '#000000',
  backgroundColor: '#ffffff',
  hasFill: false,
  lineWidth: 5,
  lineDash: null,
} as const;

function wrapper({ children }: { children: ReactNode }) {
  return (
    <StoreProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </StoreProvider>
  );
}

function renderWithProviders() {
  return renderHook(() => useCurrentTool(), { wrapper });
}

function renderWithStore() {
  return renderHook(() => ({ tool: useCurrentTool(), store: useStore() }), { wrapper });
}

function renderWithHistory() {
  return renderHook(() => ({ tool: useCurrentTool(), store: useStore(), history: useHistory(), layers: useLayers() }), {
    wrapper,
  });
}

/**
 * `CurrentToolProvider` only exposes args for the tool the store currently has
 * selected, so shape assertions must select `shape` in the store first.
 */
function renderForShape() {
  const rendered = renderWithStore();
  act(() => {
    rendered.result.current.store[1]({ type: 'SET_TOOL_NAME', payload: 'shape' });
  });
  return rendered;
}

describe('useCurrentTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // `lastSavedSettings` is mutable module state that the real `saveLastSettings`
    // now writes into, so restore every seed before each test instead of trusting
    // test order.
    lastSavedSettings.draw = seedDrawSettings();
    lastSavedSettings.brush = seedBrushSettings();
    lastSavedSettings.shape = seedShapeSettings();
    lastSavedSettings.text = seedTextSettings();
    lastSavedSettings.crop = seedCropSettings();
    Object.assign(savedDrawPerPen, seedDrawPresets());
  });

  it('throws when used outside CurrentToolProvider', () => {
    expect(() => renderHook(() => useCurrentTool())).toThrow(
      'useCurrentTool must be used within a CurrentToolProvider'
    );
  });

  it('returns initial toolArgs from lastSavedSettings', () => {
    const { result } = renderWithProviders();
    expect(result.current.toolArgs.toolName).toBe('draw');
    expect(result.current.getToolArgs('draw')).toMatchObject({ penType: 'pen', lineWidth: 5 });
  });

  it('delivers one-shot Text focus requests and only consumes the matching request id', () => {
    const { result } = renderWithProviders();
    const firstTarget = { kind: 'select-all' as const, layerId: 'text-1' };
    const secondTarget = { kind: 'point' as const, layerId: 'text-2', clientX: 40, clientY: 60 };

    act(() => {
      result.current.requestTextEditFocus(firstTarget);
    });
    const firstRequest = result.current.textEditFocusRequest;
    expect(firstRequest?.target).toEqual(firstTarget);

    act(() => {
      result.current.requestTextEditFocus(secondTarget);
    });
    const secondRequest = result.current.textEditFocusRequest;
    expect(secondRequest?.target).toEqual(secondTarget);
    expect(secondRequest?.id).toBeGreaterThan(firstRequest!.id);

    act(() => {
      result.current.consumeTextEditFocusRequest(firstRequest!.id);
    });
    expect(result.current.textEditFocusRequest).toEqual(secondRequest);

    act(() => {
      result.current.consumeTextEditFocusRequest(secondRequest!.id);
    });
    expect(result.current.textEditFocusRequest).toBeNull();
  });

  it('hydrates same-layer Text settings through Undo and Redo without clobbering unrelated edits or drafts', async () => {
    const rendered = renderWithHistory();
    const textLayerId = 'text-replay-layer';
    const otherLayerId = 'unrelated-layer';
    const pos = { x: 10, y: 20, width: 120, height: 40 };
    const size = { width: 400, height: 300 };
    const frame = { x: 0, y: 0, width: 400, height: 300 };
    const textSource = (fontSize: number): EditableTestToolLayerSource => ({
      kind: 'tool',
      args: { ...seedTextSettings(), text: 'Committed Text', fontSize } as ToolArgs,
      pos,
      isBedrock: false,
    });
    const textLayer = (fontSize: number): Layer => ({
      id: textLayerId,
      name: 'Text',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 1,
      pos,
      presentationBounds: null,
      source: textSource(fontSize),
      operations: [],
    });
    const otherLayer: Layer = {
      id: otherLayerId,
      name: 'Other',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos: { x: 0, y: 0, width: 20, height: 20 },
      presentationBounds: null,
      source: { kind: 'blank', color: '#ffffff', opacity: 1, pos: { x: 0, y: 0, width: 20, height: 20 } },
      operations: [],
    };
    const baseline: HistoryItem = {
      id: 'text-replay-baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: textLayerId,
      documentSource: { layers: { [textLayerId]: textLayer(24), [otherLayerId]: otherLayer }, size, frame },
    };
    const replaceTextSource = (id: string, fontSize: number): HistoryItem => ({
      id,
      actionName: REPLACE_LAYER_SOURCE_ACTION,
      layerId: textLayerId,
      args: { source: textSource(fontSize) },
    });

    const dispatch = rendered.result.current.store[1];
    act(() => {
      dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'text-replay-document',
          history: [baseline, replaceTextSource('text-style-48', 48)],
          historyIndex: 1,
          updates: {
            layers: { [textLayerId]: textLayer(48), [otherLayerId]: otherLayer },
            activeLayerId: textLayerId,
            totalSize: size,
            documentFrame: frame,
            hasImage: true,
          },
        },
      });
      dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });

    const tool = rendered.result.current.tool;
    const sourceRevisionAfterLoad = tool.toolArgsSourceRevision;
    expect(tool.getToolArgs('text')?.fontSize).toBe(48);
    expect(tool.isDocumentBacked).toBe(true);

    await act(async () => rendered.result.current.history.undo());
    expect(rendered.result.current.tool.getToolArgs('text')?.fontSize).toBe(24);
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(sourceRevisionAfterLoad + 1);
    await act(async () => rendered.result.current.history.redo());
    expect(rendered.result.current.tool.getToolArgs('text')?.fontSize).toBe(48);
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(sourceRevisionAfterLoad + 2);

    replayDurableDocumentMock.mockClear();
    act(() =>
      rendered.result.current.tool.setToolArgs(
        { ...rendered.result.current.tool.getToolArgs('text')!, fontSize: 72 } as ToolArgs,
        { persistSettings: false }
      )
    );
    expect(replayDurableDocumentMock).not.toHaveBeenCalled();
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(sourceRevisionAfterLoad + 2);
    act(() => {
      rendered.result.current.layers.updateLayer(otherLayerId, { name: 'Renamed' }, RENAME_LAYER_ACTION);
    });
    expect(rendered.result.current.tool.getToolArgs('text')?.fontSize).toBe(72);
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(sourceRevisionAfterLoad + 2);

    const pendingDraft = {
      ...rendered.result.current.tool.getToolArgs('text')!,
      text: 'Uncommitted draft',
      rect: { x1: 10, y1: 20, x2: 100, y2: 50 },
      placeholderUntouched: false,
      editingLayerId: textLayerId,
    } as ToolArgs;
    act(() => rendered.result.current.tool.setToolArgs(pendingDraft, { persistSettings: false }));
    act(() => {
      rendered.result.current.layers.replaceLayerSource(textLayerId, textSource(64));
    });
    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({ text: 'Uncommitted draft', fontSize: 72 });

    act(() =>
      rendered.result.current.tool.setToolArgs({ ...pendingDraft, text: '', rect: null } as ToolArgs, {
        persistSettings: false,
      })
    );
    expect(rendered.result.current.tool.getToolArgs('text')?.fontSize).toBe(64);
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(sourceRevisionAfterLoad + 3);
  });

  it('resets Crop geometry when Undo and Redo change the frame but keep document and layer identity', async () => {
    const rendered = renderWithHistory();
    const dispatch = rendered.result.current.store[1];
    const size = { width: 40, height: 30 };
    const baselineFrame = { x: 0, y: 0, width: 40, height: 30 };
    const croppedFrame = { x: 5, y: 7, width: 40, height: 30 };
    const baseline: HistoryItem = {
      id: 'crop-frame-baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: 'document',
      documentSource: { layers: {}, size, frame: baselineFrame },
    };
    const frameChange: HistoryItem = {
      id: 'crop-frame-offset',
      actionName: SET_DOCUMENT_FRAME_ACTION,
      layerId: 'document',
      args: { previousFrame: baselineFrame, nextFrame: croppedFrame },
    };

    act(() => {
      dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'crop-frame-document',
          history: [baseline, frameChange],
          historyIndex: 1,
          updates: {
            layers: {},
            activeLayerId: null,
            totalSize: size,
            documentFrame: croppedFrame,
            hasImage: true,
          },
        },
      });
      dispatch({ type: 'SET_TOOL_NAME', payload: 'crop' });
    });

    const documentId = rendered.result.current.store[0].documentId;
    const documentRevision = rendered.result.current.store[0].documentRevision;
    const toolRevision = rendered.result.current.tool.toolArgsSourceRevision;
    const publishCropDraft = () =>
      rendered.result.current.tool.setToolArgs({
        ...rendered.result.current.tool.getToolArgs('crop')!,
        aspectRatio: 2,
        rect: { x1: 2, y1: 3, x2: 22, y2: 13 },
        preRatioRect: { x1: 1, y1: 1, x2: 24, y2: 18 },
        angle: 17,
      } as ToolArgs);

    act(() => publishCropDraft());
    expect(rendered.result.current.tool.getToolArgs('crop')).toMatchObject({
      aspectRatio: 2,
      rect: { x1: 2, y1: 3, x2: 22, y2: 13 },
      preRatioRect: { x1: 1, y1: 1, x2: 24, y2: 18 },
      angle: 17,
    });
    expect(lastSavedSettings.crop).not.toHaveProperty('angle');

    await act(async () => rendered.result.current.history.undo());
    expect(rendered.result.current.store[0].documentFrame).toEqual(baselineFrame);
    expect(rendered.result.current.store[0].documentId).toBe(documentId);
    expect(rendered.result.current.store[0].documentRevision).toBe(documentRevision);
    expect(rendered.result.current.store[0].activeLayerId).toBeNull();
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(toolRevision + 1);
    expect(rendered.result.current.tool.getToolArgs('crop')).toMatchObject({ aspectRatio: 2 });
    expect(rendered.result.current.tool.getToolArgs('crop')).not.toHaveProperty('rect');
    expect(rendered.result.current.tool.getToolArgs('crop')).not.toHaveProperty('preRatioRect');
    expect(rendered.result.current.tool.getToolArgs('crop')).not.toHaveProperty('angle');

    act(() => publishCropDraft());
    await act(async () => rendered.result.current.history.redo());
    expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(toolRevision + 2);
    expect(rendered.result.current.store[0].documentFrame).toEqual(croppedFrame);
    expect(rendered.result.current.store[0].documentId).toBe(documentId);
    expect(rendered.result.current.store[0].documentRevision).toBe(documentRevision);
    expect(rendered.result.current.store[0].activeLayerId).toBeNull();
    expect(rendered.result.current.tool.getToolArgs('crop')).toMatchObject({ aspectRatio: 2 });
    expect(rendered.result.current.tool.getToolArgs('crop')).not.toHaveProperty('rect');
    expect(rendered.result.current.tool.getToolArgs('crop')).not.toHaveProperty('preRatioRect');
    expect(rendered.result.current.tool.getToolArgs('crop')).not.toHaveProperty('angle');
  });

  it('resets document-backed Text drafts when replacement reuses the document and layer IDs', () => {
    const rendered = renderWithHistory();
    const dispatch = rendered.result.current.store[1];
    const textLayerId = 'reused-text-layer';
    const documentId = 'reused-text-document';
    const size = { width: 400, height: 300 };
    const frame = { x: 0, y: 0, width: 400, height: 300 };
    const pos = { x: 10, y: 20, width: 120, height: 40 };
    const textSource = (fontSize: number): EditableTestToolLayerSource => ({
      kind: 'tool',
      args: { ...seedTextSettings(), text: 'Committed Text', fontSize } as ToolArgs,
      pos,
      isBedrock: false,
    });
    const textLayer = (fontSize: number): Layer => ({
      id: textLayerId,
      name: 'Text',
      isBedrock: false,
      tmpCanvas: null,
      bitmap: null,
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      pos,
      presentationBounds: null,
      source: textSource(fontSize),
      operations: [],
    });
    const replaceDocument = (fontSize: number) =>
      dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          history: [
            {
              id: 'reused-text-baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: textLayerId,
              documentSource: { layers: { [textLayerId]: textLayer(fontSize) }, size, frame },
            },
          ],
          updates: {
            layers: { [textLayerId]: textLayer(fontSize) },
            activeLayerId: textLayerId,
            totalSize: size,
            documentFrame: frame,
            hasImage: true,
          },
        },
      });

    act(() => {
      replaceDocument(48);
      dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });
    act(() =>
      rendered.result.current.tool.setToolArgs(rendered.result.current.tool.getToolArgs('text')!, {
        persistSettings: false,
        isDocumentBacked: true,
        documentBackedLayerId: textLayerId,
      })
    );

    const pendingDraft = {
      ...rendered.result.current.tool.getToolArgs('text')!,
      text: 'Outgoing draft',
      rect: { x1: 10, y1: 20, x2: 100, y2: 50 },
      placeholderUntouched: false,
      editingLayerId: textLayerId,
    } as ToolArgs;
    act(() => {
      rendered.result.current.tool.setToolArgs(pendingDraft, { persistSettings: false });
      rendered.result.current.tool.requestTextEditFocus({ kind: 'select-all', layerId: textLayerId });
    });
    const firstRevision = rendered.result.current.store[0].documentRevision;
    act(() => replaceDocument(48));
    expect(rendered.result.current.store[0].documentRevision).toBe(firstRevision + 1);
    expect(rendered.result.current.tool.textEditFocusRequest).toBeNull();
    expect(rendered.result.current.tool.getToolArgs('text')?.fontSize).toBe(48);
    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({ text: '', rect: null });
    expect(rendered.result.current.tool.getToolArgs('text')).not.toHaveProperty('editingLayerId');

    act(() => {
      rendered.result.current.tool.setToolArgs({ ...pendingDraft, fontSize: 72 } as ToolArgs, {
        persistSettings: false,
      });
      rendered.result.current.tool.requestTextEditFocus({ kind: 'select-all', layerId: textLayerId });
    });
    act(() => replaceDocument(64));
    expect(rendered.result.current.tool.textEditFocusRequest).toBeNull();
    expect(rendered.result.current.tool.getToolArgs('text')?.fontSize).toBe(64);
    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({ text: '', rect: null });
    expect(rendered.result.current.tool.getToolArgs('text')).not.toHaveProperty('editingLayerId');
  });

  it('does not make a transient Text font preview the next document default', () => {
    const rendered = renderWithStore();
    const dispatch = rendered.result.current.store[1];

    act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
    const currentTextArgs = rendered.result.current.tool.getToolArgs('text')!;
    act(() =>
      rendered.result.current.tool.setToolArgs({ ...currentTextArgs, fontFamily: 'Impact' } as ToolArgs, {
        persistSettings: false,
        transientPreview: true,
      })
    );
    expect(lastSavedSettings.text.fontFamily).toBe('Arial');
    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({ fontFamily: 'Impact' });
    expect(rendered.result.current.tool.getToolArgsForCommit('text')).toMatchObject({ fontFamily: 'Arial' });

    const documentId = rendered.result.current.store[0].documentId;
    act(() =>
      dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId,
          history: [
            {
              id: 'preview-reset-baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'replacement-layer',
              documentSource: {
                layers: {},
                size: { width: 1, height: 1 },
                frame: { x: 0, y: 0, width: 1, height: 1 },
              },
            },
          ],
          updates: {},
        },
      })
    );

    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({ fontFamily: 'Arial' });
    expect(rendered.result.current.tool.getToolArgsForCommit('text')).toMatchObject({ fontFamily: 'Arial' });
    expect(lastSavedSettings.text.fontFamily).toBe('Arial');
  });

  it('discards outgoing text draft args and focus requests on a same-id replacement', () => {
    const rendered = renderWithStore();
    const dispatch = rendered.result.current.store[1];

    act(() => {
      dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });

    const outgoingTextRect = { x1: 10, y1: 20, x2: 90, y2: 60 };
    const outgoingTextArgs = {
      ...seedTextSettings(),
      text: 'Draft from the outgoing document',
      rect: outgoingTextRect,
      editingLayerId: 'outgoing-layer',
    } as ToolArgs;
    act(() => {
      rendered.result.current.tool.setToolArgs(outgoingTextArgs);
      rendered.result.current.tool.requestTextEditFocus({ kind: 'select-all', layerId: 'outgoing-layer' });
    });

    expect(rendered.result.current.tool.textEditFocusRequest?.target.layerId).toBe('outgoing-layer');
    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({
      text: 'Draft from the outgoing document',
      rect: outgoingTextRect,
      editingLayerId: 'outgoing-layer',
    });
    const outgoingDocumentId = rendered.result.current.store[0].documentId;
    const outgoingDocumentRevision = rendered.result.current.store[0].documentRevision;

    act(() => {
      dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: outgoingDocumentId,
          history: [
            {
              id: 'replacement-baseline',
              actionName: OPEN_DOCUMENT_ACTION,
              layerId: 'replacement-layer',
              documentSource: {
                layers: {},
                size: { width: 1, height: 1 },
                frame: { x: 0, y: 0, width: 1, height: 1 },
              },
            },
          ],
          updates: {},
        },
      });
    });

    expect(rendered.result.current.store[0].documentId).toBe(outgoingDocumentId);
    expect(rendered.result.current.store[0].documentRevision).toBe(outgoingDocumentRevision + 1);
    expect(rendered.result.current.tool.textEditFocusRequest).toBeNull();
    expect(rendered.result.current.tool.getToolArgs('text')).toMatchObject({ fontSize: 64 });
    expect(rendered.result.current.tool.getToolArgs('text')).toHaveProperty('text', 'Hello');
    expect(rendered.result.current.tool.getToolArgs('text')).toHaveProperty('rect', null);
    expect(rendered.result.current.tool.getToolArgs('text')).not.toHaveProperty('editingLayerId');
    expect(rendered.result.current.store[0].currentArgs.current).toMatchObject({ fontSize: 64 });
    expect(rendered.result.current.store[0].currentArgs.current).toHaveProperty('text', 'Hello');
    expect(rendered.result.current.store[0].currentArgs.current).toHaveProperty('rect', null);
  });

  describe('setToolArgs', () => {
    it('preserves document-backed status and skips layer-derived settings on subsequent updates', () => {
      const { result } = renderWithProviders();
      const layerArgs = {
        ...seedTextSettings(),
        fontFamily: 'Georgia',
        fontSize: 88,
        color: '#ff0000',
        rect: { x1: 1, y1: 2, x2: 100, y2: 30 },
        editingLayerId: 'text-layer',
      } as unknown as ToolArgs;

      act(() => result.current.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
      expect(result.current.isDocumentBacked).toBe(true);

      act(() => result.current.setToolArgs({ ...layerArgs, fontSize: 92 } as ToolArgs));

      expect(result.current.isDocumentBacked).toBe(true);
      expect(saveLastSettingsMock).not.toHaveBeenCalled();
      expect(lastSavedSettings.text.fontFamily).toBe('Arial');
      expect(lastSavedSettings.text.fontSize).toBe(64);
    });

    it('persists validated non-Text options while the selected tool args are document-backed', () => {
      const { result } = renderForShape();
      const currentShapeArgs = result.current.tool.getToolArgs('shape');
      const layerArgs = { ...currentShapeArgs, alpha: 0.3, lineWidth: 2 } as ToolArgs;

      act(() => result.current.tool.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
      act(() => result.current.tool.setToolArgs({ ...layerArgs, lineWidth: 12 } as ToolArgs));

      expect(result.current.tool.isDocumentBacked).toBe(true);
      expect(lastSavedSettings.shape).toMatchObject({ alpha: 1, lineWidth: 12 });
      expect(scheduleExplicitToolSettingsStorageWrite).toHaveBeenCalledExactlyOnceWith(
        'shape',
        { lineWidth: 12 },
        { lineDashComponents: undefined }
      );
    });

    it('persists optional allowlisted Shape fields absent from the saved defaults', () => {
      const { result } = renderForShape();
      delete (lastSavedSettings.shape as unknown as Record<string, unknown>).hasFill;
      delete (lastSavedSettings.shape as unknown as Record<string, unknown>).lineDash;
      const globalShape = result.current.tool.getToolArgs('shape')!;
      const layerArgs = { ...globalShape, hasFill: false, lineDash: null } as ToolArgs;

      act(() => result.current.tool.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
      act(() => result.current.tool.setToolArgs({ ...layerArgs, hasFill: true, lineDash: [7, 11] } as ToolArgs));

      expect(lastSavedSettings.shape).toMatchObject({ hasFill: true, lineDash: [7, 11] });
      expect(scheduleExplicitToolSettingsStorageWrite).toHaveBeenCalledExactlyOnceWith(
        'shape',
        { hasFill: true, lineDash: [7, 11] },
        { lineDashComponents: { dash: true, gap: true, replaceAll: true } }
      );
    });

    it('keeps loaded Brush layer options document-backed without reusing its stroke state', () => {
      const rendered = renderWithHistory();
      const dispatch = rendered.result.current.store[1];
      const brushLayerId = 'retained-brush-layer';
      const blankLayerId = 'retained-blank-layer';
      const size = { width: 100, height: 80 };
      const frame = { x: 0, y: 0, width: 100, height: 80 };
      const pos = { x: 10, y: 12, width: 20, height: 16 };
      const layerArgs = {
        ...seedBrushSettings(),
        lineWidth: 37,
        alpha: 0.35,
        smoothing: 72,
      } as ToolArgs;
      const selectedGestureArgs = {
        ...layerArgs,
        points: [{ x: 2, y: 3 }],
        pointTimes: [14],
        selection: {
          points: [
            [
              { x: 0, y: 0 },
              { x: 8, y: 0 },
              { x: 0, y: 8 },
            ],
          ],
          featherRadius: 0,
          antiAlias: false,
        },
      } as ToolArgs;
      const brushLayer: Layer = {
        id: brushLayerId,
        name: 'Retained Brush',
        isBedrock: false,
        tmpCanvas: null,
        bitmap: null,
        visible: true,
        opacity: 1,
        locked: false,
        blendMode: 'source-over',
        order: 0,
        pos,
        presentationBounds: null,
        source: { kind: 'tool', args: layerArgs, pos, isBedrock: false },
        operations: [],
      };
      const blankLayer: Layer = {
        id: blankLayerId,
        name: 'Blank',
        isBedrock: false,
        tmpCanvas: null,
        bitmap: null,
        visible: true,
        opacity: 1,
        locked: false,
        blendMode: 'source-over',
        order: 0,
        pos: { x: 0, y: 0, width: size.width, height: size.height },
        presentationBounds: null,
        source: {
          kind: 'blank',
          color: '#ffffff',
          opacity: 1,
          pos: { x: 0, y: 0, width: size.width, height: size.height },
          isBedrock: false,
        },
        operations: [],
      };
      const baseline: HistoryItem = {
        id: 'retained-brush-baseline',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: brushLayerId,
        documentSource: { layers: { [blankLayerId]: blankLayer }, size, frame },
      };

      act(() => {
        dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: 'retained-brush-document',
            history: [baseline],
            historyIndex: 0,
            updates: {
              layers: { [blankLayerId]: blankLayer, [brushLayerId]: brushLayer },
              activeLayerId: blankLayerId,
              totalSize: size,
              documentFrame: frame,
              hasImage: true,
            },
          },
        });
        dispatch({ type: 'SET_TOOL_NAME', payload: 'brush' });
      });

      expect(rendered.result.current.store[0].durableStatus).toBe('current');
      expect(rendered.result.current.store[0].activeLayerId).toBe(blankLayerId);
      const originalHistory = rendered.result.current.store[0].history;
      const originalDurableDocument = rendered.result.current.store[0].durableDocument;
      const originalSource = rendered.result.current.store[0].layers[brushLayerId].source;
      const revisionBeforeSelection = rendered.result.current.tool.toolArgsSourceRevision;

      // Match LayersTab.selectLayer ordering: select the layer, then publish its source args.
      act(() => {
        dispatch({ type: 'SET_ACTIVE_LAYER', payload: brushLayerId });
        rendered.result.current.tool.setToolArgs(selectedGestureArgs, {
          persistSettings: false,
          isDocumentBacked: true,
          documentBackedLayerId: brushLayerId,
        });
      });

      const liveArgs = rendered.result.current.tool.getToolArgs('brush') as unknown as Record<string, unknown>;
      expect(liveArgs).toMatchObject({ lineWidth: 37, alpha: 0.35, smoothing: 72 });
      expect(liveArgs).not.toHaveProperty('points');
      expect(liveArgs).not.toHaveProperty('pointTimes');
      expect(liveArgs).not.toHaveProperty('selection');
      expect(rendered.result.current.store[0].currentArgs.current).toMatchObject({
        toolName: 'brush',
        lineWidth: 37,
        alpha: 0.35,
        smoothing: 72,
      });
      expect(rendered.result.current.store[0].currentArgs.current).not.toHaveProperty('selection');
      expect(rendered.result.current.tool.isDocumentBacked).toBe(true);
      expect(rendered.result.current.tool.toolArgsSourceRevision).toBe(revisionBeforeSelection);
      expect(rendered.result.current.store[0].history).toBe(originalHistory);
      expect(rendered.result.current.store[0].durableDocument).toBe(originalDurableDocument);
      expect(rendered.result.current.store[0].layers[brushLayerId].source).toBe(originalSource);
      expect(lastSavedSettings.brush).toEqual(seedBrushSettings());
      expect(scheduleExplicitToolSettingsStorageWrite).not.toHaveBeenCalled();

      // Returning to a blank layer must shed B's document-backed provenance and settings.
      act(() => dispatch({ type: 'SET_ACTIVE_LAYER', payload: blankLayerId }));
      expect(rendered.result.current.store[0].activeLayerId).toBe(blankLayerId);
      expect(rendered.result.current.tool.getToolArgs('brush')).toMatchObject({
        lineWidth: seedBrushSettings().lineWidth,
        alpha: seedBrushSettings().alpha,
        smoothing: seedBrushSettings().smoothing,
      });
      expect(rendered.result.current.tool.isDocumentBacked).toBe(false);
      expect(lastSavedSettings.brush).toEqual(seedBrushSettings());
    });

    it('preserves selected Draw layer args through navigation and uses per-pen settings after returning', () => {
      const rendered = renderWithStore();
      const dispatch = rendered.result.current.store[1];
      const drawLayerId = 'draw-layer';
      const layerArgs = { ...seedDrawSettings(), lineWidth: 100 } as ToolArgs;

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' }));
      act(() => {
        rendered.result.current.tool.setToolArgs(layerArgs, {
          persistSettings: false,
          isDocumentBacked: true,
          documentBackedLayerId: drawLayerId,
        });
        dispatch({ type: 'SET_ACTIVE_LAYER', payload: drawLayerId });
      });

      expect(rendered.result.current.tool.getToolArgs('draw')).toMatchObject({ lineWidth: 100, penType: 'pen' });
      expect(rendered.result.current.tool.isDocumentBacked).toBe(true);

      // Draw's toolbar persists this per-pen preference before publishing the args.
      savedDrawPerPen.pen.lineWidth = 80;
      act(() => rendered.result.current.tool.setToolArgs({ ...layerArgs, lineWidth: 80 } as ToolArgs));

      expect(saveLastSettingsMock).not.toHaveBeenCalled();
      expect(lastSavedSettings.draw.lineWidth).toBe(5);

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'shape' }));
      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'draw' }));
      expect(rendered.result.current.tool.getToolArgs('draw')).toMatchObject({ lineWidth: 80, penType: 'pen' });
    });

    it('allows a new Text draft to explicitly clear document-backed status', () => {
      const { result } = renderWithProviders();
      const layerArgs = { ...seedTextSettings(), fontFamily: 'Georgia' } as ToolArgs;
      act(() => result.current.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));

      act(() =>
        result.current.setToolArgs({ ...layerArgs, text: 'New draft' } as ToolArgs, { isDocumentBacked: false })
      );

      expect(result.current.isDocumentBacked).toBe(false);
      expect(saveLastSettingsMock).not.toHaveBeenCalled();
    });

    it('updates toolArgs and marks tool as dirty', () => {
      const { result } = renderWithProviders();
      const newArgs: ToolArgs = {
        toolName: 'draw',
        penType: 'spray',
        lineWidth: 10,
        alpha: 0.5,
        color: '#ff0000',
        lineDash: null,
      };

      act(() => {
        result.current.setToolArgs(newArgs);
      });

      expect(result.current.toolArgs).toEqual(newArgs);
    });

    it('calls saveLastSettings with new args', () => {
      const { result } = renderWithProviders();
      const newArgs: ToolArgs = {
        toolName: 'draw',
        penType: 'spray',
        lineWidth: 10,
        alpha: 0.5,
        color: '#ff0000',
        lineDash: null,
      };

      act(() => {
        result.current.setToolArgs(newArgs);
      });

      expect(saveLastSettingsMock).toHaveBeenCalledWith(newArgs);
    });

    it('persists the normalized figure instead of the legacy one', () => {
      const { result } = renderForShape();
      const legacyArgs = { ...shapeArgs, figure: 'circle' as unknown as 'oval' } as ToolArgs;

      act(() => {
        result.current.tool.setToolArgs(legacyArgs);
      });

      expect(saveLastSettingsMock).toHaveBeenCalledWith({ ...legacyArgs, figure: 'oval' });
      expect(saveLastSettingsMock).not.toHaveBeenCalledWith(expect.objectContaining({ figure: 'circle' }));
    });

    it('updates currentArgs ref in store', () => {
      const { result } = renderWithStore();
      const newArgs: ToolArgs = {
        toolName: 'draw',
        penType: 'spray',
        lineWidth: 10,
        alpha: 0.5,
        color: '#ff0000',
        lineDash: null,
      };

      act(() => {
        result.current.tool.setToolArgs(newArgs);
      });

      expect(result.current.store[0].currentArgs.current).toEqual(newArgs);
    });
  });

  describe('getToolArgs', () => {
    it('returns toolArgs when toolName matches', () => {
      const { result } = renderForShape();

      const args = result.current.tool.getToolArgs('shape');
      expect(args).not.toBeNull();
      expect(args?.toolName).toBe('shape');
    });

    it('returns null when toolName does not match', () => {
      const { result } = renderWithProviders();
      const args = result.current.getToolArgs('shape');
      expect(args).toBeNull();
    });

    it('returns typed args for the requested tool', () => {
      const { result } = renderForShape();

      act(() => {
        result.current.tool.setToolArgs({ ...shapeArgs, figure: 'oval' });
      });

      const shapeToolArgs = result.current.tool.getToolArgs('shape');
      expect(shapeToolArgs).not.toBeNull();
      expect(shapeToolArgs?.figure).toBe('oval');
    });
  });

  describe('patchToolArgs', () => {
    it('patches existing tool args when tool matches', () => {
      const { result } = renderForShape();
      act(() => {
        result.current.tool.setToolArgs({ ...shapeArgs, figure: 'rectangle' });
      });

      act(() => {
        result.current.tool.patchToolArgs('shape', { figure: 'oval', lineWidth: 10 });
      });

      expect(result.current.tool.getToolArgs('shape')).toMatchObject({
        figure: 'oval',
        lineWidth: 10,
        color: '#000000',
      });
    });

    it('keeps what was written after the patching closure was made', () => {
      const { result } = renderForShape();
      act(() => {
        result.current.tool.setToolArgs({ ...shapeArgs, figure: 'rectangle' });
      });
      // What a frame-delayed slider holds: the patch function of the render it moved in.
      const heldPatch = result.current.tool.patchToolArgs;

      act(() => {
        result.current.tool.patchToolArgs('shape', { figure: 'oval' });
      });
      act(() => {
        heldPatch('shape', { lineWidth: 10 });
      });

      expect(result.current.tool.getToolArgs('shape')).toMatchObject({ figure: 'oval', lineWidth: 10 });
    });

    it('creates new args from saved settings when tool does not match', () => {
      const { result } = renderWithProviders();
      act(() => {
        result.current.patchToolArgs('shape', { figure: 'oval' });
      });

      // The store still has `draw` selected, so the shape patch is staged but
      // not yet the active args.
      expect(result.current.getToolArgs('shape')).toBeNull();
      expect(result.current.toolArgs.toolName).toBe('draw');
      expect(result.current.getToolArgs('draw')?.lineWidth).toBe(5);
    });

    it('normalizes a legacy circle figure to oval instead of leaving it in state', () => {
      const { result } = renderForShape();

      act(() => {
        result.current.tool.patchToolArgs('shape', { figure: 'circle' as unknown as 'oval' });
      });

      expect(result.current.tool.getToolArgs('shape')?.figure).toBe('oval');
    });

    it('normalizes a legacy square figure to rectangle instead of leaving it in state', () => {
      const { result } = renderForShape();

      act(() => {
        result.current.tool.patchToolArgs('shape', { figure: 'square' as unknown as 'rectangle' });
      });

      expect(result.current.tool.getToolArgs('shape')?.figure).toBe('rectangle');
    });

    it('normalizes a legacy figure coming from already-corrupted saved settings', () => {
      lastSavedSettings.shape = { ...lastSavedSettings.shape, figure: 'circle' } as typeof lastSavedSettings.shape;

      const { result } = renderForShape();
      act(() => {
        result.current.tool.patchToolArgs('shape', { lineWidth: 3 });
      });

      expect(result.current.tool.getToolArgs('shape')).toMatchObject({ figure: 'oval', lineWidth: 3 });
    });
  });

  describe('tool switching', () => {
    it('loads saved settings when tool changes via store', () => {
      const { result } = renderWithStore();

      expect(result.current.tool.toolArgs.toolName).toBe('draw');

      act(() => {
        result.current.store[1]({ type: 'SET_TOOL_NAME', payload: 'shape' });
      });

      expect(result.current.store[0].toolName).toBe('shape');
      expect(result.current.tool.getToolArgs('shape')).toMatchObject({ figure: 'rectangle' });
    });

    it('restores a committed Text font preference after changing tools', () => {
      const { result } = renderWithStore();
      const dispatch = result.current.store[1];

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
      const committedText = result.current.tool.getToolArgs('text')!;
      act(() => {
        result.current.tool.setToolArgs({ ...committedText, fontFamily: 'Impact' } as ToolArgs, {
          persistSettings: false,
        });
        saveTextToolPreferences({ fontFamily: 'Impact' });
      });

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'shape' }));
      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));

      expect(result.current.tool.getToolArgs('text')).toMatchObject({ fontFamily: 'Impact' });
      expect(result.current.tool.getToolArgsForCommit('text')).toMatchObject({ fontFamily: 'Impact' });
      expect(lastSavedSettings.text.fontFamily).toBe('Impact');
    });

    it('ends a transient Text font preview when switching to another tool', () => {
      const { result } = renderWithStore();
      const dispatch = result.current.store[1];

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));
      const committedText = {
        ...result.current.tool.getToolArgs('text')!,
        text: 'Draft text',
        fontFamily: 'Arial',
        rect: { x1: 1, y1: 2, x2: 80, y2: 30 },
        placeholderUntouched: false,
      } as ToolArgs;
      act(() => result.current.tool.setToolArgs(committedText, { persistSettings: false }));
      act(() =>
        result.current.tool.setToolArgs({ ...committedText, fontFamily: 'Impact' } as ToolArgs, {
          persistSettings: false,
          transientPreview: true,
        })
      );

      expect(result.current.store[0].transientToolPreview.current).toBe(true);
      expect(result.current.tool.getToolArgsForCommit('text')).toMatchObject({ fontFamily: 'Arial' });

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'shape' }));

      expect(result.current.store[0].transientToolPreview.current).toBe(false);
      expect(result.current.tool.getToolArgsForCommit('shape')).toMatchObject({ toolName: 'shape' });

      act(() => dispatch({ type: 'SET_TOOL_NAME', payload: 'text' }));

      expect(result.current.store[0].transientToolPreview.current).toBe(false);
      expect(result.current.tool.getToolArgs('text')).toMatchObject({ fontFamily: 'Arial' });
      expect(result.current.tool.getToolArgsForCommit('text')).toMatchObject({ fontFamily: 'Arial' });
    });
  });
});
