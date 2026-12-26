import { act, cleanup, render } from '@testing-library/react';
import { cloneDeep } from 'lodash-es';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CurrentToolProvider, useCurrentTool, type CurrentToolContextState } from '../useCurrentTool.tsx';
import { StoreProvider, useStore, type StoreData, type StoreDispatch } from '../StoreContext.tsx';
import {
  __resetToolSettingsPersistenceForTests,
  scheduleExplicitDrawPresetSettingsStorageWrite,
  scheduleExplicitToolSettingsStorageWrite,
  scheduleToolSettingsStorageWrite,
  TOOL_SETTINGS_STORAGE_KEY,
} from '../../util/tool-settings-storage.ts';
import { saveLastSettings, saveTextToolPreferences } from '../../util/settings.ts';
import { defaultSettings, lastSavedSettings, savedDrawPerPen } from '../../tools/settings.ts';
import { PAINT_PRESETS } from '../../tools/brush.ts';
import type { ToolArgs } from '../tool-types.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';

type Snapshot = { tool: CurrentToolContextState; store: StoreData; dispatch: StoreDispatch; args: ToolArgs };

const layerId = 'settings-persistence-layer';
const documentSize = { width: 400, height: 300 };
const documentFrame = { x: 0, y: 0, width: 400, height: 300 };

function makeLayer(): Layer {
  const pos = { x: 20, y: 30, width: 120, height: 80 };
  const source: Extract<LayerSource, { kind: 'blank' }> = {
    kind: 'blank',
    color: '#ffffff',
    opacity: 1,
    isBedrock: false,
    pos,
  };
  return {
    id: layerId,
    name: 'Layer',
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
    source,
    operations: [],
  };
}

function baseline(): HistoryItem {
  return {
    id: 'baseline',
    actionName: OPEN_DOCUMENT_ACTION,
    layerId,
    documentSource: { layers: { [layerId]: makeLayer() }, size: documentSize, frame: documentFrame },
  };
}

function rename(id: string, name: string): HistoryItem {
  return { id, actionName: RENAME_LAYER_ACTION, layerId, args: { name } };
}

function renderProviders(): { snapshots: Snapshot[]; unmount: () => void } {
  const snapshots: Snapshot[] = [];

  function Probe() {
    const tool = useCurrentTool();
    const [store, dispatch] = useStore();
    snapshots.push({ tool, store, dispatch, args: cloneDeep(tool.toolArgs) });
    return null;
  }

  const rendered = render(
    <StoreProvider>
      <CurrentToolProvider>
        <Probe />
      </CurrentToolProvider>
    </StoreProvider>
  );

  return { snapshots, unmount: rendered.unmount };
}

