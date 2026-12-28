// PEWORK-1749: a Save that finishes while a file decodes reports back as an exact receipt. The real FileProvider lane, page scope,
// StoreProvider and useApp run; only the decoder is a promise the test settles. The receipt renames and marks saved only the
// document the file was written from, and only while that document is still at the cursor the Save saw; it never touches another
// document, a document opened since, or a document that has been edited since.
//
// Fails if: a Save completing during a decode is refused (the document stays unsaved under the saved name's old title), a receipt
// is applied to a document it was not written from, a receipt marks an edited document saved, or the gate admits any other
// document metadata write while a decode holds the page.
import { act, cleanup, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { useApp } from '../../hooks/useApp.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { rememberSaveFreshness } from '../save-freshness.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type SaveReceipt } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider, useFile, type ImageSaveResponse, type ImageUploadResponse } from '../useFile.tsx';

const loadDocumentFile = vi.hoisted(() => vi.fn());
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile,
}));
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  app: ReturnType<typeof useApp>;
  files: ReturnType<typeof useFile>;
};
const probe = {} as Probe;
function Probe() {
  const [store, dispatch] = useStore();
  const app = useApp();
  const files = useFile();
  useLayoutEffect(() => {
    Object.assign(probe, { store, dispatch, app, files });
  });
  return null;
}

const tree = (
  <FileProvider>
    <StoreProvider>
      <SaveDialogLiveStoreBridge />
      <UnsavedChangesProvider>
        <CurrentToolProvider>
          <Probe />
        </CurrentToolProvider>
      </UnsavedChangesProvider>
    </StoreProvider>
  </FileProvider>
);

const live = () => probe.store.getCurrentState();
const psdSize = { width: 16, height: 12 };

function psd(name: string): ImageUploadResponse {
  const frame = { x: 0, y: 0, ...psdSize };
  const layer: Layer = {
    ...createMockLayer({ id: 'psd-base', order: 0, pos: frame, name: 'base', isBedrock: false }),
    source: { kind: 'blank', color: '#336699', opacity: 1, isBedrock: false, pos: frame },
  };
  const layers: LayersRecord = { 'psd-base': layer };
  return { fileName: name, document: { size: psdSize, layers, warnings: [], resolution: 144 } } as ImageUploadResponse;
}

