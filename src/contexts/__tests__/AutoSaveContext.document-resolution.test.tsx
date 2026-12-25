import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { AutoSaveProvider, useAutoSave, type AutoSaveContextType } from '../AutoSaveContext.tsx';
import { useApp, type UseAppType } from '../../hooks/useApp.ts';
import { useLayers } from '../useLayer.ts';
import { savePsd } from '../psd-utils.ts';
import type { AutosaveRecord } from '../autosave-storage.ts';
import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// Only the IndexedDB slot is replaced: the PSD codec, the store and the import are the app's own.
const storage = vi.hoisted(() => ({ slot: null as unknown }));
vi.mock('../autosave-storage.ts', () => ({
  isAutosaveAvailable: () => true,
  loadAutosave: async () => storage.slot,
  saveAutosave: async (record: unknown) => void (storage.slot = record),
  clearAutosave: async () => void (storage.slot = null),
  clearAutosaveIfCurrent: async () => ({ status: 'missing' }),
}));

const SIZE = { width: 12, height: 6 };
type Harness = {
  store: StoreData;
  autoSave: AutoSaveContextType;
  app: UseAppType;
  layers: ReturnType<typeof useLayers>;
};

/** A browser reload: the React tree is new, only the slot survives. */
async function reload(): Promise<Harness> {
  cleanup();
  const harness = {} as Harness;
  const Probe = () => {
    const [store] = useStore();
    Object.assign(harness, { store, autoSave: useAutoSave(), app: useApp(), layers: useLayers() });
    return null;
  };
  render(
    <StoreProvider>
      <UnsavedChangesProvider>
        <CurrentToolProvider>
          <AutoSaveProvider>
            <Probe />
          </AutoSaveProvider>
        </CurrentToolProvider>
      </UnsavedChangesProvider>
    </StoreProvider>
  );
  await waitFor(() => expect(harness.autoSave.isCheckingAutosave).toBe(false));
  return harness;
}

const saved = () => storage.slot as AutosaveRecord | null;

beforeEach(() => {
  storage.slot = null;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('autosaves a resolution-only edit and recovers it; a copy from before it existed has none', async () => {
  const app = await reload();
  await act(async () => {
    app.app.setBlankImage({ color: '#ffffff', opacity: 1, size: SIZE, isBedrock: true, resolution: 300 } as never);
  });
  await waitFor(() => expect(saved()).not.toBeNull(), { timeout: 15_000 });
  const first = saved();
  await act(async () => void app.layers.applyImageSize(SIZE, null, 150));
  expect(app.store.documentResolution).toBe(150);
  await waitFor(() => expect(saved()).not.toBe(first), { timeout: 15_000 });

  const { layers, documentFrame } = app.store;
  const legacy = { ...saved()!, buffer: await savePsd(layers, SIZE, documentFrame) };

  const recovered = await reload();
  expect(recovered.store.documentResolution).toBeNull();
  await act(() => recovered.autoSave.recoverFromAutosave());
  expect(recovered.store.hasImage).toBe(true);
  expect(recovered.store.documentResolution).toBe(150);

  storage.slot = legacy;
  const old = await reload();
  await act(() => old.autoSave.recoverFromAutosave());
  expect(old.store.hasImage).toBe(true);
  expect(old.store.documentResolution).toBeNull();
}, 40_000);
