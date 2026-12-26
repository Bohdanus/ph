import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';

import { AutoSaveProvider, useAutoSave } from '../AutoSaveContext.tsx';
import { isAutosaveRunning } from '../autosave-activity.ts';
import type { AutosaveMetadata } from '../autosave-storage.ts';
import type { LayersRecord } from '../layer-types.ts';
import type { Size } from '../general-types.ts';
import type { DocumentFrame } from '../document-frame.ts';
import type { ToolName } from '../tool-types.ts';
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
    dismissError,
    onDismiss,
  }: {
    metadata: AutosaveMetadata;
    dismissError: string | null;
    onDismiss: () => Promise<void>;
  }) => (
    <div
      aria-atomic="false"
      aria-describedby="mock-autosave-recovery-description"
      aria-labelledby="mock-autosave-recovery-title"
      aria-modal="true"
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

const flush = async (n = 12) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};
const trigger = async () => {
  await act(async () => {
    vi.advanceTimersByTime(1000);
    await flush(3);
  });
};
const settle = async () => {
  await act(async () => {
    await flush();
  });
};
type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

describe('the autosave activity flag over the life of one autosave', () => {
  beforeEach(() => {
    setupCommonMocks();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(isAutosaveRunning()).toBe(false);
  });
  afterEach(() => {
    expect(isAutosaveRunning()).toBe(false);
  });

  it('tracks idle -> encoding -> writing -> idle exactly', async () => {
    const encode = deferred<ArrayBuffer>();
    const write = deferred<void>();
    savePsdMock.mockReturnValue(encode.promise);
    saveAutosaveMock.mockReturnValue(write.promise);
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    expect(isAutosaveRunning()).toBe(false);
    await trigger();
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(isAutosaveRunning()).toBe(true); // encoding
    encode.resolve(new ArrayBuffer(8));
    await settle();
    expect(saveAutosaveMock).toHaveBeenCalledTimes(1);
    expect(isAutosaveRunning()).toBe(true); // writing
    write.resolve();
    await settle();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('clears when the write fails', async () => {
    savePsdMock.mockResolvedValue(new ArrayBuffer(8));
    const write = deferred<void>();
    saveAutosaveMock.mockReturnValue(write.promise);
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    await settle();
    expect(isAutosaveRunning()).toBe(true);
    write.reject(new Error('quota'));
    await settle();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('clears when the encoder throws synchronously instead of returning a promise', async () => {
    savePsdMock.mockImplementation(() => {
      throw new Error('sync encode failure');
    });
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    await settle();
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(isAutosaveRunning()).toBe(false);
  });

  it('never sets the flag when the layers cannot be prepared (throw before the encode starts)', async () => {
    getLayersForAutosaveMock.mockImplementation(() => {
      throw new Error('prepare failed');
    });
    await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    await settle();
    expect(savePsdMock).not.toHaveBeenCalled();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('clears when the encode is superseded (the document changed while it ran)', async () => {
    const encode = deferred<ArrayBuffer>();
    savePsdMock.mockReturnValue(encode.promise);
    const view = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    expect(isAutosaveRunning()).toBe(true);
    storeState.hasUnsavedChanges = false; // the work was saved or discarded: the finished encode is dropped
    view.rerender();
    encode.resolve(new ArrayBuffer(8));
    await settle();
    expect(saveAutosaveMock).not.toHaveBeenCalled();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('keeps counting through an unmount mid-encode and clears when the encode settles', async () => {
    const encode = deferred<ArrayBuffer>();
    savePsdMock.mockReturnValue(encode.promise);
    const view = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    expect(isAutosaveRunning()).toBe(true);
    view.unmount();
    expect(isAutosaveRunning()).toBe(true); // the PSD buffer is still being built
    encode.resolve(new ArrayBuffer(8));
    await settle();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('keeps counting through an unmount mid-encode that then FAILS', async () => {
    const encode = deferred<ArrayBuffer>();
    savePsdMock.mockReturnValue(encode.promise);
    const view = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    view.unmount();
    expect(isAutosaveRunning()).toBe(true);
    encode.reject(new Error('worker gone'));
    await settle();
    expect(isAutosaveRunning()).toBe(false);
  });

  it('runs one autosave at a time: a change that arrives mid-encode does not start a second encode or a second activity', async () => {
    const first = deferred<ArrayBuffer>();
    savePsdMock.mockReturnValueOnce(first.promise);
    const view = await mountChecked(() => {
      storeState.hasUnsavedChanges = true;
    });
    await trigger();
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    storeState.documentRevision = 2;
    view.rerender();
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await flush(3);
    });
    expect(savePsdMock).toHaveBeenCalledTimes(1);
    expect(isAutosaveRunning()).toBe(true);
    first.resolve(new ArrayBuffer(8));
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(5000);
      await flush(3);
    });
    await settle();
    expect(isAutosaveRunning()).toBe(false);
  });
});