/** Opens `name` with nothing decoding, then marks it as having unsaved work. */
async function openDirty(name: string) {
  await act(async () => {
    await probe.app.setImageFromUpload(psd(name), {});
  });
  expect(live().fileName).toBe(name);
  act(() => probe.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
  expect(live().hasUnsavedChanges).toBe(true);
  return live().documentId;
}

/** Takes the custody for `name` and settles its decode, so the claim holds the page while it decodes. */
async function decoding(name: string) {
  let settle!: (value: ImageUploadResponse) => void;
  loadDocumentFile.mockReturnValueOnce(
    new Promise<ImageUploadResponse>((resolve) => {
      settle = resolve;
    })
  );
  const hold = probe.files.reserveOpen();
  if (!hold) throw new Error('the custody was not free');
  let opening!: ReturnType<typeof probe.files.decodeForOpen>;
  act(() => {
    opening = probe.files.decodeForOpen(new File(['x'], name), () => true, hold);
  });
  let claim!: NonNullable<Awaited<typeof opening>>;
  await act(async () => {
    settle(psd(name));
    claim = (await opening)!;
  });
  expect([...openPhysicalScope().decoding.values()]).toEqual([name]);
  return claim;
}

/** The response a finished Save hands back, written from `from` (what the writer recorded), unchanged unless `since` says so. */
function saved(fileName: string, from: string, since?: 'edited'): ImageSaveResponse {
  const response: ImageSaveResponse = { fileName, format: 'psd', ...(since ? { documentSinceSave: since } : {}) };
  return rememberSaveFreshness(response, () => since, from);
}

beforeEach(() => {
  loadDocumentFile.mockReset();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: { width?: number; height?: number }) => ({
      close: vi.fn(),
      width: source.width ?? 10,
      height: source.height ?? 10,
    }))
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a Save that finishes while a file decodes', () => {
  it('names and marks saved the document it wrote, which is still live, although the decode holds the page', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    const claim = await decoding('b.psd');
    act(() => probe.app.handleImageSave(saved('saved-a.psd', idA)));
    expect(live().documentId).toBe(idA);
    expect(live().fileName).toBe('saved-a.psd');
    expect(live().hasUnsavedChanges).toBe(false);
    act(() => claim.release('refused'));
  });

  it('is the only document write beside the decode that is admitted: other metadata writes are still refused', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    const claim = await decoding('b.psd');
    act(() => probe.dispatch({ type: 'BATCH_UPDATES', payload: { fileName: 'forged.psd', hasUnsavedChanges: false } }));
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    act(() => probe.dispatch({ type: 'SET_FILE_NAME', payload: 'forged.psd' }));
    expect(live().fileName).toBe('a.psd');
    act(() => probe.app.handleImageSave(saved('saved-a.psd', idA)));
    expect(live().fileName).toBe('saved-a.psd');
    act(() => claim.release('refused'));
  });

  it('takes the name but stays unsaved when the document was edited while the file was written', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    const claim = await decoding('b.psd');
    act(() => probe.app.handleImageSave(saved('saved-a.psd', idA, 'edited')));
    expect(live().fileName).toBe('saved-a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    act(() => claim.release('refused'));
  });

  it('changes nothing in a document that replaced the one it wrote, and never marks it saved', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    const claim = await decoding('b.psd');
    await act(async () => {
      await probe.app.setImageFromUpload(psd('b.psd'), { runAsOwner: claim.runAsOwner });
    });
    act(() => claim.release('accepted'));
    const idB = live().documentId;
    expect(idB).not.toBe(idA);
    act(() => probe.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    // The Save of A finishes late, and its writer still knows which document it wrote: the live one is not that.
    act(() => probe.app.handleImageSave(saved('saved-a.psd', idA)));
    expect(live().documentId).toBe(idB);
    expect(live().fileName).toBe('b.psd');
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('names no live document for a Save whose writer had none to record, and changes nothing', async () => {
    render(tree);
    await openDirty('a.psd');
    const response: ImageSaveResponse = { fileName: 'saved-nothing.psd', format: 'psd' };
    // The dialog opened with no live document, a document became live, and the Save then finished: the file is not from it.
    act(() => probe.app.handleImageSave(rememberSaveFreshness(response, () => undefined, null)));
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('records the writer’s document, not whichever is live when the result is applied', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    // The freshness check reports nothing changed (it is a stale answer), but the file was written from A and B is live.
    await act(async () => {
      await probe.app.setImageFromUpload(psd('b.psd'), {});
    });
    act(() => probe.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    const idB = live().documentId;
    act(() => probe.app.handleImageSave(saved('saved-a.psd', idA)));
    expect(live().documentId).toBe(idB);
    expect(live().fileName).toBe('b.psd');
    expect(live().hasUnsavedChanges).toBe(true);
  });
});

describe('the receipt action in the Store', () => {
  const at = () => ({
    documentRevision: live().documentRevision,
    branchRevision: live().branchRevision,
    historyIndex: live().historyIndex,
  });
  const send = (payload: SaveReceipt) => act(() => probe.dispatch({ type: 'APPLY_SAVE_RECEIPT', payload }));

  it('marks the document saved only when the cursor it names is the live one', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    const cursor = at();
    send({ documentId: idA, fileName: 'x.psd', unchangedAt: { ...cursor, historyIndex: cursor.historyIndex + 1 } });
    expect(live().fileName).toBe('x.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    send({
      documentId: idA,
      fileName: 'y.psd',
      unchangedAt: { ...cursor, documentRevision: cursor.documentRevision - 1 },
    });
    expect(live().hasUnsavedChanges).toBe(true);
    send({ documentId: idA, fileName: 'z.psd', unchangedAt: { ...cursor, branchRevision: cursor.branchRevision + 1 } });
    expect(live().hasUnsavedChanges).toBe(true);
    send({ documentId: idA, fileName: 'saved.psd', unchangedAt: cursor });
    expect(live().fileName).toBe('saved.psd');
    expect(live().hasUnsavedChanges).toBe(false);
  });

  it('ignores a receipt for a document that is not live, whatever cursor it names', async () => {
    render(tree);
    await openDirty('a.psd');
    const before = live();
    send({ documentId: 'some-other-document', fileName: 'forged.psd', unchangedAt: at() });
    send({ documentId: 'some-other-document', fileName: 'forged.psd' });
    expect(live().fileName).toBe(before.fileName);
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('is applied while a decode holds the page, and a forged one is ignored there as well', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    const claim = await decoding('b.psd');
    send({ documentId: 'forged-document', fileName: 'forged.psd', unchangedAt: at() });
    expect(live().fileName).toBe('a.psd');
    send({ documentId: idA, fileName: 'saved.psd', unchangedAt: at() });
    expect(live().fileName).toBe('saved.psd');
    expect(live().hasUnsavedChanges).toBe(false);
    act(() => claim.release('refused'));
  });
});
