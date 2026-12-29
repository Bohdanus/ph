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
import { openPhysicalScope, clearOpenPhysicalScope } from '../open-physical-scope.ts';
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
  clearOpenPhysicalScope();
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

describe('File > Save while an Open is decoding', () => {
  // The pending decode and preview are deliberately controlled; menu and drop use the real mounted handlers.
  it.fails('retains the staged preview and does not open Save while the other command owns the page', async () => {
    const { id, preview } = await mountEditor();
    const before = probe.store.getCurrentState();
    let rejectDecode!: (error: Error) => void;
    loadDocumentFile.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectDecode = reject;
        })
    );
    fireEvent.drop(screen.getByRole('main'), {
      dataTransfer: { types: ['Files'], files: [new File(['x'], 'held.png', { type: 'image/png' })] },
    });
    await flush();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await flush();
    expect(openPhysicalScope().decoding.size).toBe(1);
    fireEvent.click(screen.getByTestId('header-file-menu-button'));
    fireEvent.click(screen.getByTestId('header-file-save-button'));
    await flush();
    const after = probe.store.getCurrentState();
    const remaining = probe.store.previewLayers.current[id];
    const dialog = screen.queryByTestId('save-dialog');
    await act(async () => {
      rejectDecode(new Error('controlled decode failure'));
      await Promise.resolve();
    });
    await flush();
    expect(after.history).toHaveLength(before.history.length);
    expect(after.layers[id]).toBe(before.layers[id]);
    expect.soft(remaining).toBe(preview);
    expect.soft(dialog).toBeNull();
  });
});
