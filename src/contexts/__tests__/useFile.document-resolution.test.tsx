import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { FileProvider, useFile, type FileContextType } from '../useFile.tsx';
import { loadDocumentFile, saveImageToDisk } from '../image-load-save-utils.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { savePsd } from '../psd-utils.ts';
import { readRasterResolution } from '../raster-density.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../psd-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../psd-utils.ts')>()),
  savePsd: vi.fn(async () => new ArrayBuffer(8)),
}));

/** The resolution on its way into and out of files through the Save dialog and the document loader. */
const TINY_PNG_BYTES = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='),
  (char) => char.charCodeAt(0)
);
const SIZE = { width: 1, height: 1 };
const downloads: Blob[] = [];

beforeEach(() => {
  downloads.length = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => (downloads.push(blob as Blob), 'blob:file'));
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
    callback(new Blob([TINY_PNG_BYTES], { type: 'image/png' }))
  );
});
afterEach(() => vi.restoreAllMocks());

function mount(documentResolution: number | null) {
  const app = {} as { store: StoreData; files: FileContextType; dispatch: ReturnType<typeof useStore>[1] };
  const Probe = () => {
    const [store, dispatch] = useStore();
    Object.assign(app, { store, dispatch, files: useFile() });
    return null;
  };
  render(
    // As the app mounts them: the Save dialog is above the store and reads it through the bridge.
    <FileProvider>
      <StoreProvider>
        <SaveDialogLiveStoreBridge />
        <Probe />
      </StoreProvider>
    </FileProvider>
  );
  const layers = { base: createMockLayer({ id: 'base', isBedrock: true, pos: { x: 0, y: 0, ...SIZE } }) };
  act(() =>
    app.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc',
        history: [],
        updates: {
          layers,
          totalSize: SIZE,
          documentFrame: documentFrameFromSize(SIZE),
          documentResolution,
          hasImage: true,
        },
      },
    })
  );
  return app;
}

async function save(app: ReturnType<typeof mount>, format: string) {
  const { fileName, layers, totalSize: size, documentFrame } = app.store;
  let saved: Promise<unknown> = Promise.resolve();
  act(() => {
    saved = app.files.openSaveImageDialog({ fileName: fileName || 'photo', layers, size, documentFrame });
  });
  fireEvent.change(screen.getByLabelText('Format'), { target: { value: format } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(downloads).toHaveLength(1));
  await act(async () => void (await saved));
}

it.each([300, null])('writes the resolution %s of the document into a saved PNG', async (resolution) => {
  await save(mount(resolution), 'image/png');
  expect(await readRasterResolution(downloads[0]!)).toBe(resolution);
});

it('hands the resolution to the PSD writer', async () => {
  await save(mount(300), 'psd');
  expect(vi.mocked(savePsd).mock.lastCall![4]).toBe(300);
});

it('reads it when the file is opened again', async () => {
  vi.spyOn(globalThis, 'Image').mockImplementation(function (this: HTMLImageElement) {
    Object.assign(this, { width: 1, height: 1 });
    queueMicrotask(() => this.onload?.(new Event('load')));
    return this;
  } as unknown as typeof Image);
  const canvas = document.createElement('canvas');
  await saveImageToDisk(canvas, 'photo', 'image/png', undefined, 240);
  const file = new File([downloads[0]!], 'photo.png', { type: 'image/png' });
  expect(await loadDocumentFile(file)).toMatchObject({ resolution: 240 });
  expect(await loadDocumentFile(new File([TINY_PNG_BYTES], 'plain.png'))).not.toHaveProperty('resolution');
});
