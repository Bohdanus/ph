import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Main from '../../components/Main/Main.tsx';
import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { useApp } from '../../hooks/useApp.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { FileProvider } from '../useFile.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { PanelLayoutProvider } from '../PanelLayout.tsx';
import { RightPanelVisibilityProvider } from '../RightPanelVisibility.tsx';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { useLayers } from '../useLayer.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { ToolArgs } from '../tool-types.ts';

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: () => undefined }) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  app: ReturnType<typeof useApp>;
  layers: ReturnType<typeof useLayers>;
};
const probe = {} as Probe;
function Probe() {
  const [store] = useStore();
  const app = useApp();
  const layers = useLayers();
  useLayoutEffect(() => {
    Object.assign(probe, { store, app, layers });
  });
  return null;
}
const flush = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });
beforeEach(() => {
  loadDocumentFile.mockReset();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(
      async (source: { width?: number; height?: number }) =>
        ({ width: source.width ?? 10, height: source.height ?? 10, close: vi.fn() }) as unknown as ImageBitmap
    )
  );
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => [
    new OffscreenCanvas(50, 40),
  ]) as never);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountEditor() {
  render(
    <FileProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        <UnsavedChangesProvider>
          <CurrentToolProvider>
            <PanelLayoutProvider>
              <RightPanelVisibilityProvider>
                <Probe />
                <DesktopHeader />
                <Main />
              </RightPanelVisibilityProvider>
            </PanelLayoutProvider>
          </CurrentToolProvider>
        </UnsavedChangesProvider>
      </StoreProvider>
    </FileProvider>
  );
  await flush();
  act(() => {
    probe.app.setBlankImage(
      { color: '#ff0000', opacity: 1, size: { width: 50, height: 40 }, isBedrock: true },
      { hasUnsavedChanges: false }
    );
  });
  await flush();
  const id = probe.store.getCurrentState().activeLayerId;
  if (!id) throw new Error('The blank photo has no active layer');
  act(() => {
    probe.layers.tempUpdateLayer({ id, toolArgs: { toolName: 'brush', lineWidth: 4 } as ToolArgs });
  });
  const preview = probe.store.previewLayers.current[id];
  expect(preview).toBeDefined();
  return { id, preview };
}

describe('File > Save with a staged preview', () => {
  it('commits the staged preview and opens Save when the editor is idle', async () => {
    const { id } = await mountEditor();
    const before = probe.store.getCurrentState();
    fireEvent.click(screen.getByTestId('header-file-menu-button'));
    fireEvent.click(screen.getByTestId('header-file-save-button'));
    await flush();
    expect(screen.getByTestId('save-dialog')).toBeTruthy();
    expect(probe.store.previewLayers.current[id]).toBeUndefined();
    expect(probe.store.getCurrentState().history).toHaveLength(before.history.length + 1);
  });

  // Controlled preview and decode. The user accepted Discard.
  it('keeps the preview and opens no Save while the new image is decoding, then saves it once', async () => {
    const { id, preview } = await mountEditor();
    let rejectDecode!: (error: Error) => void;
    loadDocumentFile.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDecode = reject;
        })
    );
    try {
      fireEvent.drop(screen.getByRole('main'), {
        dataTransfer: { types: ['Files'], files: [new File(['x'], 'held.png', { type: 'image/png' })] },
      });
      await flush();
      fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
      await flush();
      expect(openPhysicalScope().observe().decoding.length).toBe(1);
      expect(probe.store.previewLayers.current[id]).toBe(preview);
      const beforeSave = probe.store.getCurrentState();
      const beforeHistory = beforeSave.history.map((entry) => entry.id);
      const beforeCursor = beforeSave.historyIndex;
      const beforeDirty = beforeSave.hasUnsavedChanges;
      fireEvent.click(screen.getByTestId('header-file-menu-button'));
      fireEvent.click(screen.getByTestId('header-file-save-button'));
      await flush();
      const afterSave = probe.store.getCurrentState();
      expect(afterSave.history.map((entry) => entry.id)).toEqual(beforeHistory);
      expect(afterSave.historyIndex).toBe(beforeCursor);
      expect(afterSave.hasUnsavedChanges).toBe(beforeDirty);
      expect(afterSave.layers[id]).toBe(beforeSave.layers[id]);
      expect(probe.store.previewLayers.current[id]).toBe(preview);
      expect(screen.queryByTestId('save-dialog')).toBeNull();
    } finally {
      if (rejectDecode) {
        await act(async () => {
          rejectDecode(new Error('controlled decode failure'));
          await Promise.resolve();
        });
        await flush();
      }
    }
    // The Open failed, so the same staged preview is still there to be saved, without staging it again.
    expect(probe.store.previewLayers.current[id]).toBe(preview);
    const before = probe.store.getCurrentState();
    if (!screen.queryByTestId('header-file-save-button')) {
      fireEvent.click(screen.getByTestId('header-file-menu-button'));
    }
    fireEvent.click(screen.getByTestId('header-file-save-button'));
    await flush();
    expect(screen.getByTestId('save-dialog')).toBeTruthy();
    expect(probe.store.previewLayers.current[id]).toBeUndefined();
    expect(probe.store.getCurrentState().history).toHaveLength(before.history.length + 1);
  });
});
