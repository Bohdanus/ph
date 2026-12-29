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
import { issueSaveReceipt, type SaveReceipt } from '../save-receipt.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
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
  expect(openPhysicalScope().observe().decoding).toEqual([name]);
  return claim;
}

const cursorOf = (state: StoreData) => ({
  documentRevision: state.documentRevision,
  branchRevision: state.branchRevision,
  historyIndex: state.historyIndex,
});

/**
 * What the Save writer hands back for a file written from the live document as it is now: a receipt it issued for that document
 * and cursor, remembered with the freshness answer it will give when the result is applied (`since`, stale by then or not).
 */
function acceptedSave(fileName: string, since?: 'edited', from: StoreData = live()): ImageSaveResponse {
  const receipt = issueSaveReceipt({ documentId: from.documentId, fileName, cursor: cursorOf(from) });
  const response: ImageSaveResponse = { fileName, format: 'psd', ...(since ? { documentSinceSave: since } : {}) };
  return rememberSaveFreshness(response, () => since, receipt);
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
    const written = acceptedSave('saved-a.psd');
    const claim = await decoding('b.psd');
    act(() => probe.app.handleImageSave(written));
    expect(live().documentId).toBe(idA);
    expect(live().fileName).toBe('saved-a.psd');
    expect(live().hasUnsavedChanges).toBe(false);
    act(() => claim.release('refused'));
  });

  it('is the only document write beside the decode that is admitted: other metadata writes are still refused', async () => {
    render(tree);
    await openDirty('a.psd');
    const written = acceptedSave('saved-a.psd');
    const claim = await decoding('b.psd');
    act(() => probe.dispatch({ type: 'BATCH_UPDATES', payload: { fileName: 'forged.psd', hasUnsavedChanges: false } }));
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    act(() => probe.dispatch({ type: 'SET_FILE_NAME', payload: 'forged.psd' }));
    expect(live().fileName).toBe('a.psd');
    act(() => probe.app.handleImageSave(written));
    expect(live().fileName).toBe('saved-a.psd');
    act(() => claim.release('refused'));
  });

  it('takes the name but stays unsaved when the document was edited while the file was written', async () => {
    render(tree);
    await openDirty('a.psd');
    const written = acceptedSave('saved-a.psd', 'edited');
    const claim = await decoding('b.psd');
    act(() => probe.app.handleImageSave(written));
    expect(live().fileName).toBe('saved-a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    act(() => claim.release('refused'));
  });

  it('changes nothing in a document that replaced the one it wrote, and never marks it saved', async () => {
    render(tree);
    const idA = await openDirty('a.psd');
    // The writer finished for A; the freshness answer is a stale "unchanged"; B replaces A before the result is applied.
    const written = acceptedSave('saved-a.psd');
    const claim = await decoding('b.psd');
    await act(async () => {
      await probe.app.setImageFromUpload(claim.data, { runAsOwner: claim.runAsOwner, receipt: claim.receipt });
    });
    act(() => claim.release('accepted'));
    const idB = live().documentId;
    expect(idB).not.toBe(idA);
    act(() => probe.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    act(() => probe.app.handleImageSave(written));
    expect(live().documentId).toBe(idB);
    expect(live().fileName).toBe('b.psd');
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('is not a Save at all when nothing issued a receipt for it: no name, no saved state, whatever is live', async () => {
    render(tree);
    await openDirty('a.psd');
    const raw: ImageSaveResponse = { fileName: 'raw.psd', format: 'psd' };
    act(() => probe.app.handleImageSave(raw));
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    // The same during a decode, and for a result remembered with a freshness answer but no receipt (a writer with no document).
    const claim = await decoding('b.psd');
    act(() => probe.app.handleImageSave(rememberSaveFreshness({ ...raw }, () => undefined, null)));
    act(() => probe.app.handleImageSave(raw));
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    act(() => claim.release('refused'));
  });

  it('applies one accepted Save once: the same result handed in again changes nothing', async () => {
    render(tree);
    await openDirty('a.psd');
    const written = acceptedSave('saved-a.psd');
    act(() => probe.app.handleImageSave(written));
    expect(live().hasUnsavedChanges).toBe(false);
    // Unsaved work with no history step (the cursor has not moved), then the same result arrives again.
    act(() => probe.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    act(() => probe.dispatch({ type: 'SET_FILE_NAME', payload: 'kept.psd' }));
    act(() => probe.app.handleImageSave(written));
    expect(live().fileName).toBe('kept.psd');
    expect(live().hasUnsavedChanges).toBe(true);
  });
});

describe('the receipt action in the Store', () => {
  const send = (payload: { receipt: SaveReceipt; markSaved: boolean }) =>
    act(() => probe.dispatch({ type: 'APPLY_SAVE_RECEIPT', payload }));
  const receiptFor = (
    fileName: string,
    change: Partial<ReturnType<typeof cursorOf>> = {},
    documentId = live().documentId
  ) => issueSaveReceipt({ documentId, fileName, cursor: { ...cursorOf(live()), ...change } });

  it('marks the document saved only when the cursor the file was captured at is the live one', async () => {
    render(tree);
    await openDirty('a.psd');
    const at = cursorOf(live());
    send({ receipt: receiptFor('x.psd', { historyIndex: at.historyIndex + 1 }), markSaved: true });
    expect(live().fileName).toBe('x.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    send({ receipt: receiptFor('y.psd', { documentRevision: at.documentRevision - 1 }), markSaved: true });
    expect(live().hasUnsavedChanges).toBe(true);
    send({ receipt: receiptFor('z.psd', { branchRevision: at.branchRevision + 1 }), markSaved: true });
    expect(live().hasUnsavedChanges).toBe(true);
    // The writer's own answer says the document changed since: the name is taken and the document stays unsaved.
    send({ receipt: receiptFor('w.psd'), markSaved: false });
    expect(live().fileName).toBe('w.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    send({ receipt: receiptFor('saved.psd'), markSaved: true });
    expect(live().fileName).toBe('saved.psd');
    expect(live().hasUnsavedChanges).toBe(false);
  });

  it('ignores a payload nobody issued, however exactly it matches the live document and cursor', async () => {
    render(tree);
    await openDirty('a.psd');
    const real = receiptFor('forged.psd');
    send({ receipt: { ...real, cursor: { ...real.cursor } }, markSaved: true });
    send({ receipt: Object.freeze({ ...real }), markSaved: true });
    send({
      receipt: { documentId: real.documentId, fileName: 'forged.psd', cursor: cursorOf(live()) },
      markSaved: true,
    });
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
    send({ receipt: null as unknown as SaveReceipt, markSaved: true });
    expect(live().fileName).toBe('a.psd');
    // The one that was issued still works, once.
    send({ receipt: real, markSaved: true });
    expect(live().fileName).toBe('forged.psd');
    expect(live().hasUnsavedChanges).toBe(false);
    act(() => probe.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: true }));
    send({ receipt: real, markSaved: true });
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('ignores a receipt issued for a document that is not live, whatever cursor it names', async () => {
    render(tree);
    await openDirty('a.psd');
    send({ receipt: receiptFor('other.psd', {}, 'some-other-document'), markSaved: true });
    send({ receipt: receiptFor('other.psd', {}, 'some-other-document'), markSaved: false });
    expect(live().fileName).toBe('a.psd');
    expect(live().hasUnsavedChanges).toBe(true);
  });

  it('is metadata only: the projection, the presentation and the render selector are what they were', async () => {
    render(tree);
    await openDirty('a.psd');
    const before = live();
    send({ receipt: receiptFor('saved.psd'), markSaved: true });
    const after = live();
    expect(after.fileName).toBe('saved.psd');
    expect(after.hasUnsavedChanges).toBe(false);
    expect(after.durableStatus).toBe(before.durableStatus);
    expect(after.durableDocument).toBe(before.durableDocument);
    expect(after.durablePresentation).toBe(before.durablePresentation);
    expect(after.durableRenderProjection).toBe(before.durableRenderProjection);
    expect(after.renderSelector).toBe(before.renderSelector);
    expect(after.layers).toBe(before.layers);
    expect(after.history).toBe(before.history);
  });

  it('is applied while a decode holds the page, and a forged one is ignored there as well', async () => {
    render(tree);
    await openDirty('a.psd');
    const claim = await decoding('b.psd');
    send({ receipt: receiptFor('forged.psd', {}, 'forged-document'), markSaved: true });
    send({
      receipt: { documentId: live().documentId, fileName: 'forged.psd', cursor: cursorOf(live()) },
      markSaved: true,
    });
    expect(live().fileName).toBe('a.psd');
    send({ receipt: receiptFor('saved.psd'), markSaved: true });
    expect(live().fileName).toBe('saved.psd');
    expect(live().hasUnsavedChanges).toBe(false);
    act(() => claim.release('refused'));
  });
});
