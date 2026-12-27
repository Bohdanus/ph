import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { isAutosaveRunning } from '../autosave-activity.ts';
import type { AutosaveMetadata, AutosaveRecord } from '../autosave-storage.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { Size } from '../general-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { ToolName } from '../tool-types.ts';
import type { TextToolArgs } from '../../tools/text.ts';
import type { DocumentImportOptions } from '../../hooks/useApp.ts';

const TOTAL_SIZE: Size = { width: 800, height: 600 };
const DOCUMENT_FRAME: DocumentFrame = { x: 0, y: 0, width: 800, height: 600 };
const DOCUMENT_ID = 'test-doc-id';

const baseMetadata: AutosaveMetadata = {
  fileName: 'test.psd',
  documentId: DOCUMENT_ID,
  documentRevision: 1,
  branchRevision: 0,
  historyIndex: 0,
  toolName: 'reposition' as ToolName,
  color: '#000000',
  backgroundColor: '#ffffff',
  totalSize: TOTAL_SIZE,
  documentFrame: DOCUMENT_FRAME,
  savedAt: Date.now(),
};

function createTextLayer(args: TextToolArgs, pos: Layer['pos']): Layer {
  return {
    id: 'text-layer-1',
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
    source: { kind: 'tool', args, pos },
    operations: [],
  };
}

const {
  storeState,
  savePsdMock,
  loadPsdMock,
  saveAutosaveMock,
  loadAutosaveMock,
  clearAutosaveMock,
  clearAutosaveIfCurrentMock,
  isAutosaveAvailableMock,
  commitDirtyToolMock,
  getLayersForAutosaveMock,
  currentToolState,
  setImageFromUploadMock,
  confirmDiscardMock,
} = vi.hoisted(() => ({
  storeState: {
    hasImage: true,
    hasUnsavedChanges: false,
    fileName: 'test.psd',
    totalSize: { width: 800, height: 600 } as Size,
    documentFrame: { x: 0, y: 0, width: 800, height: 600 } as DocumentFrame,
    documentResolution: 300,
    documentId: 'test-doc-id',
    documentRevision: 1,
    branchRevision: 0,
    historyIndex: 0,
    toolName: 'reposition' as ToolName,
    color: '#000000',
    backgroundColor: '#ffffff',
    layers: {} as LayersRecord,
  },
  savePsdMock: vi.fn(),
  loadPsdMock: vi.fn(),
  saveAutosaveMock: vi.fn(),
  loadAutosaveMock: vi.fn(),
  clearAutosaveMock: vi.fn(),
  clearAutosaveIfCurrentMock: vi.fn(),
  isAutosaveAvailableMock: vi.fn(),
  commitDirtyToolMock: vi.fn(),
  getLayersForAutosaveMock: vi.fn(),
  currentToolState: {
    toolArgs: { toolName: 'reposition' } as Record<string, unknown>,
    getToolArgsForCommit: () => currentToolState.toolArgs,
  },
  setImageFromUploadMock: vi.fn(),
  confirmDiscardMock: vi.fn(),
}));

vi.mock('../StoreContext.tsx', () => ({
  useStore: () => [
    {
      hasImage: storeState.hasImage,
      hasUnsavedChanges: storeState.hasUnsavedChanges,
      fileName: storeState.fileName,
      totalSize: storeState.totalSize,
      documentFrame: storeState.documentFrame,
      documentResolution: storeState.documentResolution,
      documentId: storeState.documentId,
      documentRevision: storeState.documentRevision,
      branchRevision: storeState.branchRevision,
      historyIndex: storeState.historyIndex,
      toolName: storeState.toolName,
      color: storeState.color,
      backgroundColor: storeState.backgroundColor,
      layers: storeState.layers,
      getCurrentState: () => storeState,
      isWorkspaceShell: () => false,
    },
    vi.fn(),
  ],
}));

vi.mock('../useLayer.ts', () => ({
  useLayers: () => ({ commitDirtyTool: commitDirtyToolMock, getLayersForAutosave: getLayersForAutosaveMock }),
}));

vi.mock('../UnsavedChangesContext.tsx', () => ({
  useUnsavedChanges: () => ({
    confirmDiscard: confirmDiscardMock,
    isDocumentDirty: () => false,
    // Recovery asks through this (PEWORK-601); the answer is still `confirmDiscardMock`'s.
    requestReplacement: async (reason: string) =>
      (await confirmDiscardMock(reason)) ? { isCurrent: () => true, renew: async () => true } : null,
  }),
}));

vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => currentToolState,
}));

vi.mock('../../hooks/useApp.ts', () => ({
  useApp: () => ({ setImageFromUpload: setImageFromUploadMock }),
  documentImportRevision: () => 0,
}));

vi.mock('../psd-utils.ts', () => ({
  savePsd: savePsdMock,
  loadPsd: loadPsdMock,
}));

vi.mock('../autosave-storage.ts', () => ({
  loadAutosave: loadAutosaveMock,
  saveAutosave: saveAutosaveMock,
  clearAutosave: clearAutosaveMock,
  clearAutosaveIfCurrent: clearAutosaveIfCurrentMock,
  isAutosaveAvailable: isAutosaveAvailableMock,
}));

vi.mock('../../components/AutoSaveRecoveryBanner/AutoSaveRecoveryBanner.tsx', () => ({
  default: ({
    metadata,
    busy,
    dismissError,
    onDismiss,
  }: {
    metadata: AutosaveMetadata;
    busy: boolean;
    dismissError: string | null;
    onDismiss: () => Promise<void>;
  }) => (
    <div
      aria-atomic="false"
      aria-describedby="mock-autosave-recovery-description"
      aria-labelledby="mock-autosave-recovery-title"
      aria-modal="true"
      data-busy={String(busy)}
      data-filename={metadata.fileName}
      data-testid="mock-banner"
      role="alertdialog"
    >
      <h2 id="mock-autosave-recovery-title">Recovery Available</h2>
      <div id="mock-autosave-recovery-description">
        AutoSave found a recovery copy of your previous document.
        {dismissError && <p>{dismissError}</p>}
      </div>
      <button data-testid="mock-dismiss-button" onClick={onDismiss} type="button">
        Dismiss
      </button>
    </div>
  ),
}));