describe('tool settings persistence', () => {
  beforeEach(() => {
    __resetToolSettingsPersistenceForTests();
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    __resetToolSettingsPersistenceForTests();
    window.localStorage.clear();
  });

  it('hydrates validated settings before the first current-tool render', () => {
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { draw: { lineWidth: 41, alpha: 0.4 }, brush: { lineWidth: 77 } },
        drawPresets: { spray: { lineWidth: 83, alpha: 0.6, flow: 17 } },
      })
    );

    const { snapshots } = renderProviders();

    expect(snapshots[0].args).toMatchObject({ toolName: 'draw', lineWidth: 41, alpha: 0.4, points: [] });
    expect(savedDrawPerPen.pen).toMatchObject({ lineWidth: 41, alpha: 0.4 });
    expect(lastSavedSettings.brush.lineWidth).toBe(77);
    expect(savedDrawPerPen.spray).toMatchObject({ lineWidth: 83, alpha: 0.6, flow: 17 });
  });

  it('preserves a stored valid field when a changed sibling field is invalid', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { cornerRadius: 24, lineWidth: 5 } }, drawPresets: {} })
    );
    renderProviders();

    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { toolName: 'shape', cornerRadius: 24, lineWidth: 5 },
        current: { toolName: 'shape', cornerRadius: 251, lineWidth: 7 },
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.cornerRadius).toBe(24);
    expect(payload.tools.shape.lineWidth).toBe(7);
  });

  it('keeps an earlier valid pending field update when a later value is invalid', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { cornerRadius: 24 } }, drawPresets: {} })
    );
    renderProviders();

    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { cornerRadius: 24 },
        current: { cornerRadius: 20 },
      })
    );
    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { cornerRadius: 20 },
        current: { cornerRadius: 251 },
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.cornerRadius).toBe(20);
  });

  it('treats an explicit undefined setting as a deliberate removal', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { cornerRadius: 24, lineWidth: 5 } }, drawPresets: {} })
    );
    renderProviders();

    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { cornerRadius: 24, lineWidth: 5 },
        current: { cornerRadius: undefined, lineWidth: 5 },
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineWidth).toBe(5);
    expect(Object.hasOwn(payload.tools.shape, 'cornerRadius')).toBe(false);
  });

  it('hydrates valid stored siblings while ignoring invalid stored values', () => {
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { shape: { cornerRadius: 24, lineWidth: 501, alpha: 0.75 } },
        drawPresets: {},
      })
    );

    renderProviders();

    expect(lastSavedSettings.shape.cornerRadius).toBe(24);
    expect(lastSavedSettings.shape.alpha).toBe(0.75);
    expect(lastSavedSettings.shape.lineWidth).toBe(defaultSettings.shape.lineWidth);
  });

  it('rejects sparse line-dash pairs without replacing the stored pattern', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [8, 30] } }, drawPresets: {} })
    );
    renderProviders();
    const sparseDash = Array(2);

    act(() => scheduleExplicitToolSettingsStorageWrite('shape', { lineDash: sparseDash }));
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineDash).toEqual([8, 30]);
  });

  it('keeps a valid pending Dash edit when a later sparse pair is rejected', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [5, 30] } }, drawPresets: {} })
    );
    renderProviders();
    const sparseDash = Array(2);

    act(() => {
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { lineDash: [5, 30] },
        current: { lineDash: [8, 30] },
      });
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { lineDash: [8, 30] },
        current: { lineDash: sparseDash },
      });
    });
    // Another tab updates only Gap after this tab's valid Dash edit.
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [5, 40] } }, drawPresets: {} })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineDash).toEqual([8, 40]);
  });

  it('hydrates the active Draw tool from its per-pen preset over legacy Draw fields', () => {
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { draw: { penType: 'pen', lineWidth: 11, alpha: 0.1 } },
        drawPresets: { pen: { lineWidth: 29, alpha: 0.4 } },
      })
    );

    const { snapshots } = renderProviders();

    expect(snapshots[0].args).toMatchObject({ toolName: 'draw', penType: 'pen', lineWidth: 29, alpha: 0.4 });
    expect(savedDrawPerPen.pen).toMatchObject({ lineWidth: 29, alpha: 0.4 });
  });

  it('loads only allowlisted, bounded fields and ignores unsupported schema versions', () => {
    const defaultSprayFlow = savedDrawPerPen.spray.flow;
    const defaultDashedLineDash = cloneDeep(savedDrawPerPen['pen-dashed'].lineDash);
    const defaultPenLineDash = cloneDeep(savedDrawPerPen.pen.lineDash);
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: {
          draw: {
            lineWidth: 48,
            alpha: 4,
            points: [{ x: 900, y: 800 }],
            pointTimes: [999],
            color: '#abcdef',
            toolName: 'hand',
            unknown: 'discard me',
          },
          'magic-eraser': { tolerance: 999, alpha: 0.5, pos: { x: 900, y: 800 }, selection: { id: 'old' } },
          smudge: { size: 900, mode: 'unsupported', fingerPainting: 'yes', sampleAllLayers: true },
          text: { fontSize: 9999, fontFamily: 'not a supported font', tracking: 1000 },
        },
        drawPresets: {
          pen: { lineDash: [8, 2] },
          'pen-dashed': { lineDash: null },
          spray: { lineWidth: 80, alpha: 0.7, flow: 101, source: { x: 2, y: 3 } },
        },
      })
    );

    const loaded = renderProviders();

    expect(lastSavedSettings.draw.lineWidth).toBe(48);
    expect(lastSavedSettings.draw.alpha).toBe(defaultSettings.draw.alpha);
    expect(lastSavedSettings.draw.points).toEqual([]);
    expect(lastSavedSettings.draw.color).toBe(defaultSettings.draw.color);
    expect(lastSavedSettings['magic-eraser'].tolerance).toBe(defaultSettings['magic-eraser'].tolerance);
    expect(lastSavedSettings.smudge.size).toBe(defaultSettings.smudge.size);
    expect(lastSavedSettings.smudge.mode).toBe(defaultSettings.smudge.mode);
    expect(lastSavedSettings.smudge.fingerPainting).toBe(defaultSettings.smudge.fingerPainting);
    expect(lastSavedSettings.smudge.sampleAllLayers).toBe(true);
    expect(lastSavedSettings.text.fontSize).toBe(defaultSettings.text.fontSize);
    expect(lastSavedSettings.text.fontFamily).toBe(defaultSettings.text.fontFamily);
    expect(lastSavedSettings.text.tracking).toBe(1000);
    expect(savedDrawPerPen.spray.flow).toBe(defaultSprayFlow);
    expect(savedDrawPerPen.pen.lineDash).toEqual(defaultPenLineDash);
    expect(savedDrawPerPen['pen-dashed'].lineDash).toEqual(defaultDashedLineDash);

    loaded.unmount();
    __resetToolSettingsPersistenceForTests();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 99, tools: { draw: { lineWidth: 91 } } })
    );
    const reloaded = renderProviders();
    expect(reloaded.snapshots[0].args).toMatchObject({ toolName: 'draw', lineWidth: defaultSettings.draw.lineWidth });
  });

  it('renders with defaults when reading the localStorage property itself throws', () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: () => {
        throw new DOMException('Storage blocked', 'SecurityError');
      },
    });

    try {
      const { snapshots } = renderProviders();
      expect(snapshots[0].args).toMatchObject({ toolName: 'draw', lineWidth: defaultSettings.draw.lineWidth });
    } finally {
      if (descriptor) Object.defineProperty(window, 'localStorage', descriptor);
    }
  });

  it('retries a pending settings write when localStorage access recovers', async () => {
    vi.useFakeTimers();
    const { snapshots, unmount } = renderProviders();
    const storage = window.localStorage;
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage');
    let storageUnavailable = true;
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get: () => {
        if (storageUnavailable) throw new DOMException('Storage blocked', 'SecurityError');
        return storage;
      },
    });
    const write = vi.spyOn(Storage.prototype, 'setItem');

    try {
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 29 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(write).not.toHaveBeenCalled();

      storageUnavailable = false;
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(JSON.parse(storage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(29);
      expect(write).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      if (descriptor) Object.defineProperty(window, 'localStorage', descriptor);
      else Reflect.deleteProperty(window, 'localStorage');
    }
  });

  it('writes at 500 ms and leaves a real document history and redo tail untouched', () => {
    vi.useFakeTimers();
    const { snapshots } = renderProviders();
    const write = vi.spyOn(Storage.prototype, 'setItem');
    act(() => {
      snapshots.at(-1)!.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'tool-settings-history-document',
          history: [baseline(), rename('rename-a', 'A'), rename('rename-b', 'B')],
          historyIndex: 1,
          updates: {
            layers: { [layerId]: { ...makeLayer(), name: 'A' } },
            activeLayerId: layerId,
            totalSize: documentSize,
            documentFrame,
            hasImage: true,
            hasUnsavedChanges: false,
          },
        },
      });
    });
    const before = snapshots.at(-1)!.store;
    expect(before.hasImage).toBe(true);
    expect(before.durableStatus).toBe('current');
    expect(before.historyIndex).toBe(1);
    expect(before.history[before.historyIndex + 1]?.id).toBe('rename-b');
    expect(before.durableDocument?.history[before.durableDocument.cursor + 1]?.id).toBe('rename-b');
    expect(before.layers[layerId]?.name).toBe('A');
    expect(before.hasUnsavedChanges).toBe(false);

    act(() => snapshots[0].tool.patchToolArgs('brush', { lineWidth: 23 }));
    act(() => vi.advanceTimersByTime(499));
    expect(write).not.toHaveBeenCalled();

    const latest = snapshots.at(-1)!.tool;
    act(() => latest.patchToolArgs('brush', { lineWidth: 37, alpha: 0.25 }));
    act(() => vi.advanceTimersByTime(499));
    expect(write).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));

    expect(write).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null') as {
      tools: Record<string, Record<string, unknown>>;
    };
    expect(payload.tools.brush).toMatchObject({ lineWidth: 37, alpha: 0.25 });
    expect(payload.tools.brush).not.toHaveProperty('points');
    expect(payload.tools.brush).not.toHaveProperty('pointTimes');
    expect(payload.tools.brush).not.toHaveProperty('color');

    const finalStore = snapshots.at(-1)!.store;
    expect(finalStore.history).toBe(before.history);
    expect(finalStore.historyIndex).toBe(before.historyIndex);
    expect(finalStore.durableDocument).toBe(before.durableDocument);
    expect(finalStore.documentId).toBe(before.documentId);
    expect(finalStore.documentRevision).toBe(before.documentRevision);
    expect(finalStore.branchRevision).toBe(before.branchRevision);
    expect(finalStore.layers[layerId]?.name).toBe('A');
    expect(finalStore.hasUnsavedChanges).toBe(false);
  });

  it('does not delay a pending preference write when only non-persisted args change', () => {
    vi.useFakeTimers();
    renderProviders();
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const initial = cloneDeep(lastSavedSettings.brush) as ToolArgs;

    saveLastSettings({ ...initial, lineWidth: 42 } as ToolArgs);
    act(() => vi.advanceTimersByTime(400));

    // Foreground color is published through setToolArgs, but it is not a Brush preference.
    // It must not move the deadline for the actual Size change above.
    const resized = cloneDeep(lastSavedSettings.brush) as ToolArgs;
    saveLastSettings({ ...resized, color: '#123456' } as ToolArgs);
    act(() => vi.advanceTimersByTime(100));

    expect(write).toHaveBeenCalledTimes(1);
    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.brush.lineWidth).toBe(42);
    expect(payload.tools.brush).not.toHaveProperty('color');
  });

  it('continues with defaults when reading storage throws and retries after a failed write', () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError');
    });
    const { snapshots } = renderProviders();
    expect(snapshots[0].args).toMatchObject({ toolName: 'draw', lineWidth: defaultSettings.draw.lineWidth });
    getItem.mockRestore();

    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    try {
      const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('Storage full', 'QuotaExceededError');
      });
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 28 }));
      act(() => vi.advanceTimersByTime(500));
      expect(write).toHaveBeenCalledTimes(1);

      write.mockRestore();
      const retryWrite = vi.spyOn(Storage.prototype, 'setItem');
      act(() => vi.advanceTimersByTime(1_000));
      expect(retryWrite).toHaveBeenCalledTimes(1);
      expect(JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(
        28
      );
    } finally {
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('persists a document-backed value matching this tab cache over a newer remote value', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineWidth: 5, alpha: 0.8 } }, drawPresets: {} })
    );
    const { snapshots } = renderProviders();
    const layerArgs = { ...cloneDeep(lastSavedSettings.shape), lineWidth: 12, alpha: 0.3 } as ToolArgs;

    act(() => snapshots.at(-1)!.tool.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
    // The chosen value equals this tab's cached default, but another tab writes a newer
    // size before the debounced merge. The explicit layer-toolbar edit must still win.
    act(() => snapshots.at(-1)!.tool.setToolArgs({ ...layerArgs, lineWidth: 5 } as ToolArgs));
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineWidth: 24, alpha: 0.6 } }, drawPresets: {} })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineWidth).toBe(5);
    expect(payload.tools.shape.alpha).toBe(0.6);
  });

  it('persists changed document-backed Shape options, including optional fields absent from defaults', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { alpha: 0.8, lineWidth: 9 } }, drawPresets: {} })
    );
    const { snapshots } = renderProviders();
    const globalAlpha = lastSavedSettings.shape.alpha;
    const layerArgs = {
      ...cloneDeep(lastSavedSettings.shape),
      alpha: 0.3,
      lineWidth: 2,
      hasFill: false,
      lineDash: null,
    } as ToolArgs;

    act(() => snapshots.at(-1)!.tool.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
    act(() =>
      snapshots.at(-1)!.tool.setToolArgs({ ...layerArgs, lineWidth: 5, hasFill: true, lineDash: [7, 11] } as ToolArgs)
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape).toMatchObject({ alpha: globalAlpha, lineWidth: 5, hasFill: true, lineDash: [7, 11] });
    expect(payload.tools.shape.alpha).not.toBe(0.3);
    expect(lastSavedSettings.shape.alpha).toBe(globalAlpha);
  });

  it('persists toolbar options and Smudge mode across reloads', () => {
    vi.useFakeTimers();
    const { snapshots, unmount } = renderProviders();

    act(() => snapshots.at(-1)!.tool.patchToolArgs('reposition', { autoSelect: false }));
    act(() => snapshots.at(-1)!.tool.patchToolArgs('dodge', { protectTones: false }));
    act(() => snapshots.at(-1)!.tool.patchToolArgs('burn', { protectTones: false }));
    act(() => snapshots.at(-1)!.tool.patchToolArgs('sponge', { sceneLinear: true, protectSkin: true }));
    act(() =>
      snapshots.at(-1)!.tool.patchToolArgs('smudge', {
        mode: 'hue',
        fingerPainting: true,
        sampleAllLayers: true,
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.reposition).toEqual({ autoSelect: false });
    expect(payload.tools.dodge.protectTones).toBe(false);
    expect(payload.tools.burn.protectTones).toBe(false);
    expect(payload.tools.sponge.sceneLinear).toBe(true);
    expect(payload.tools.sponge.protectSkin).toBe(true);
    expect(payload.tools.smudge).toMatchObject({
      mode: 'hue',
      fingerPainting: true,
      sampleAllLayers: true,
    });

    unmount();
    __resetToolSettingsPersistenceForTests();
    const reloaded = renderProviders();
    expect(lastSavedSettings.reposition.autoSelect).toBe(false);
    expect(lastSavedSettings.dodge.protectTones).toBe(false);
    expect(lastSavedSettings.burn.protectTones).toBe(false);
    expect(lastSavedSettings.sponge.sceneLinear).toBe(true);
    expect(lastSavedSettings.sponge.protectSkin).toBe(true);
    expect(lastSavedSettings.smudge).toMatchObject({
      mode: 'hue',
      fingerPainting: true,
      sampleAllLayers: true,
    });
    reloaded.unmount();
  });

  it('keeps the saved Shape Gap when changing Dash from document-backed layer settings', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [5, 30] } }, drawPresets: {} })
    );
    const { snapshots } = renderProviders();
    const layerArgs = { ...cloneDeep(lastSavedSettings.shape), lineDash: [7, 44] } as ToolArgs;

    act(() => snapshots.at(-1)!.tool.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
    act(() => snapshots.at(-1)!.tool.setToolArgs({ ...layerArgs, lineDash: [8, 44] } as ToolArgs));
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(lastSavedSettings.shape.lineDash).toEqual([8, 30]);
    expect(payload.tools.shape.lineDash).toEqual([8, 30]);
  });

  it('preserves a full Dash replacement when a later local Gap edit is queued', () => {
    vi.useFakeTimers();
    renderProviders();

    act(() => {
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { lineDash: null },
        current: { lineDash: [10, 10] },
      });
      scheduleToolSettingsStorageWrite({
        toolName: 'shape',
        previous: { lineDash: [10, 10] },
        current: { lineDash: [10, 2] },
      });
    });
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [8, 30] } }, drawPresets: {} })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineDash).toEqual([10, 2]);
  });

  it('flushes a pending write synchronously on pagehide when Web Locks are unavailable', () => {
    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined });
    const { snapshots, unmount } = renderProviders();
    const write = vi.spyOn(Storage.prototype, 'setItem');

    try {
      act(() => snapshots[0].tool.patchToolArgs('brush', { lineWidth: 29 }));
      expect(write).not.toHaveBeenCalled();
      act(() => window.dispatchEvent(new Event('pagehide')));

      expect(write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(
        29
      );
    } finally {
      unmount();
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('keeps pagehide settings behind the active cross-tab lock', async () => {
    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    type TestLock = { name: string; mode: 'exclusive' | 'shared' };
    const lock: TestLock = { name: TOOL_SETTINGS_STORAGE_KEY, mode: 'exclusive' };
    let releaseLock: (() => Promise<void>) | null = null;
    let released = false;
    const request = vi.fn(
      (_name: string, callback: (granted: TestLock) => void | Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          releaseLock = async () => {
            if (released) return;
            released = true;
            await Promise.resolve(callback(lock)).then(resolve, reject);
          };
        })
    );
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { sponge: { sceneLinear: true } }, drawPresets: {} })
    );
    const { snapshots, unmount } = renderProviders();
    const write = vi.spyOn(Storage.prototype, 'setItem');

    try {
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 29 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(1);
      act(() => window.dispatchEvent(new Event('pagehide')));
      expect(write).not.toHaveBeenCalled();

      await act(async () => releaseLock!());
      const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
      expect(payload.tools.brush.lineWidth).toBe(29);
      expect(payload.tools.sponge.sceneLinear).toBe(true);
    } finally {
      if (releaseLock && !released) await act(async () => releaseLock!());
      unmount();
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('retries a failed storage write after reacquiring the Web Lock', async () => {
    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    type TestLock = { name: string; mode: 'exclusive' | 'shared' };
    const lock: TestLock = { name: TOOL_SETTINGS_STORAGE_KEY, mode: 'exclusive' };
    const request = vi.fn((_name: string, callback: (granted: TestLock) => void | Promise<void>) =>
      Promise.resolve(callback(lock))
    );
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    const { snapshots, unmount } = renderProviders();
    let failWrite = true;
    const originalSetItem = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === TOOL_SETTINGS_STORAGE_KEY && failWrite) {
        throw new DOMException('Storage full', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });

    try {
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 35 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY)).toBeNull();

      failWrite = false;
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(request).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(2);
      expect(JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(
        35
      );
    } finally {
      unmount();
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('retries a rejected Web Lock request without writing outside the lock', async () => {
    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    type TestLock = { name: string; mode: 'exclusive' | 'shared' };
    const lock: TestLock = { name: TOOL_SETTINGS_STORAGE_KEY, mode: 'exclusive' };
    let requestCount = 0;
    const request = vi.fn((_name: string, callback: (granted: TestLock) => void | Promise<void>) => {
      requestCount += 1;
      if (requestCount === 1) return Promise.reject(new Error('lock rejected'));
      return Promise.resolve(callback(lock));
    });
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    const { snapshots, unmount } = renderProviders();
    const write = vi.spyOn(Storage.prototype, 'setItem');

    try {
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 31 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
      expect(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY)).toBeNull();

      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(request).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
      expect(JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(
        31
      );
    } finally {
      unmount();
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('serializes debounced writes through the same-origin lock', async () => {
    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    type TestLock = { name: string; mode: 'exclusive' | 'shared' };
    let holdFirst = true;
    let releaseFirst: (() => Promise<void>) | null = null;
    const lock: TestLock = { name: TOOL_SETTINGS_STORAGE_KEY, mode: 'exclusive' };
    const request = vi.fn(
      (_name: string, callback: (granted: TestLock) => void | Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          const run = () => Promise.resolve(callback(lock)).then(resolve, reject);
          if (holdFirst) {
            releaseFirst = async () => {
              holdFirst = false;
              await run();
            };
          } else {
            run();
          }
        })
    );
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    const { snapshots, unmount } = renderProviders();

    try {
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 23 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(1);

      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { alpha: 0.2 }));
      window.localStorage.setItem(
        TOOL_SETTINGS_STORAGE_KEY,
        JSON.stringify({ version: 1, tools: { sponge: { sceneLinear: true } }, drawPresets: {} })
      );
      const write = vi.spyOn(Storage.prototype, 'setItem');

      await act(async () => releaseFirst!());
      expect(write).not.toHaveBeenCalled();

      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(2);
      const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
      expect(payload.tools.brush).toMatchObject({ lineWidth: 23, alpha: 0.2 });
      expect(payload.tools.sponge.sceneLinear).toBe(true);
    } finally {
      unmount();
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('retries a debounce that expires before an outstanding Web Lock request settles', async () => {
    vi.useFakeTimers();
    const originalLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    type TestLock = { name: string; mode: 'exclusive' | 'shared' };
    const lock: TestLock = { name: TOOL_SETTINGS_STORAGE_KEY, mode: 'exclusive' };
    let requestCount = 0;
    const firstRequest = { settle: null as (() => void) | null };
    const request = vi.fn(
      (_name: string, callback: (granted: TestLock) => void | Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          requestCount += 1;
          const thisRequest = requestCount;
          Promise.resolve(callback(lock)).then(() => {
            if (thisRequest === 1) firstRequest.settle = () => resolve();
            else resolve();
          }, reject);
        })
    );
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request } });
    const { snapshots, unmount } = renderProviders();

    try {
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 23 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(1);
      expect(JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(
        23
      );

      // The lock callback has returned, but keep the released request promise pending to
      // model Web Locks scheduling its completion after another task can run.
      act(() => snapshots.at(-1)!.tool.patchToolArgs('brush', { alpha: 0.2 }));
      await act(async () => vi.advanceTimersByTimeAsync(500));
      expect(request).toHaveBeenCalledTimes(1);
      expect(
        JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.alpha
      ).toBeUndefined();

      const settleFirst = firstRequest.settle;
      firstRequest.settle = null;
      if (!settleFirst) throw new Error('First Web Lock request did not reach its settlement window');
      await act(async () => {
        settleFirst();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(request).toHaveBeenCalledTimes(2);
      const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
      expect(payload.tools.brush).toMatchObject({ lineWidth: 23, alpha: 0.2 });
    } finally {
      if (firstRequest.settle) {
        const settleFirst = firstRequest.settle;
        firstRequest.settle = null;
        await act(async () => {
          settleFirst();
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        });
      }
      unmount();
      if (originalLocks) Object.defineProperty(navigator, 'locks', originalLocks);
      else Reflect.deleteProperty(navigator, 'locks');
    }
  });

  it('merges an explicit document-backed Dash edit even when it matches the cached global value', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [8, 30] } }, drawPresets: {} })
    );
    const { snapshots } = renderProviders();
    const layerArgs = { ...cloneDeep(lastSavedSettings.shape), lineDash: [7, 44] } as ToolArgs;

    act(() => snapshots.at(-1)!.tool.setToolArgs(layerArgs, { persistSettings: false, isDocumentBacked: true }));
    act(() => snapshots.at(-1)!.tool.setToolArgs({ ...layerArgs, lineDash: [8, 44] } as ToolArgs));
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { shape: { lineDash: [6, 35] } }, drawPresets: {} })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineDash).toEqual([8, 35]);
  });

  it('persists every explicitly selected Brush preset field over a newer remote value', () => {
    vi.useFakeTimers();
    renderProviders();
    const preset = PAINT_PRESETS.brush[1];
    const presetSettings = {
      lineWidth: preset.lineWidth,
      alpha: preset.alpha,
      smoothing: preset.smoothing,
      blendMode: preset.blendMode,
    };
    act(() => scheduleExplicitToolSettingsStorageWrite('brush', presetSettings));

    // Another tab changed opacity after this tab hydrated. Selecting a named preset
    // must still apply its unchanged-in-this-tab opacity to the persisted snapshot.
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { brush: { alpha: 0.4, lineWidth: 18, smoothing: 12, blendMode: 'multiply' } },
        drawPresets: {},
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.brush).toMatchObject(presetSettings);
  });

  it('persists an explicit Draw preset value that matches this tab cache over a newer remote value', () => {
    vi.useFakeTimers();
    renderProviders();
    act(() => scheduleExplicitDrawPresetSettingsStorageWrite('pen', { lineWidth: 10 }));
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { brush: { lineWidth: 88 } },
        drawPresets: { pen: { lineWidth: 24 }, spray: { lineWidth: 68 } },
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.brush.lineWidth).toBe(88);
    expect(payload.drawPresets.pen.lineWidth).toBe(10);
    expect(payload.drawPresets.spray.lineWidth).toBe(68);
  });

  it('merges a pending per-pen Draw delta with settings written by another tab', () => {
    vi.useFakeTimers();
    renderProviders();
    const previous = cloneDeep(savedDrawPerPen.pen);
    const current = { ...previous, lineWidth: 29 };
    act(() => scheduleToolSettingsStorageWrite({ penType: 'pen', previous, current }));

    // Simulate another tab writing an unrelated preference after this tab hydrated.
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { brush: { lineWidth: 88 } }, drawPresets: { spray: { lineWidth: 68 } } })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.brush.lineWidth).toBe(88);
    expect(payload.drawPresets.pen.lineWidth).toBe(29);
    expect(payload.drawPresets.spray.lineWidth).toBe(68);
    expect(payload.tools.draw).toBeUndefined();
  });

  it('merges non-overlapping Dash and Gap edits from separate tabs', () => {
    vi.useFakeTimers();
    renderProviders();
    const previous = { lineDash: [5, 30] };
    const local = { lineDash: [5, 2] };

    act(() => {
      scheduleToolSettingsStorageWrite({ toolName: 'shape', previous, current: local });
      scheduleToolSettingsStorageWrite({ penType: 'pen-dashed', previous, current: local });
    });

    // A second tab changed the dash component after this tab hydrated.
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { shape: { lineDash: [8, 30] } },
        drawPresets: { 'pen-dashed': { lineDash: [8, 30] } },
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.shape.lineDash).toEqual([8, 2]);
    expect(payload.drawPresets['pen-dashed'].lineDash).toEqual([8, 2]);
  });

  it('persists only explicit Text toolbar changes, not a loaded layer style', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { text: { fontFamily: 'Arial', fontSize: 32, color: '#123456', bold: false } },
        drawPresets: {},
      })
    );
    renderProviders();

    saveLastSettings({
      toolName: 'text',
      fontFamily: 'Georgia',
      fontSize: 84,
      color: '#ff0000',
      bold: false,
    } as ToolArgs);
    act(() => vi.advanceTimersByTime(500));

    const afterLayerEdit = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(afterLayerEdit.tools.text).toEqual({ fontFamily: 'Arial', fontSize: 32, color: '#123456', bold: false });

    // The chosen font matches the contaminated in-memory value above, so this must
    // write the explicit selection rather than diffing against that singleton.
    saveTextToolPreferences({ fontFamily: 'Georgia' });
    act(() => vi.advanceTimersByTime(500));
    const afterFontCommit = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(afterFontCommit.tools.text.fontFamily).toBe('Georgia');

    saveTextToolPreferences({ bold: true });
    act(() => vi.advanceTimersByTime(500));
    const afterExplicitChange = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(afterExplicitChange.tools.text).toEqual({
      fontFamily: 'Georgia',
      fontSize: 32,
      color: '#123456',
      bold: true,
    });
  });

  it('applies a crop ratio change with its flag when merging a stale tab delta', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { crop: { aspectRatio: 4 / 3, useOriginalAspectRatio: false } },
        drawPresets: {},
      })
    );
    renderProviders();

    saveLastSettings({
      ...cloneDeep(defaultSettings.crop),
      aspectRatio: 16 / 9,
      useOriginalAspectRatio: false,
      toolName: 'crop',
    } as ToolArgs);
    // Another tab enabled Original Ratio after this tab hydrated.
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({ version: 1, tools: { crop: { useOriginalAspectRatio: true } }, drawPresets: {} })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.crop).toMatchObject({ aspectRatio: 16 / 9, useOriginalAspectRatio: false });
  });

  it('persists Original Ratio when the active document ratio is not a fixed preset', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { crop: { aspectRatio: 4 / 3, useOriginalAspectRatio: false } },
        drawPresets: {},
      })
    );
    renderProviders();

    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'crop',
        previous: {
          toolName: 'crop',
          aspectRatio: 4 / 3,
          useOriginalAspectRatio: false,
        } as ToolArgs,
        current: {
          toolName: 'crop',
          // A 1000x600 document is 5:3, which is not one of Crop's fixed presets.
          aspectRatio: 5 / 3,
          useOriginalAspectRatio: true,
        } as ToolArgs,
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.crop.useOriginalAspectRatio).toBe(true);
    expect(payload.tools.crop).not.toHaveProperty('aspectRatio');
  });

  it('preserves valid crop values when a coupled field is explicitly invalid', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: {
          crop: {
            aspectRatio: 4 / 3,
            useOriginalAspectRatio: false,
            overlayType: 'triangle',
            overlayOrientation: 2,
          },
        },
        drawPresets: {},
      })
    );
    renderProviders();

    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'crop',
        previous: {
          toolName: 'crop',
          aspectRatio: 4 / 3,
          useOriginalAspectRatio: false,
          overlayType: 'triangle',
          overlayOrientation: 2,
        } as ToolArgs,
        current: {
          toolName: 'crop',
          aspectRatio: Number.MIN_VALUE,
          useOriginalAspectRatio: false,
          overlayType: 'unsupported-overlay',
          overlayOrientation: 3,
          overlayVisibility: 'never',
        } as unknown as ToolArgs,
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.crop).toMatchObject({
      aspectRatio: 4 / 3,
      useOriginalAspectRatio: false,
      overlayType: 'triangle',
      overlayOrientation: 2,
      overlayVisibility: 'never',
    });
  });

  it('preserves a stored orientation when a same-type crop orientation is incompatible', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { crop: { overlayType: 'triangle', overlayOrientation: 2 } },
        drawPresets: {},
      })
    );
    renderProviders();

    act(() =>
      scheduleToolSettingsStorageWrite({
        toolName: 'crop',
        previous: {
          toolName: 'crop',
          overlayType: 'triangle',
          overlayOrientation: 2,
        } as ToolArgs,
        current: {
          toolName: 'crop',
          overlayType: 'triangle',
          overlayOrientation: 4,
          overlayVisibility: 'never',
        } as ToolArgs,
      })
    );
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.crop).toMatchObject({
      overlayType: 'triangle',
      overlayOrientation: 2,
      overlayVisibility: 'never',
    });
  });

  it('recovers a write after corrupt or oversized current storage without overwriting a future schema', () => {
    vi.useFakeTimers();
    window.localStorage.setItem(TOOL_SETTINGS_STORAGE_KEY, '{not json');
    const corrupt = renderProviders();
    act(() => corrupt.snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 42 }));
    act(() => vi.advanceTimersByTime(500));
    expect(JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null').tools.brush.lineWidth).toBe(42);

    corrupt.unmount();
    __resetToolSettingsPersistenceForTests();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: { brush: { lineWidth: 88, alpha: 0.33 }, unknown: 'x'.repeat(33_000) },
        drawPresets: {},
      })
    );
    const oversized = renderProviders();
    act(() => oversized.snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 43 }));
    act(() => vi.advanceTimersByTime(500));
    const recovered = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(recovered.tools.brush).toMatchObject({ lineWidth: 43, alpha: 0.33 });

    oversized.unmount();
    __resetToolSettingsPersistenceForTests();
    const future = JSON.stringify({ version: 99, tools: { brush: { lineWidth: 77 } }, futureField: true });
    window.localStorage.setItem(TOOL_SETTINGS_STORAGE_KEY, future);
    const futureSchema = renderProviders();
    act(() => futureSchema.snapshots.at(-1)!.tool.patchToolArgs('brush', { lineWidth: 44 }));
    act(() => vi.advanceTimersByTime(500));
    expect(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY)).toBe(future);
  });

  it('filters crop document ratios and unsupported control values', () => {
    vi.useFakeTimers();
    renderProviders();
    const write = vi.spyOn(Storage.prototype, 'setItem');

    saveLastSettings({
      toolName: 'crop',
      aspectRatio: 4 / 3,
      useOriginalAspectRatio: true,
      overlayType: 'triangle',
      overlayOrientation: 3,
    } as ToolArgs);
    saveLastSettings({
      toolName: 'shape',
      figure: 'rectangle',
      cornerRadius: 251,
      lineWidth: 7,
      alpha: 1,
    } as ToolArgs);
    saveLastSettings({ toolName: 'levels', brightness: 140, contrast: -40 } as ToolArgs);
    act(() => vi.advanceTimersByTime(500));

    const payload = JSON.parse(window.localStorage.getItem(TOOL_SETTINGS_STORAGE_KEY) ?? 'null');
    expect(payload.tools.crop.useOriginalAspectRatio).toBe(true);
    expect(payload.tools.crop).not.toHaveProperty('aspectRatio');
    expect(payload.tools.crop.overlayOrientation).toBe(3);
    expect(payload.tools.shape.lineWidth).toBe(7);
    expect(payload.tools.shape.cornerRadius).toBeUndefined();
    expect(payload.tools.levels).toMatchObject({ brightness: 140, contrast: -40 });
    expect(write).toHaveBeenCalled();

    __resetToolSettingsPersistenceForTests();
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: {
          crop: {
            aspectRatio: Number.MIN_VALUE,
            useOriginalAspectRatio: true,
            overlayType: 'triangle',
            overlayOrientation: 4.5,
          },
          shape: { figure: 'rectangle', cornerRadius: 251 },
          levels: { brightness: 151, contrast: -51 },
        },
        drawPresets: {},
      })
    );
    renderProviders();
    expect(lastSavedSettings.crop.useOriginalAspectRatio).toBe(true);
    expect(lastSavedSettings.crop.aspectRatio).toBe(defaultSettings.crop.aspectRatio);
    expect(lastSavedSettings.crop.overlayOrientation).toBe(defaultSettings.crop.overlayOrientation);
    expect(lastSavedSettings.shape.cornerRadius).toBe(defaultSettings.shape.cornerRadius);
    expect(lastSavedSettings.levels.brightness).toBe(defaultSettings.levels.brightness);
    expect(lastSavedSettings.levels.contrast).toBe(defaultSettings.levels.contrast);
  });

  it('hydrates marquee bounds independently for both selection tools', () => {
    window.localStorage.setItem(
      TOOL_SETTINGS_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        tools: {
          'rectangular-selection': { style: 'fixed-ratio', fixedRatio: 0.07, fixedWidth: 1.5, fixedHeight: 2000 },
          'elliptical-selection': { style: 'fixed-size', fixedRatio: 20.05, fixedWidth: 1, fixedHeight: 2001 },
        },
        drawPresets: {},
      })
    );

    renderProviders();

    expect(lastSavedSettings['rectangular-selection']).toMatchObject({
      style: 'fixed-ratio',
      fixedRatio: 0.07,
      fixedHeight: 2000,
    });
    expect(lastSavedSettings['rectangular-selection'].fixedWidth).toBe(
      defaultSettings['rectangular-selection'].fixedWidth
    );
    expect(lastSavedSettings['elliptical-selection']).toMatchObject({
      style: 'fixed-size',
      fixedWidth: 1,
    });
    expect(lastSavedSettings['elliptical-selection'].fixedRatio).toBe(
      defaultSettings['elliptical-selection'].fixedRatio
    );
    expect(lastSavedSettings['elliptical-selection'].fixedHeight).toBe(
      defaultSettings['elliptical-selection'].fixedHeight
    );
  });

  it('drops marquee geometry while retaining its options in the in-memory tool snapshot', () => {
    saveLastSettings({
      toolName: 'rectangular-selection',
      style: 'fixed-ratio',
      fixedRatio: 1.5,
      fixedWidth: 400,
      fixedHeight: 200,
      rect: { x1: 10, y1: 20, x2: 100, y2: 200 },
    });

    expect(lastSavedSettings['rectangular-selection']).toEqual({
      toolName: 'rectangular-selection',
      style: 'fixed-ratio',
      fixedRatio: 1.5,
      fixedWidth: 400,
      fixedHeight: 200,
    });
  });
});
