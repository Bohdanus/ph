import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { writePsd } from 'ag-psd';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../hooks/useKeyboardEvents.tsx';
import { createMockCanvasContext } from '../../test/setup.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import { openPhysicalScope, pageView } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { ThemeProvider } from '../ThemeContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider } from '../useFile.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));

const size = { width: 3, height: 2 };
const acceptedRgba = [31, 83, 149, 255];
const refusedRgba = [97, 13, 61, 255];
const freshRgba = [173, 47, 19, 255];
const ordinaryDeclinedRgba = [211, 109, 43, 255];
const pixelsFor = (rgba: readonly number[]) => Array.from({ length: 6 }, () => [...rgba]).flat();

function psd(name: string, clipping = false, rgba = acceptedRgba) {
  const imageData = { ...size, data: Uint8ClampedArray.from(pixelsFor(rgba)) };
  return new File(
    [writePsd({ ...size, children: [{ name: 'Proof layer', imageData, clipping }] }, { noBackground: true })],
    name,
    { type: 'image/vnd.adobe.photoshop' }
  );
}

function mountEditor() {
  let editor!: {
    store: ReturnType<typeof useStore>[0];
    dispatch: ReturnType<typeof useStore>[1];
    app: ReturnType<typeof useApp>;
  };
  function Probe() {
    const [store, dispatch] = useStore();
    const app = useApp();
    useLayoutEffect(() => {
      editor = { store, dispatch, app };
    });
    return null;
  }
  render(
    <FileProvider>
      <ThemeProvider>
        <StoreProvider>
          <SaveDialogLiveStoreBridge />
          <UnsavedChangesProvider>
            <KeyboardEventsProvider>
              <CurrentToolProvider>
                <Probe />
                <DesktopHeader />
              </CurrentToolProvider>
            </KeyboardEventsProvider>
          </UnsavedChangesProvider>
        </StoreProvider>
      </ThemeProvider>
    </FileProvider>
  );
  return {
    api: () => editor.app,
    dispatch: editor.dispatch,
    state: () => editor.store.getCurrentState(),
  };
}