type Api = ReturnType<typeof useAutoSave>;

const Probe = ({ onReady }: { onReady: (api: Api) => void }) => {
  onReady(useAutoSave());
  return null;
};

function resetState() {
  storeState.hasImage = true;
  storeState.hasUnsavedChanges = false;
  storeState.fileName = 'test.psd';
  storeState.totalSize = { width: 800, height: 600 };
  storeState.documentFrame = { x: 0, y: 0, width: 800, height: 600 };
  storeState.documentId = DOCUMENT_ID;
  storeState.documentRevision = 1;
  storeState.branchRevision = 0;
  storeState.historyIndex = 0;
  storeState.toolName = 'reposition';
  storeState.color = '#000000';
  storeState.backgroundColor = '#ffffff';
  storeState.layers = {};
  currentToolState.toolArgs = { toolName: 'reposition' };
}

function setupCommonMocks() {
  isAutosaveAvailableMock.mockReturnValue(true);
  commitDirtyToolMock.mockReturnValue({});
  getLayersForAutosaveMock.mockReturnValue({});
  savePsdMock.mockResolvedValue(new ArrayBuffer(8));
  saveAutosaveMock.mockResolvedValue(undefined);
  clearAutosaveMock.mockResolvedValue(undefined);
  clearAutosaveIfCurrentMock.mockReset();
  clearAutosaveIfCurrentMock.mockResolvedValue({ status: 'deleted', deleted: baseMetadata });
  setImageFromUploadMock.mockImplementation(async (_data: unknown, options?: DocumentImportOptions) => {
    options?.onPublished?.({ documentId: storeState.documentId });
    return true;
  });
  confirmDiscardMock.mockResolvedValue(true);
  loadPsdMock.mockResolvedValue({ size: TOTAL_SIZE, layers: {}, warnings: [] });
  // Drop queued once-values a failed test left behind, so it cannot feed the next test's startup read.
  loadAutosaveMock.mockReset();
  loadAutosaveMock.mockResolvedValue(null);
}

interface MountResult {
  api: Api;
  rerender: () => void;
  unmount: () => void;
}

function mount(setup?: () => void): MountResult {
  resetState();
  setup?.();
  const api = {} as Api;
  const onReady = (value: Api) => {
    Object.assign(api, value);
  };
  const element = () => createElement(AutoSaveProvider, null, createElement(Probe, { onReady }));
  const { rerender: rawRerender, unmount } = render(element());
  return { api, rerender: () => rawRerender(element()), unmount };
}

/**
 * Mount and let the startup recovery check finish (it resolves to "no stored copy" by default). No
 * autosave may be written while that check is pending (PEWORK-66), so save-trigger cases start after it.
 */
async function mountChecked(setup?: () => void): Promise<MountResult> {
  const result = mount(setup);
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
  expect(result.api.isCheckingAutosave).toBe(false);
  return result;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AutoSaveProvider: context value', () => {
  beforeEach(() => {
    setupCommonMocks();
  });

  it('exposes isAutosaveAvailable from the storage module', () => {
    const { api } = mount();
    expect(api.isAutosaveAvailable).toBe(true);
  });

  it('exposes false when IndexedDB is unavailable', () => {
    isAutosaveAvailableMock.mockReturnValue(false);
    const { api } = mount();
    expect(api.isAutosaveAvailable).toBe(false);
  });

  it('starts with no autosave metadata and pendingAutosave false', () => {
    loadAutosaveMock.mockResolvedValue(null);
    const { api } = mount();
    expect(api.autosaveMetadata).toBe(null);
    expect(api.pendingAutosave).toBe(false);
  });
});

describe('AutoSaveProvider: initial load', () => {
  beforeEach(() => {
    setupCommonMocks();
  });

  it('loads existing autosave metadata on mount', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
  });

  it('does not load autosave when IndexedDB is unavailable', () => {
    isAutosaveAvailableMock.mockReturnValue(false);
    mount();
    expect(loadAutosaveMock).not.toHaveBeenCalled();
  });
});

