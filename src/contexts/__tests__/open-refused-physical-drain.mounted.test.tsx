import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { writePsd } from 'ag-psd';
import { useLayoutEffect } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import DesktopHeader from '../../components/DesktopHeader/DesktopHeader.tsx';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { KeyboardEventsProvider } from '../../hooks/useKeyboardEvents.tsx';
import { createMockCanvasContext } from '../../test/setup.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { ThemeProvider } from '../ThemeContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider } from '../useFile.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));

const size = { width: 3, height: 2 };
const rgba = [97, 13, 61, 255];
const imageData = { ...size, data: Uint8ClampedArray.from(Array.from({ length: 6 }, () => rgba).flat()) };

function psd(name: string, clipping = false) {
  return new File(
    [writePsd({ ...size, children: [{ name: 'Proof layer', imageData, clipping }] }, { noBackground: true })],
    name,
    { type: 'image/vnd.adobe.photoshop' }
  );
}

function mountEditor() {
  let editor!: { store: ReturnType<typeof useStore>[0]; app: ReturnType<typeof useApp> };
  function Probe() {
    const [store] = useStore();
    const app = useApp();
    useLayoutEffect(() => {
      editor = { store, app };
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
    state: () => editor.store.getCurrentState(),
  };
}

async function openFile(file: File) {
  fireEvent.click(screen.getByTestId('header-file-menu-button'));
  await act(async () => fireEvent.click(screen.getByTestId('header-file-open-button')));
  await act(async () => {
    fireEvent.change(screen.getByTestId('file-open-input'), { target: { files: [file] } });
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps a declined PSD warning’s decoder-owned backing in custody until its reset is confirmed', async () => {
  // Real File > Open, loader, PSD codec, warning prompt and Store. jsdom canvas and native bitmap calls are observed ports.
  const scope = openPhysicalScope();
  const originalQuestions = new Map(scope.unconfirmed);
  const decoded = new Map<HTMLCanvasElement, number[]>();
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockImplementation(function (this: HTMLCanvasElement) {
    const context = createMockCanvasContext(this);
    context.putImageData = (pixels: ImageData) => {
      decoded.set(this, Array.from(pixels.data.slice(0, 4)));
    };
    return context;
  });
  const createBitmap = vi.fn(async (source: HTMLCanvasElement) => ({
    width: source.width,
    height: source.height,
    close: vi.fn(),
  }));
  vi.stubGlobal('createImageBitmap', createBitmap);

  let refuseReset = true;
  let refusedCanvas: HTMLCanvasElement | undefined;
  const widthAttempts: number[] = [];
  const widthSetter = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
  const warning = vi.spyOn(window, 'confirm').mockImplementation(() => {
    const [canvas] = [...decoded.keys()];
    if (!canvas) throw new Error('the real PSD decoder did not produce its canvas before the warning');
    refusedCanvas = canvas;
    Object.defineProperty(canvas, 'width', {
      ...widthSetter,
      set(value: number) {
        widthAttempts.push(value);
        if (value === 0 && refuseReset) throw new Error('injected width reset refusal');
        widthSetter.set!.call(canvas, value);
      },
    });
    return false;
  });

  try {
    const editor = mountEditor();
    await act(async () => {
      editor.api().setBlankImage({ color: '#ffffff', opacity: 1, size, isBedrock: true }, { hasUnsavedChanges: false });
    });
    const readAccepted = () => {
      const current = editor.state();
      return {
        documentId: current.documentId,
        fileName: current.fileName,
        layers: current.layers,
        history: current.history,
        historyIndex: current.historyIndex,
        dirty: current.hasUnsavedChanges,
      };
    };
    const accepted = readAccepted();
    expect(accepted.documentId).toBeTruthy();
    expect(accepted.history).toHaveLength(1);
    const revision = documentImportRevision();
    const preWarningBitmaps = createBitmap.mock.calls.length;

    await openFile(psd('declined.psd', true));
    await vi.waitFor(() => expect(widthAttempts).toEqual([0]));
    expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('clipping is unsupported'));
    expect(decoded.size).toBe(1);
    expect(decoded.get(refusedCanvas!)).toEqual(rgba);
    expect([refusedCanvas!.width, refusedCanvas!.height]).toEqual([size.width, 0]);
    expect(readAccepted()).toEqual(accepted);
    expect(documentImportRevision()).toBe(revision);
    expect(createBitmap).toHaveBeenCalledTimes(preWarningBitmaps);
    expect(scope.decoding.size).toBe(0);
    expect(scope.unconfirmed.size).toBe(originalQuestions.size + 1);

    const blocked = psd('blocked.psd');
    const blockedRead = vi.spyOn(blocked, 'slice');
    await openFile(blocked);
    await vi.waitFor(() => expect(scope.reserved.size + scope.decoding.size).toBe(0));
    expect(blockedRead).not.toHaveBeenCalled();
    expect(widthAttempts).toEqual([0, 0]);
    expect(createBitmap).toHaveBeenCalledTimes(preWarningBitmaps);
    expect(readAccepted()).toEqual(accepted);
    expect(documentImportRevision()).toBe(revision);

    refuseReset = false;
    const fresh = psd('fresh.psd');
    const slice = fresh.slice.bind(fresh);
    const freshRead = vi.spyOn(fresh, 'slice').mockImplementation((...args) => {
      expect([refusedCanvas!.width, refusedCanvas!.height]).toEqual([0, 0]);
      return slice(...args);
    });
    await openFile(fresh);
    await vi.waitFor(() => expect(editor.state().fileName).toBe('fresh.psd'));
    expect(freshRead).toHaveBeenCalled();
    expect(blockedRead).not.toHaveBeenCalled();
    const importedPixels = createBitmap.mock.calls
      .slice(preWarningBitmaps)
      .flatMap(([source]) => (decoded.has(source) ? [decoded.get(source)] : []));
    expect(importedPixels).toEqual([rgba]);
    expect(editor.state().documentId).not.toBe(accepted.documentId);
    expect(documentImportRevision()).toBe(revision + 1);
    expect(scope.unconfirmed.size).toBe(originalQuestions.size);
  } finally {
    refuseReset = false;
    if (refusedCanvas) {
      refusedCanvas.width = 0;
      refusedCanvas.height = 0;
    }
    for (const key of scope.unconfirmed.keys()) {
      if (!originalQuestions.has(key)) scope.unconfirmed.delete(key);
    }
  }
});