async function openFile(file: File, confirmDiscard = false) {
  const priorInput = screen.queryByTestId('file-open-input');
  fireEvent.click(screen.getByTestId('header-file-menu-button'));
  await act(async () => fireEvent.click(screen.getByTestId('header-file-open-button')));
  if (confirmDiscard) {
    const discard = screen.queryByTestId('confirm-dialog-confirm-button');
    if (!discard) throw new Error('the mounted unsaved-document confirmation was not shown');
    await act(async () => fireEvent.click(discard));
  }
  const input = screen.queryByTestId('file-open-input');
  if (!input || input === priorInput) return false;
  await act(async () => {
    fireEvent.change(input, { target: { files: [file] } });
  });
  return true;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps a declined PSD warning’s exact backing in page custody until a successful retry', async () => {
  // Real File > Open, FileProvider, PSD decoder and Store; jsdom canvas and bitmap calls are observed ports.
  const scope = openPhysicalScope();
  expect(pageView().hasUnsettledMemory()).toBe(false);
  const baselineQuestions = scope.observe().questions;
  const decoded = new Map<HTMLCanvasElement, number[]>();
  const decodedCanvases: HTMLCanvasElement[] = [];
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    const context = createMockCanvasContext(this);
    context.putImageData = (image) => {
      decoded.set(this, Array.from(image.data));
      decodedCanvases.push(this);
    };
    return context;
  });

  const backingByBitmap = new WeakMap<object, { width: number; height: number; pixels: number[]; closed: boolean }>();
  const closeByBitmap = new WeakMap<object, ReturnType<typeof vi.fn>>();
  const createdBitmaps: Array<{ source: HTMLCanvasElement; bitmap: ImageBitmap }> = [];
  const createBitmap = vi.fn(async (source: HTMLCanvasElement) => {
    const backing = {
      width: source.width,
      height: source.height,
      pixels: [...(decoded.get(source) ?? [])],
      closed: false,
    };
    const close = vi.fn(() => {
      backing.closed = true;
      backing.width = 0;
      backing.height = 0;
      backing.pixels.fill(0);
    });
    const bitmap = {
      get width() {
        return backing.width;
      },
      get height() {
        return backing.height;
      },
      close,
    } as unknown as ImageBitmap;
    backingByBitmap.set(bitmap, backing);
    closeByBitmap.set(bitmap, close);
    createdBitmaps.push({ source, bitmap });
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', createBitmap);

  let refuseReset = true;
  let refusedCanvas: HTMLCanvasElement | undefined;
  const warnedCanvases: HTMLCanvasElement[] = [];
  const warningMessages: string[] = [];
  const widthAttempts: Array<{ canvas: HTMLCanvasElement; value: number }> = [];
  const widthEffects: Array<{ canvas: HTMLCanvasElement; value: number }> = [];
  const widthSetter = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  vi.spyOn(window, 'confirm').mockImplementation((message) => {
    if (!message?.includes('clipping is unsupported')) return true;
    warningMessages.push(message);
    const canvas = decodedCanvases.at(-1);
    if (!canvas) throw new Error('the real PSD decoder did not produce its canvas before the warning');
    warnedCanvases.push(canvas);
    if (warnedCanvases.length === 1) refusedCanvas = canvas;
    Object.defineProperty(canvas, 'width', {
      ...widthSetter,
      set(value: number) {
        widthAttempts.push({ canvas, value });
        if (canvas === refusedCanvas && value === 0 && refuseReset) {
          throw new Error('injected width reset refusal before the backing changes');
        }
        widthEffects.push({ canvas, value });
        widthSetter.set!.call(canvas, value);
      },
    });
    return false;
  });

  try {
    const editor = mountEditor();
    const scalarSource = (source: LayerSource | undefined) => {
      if (!source) return null;
      return {
        kind: source.kind,
        ...(source.kind === 'blank' ? { color: source.color, opacity: source.opacity } : {}),
        ...(source.kind === 'image'
          ? { name: source.name ?? null, fromBackground: source.fromBackground ?? null }
          : {}),
        ...(source.kind === 'tool'
          ? { args: JSON.stringify(source.args), backingScale: source.backingScale ?? null }
          : {}),
        ...('size' in source ? { size: { ...source.size } } : {}),
        ...('pos' in source ? { pos: { ...source.pos } } : {}),
      };
    };
    const scalarLayer = (layer: Layer) => ({
      id: layer.id,
      name: layer.name,
      isBedrock: layer.isBedrock,
      visible: layer.visible,
      opacity: layer.opacity,
      fillOpacity: layer.fillOpacity ?? null,
      locked: layer.locked,
      blendMode: layer.blendMode,
      order: layer.order,
      pos: { ...layer.pos },
      presentationBounds: layer.presentationBounds ? { ...layer.presentationBounds } : null,
      grownFrame: layer.grownFrame ? { ...layer.grownFrame } : null,
      source: scalarSource(layer.source),
      operations: layer.operations.map((operation) => ({
        id: operation.id,
        kind: operation.kind ?? 'filter',
        enabled: operation.enabled,
        transform: operation.kind === 'affine-transform' ? { ...operation.transform } : null,
        args: operation.kind === 'affine-transform' ? null : JSON.stringify(operation.args),
      })),
    });
    const snapshotAccepted = () => {
      const current = editor.state();
      const scalarHistory = (item: (typeof current.history)[number]) => ({
        id: item.id,
        actionName: item.actionName,
        layerId: item.layerId,
        layerName: item.layerName ?? null,
        insertAfterLayerId: item.insertAfterLayerId ?? null,
        disabled: item.disabled ?? null,
        processorVersion: item.processorVersion ?? null,
        args: item.args === undefined ? null : JSON.stringify(item.args),
        layerSource: scalarSource(item.layerSource),
        documentSource: item.documentSource
          ? {
              size: { ...item.documentSource.size },
              frame: item.documentSource.frame ? { ...item.documentSource.frame } : null,
              layers: Object.entries(item.documentSource.layers)
                .sort(([left], [right]) => left.localeCompare(right))
                .map(([, layer]) => scalarLayer(layer)),
            }
          : null,
        rasterFrame: item.rasterFrame ? { ...item.rasterFrame } : null,
      });
      const rasterRefs: Array<{ key: string; value: object | null }> = [];
      const addLayerRefs = (key: string, layer: Layer) => {
        rasterRefs.push({ key: `${key}:bitmap`, value: layer.bitmap });
        rasterRefs.push({ key: `${key}:tmpCanvas`, value: layer.tmpCanvas });
        if (layer.source?.kind === 'image') rasterRefs.push({ key: `${key}:source`, value: layer.source.bitmap });
      };
      Object.entries(current.layers)
        .sort(([left], [right]) => left.localeCompare(right))
        .forEach(([id, layer]) => addLayerRefs(`state:${id}`, layer));
      current.history.forEach((item, index) => {
        if (item.layerSource?.kind === 'image') {
          rasterRefs.push({ key: `history:${index}:${item.id}:source`, value: item.layerSource.bitmap });
        }
        if (item.documentSource) {
          Object.entries(item.documentSource.layers)
            .sort(([left], [right]) => left.localeCompare(right))
            .forEach(([id, layer]) => addLayerRefs(`history:${index}:${item.id}:${id}`, layer));
        }
      });
      return {
        scalar: {
          documentId: current.documentId,
          documentRevision: current.documentRevision,
          branchRevision: current.branchRevision,
          fileName: current.fileName,
          hasImage: current.hasImage,
          hasUnsavedChanges: current.hasUnsavedChanges,
          historyIndex: current.historyIndex,
          totalSize: { ...current.totalSize },
          documentFrame: { ...current.documentFrame },
          activeLayerId: current.activeLayerId,
          layerIds: Object.keys(current.layers).sort(),
          layers: Object.entries(current.layers)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([, layer]) => scalarLayer(layer)),
          history: current.history.map(scalarHistory),
        },
        rasterRefs,
        rasterPixels: rasterRefs.map(({ key, value }) => ({
          key,
          pixels: value
            ? (() => {
                const backing = backingByBitmap.get(value);
                return backing
                  ? {
                      width: backing.width,
                      height: backing.height,
                      closed: backing.closed,
                      pixels: [...backing.pixels],
                    }
                  : null;
              })()
            : null,
        })),
      };
    };
    const expectAcceptedUnchanged = (accepted: ReturnType<typeof snapshotAccepted>) => {
      const current = snapshotAccepted();
      expect(current.scalar).toEqual(accepted.scalar);
      expect(current.rasterRefs.map(({ key }) => key)).toEqual(accepted.rasterRefs.map(({ key }) => key));
      current.rasterRefs.forEach(({ value }, index) => expect(value).toBe(accepted.rasterRefs[index]?.value));
      expect(current.rasterPixels).toEqual(accepted.rasterPixels);
    };

    expect(await openFile(psd('accepted.psd', false, acceptedRgba))).toBe(true);
    await waitFor(() => expect(editor.state().fileName).toBe('accepted.psd'));
    await waitFor(() => expect(scope.observe().reserved + scope.observe().decoding.length).toBe(0));
    // Seed an accepted dirty document so the mounted discard-confirmation path is covered without adding a separate edit feature.
    await act(async () => editor.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    const accepted = snapshotAccepted();
    expect(accepted.scalar.documentId).toBeTruthy();
    expect(accepted.scalar.hasUnsavedChanges).toBe(true);
    expect(accepted.scalar.history).toHaveLength(1);
    expect(accepted.scalar.layerIds).toHaveLength(1);
    expect(accepted.rasterPixels).toContainEqual({
      key: `state:${accepted.scalar.layerIds[0]}:bitmap`,
      pixels: { width: size.width, height: size.height, closed: false, pixels: pixelsFor(acceptedRgba) },
    });
    const acceptedRasterRefs = accepted.rasterRefs.filter(
      ({ key, value }) => key === `state:${accepted.scalar.layerIds[0]}:bitmap` && value !== null
    );
    expect(acceptedRasterRefs).toHaveLength(1);
    const acceptedClose = closeByBitmap.get(acceptedRasterRefs[0]!.value!);
    expect(acceptedClose).toBeDefined();
    const revision = documentImportRevision();
    const preWarningBitmaps = createBitmap.mock.calls.length;

    expect(await openFile(psd('declined.psd', true, refusedRgba), true)).toBe(true);
    await waitFor(() => expect(warningMessages).toHaveLength(1));
    await waitFor(() => expect(widthAttempts.filter(({ canvas }) => canvas === refusedCanvas)).toHaveLength(1));
    expect(warningMessages[0]).toContain('clipping is unsupported');
    expect(decoded.get(refusedCanvas!)).toEqual(pixelsFor(refusedRgba));
    expect([refusedCanvas!.width, refusedCanvas!.height]).toEqual([size.width, 0]);
    expect(widthEffects.filter(({ canvas }) => canvas === refusedCanvas)).toEqual([]);
    expectAcceptedUnchanged(accepted);
    expect(documentImportRevision()).toBe(revision);
    expect(createBitmap).toHaveBeenCalledTimes(preWarningBitmaps);
    expect(scope.observe().decoding).toEqual([]);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(scope.observe().questions).toBe(baselineQuestions + 1);
    expect(acceptedClose).not.toHaveBeenCalled();

    const blocked = psd('blocked.psd');
    const blockedRead = vi.spyOn(blocked, 'slice');
    expect(await openFile(blocked, true)).toBe(true);
    await waitFor(() => {
      const observation = scope.observe();
      expect(observation.reserved + observation.decoding.length).toBe(0);
    });
    expect(blockedRead).not.toHaveBeenCalled();
    expect(widthAttempts.filter(({ canvas }) => canvas === refusedCanvas).map(({ value }) => value)).toEqual([0, 0]);
    expect(widthEffects.filter(({ canvas }) => canvas === refusedCanvas)).toEqual([]);
    expect(createBitmap).toHaveBeenCalledTimes(preWarningBitmaps);
    expectAcceptedUnchanged(accepted);
    expect(documentImportRevision()).toBe(revision);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(scope.observe().questions).toBe(baselineQuestions + 1);
    expect(acceptedClose).not.toHaveBeenCalled();

    refuseReset = false;
    const fresh = psd('fresh.psd', false, freshRgba);
    const slice = fresh.slice.bind(fresh);
    const freshRead = vi.spyOn(fresh, 'slice').mockImplementation((...args) => {
      expect([refusedCanvas!.width, refusedCanvas!.height]).toEqual([0, 0]);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      return slice(...args);
    });
    expect(await openFile(fresh, true)).toBe(true);
    await waitFor(() => expect(editor.state().fileName).toBe('fresh.psd'));
    expect(freshRead).toHaveBeenCalled();
    expect(blockedRead).not.toHaveBeenCalled();
    const freshBitmap = createdBitmaps[preWarningBitmaps]?.bitmap;
    expect(freshBitmap).toBeDefined();
    expect(backingByBitmap.get(freshBitmap!)).toEqual({
      width: size.width,
      height: size.height,
      closed: false,
      pixels: pixelsFor(freshRgba),
    });
    expect(editor.state().documentId).not.toBe(accepted.scalar.documentId);
    expect(documentImportRevision()).toBe(revision + 1);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(scope.observe().questions).toBe(baselineQuestions);

    const freshAccepted = snapshotAccepted();
    const ordinary = psd('ordinary-declined.psd', true, ordinaryDeclinedRgba);
    expect(await openFile(ordinary)).toBe(true);
    await waitFor(() => expect(warningMessages).toHaveLength(2));
    expect(warningMessages[1]).toContain('clipping is unsupported');
    const ordinaryCanvas = warnedCanvases[1]!;
    await waitFor(() => {
      expect([ordinaryCanvas.width, ordinaryCanvas.height]).toEqual([0, 0]);
      const observation = scope.observe();
      expect(observation.reserved + observation.decoding.length).toBe(0);
    });
    expect(widthAttempts.filter(({ canvas }) => canvas === ordinaryCanvas).map(({ value }) => value)).toEqual([0]);
    expect(widthEffects.filter(({ canvas }) => canvas === ordinaryCanvas).map(({ value }) => value)).toEqual([0]);
    expectAcceptedUnchanged(freshAccepted);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(scope.observe().questions).toBe(baselineQuestions);
    expect(decoded.get(warnedCanvases[1]!)).toEqual(pixelsFor(ordinaryDeclinedRgba));
    expect(createBitmap).toHaveBeenCalledTimes(preWarningBitmaps + 1);
  } finally {
    refuseReset = false;
    if (pageView().hasUnsettledMemory()) pageView().retryUnsettledMemory();
  }
});