describe('AutoSaveProvider: save trigger', () => {
  beforeEach(() => {
    setupCommonMocks();
    vi.useFakeTimers();
  });

  it('debounces saves for 1 second', async () => {
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('writes the Background marker beside the PSD, and none for a document without a Background (PEWORK-259)', async () => {
    const background = { id: 'background', order: 0, isBedrock: true } as unknown as Layer;
    const top = { id: 'top', order: 1, isBedrock: false } as unknown as Layer;
    getLayersForAutosaveMock.mockReturnValue({ top, background });
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    expect(savePsdMock).toHaveBeenCalledWith(
      { top, background },
      storeState.totalSize,
      storeState.documentFrame,
      // The last look before the rasterization (PEMSG-7530); it answers no layers of its own.
      expect.any(Function),
      300
    );
    expect(savePsdMock.mock.calls[0]![3]()).toBeUndefined();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock.mock.calls[0]![0].metadata.background).toEqual({
      version: 1,
      layerCount: 2,
      backgroundIndex: 0,
    });
  });

  it('writes no Background marker for a document whose bottom layer is ordinary', async () => {
    getLayersForAutosaveMock.mockReturnValue({
      named: { id: 'named', name: 'Background', order: 0, isBedrock: false, locked: true } as unknown as Layer,
    });
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock.mock.calls[0]![0].metadata).not.toHaveProperty('background');
  });

  it('debounces and saves active text drafts without a committed document change', async () => {
    const { rerender } = await mountChecked(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = {
        toolName: 'text',
        text: 'first',
        rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(getLayersForAutosaveMock).not.toHaveBeenCalled();

    currentToolState.toolArgs = {
      toolName: 'text',
      text: 'latest',
      rect: { x1: 0, y1: 0, x2: 120, y2: 40 },
    };
    await act(async () => {
      rerender();
    });
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    expect(getLayersForAutosaveMock).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
      await Promise.resolve();
    });
    expect(getLayersForAutosaveMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('does not autosave an untouched text placeholder', async () => {
    await mountChecked(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = {
        toolName: 'text',
        text: 'Lorem ipsum',
        placeholderUntouched: true,
        rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(getLayersForAutosaveMock).not.toHaveBeenCalled();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('does not autosave an unchanged existing text edit', async () => {
    const sourceArgs: TextToolArgs = {
      toolName: 'text',
      text: 'Original',
      rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 32,
      italic: false,
      lineHeight: 1,
    };
    const pos = { x: 120, y: 75, width: 100, height: 40 };
    const layer = createTextLayer(sourceArgs, pos);

    await mountChecked(() => {
      storeState.toolName = 'text';
      storeState.layers = { [layer.id]: layer };
      currentToolState.toolArgs = {
        ...sourceArgs,
        editingLayerId: layer.id,
        rect: { x1: 120, y1: 75, x2: 220, y2: 115 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(getLayersForAutosaveMock).not.toHaveBeenCalled();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('autosaves geometry-only edits to an existing text layer', async () => {
    const sourceArgs: TextToolArgs = {
      toolName: 'text',
      text: 'Original',
      rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 32,
      italic: false,
      lineHeight: 1,
    };
    const pos = { x: 120, y: 75, width: 100, height: 40 };
    const layer = createTextLayer(sourceArgs, pos);

    await mountChecked(() => {
      storeState.toolName = 'text';
      storeState.layers = { [layer.id]: layer };
      currentToolState.toolArgs = {
        ...sourceArgs,
        editingLayerId: layer.id,
        rect: { x1: 130, y1: 85, x2: 230, y2: 125 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });

    expect(getLayersForAutosaveMock).toHaveBeenCalledTimes(1);
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('clears an autosave when an uncommitted text draft is cancelled', async () => {
    const { rerender } = await mountChecked(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = {
        toolName: 'text',
        text: 'draft',
        rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);

    currentToolState.toolArgs = { toolName: 'text', text: '', rect: null };
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(clearAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['succeeds', (finish: (buffer: ArrayBuffer) => void) => finish(new ArrayBuffer(8))],
    ['fails', (_finish: unknown, fail: (error: Error) => void) => fail(new Error('encode failed'))],
  ])('says an autosave is running until its encode %s', async (_label, settle) => {
    let finish!: (buffer: ArrayBuffer) => void;
    let fail!: (error: Error) => void;
    savePsdMock.mockImplementation(
      () =>
        new Promise<ArrayBuffer>((resolve, reject) => {
          finish = resolve;
          fail = reject;
        })
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    expect(isAutosaveRunning()).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(isAutosaveRunning()).toBe(true);

    await act(async () => {
      settle(finish, fail);
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    });
    expect(isAutosaveRunning()).toBe(false);
    logged.mockRestore();
  });

  it('does not persist a text draft when it is cancelled during serialization', async () => {
    let finishSerialization: (buffer: ArrayBuffer) => void = () => {
      throw new Error('Serialization did not start');
    };
    savePsdMock.mockImplementation(
      () =>
        new Promise<ArrayBuffer>((resolve) => {
          finishSerialization = resolve;
        })
    );
    const { rerender } = await mountChecked(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = {
        toolName: 'text',
        text: 'draft',
        rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
    });
    expect(savePsdMock).toHaveBeenCalledTimes(1);

    currentToolState.toolArgs = { toolName: 'text', text: '', rect: null };
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(clearAutosaveMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishSerialization(new ArrayBuffer(8));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
  });

  it('clears autosave after a storage write already in progress', async () => {
    let finishStorageWrite: () => void = () => {
      throw new Error('Storage write did not start');
    };
    saveAutosaveMock.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishStorageWrite = resolve;
        })
    );
    const { rerender } = await mountChecked(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = {
        toolName: 'text',
        text: 'draft',
        rect: { x1: 0, y1: 0, x2: 100, y2: 40 },
      };
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);

    currentToolState.toolArgs = { toolName: 'text', text: '', rect: null };
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    await act(async () => {
      finishStorageWrite();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(clearAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('saves the dirty version again when an invalidated write finishes before a queued clear', async () => {
    let finishStorageWrite: () => void = () => {
      throw new Error('Storage write did not start');
    };
    let finishClear: () => void = () => {
      throw new Error('Autosave clear did not start');
    };
    let storedHistoryIndex: number | null = null;
    saveAutosaveMock
      .mockImplementationOnce(
        ({ metadata }: AutosaveRecord) =>
          new Promise<void>((resolve) => {
            finishStorageWrite = () => {
              storedHistoryIndex = metadata.historyIndex;
              resolve();
            };
          })
      )
      .mockImplementationOnce(async ({ metadata }: AutosaveRecord) => {
        storedHistoryIndex = metadata.historyIndex;
      });
    clearAutosaveMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClear = resolve;
        })
    );

    const { rerender } = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
      storeState.historyIndex = 0;
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);

    storeState.hasUnsavedChanges = false;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    await act(async () => {
      finishStorageWrite();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
    expect(storedHistoryIndex).toBe(0);
    expect(clearAutosaveMock).toHaveBeenCalledTimes(1);

    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(1000);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishClear();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);
    expect(storedHistoryIndex).toBe(0);
  });

  it('restores the current snapshot when a stale write finishes after reverting to a saved version', async () => {
    let storedHistoryIndex: number | null = null;
    let finishStorageWrite: () => void = () => {
      throw new Error('Storage write did not start');
    };
    saveAutosaveMock
      .mockImplementationOnce(async ({ metadata }: AutosaveRecord) => {
        storedHistoryIndex = metadata.historyIndex;
      })
      .mockImplementationOnce(
        ({ metadata }: AutosaveRecord) =>
          new Promise<void>((resolve) => {
            finishStorageWrite = () => {
              storedHistoryIndex = metadata.historyIndex;
              resolve();
            };
          })
      )
      .mockImplementationOnce(async ({ metadata }: AutosaveRecord) => {
        storedHistoryIndex = metadata.historyIndex;
      });

    const { rerender } = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
      storeState.historyIndex = 0;
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    expect(storedHistoryIndex).toBe(0);

    storeState.historyIndex = 1;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(11_000);
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
    expect(saveAutosaveMock).toHaveBeenCalledTimes(2);

    storeState.historyIndex = 0;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(storedHistoryIndex).toBe(0);

    await act(async () => {
      finishStorageWrite();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });

    expect(saveAutosaveMock).toHaveBeenCalledTimes(3);
    expect(storedHistoryIndex).toBe(0);
  });

  it('does not save when hasImage is false', async () => {
    await mountChecked(() => {
      storeState.hasImage = false;
      storeState.hasUnsavedChanges = true;
    });

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
  });

  it('does not save when hasUnsavedChanges is false', async () => {
    await mountChecked();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
  });

  it('clears autosave and resets metadata when saved', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    vi.useFakeTimers();
    const { api, rerender } = await mountChecked();

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toBe(null);

    await act(async () => {
      vi.advanceTimersByTime(1100);
    });
    await act(async () => {
      await Promise.resolve();
    });

    storeState.hasUnsavedChanges = false;
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(10);
    });
    expect(clearAutosaveMock).toHaveBeenCalledTimes(1);
    expect(api.autosaveMetadata).toBe(null);
  });

  it('does not clear autosave on initial mount', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = await mountChecked();

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('dismisses banner when user starts editing', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    vi.useFakeTimers();
    const { api, rerender } = await mountChecked();

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toBe(null);
    expect(screen.queryByTestId('mock-banner')).not.toBeInTheDocument();
  });

  it('dismisses banner when document is replaced (new documentId)', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api, rerender } = await mountChecked(() => {
      storeState.hasImage = false;
      storeState.documentId = 'old-doc';
    });

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    clearAutosaveMock.mockClear();

    storeState.hasImage = true;
    storeState.hasUnsavedChanges = false;
    storeState.documentId = 'new-doc';
    await act(async () => {
      rerender();
      await Promise.resolve();
    });

    // PEWORK-1067: the offered copy is retired by an exact compare-delete, never by deleting whatever the slot holds.
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1);
    const accepts = clearAutosaveIfCurrentMock.mock.calls[0][0] as (record: AutosaveRecord) => boolean;
    expect(accepts({ metadata: { ...baseMetadata }, buffer: new ArrayBuffer(8) })).toBe(true);
    expect(accepts({ metadata: { ...baseMetadata, documentId: 'other-tab' }, buffer: new ArrayBuffer(8) })).toBe(false);
    expect(
      accepts({ metadata: { ...baseMetadata, savedAt: baseMetadata.savedAt + 1 }, buffer: new ArrayBuffer(8) })
    ).toBe(false);
    expect(api.autosaveMetadata).toBe(null);
  });

  it('skips autosave when recovery is in progress', async () => {
    vi.useFakeTimers();

    const pendingPromise = new Promise<unknown>(() => {});
    loadAutosaveMock
      .mockResolvedValueOnce({ metadata: baseMetadata, buffer: new ArrayBuffer(8) } as AutosaveRecord)
      .mockReturnValueOnce(pendingPromise as unknown as AutosaveRecord | null);

    const { api, rerender } = await mountChecked();

    await act(async () => {
      await Promise.resolve();
    });
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    clearAutosaveMock.mockClear();
    saveAutosaveMock.mockClear();

    act(() => {
      api.recoverFromAutosave();
    });

    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
  });

  it('sets pendingAutosave true during save, false after', async () => {
    const { api } = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });

    let resolveSave: () => void = () => {};
    saveAutosaveMock.mockReturnValue(
      new Promise<void>((resolve) => {
        resolveSave = resolve;
      })
    );

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.pendingAutosave).toBe(true);

    await act(async () => {
      resolveSave();
    });
    expect(api.pendingAutosave).toBe(false);
  });
});

describe('AutoSaveProvider: recoverFromAutosave', () => {
  beforeEach(() => {
    setupCommonMocks();
  });

  it('restores as unsaved work and keeps the stored copy on recovery', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount(() => {
      storeState.hasImage = false;
    });

    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));

    const psdLayers: LayersRecord = {
      'layer-1': { id: 'layer-1', name: 'Layer 1' } as unknown as Layer,
    };
    loadPsdMock.mockResolvedValue({ size: TOTAL_SIZE, layers: psdLayers, warnings: [] });

    await act(async () => {
      await api.recoverFromAutosave();
    });

    // A record written before the Background marker existed recovers without one, as before.
    expect(loadPsdMock).toHaveBeenCalledWith(new ArrayBuffer(8), {
      background: undefined,
      isWanted: expect.any(Function),
    });
    // Asked at the codec's yield, nothing has overtaken this request: the decode goes on (PEWORK-95).
    expect(loadPsdMock.mock.calls[0][1]?.isWanted?.()).toBe(true);
    expect(setImageFromUploadMock).toHaveBeenCalledWith(
      { fileName: baseMetadata.fileName, document: { size: TOTAL_SIZE, layers: psdLayers, warnings: [] } },
      {
        hasUnsavedChanges: true,
        startedAtRevision: 0,
        callerIsLive: expect.any(Function),
        approval: expect.any(Object),
        onPublished: expect.any(Function),
      }
    );
    // The grant it began under is still the owner, so the import's own authority question is answered yes.
    expect(setImageFromUploadMock.mock.calls[0][1]?.callerIsLive?.()).toBe(true);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toBe(null);
  });

  it('hands the record’s Background marker to the PSD reader (PEWORK-259)', async () => {
    const background = { version: 1, layerCount: 2, backgroundIndex: 0 } as const;
    loadAutosaveMock.mockResolvedValue({ metadata: { ...baseMetadata, background }, buffer: new ArrayBuffer(8) });
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual({ ...baseMetadata, background }));

    await act(async () => {
      await api.recoverFromAutosave();
    });

    expect(loadPsdMock).toHaveBeenCalledWith(new ArrayBuffer(8), { background, isWanted: expect.any(Function) });
  });

  it.each([
    ['the import is declined or superseded', () => setImageFromUploadMock.mockResolvedValueOnce(false)],
    ['the stored copy cannot be decoded', () => loadPsdMock.mockRejectedValueOnce(new Error('damaged'))],
  ])('keeps the prompt and the stored copy when %s', async (_label, arrange) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    arrange();
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));

    await act(async () => {
      await api.recoverFromAutosave();
    });

    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
  });

  it('ignores Dismiss while a recovery is in progress', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    let finishImport: (opened: boolean) => void = () => {};
    setImageFromUploadMock.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        finishImport = resolve;
      })
    );
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));

    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = api.recoverFromAutosave();
    });
    await act(async () => {
      await api.dismissAutosave();
    });
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    await act(async () => {
      finishImport(false);
      await recovery;
    });
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
  });

  const NEWER_METADATA: AutosaveMetadata = { ...baseMetadata, savedAt: baseMetadata.savedAt + 5000, historyIndex: 4 };

  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it('a copy that replaced the offered one while the read was held is offered, not opened, and not deleted', async () => {
    const offered = { metadata: baseMetadata, buffer: new ArrayBuffer(8) };
    loadAutosaveMock.mockResolvedValue(offered);
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    const held = deferred<AutosaveRecord | null>();
    loadAutosaveMock.mockReturnValueOnce(held.promise);

    let recovery: Promise<void> = Promise.resolve();
    await act(async () => {
      recovery = api.recoverFromAutosave();
    });
    // Another tab's newer checkpoint is what the slot holds when the held read returns.
    const background = { version: 1, layerCount: 2, backgroundIndex: 0 } as const;
    const newerMetadata: AutosaveMetadata = { ...NEWER_METADATA, background };
    const newer = { metadata: newerMetadata, buffer: new ArrayBuffer(16) };
    await act(async () => {
      held.resolve(newer);
      await recovery;
    });

    expect(loadPsdMock).not.toHaveBeenCalled();
    expect(setImageFromUploadMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveIfCurrentMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toEqual(newerMetadata);

    // Only a fresh, explicit Recover opens it, with its own bytes and its own metadata.
    loadAutosaveMock.mockResolvedValue(newer);
    await act(async () => {
      await api.recoverFromAutosave();
    });
    expect(loadPsdMock).toHaveBeenCalledTimes(1);
    expect(loadPsdMock.mock.calls[0][0]).toBe(newer.buffer);
    expect(loadPsdMock.mock.calls[0][1]).toMatchObject({ background });
    expect(setImageFromUploadMock).toHaveBeenCalledTimes(1);
    expect(setImageFromUploadMock.mock.calls[0][0]).toMatchObject({ fileName: newerMetadata.fileName });
    expect(api.autosaveMetadata).toBe(null);
  });

  it('a Recover that is waiting at the question starts no second question, read or delete beside it', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    const reads = loadAutosaveMock.mock.calls.length;
    clearAutosaveIfCurrentMock.mockClear();
    const answer = deferred<boolean>();
    confirmDiscardMock.mockReturnValueOnce(answer.promise);

    let first: Promise<void> = Promise.resolve();
    await act(async () => {
      first = api.recoverFromAutosave();
    });
    await act(async () => {
      await api.recoverFromAutosave();
      await api.dismissAutosave();
    });
    expect(confirmDiscardMock).toHaveBeenCalledTimes(1);
    expect(clearAutosaveIfCurrentMock).not.toHaveBeenCalled();
    expect(loadAutosaveMock).toHaveBeenCalledTimes(reads);

    await act(async () => {
      answer.resolve(true);
      await first;
    });
    expect(loadAutosaveMock).toHaveBeenCalledTimes(reads + 1);
    expect(setImageFromUploadMock).toHaveBeenCalledTimes(1);
    expect(clearAutosaveIfCurrentMock).not.toHaveBeenCalled();
  });

  it('a Dismiss whose delete is waiting starts no Recover or second delete beside it, and shows the offer busy', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    const reads = loadAutosaveMock.mock.calls.length;
    clearAutosaveIfCurrentMock.mockClear();
    const deletion = deferred<{ status: 'deleted'; deleted: AutosaveMetadata }>();
    clearAutosaveIfCurrentMock.mockReturnValueOnce(deletion.promise);

    let dismissal: Promise<void> = Promise.resolve();
    await act(async () => {
      dismissal = api.dismissAutosave();
    });
    expect(screen.getByTestId('mock-banner')).toHaveAttribute('data-busy', 'true');
    let competing: Promise<unknown> = Promise.resolve();
    await act(async () => {
      // Not awaited: a second delete would queue behind the first and wait for it.
      competing = Promise.all([api.recoverFromAutosave(), api.dismissAutosave()]);
    });
    // The question was not even asked and nothing was read or decoded.
    expect(confirmDiscardMock).not.toHaveBeenCalled();
    expect(loadAutosaveMock).toHaveBeenCalledTimes(reads);
    expect(loadPsdMock).not.toHaveBeenCalled();

    await act(async () => {
      deletion.resolve({ status: 'deleted', deleted: baseMetadata });
      await dismissal;
      await competing;
    });
    // The delete was asked for once, however many times it was clicked.
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1);
    expect(api.autosaveMetadata).toBe(null);
    expect(setImageFromUploadMock).not.toHaveBeenCalled();
  });

  it('every way a recovery or dismissal ends gives the claim back: a refused question, a failed decode, a failed delete', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount(() => {
      storeState.hasImage = false;
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    clearAutosaveIfCurrentMock.mockClear();

    // The question itself fails.
    confirmDiscardMock.mockRejectedValueOnce(new Error('dialog failed'));
    await act(async () => {
      await expect(api.recoverFromAutosave()).rejects.toThrow('dialog failed');
    });
    expect(setImageFromUploadMock).not.toHaveBeenCalled();
    // The question is answered No.
    confirmDiscardMock.mockResolvedValueOnce(false);
    await act(async () => {
      await api.recoverFromAutosave();
    });
    expect(setImageFromUploadMock).not.toHaveBeenCalled();
    // The decode fails.
    loadPsdMock.mockRejectedValueOnce(new Error('damaged'));
    await act(async () => {
      await api.recoverFromAutosave();
    });
    expect(confirmDiscardMock).toHaveBeenCalledTimes(3);
    // The delete fails.
    clearAutosaveIfCurrentMock.mockResolvedValueOnce({ status: 'error', cause: new Error('aborted') });
    await act(async () => {
      await api.dismissAutosave();
    });
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1);
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    // Each of them can be asked for again, and the last one wins nothing it had not asked for.
    await act(async () => {
      await api.dismissAutosave();
    });
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(2);
    expect(api.autosaveMetadata).toBe(null);
  });

  it('does nothing when no metadata exists', async () => {
    loadAutosaveMock.mockResolvedValue(null);
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toBe(null));

    await act(async () => {
      await api.recoverFromAutosave();
    });

    expect(loadPsdMock).not.toHaveBeenCalled();
    expect(setImageFromUploadMock).not.toHaveBeenCalled();
  });
});

