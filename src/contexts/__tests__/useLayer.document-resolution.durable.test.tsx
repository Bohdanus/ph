// Goes to: src/contexts/__tests__/useLayer.document-resolution.durable.test.tsx
// Registration: none (src/ test, not scripts/__tests__).
//
// The durable side of the document resolution: what the append gate publishes for an Image Size, what the
// conversion of a stored history makes of entries with and without the field, and which malformed entries it refuses.
// The same store, canvases and helpers as the store-level tests, with nothing mocked beyond the pixel canvases.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { useApp } from '../../hooks/useApp.ts';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { useSelectionHistory } from '../useSelectionHistory.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { AssetRegistry } from '../asset-registry.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const DOC = { width: 12, height: 6 };

function useHarness() {
  const [store, dispatch] = useStore();
  const app = useApp();
  return { store, dispatch, app, layers: useLayers(), history: useHistory(), selection: useSelectionHistory() };
}

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <StoreProvider>
    <UnsavedChangesProvider>
      <CurrentToolProvider>{children}</CurrentToolProvider>
    </UnsavedChangesProvider>
  </StoreProvider>
);

async function setup(resolution?: number) {
  const { result } = renderHook(useHarness, { wrapper });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  const data = new Uint8ClampedArray(12 * 6 * 4).map((_, index) => (index % 4 === 3 ? 255 : index % 251));
  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom({ data, ...DOC, colorSpace: 'srgb' } as unknown as ImageData),
        name: 'photo',
        size: { ...DOC },
        isBedrock: true,
      },
      true,
      undefined,
      undefined,
      undefined,
      resolution
    );
  });
  return result;
}
type Harness = Awaited<ReturnType<typeof setup>>;

async function imageSize(result: Harness, ...args: Parameters<Harness['current']['layers']['applyImageSize']>) {
  let refusal: string | null = 'not run';
  await act(async () => {
    refusal = result.current.layers.applyImageSize(...args);
  });
  return refusal;
}
beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('document resolution in the durable history', () => {
  const durableOperations = (result: Harness) => result.current.store.durableDocument!.history.map((e) => e.operation);

  it('publishes an Image Size that resamples and sets the resolution as one durable entry, without a rebuild', async () => {
    const result = await setup(300);
    expect(await imageSize(result, { width: 6, height: 3 }, 'nearest', 150)).toBeNull();
    expect(result.current.store.durableDiagnostics.map(({ code }) => code)).not.toContain('durable-append-mismatch');
    expect(result.current.store.durableDocument!.durableRevision).toBeGreaterThan(0);
    expect(durableOperations(result).at(-1)).toMatchObject({
      kind: 'set-document-frame',
      resample: 'nearest',
      resolution: { previous: 300, next: 150 },
    });
  });

  it('publishes a change of the resolution alone as its own durable entry, without a rebuild', async () => {
    const result = await setup(300);
    expect(await imageSize(result, DOC, null, 150)).toBeNull();
    expect(result.current.store.durableDiagnostics.map(({ code }) => code)).not.toContain('durable-append-mismatch');
    expect(durableOperations(result).at(-1)).toEqual({
      kind: 'set-document-resolution',
      resolution: { previous: 300, next: 150 },
    });
  });

  it('starts a document that has no resolution entry from the resolution it has, and from the first previous otherwise', async () => {
    const plain = await setup(72);
    const fromNew = legacyHistoryToDurable(plain.current.store.history, {
      documentId: 'plain',
      registry: new AssetRegistry(),
      initialResolution: plain.current.store.documentResolution,
    });
    expect(fromNew.document.baseline.resolution ?? null).toBe(72);
    expect(replayDurableDocument(fromNew.document).resolution).toBe(72);

    const edited = await setup(300);
    await imageSize(edited, DOC, null, 150);
    await imageSize(edited, DOC, null, 96);
    const rebuilt = legacyHistoryToDurable(edited.current.store.history, {
      documentId: 'edited',
      registry: new AssetRegistry(),
      initialResolution: edited.current.store.documentResolution,
    });
    expect(rebuilt.document.baseline.resolution).toBe(300);
    expect(replayDurableDocument(rebuilt.document, 0).resolution).toBe(300);
    expect(replayDurableDocument(rebuilt.document).resolution).toBe(96);
  });

  it('converts a history from before the field existed, with no resolution anywhere', async () => {
    const result = await setup();
    await imageSize(result, { width: 6, height: 3 }, 'smooth');
    expect(result.current.store.history.at(-1)!.args).not.toHaveProperty('resolution');
    const converted = legacyHistoryToDurable(result.current.store.history, {
      documentId: 'old',
      registry: new AssetRegistry(),
      initialResolution: null,
    });
    expect(converted.firstErrorIndex).toBeUndefined();
    expect(converted.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(converted.document.baseline.resolution ?? null).toBeNull();
    expect(replayDurableDocument(converted.document)).not.toHaveProperty('resolution');
  });

  describe('refuses an Image Size entry whose resolution cannot be trusted', () => {
    const convertWith = async (edit: (args: Record<string, unknown>) => Record<string, unknown>) => {
      const result = await setup(300);
      await imageSize(result, { width: 6, height: 3 }, 'nearest', 150);
      const history = result.current.store.history.map((item, index, all) =>
        index === all.length - 1 ? { ...item, args: edit({ ...(item.args as Record<string, unknown>) }) } : item
      );
      return legacyHistoryToDurable(history as never, {
        documentId: 'broken',
        registry: new AssetRegistry(),
        initialResolution: 150,
      });
    };

    it('takes the entry as it was written', async () => {
      const converted = await convertWith((args) => args);
      expect(converted.firstErrorIndex).toBeUndefined();
    });

    it.each([
      ['a next value of zero', { previous: 300, next: 0 }],
      ['a value that is not a number', 'three hundred'],
      ['no next value', { previous: 300 }],
      ['a previous value outside the range', { previous: 40000, next: 150 }],
    ])('with %s', async (_label, resolution) => {
      const converted = await convertWith((args) => ({ ...args, resolution }));
      expect(converted.firstErrorIndex).toBeDefined();
      expect(converted.diagnostics.map(({ code }) => code)).toContain('unsupported-history-feature');
    });

    it('when it names a resolution without resampling, which only a resolution entry may do', async () => {
      const converted = await convertWith(({ resample: _resample, ...args }) => args);
      expect(converted.firstErrorIndex).toBeDefined();
    });
  });
});