describe('AutoSaveProvider: dismissAutosave', () => {
  beforeEach(() => {
    setupCommonMocks();
  });

  it('clears autosave and resets metadata, deciding on the record the deleting transaction reads', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));

    clearAutosaveMock.mockClear();
    clearAutosaveIfCurrentMock.mockClear();
    const reads = loadAutosaveMock.mock.calls.length;
    await act(async () => {
      await api.dismissAutosave();
    });

    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1);
    // No read of its own first and no unconditional delete after it: that pair is the window a newer copy slips through.
    expect(loadAutosaveMock).toHaveBeenCalledTimes(reads);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toBe(null);
  });

  it('deletes only the exact copy that was offered, not the same document or a later checkpoint of it', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    clearAutosaveIfCurrentMock.mockClear();

    await act(async () => {
      await api.dismissAutosave();
    });

    const accepts = clearAutosaveIfCurrentMock.mock.calls[0][0] as (record: AutosaveRecord) => boolean;
    const record = (metadata: AutosaveMetadata): AutosaveRecord => ({ metadata, buffer: new ArrayBuffer(8) });
    expect(accepts(record({ ...baseMetadata }))).toBe(true);
    expect(accepts(record({ ...baseMetadata, savedAt: baseMetadata.savedAt + 1 }))).toBe(false);
    expect(accepts(record({ ...baseMetadata, documentRevision: baseMetadata.documentRevision + 1 }))).toBe(false);
    expect(accepts(record({ ...baseMetadata, documentId: 'another-document' }))).toBe(false);
    expect(accepts(record({ ...baseMetadata, branchRevision: (baseMetadata.branchRevision ?? 0) + 1 }))).toBe(false);
    expect(accepts(record({ ...baseMetadata, historyIndex: baseMetadata.historyIndex + 1 }))).toBe(false);
  });

  it('keeps the recovery copy and reports a retryable error when clearing fails', async () => {
    const storageError = new Error('transaction aborted');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    clearAutosaveIfCurrentMock.mockClear();
    clearAutosaveIfCurrentMock
      .mockResolvedValueOnce({ status: 'error', cause: storageError })
      .mockResolvedValueOnce({ status: 'deleted', deleted: baseMetadata });

    fireEvent.click(screen.getByTestId('mock-dismiss-button'));

    await waitFor(() => {
      expect(api.autosaveMetadata).toEqual(baseMetadata);
      expect(screen.getByRole('alertdialog')).toHaveAccessibleDescription(
        /Could not clear the recovery copy\. Please try again\./
      );
    });
    expect(consoleError).toHaveBeenCalledWith('AutoSave: Failed to dismiss recovery copy', storageError);

    fireEvent.click(screen.getByTestId('mock-dismiss-button'));

    await waitFor(() => {
      expect(api.autosaveMetadata).toBe(null);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(2);
  });

  /** The one stored slot, with the semantics of the real compare-delete: the decision is made on what the slot holds NOW. */
  function slotModel(initial: AutosaveRecord | null) {
    const slot = { current: initial };
    clearAutosaveIfCurrentMock.mockImplementation(async (accepts: (record: AutosaveRecord) => boolean) => {
      const record = slot.current;
      if (!record) return { status: 'missing' };
      if (!accepts(record)) return { status: 'other-copy', current: record.metadata };
      slot.current = null;
      return { status: 'deleted', deleted: record.metadata };
    });
    return slot;
  }
  const newerRecord = (): AutosaveRecord => ({
    metadata: {
      ...baseMetadata,
      savedAt: baseMetadata.savedAt + 5000,
      historyIndex: (baseMetadata.historyIndex ?? 0) + 2,
    },
    buffer: new ArrayBuffer(16),
  });

  it('keeps a newer checkpoint that landed before the delete, and offers it instead of the copy that was dismissed', async () => {
    const offered: AutosaveRecord = { metadata: baseMetadata, buffer: new ArrayBuffer(8) };
    loadAutosaveMock.mockResolvedValue(offered);
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    // Another tab replaced the slot after this tab read it.
    const slot = slotModel(newerRecord());
    const newer = slot.current;

    await act(async () => {
      await api.dismissAutosave();
    });

    expect(slot.current).toBe(newer);
    expect(api.autosaveMetadata).toEqual(newer!.metadata);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it("empties the slot when the offered copy is dismissed, so a checkpoint written afterwards is nobody's to lose", async () => {
    const offered: AutosaveRecord = { metadata: baseMetadata, buffer: new ArrayBuffer(8) };
    loadAutosaveMock.mockResolvedValue(offered);
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    const slot = slotModel(offered);

    await act(async () => {
      await api.dismissAutosave();
    });
    expect(slot.current).toBe(null);
    expect(api.autosaveMetadata).toBe(null);
    // Nothing of this dismissal is left pending that could delete what is written next.
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('treats a slot that is already empty as dismissed', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api } = mount();
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    slotModel(null);

    await act(async () => {
      await api.dismissAutosave();
    });

    expect(api.autosaveMetadata).toBe(null);
  });
});

describe('AutoSaveProvider: recovery banner', () => {
  beforeEach(() => {
    setupCommonMocks();
  });

  it('renders the banner when autosaveMetadata exists', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    mount();
    const banner = await screen.findByTestId('mock-banner');
    expect(banner).toHaveAttribute('data-filename', 'test.psd');
  });

  it('does not render the banner when autosaveMetadata is null', () => {
    loadAutosaveMock.mockResolvedValue(null);
    mount();
    expect(screen.queryByTestId('mock-banner')).not.toBeInTheDocument();
  });
});

describe('AutoSaveProvider: startup check window', () => {
  beforeEach(() => {
    setupCommonMocks();
  });

  it('does not delete an unseen copy when a clean document opens before the startup check ends', async () => {
    let finishCheck: (record: unknown) => void = () => {};
    loadAutosaveMock.mockReturnValueOnce(
      new Promise((resolve) => {
        finishCheck = resolve;
      })
    );
    const { api, rerender } = mount(() => {
      storeState.hasImage = false;
    });
    expect(api.isCheckingAutosave).toBe(true);

    storeState.hasImage = true;
    storeState.hasUnsavedChanges = false;
    storeState.documentId = 'opened-during-check';
    await act(async () => {
      rerender();
    });
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    await act(async () => {
      finishCheck({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    });
    await waitFor(() => expect(api.autosaveMetadata).toEqual(baseMetadata));
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  function deferredCheck() {
    let finish: (record: AutosaveRecord | null) => void = () => {};
    let fail: (error: unknown) => void = () => {};
    loadAutosaveMock.mockReturnValueOnce(
      new Promise<AutosaveRecord | null>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      })
    );
    return { finish: (record: AutosaveRecord | null) => finish(record), fail: (error: unknown) => fail(error) };
  }

  const STORED_A: AutosaveRecord = { metadata: baseMetadata, buffer: new ArrayBuffer(8) };
  const draftArgs = { toolName: 'text', text: 'draft', rect: { x1: 0, y1: 0, x2: 100, y2: 40 } };

  async function flush() {
    await act(async () => {
      for (let i = 0; i < 5; i++) await Promise.resolve();
    });
  }

  it('PEWORK-66: a Text Cancel during the check neither writes nor deletes, and the copy is offered', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = { ...draftArgs };
    });
    expect(api.isCheckingAutosave).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();

    // Explicit Text Cancel: the draft is dropped, so the document goes from dirty to clean.
    currentToolState.toolArgs = { toolName: 'text', text: '', rect: null };
    await act(async () => {
      rerender();
    });
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-banner')).toBeInTheDocument();
  });

  it('PEWORK-66: an explicit Save during the check does not delete the unseen copy', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    storeState.hasUnsavedChanges = false;
    await act(async () => {
      rerender();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
  });

  it('PEWORK-66: the saving indicator stays down while the recovery hold blocks the write', async () => {
    vi.useFakeTimers();
    loadAutosaveMock.mockReturnValueOnce(new Promise(() => {}));
    const { api } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    // Well past the debounce and the minimum interval: nothing is being saved, so nothing may say it is.
    for (let second = 0; second < 6; second += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
      expect(api.pendingAutosave).toBe(false);
    }
    expect(saveAutosaveMock).not.toHaveBeenCalled();
  });

  it('PEWORK-66 liveness: work made during the check is saved once the check finds no copy', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();

    check.finish(null);
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('PEWORK-66: a failed first read keeps the hold; edits, Save and Text Cancel neither write nor delete until a retry offers the copy', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Copy A is in the slot; only the first readonly transaction fails, later ones succeed.
    const first = deferredCheck();
    const retry = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.toolName = 'text';
      currentToolState.toolArgs = { ...draftArgs };
    });
    first.fail(new Error('transaction aborted'));
    await flush();
    // The editor is not left waiting on storage, but nothing may touch the slot yet.
    expect(api.isCheckingAutosave).toBe(false);
    expect(api.autosaveMetadata).toBe(null);
    await act(async () => {
      vi.advanceTimersByTime(400);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();

    // Text Cancel (dirty -> clean), new work, then a Save (dirty -> clean) while the read is failing.
    currentToolState.toolArgs = { toolName: 'text', text: '', rect: null };
    await act(async () => {
      rerender();
    });
    storeState.hasUnsavedChanges = true;
    storeState.historyIndex = 1;
    await act(async () => {
      rerender();
    });
    await act(async () => {
      vi.advanceTimersByTime(90);
    });
    storeState.hasUnsavedChanges = false;
    await act(async () => {
      rerender();
    });
    storeState.hasUnsavedChanges = true;
    storeState.historyIndex = 2;
    await act(async () => {
      rerender();
    });
    // The retry is due 500 ms after the failure; it is still pending.
    await act(async () => {
      vi.advanceTimersByTime(20);
    });
    expect(loadAutosaveMock).toHaveBeenCalledTimes(2);
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    // The retry succeeds and offers A; work began before the offer, so the hold stays.
    retry.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(screen.getByTestId('mock-banner')).toBeInTheDocument();
    errorSpy.mockRestore();
  });

  it('PEWORK-66 liveness: after a failed read, a retry that confirms the slot empty lets the work be saved', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = deferredCheck();
    const second = deferredCheck();
    mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    first.fail(new Error('transaction aborted'));
    await flush();
    // Backoff doubles: the second failure waits 1000 ms before the third read.
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    second.fail(new Error('transaction aborted'));
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(999);
    });
    expect(loadAutosaveMock).toHaveBeenCalledTimes(2);
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    // The third read uses the default mock: the slot is confirmed empty (B's case), so the hold lifts.
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    await flush();
    expect(loadAutosaveMock).toHaveBeenCalledTimes(3);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    // One error report per failing streak, not one per retry.
    expect(errorSpy).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('PEWORK-66: an unmount stops the startup read retries', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = deferredCheck();
    const { unmount } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    first.fail(new Error('transaction aborted'));
    await flush();
    unmount();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(loadAutosaveMock).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('PEWORK-66: a copy found after work began is kept, unwritten, until Dismiss; then the work is saved', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    check.finish(STORED_A);
    await flush();
    expect(api.isCheckingAutosave).toBe(false);
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    // Further edits and a Save-and-edit-again cycle neither overwrite nor delete the offered copy.
    storeState.historyIndex = 1;
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(5000);
    });
    storeState.hasUnsavedChanges = false;
    await act(async () => {
      rerender();
    });
    storeState.hasUnsavedChanges = true;
    storeState.historyIndex = 2;
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    // Dismiss deletes exactly the offered copy, decided in the deleting transaction itself.
    clearAutosaveIfCurrentMock.mockClear();
    await act(async () => {
      await api.dismissAutosave();
    });
    expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toBe(null);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('PEWORK-66: a Dismiss that finds a newer copy keeps the hold and offers that copy; dismissing that one saves the work', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    // Another tab's newer checkpoint is in the slot when the delete runs: it is not the user's to lose by this click.
    const newerMetadata: AutosaveMetadata = { ...baseMetadata, savedAt: baseMetadata.savedAt + 5000 };
    clearAutosaveIfCurrentMock.mockResolvedValueOnce({ status: 'other-copy', current: newerMetadata });
    await act(async () => {
      await api.dismissAutosave();
    });
    expect(api.autosaveMetadata).toEqual(newerMetadata);

    // Still held: edits do not write over the copy on offer.
    storeState.historyIndex = 3;
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();

    // Dismissing the copy that is now offered lifts the hold, and the work is saved.
    clearAutosaveIfCurrentMock.mockClear();
    clearAutosaveIfCurrentMock.mockResolvedValueOnce({ status: 'deleted', deleted: newerMetadata });
    await act(async () => {
      await api.dismissAutosave();
    });
    // It now means the copy that is offered, not the one that was dismissed before.
    const accepts = clearAutosaveIfCurrentMock.mock.calls[0][0] as (record: AutosaveRecord) => boolean;
    expect(accepts({ metadata: newerMetadata, buffer: new ArrayBuffer(8) })).toBe(true);
    expect(accepts({ metadata: baseMetadata, buffer: new ArrayBuffer(8) })).toBe(false);
    expect(api.autosaveMetadata).toBe(null);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('PEWORK-66: a Dismiss that finds a newer copy while no hold was active sets the hold, so the next edit cannot overwrite it unseen', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount();
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    const newerMetadata: AutosaveMetadata = { ...baseMetadata, savedAt: baseMetadata.savedAt + 5000 };
    clearAutosaveIfCurrentMock.mockResolvedValueOnce({ status: 'other-copy', current: newerMetadata });
    await act(async () => {
      await api.dismissAutosave();
    });
    expect(api.autosaveMetadata).toEqual(newerMetadata);

    storeState.hasUnsavedChanges = true;
    storeState.historyIndex = 3;
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toEqual(newerMetadata);
  });

  it('PEWORK-66: a Recover that opens the held copy asks to discard, then lifts the hold', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    loadAutosaveMock.mockResolvedValue(STORED_A);
    setImageFromUploadMock.mockImplementation(async (_data: unknown, options: DocumentImportOptions) => {
      storeState.documentId = 'recovered-a';
      storeState.historyIndex = 7;
      options.onPublished?.({ documentId: 'recovered-a' });
      return true;
    });
    await act(async () => {
      await api.recoverFromAutosave();
    });
    expect(confirmDiscardMock).toHaveBeenCalledWith('open-document');
    expect(setImageFromUploadMock).toHaveBeenCalledTimes(1);
    expect(api.autosaveMetadata).toBe(null);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(saveAutosaveMock.mock.calls[0]![0].metadata.documentId).toBe('recovered-a');
  });

  it('PEWORK-66: declining the discard question leaves the current work, the copy and the hold', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    check.finish(STORED_A);
    await flush();
    confirmDiscardMock.mockResolvedValue(false);
    await act(async () => {
      await api.recoverFromAutosave();
    });
    expect(setImageFromUploadMock).not.toHaveBeenCalled();
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('PEWORK-66: a declined Recover keeps the hold and the copy', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    check.finish(STORED_A);
    await flush();
    loadAutosaveMock.mockResolvedValue(STORED_A);
    setImageFromUploadMock.mockResolvedValue(false);
    await act(async () => {
      await api.recoverFromAutosave();
    });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });

  it('PEWORK-1067: a held copy (found after work began) survives a clean document replacement and stays offered', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount(() => {
      storeState.hasUnsavedChanges = true;
    });
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    // Discard, then a clean Open replaces the document: the held copy is not the discarded document's.
    storeState.documentId = 'opened-clean';
    storeState.hasUnsavedChanges = false;
    await act(async () => {
      rerender();
      vi.advanceTimersByTime(30_000);
    });
    await flush();
    expect(clearAutosaveIfCurrentMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
  });

  it('PEWORK-1067: an offered copy is not deleted by a replacement that is itself unsaved work; that work replaces it', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount();
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);

    // File > New (no prompt: nothing to lose) starts a new, unsaved document.
    storeState.documentId = 'new-blank';
    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
    });
    await flush();
    expect(clearAutosaveIfCurrentMock).not.toHaveBeenCalled();
    expect(clearAutosaveMock).not.toHaveBeenCalled();
    expect(api.autosaveMetadata).toBe(null);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('control: a copy offered before any work is still replaced once the user starts editing', async () => {
    vi.useFakeTimers();
    const check = deferredCheck();
    const { api, rerender } = mount();
    check.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
    });
    expect(api.autosaveMetadata).toBe(null);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
  });

  it('control: a copy a retry offers before any work is still replaced once the user starts editing', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = deferredCheck();
    const retry = deferredCheck();
    const { api, rerender } = mount();
    first.fail(new Error('transaction aborted'));
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    retry.finish(STORED_A);
    await flush();
    expect(api.autosaveMetadata).toEqual(baseMetadata);
    storeState.hasUnsavedChanges = true;
    await act(async () => {
      rerender();
    });
    expect(api.autosaveMetadata).toBe(null);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await flush();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    errorSpy.mockRestore();
  });

  it('still retires the copy when a clean document replaces another after the check', async () => {
    loadAutosaveMock.mockResolvedValue({ metadata: baseMetadata, buffer: new ArrayBuffer(8) });
    const { api, rerender } = mount(() => {
      storeState.hasImage = true;
      storeState.hasUnsavedChanges = false;
      storeState.documentId = 'first';
    });
    await waitFor(() => expect(api.isCheckingAutosave).toBe(false));

    storeState.documentId = 'second';
    await act(async () => {
      rerender();
    });
    // PEWORK-1067: retired by an exact compare-delete of the offered copy.
    await waitFor(() => expect(clearAutosaveIfCurrentMock).toHaveBeenCalledTimes(1));
    const accepts = clearAutosaveIfCurrentMock.mock.calls[0][0] as (record: AutosaveRecord) => boolean;
    expect(accepts({ metadata: { ...baseMetadata }, buffer: new ArrayBuffer(8) })).toBe(true);
    expect(clearAutosaveMock).not.toHaveBeenCalled();
  });
});
