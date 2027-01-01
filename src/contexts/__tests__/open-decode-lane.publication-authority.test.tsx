// PEWORK-1749: the writes an Open's own publication makes are the writes the Store's foreground gate admits while that Open decodes.
// The real FileProvider lane, page scope, StoreProvider and useApp run; only the decoder is a promise the test settles. Each case
// publishes through the claim the lane granted, then again with no delegation, which the gate refuses for as long as the claim's
// custody decodes.
//
// Fails if: a document or an image publishes without the claim's delegation and the gate refuses it; the delegation outlives the
// publication or admits another command; an import with no custody is admitted beside a decode that holds the page.
import { act, cleanup, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { documentImportRevision, useApp } from '../../hooks/useApp.ts';
import { foregroundAdmits } from '../foreground-authority.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { SaveDialogLiveStoreBridge } from '../save-dialog-live-store.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { FileProvider, useFile, type ImageUploadResponse } from '../useFile.tsx';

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

function psd(name: string, bitmap?: HTMLCanvasElement): ImageUploadResponse {
  const frame = { x: 0, y: 0, ...psdSize };
  const layer: Layer = {
    ...createMockLayer({ id: 'psd-base', order: 0, pos: frame, name: 'base', isBedrock: false }),
    source: bitmap
      ? { kind: 'image', bitmap, pos: frame }
      : { kind: 'blank', color: '#336699', opacity: 1, isBedrock: false, pos: frame },
  };
  const layers: LayersRecord = { 'psd-base': layer };
  return { fileName: name, document: { size: psdSize, layers, warnings: [], resolution: 144 } } as ImageUploadResponse;
}

function photo(name: string): ImageUploadResponse {
  return {
    fileName: name,
    image: {
      tag: name,
      complete: true,
      width: 30,
      height: 20,
      naturalWidth: 30,
      naturalHeight: 20,
      removeAttribute: vi.fn(),
    },
  } as unknown as ImageUploadResponse;
}

/** Takes the custody for `name`, settles its decode with `data`, and returns the claim, still decoding. */
async function decoded(name: string, data: ImageUploadResponse) {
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
    settle(data);
    claim = (await opening)!;
  });
  expect(claim).not.toBeNull();
  expect(openPhysicalScope().observe().decoding).toEqual([name]);
  return claim;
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

describe('a PSD document published while its own decode holds the page', () => {
  it('replaces the document through the claim, and the gate is closed again after', async () => {
    render(tree);
    const before = live().documentId;
    const claim = await decoded('doc.psd', psd('doc.psd'));
    let opened: boolean | undefined;
    await act(async () => {
      opened = await probe.app.setImageFromUpload(claim.data, { runAsOwner: claim.runAsOwner, receipt: claim.receipt });
    });
    expect(opened).toBe(true);
    expect(live().documentId).not.toBe(before);
    expect(live().fileName).toBe('doc.psd');
    expect(live().totalSize).toEqual(psdSize);
    expect(foregroundAdmits(openPhysicalScope())).toBe(false);
    act(() => claim.release('accepted'));
  });

  it('refuses an independent PSD before import work and rejects raw replacement without the exact receipt', async () => {
    render(tree);
    const before = live();
    const revision = documentImportRevision();
    const claim = await decoded('doc.psd', psd('doc.psd'));
    const onPublished = vi.fn();
    const independentPublished = vi.fn();
    const makeBitmap = vi.mocked(globalThis.createImageBitmap);
    const nativeCalls = makeBitmap.mock.calls.length;
    const frame = documentFrameFromSize(psdSize);
    // Unlike the decoded blank PSD, this input needs a native copy before it can publish.
    const mutablePsdCanvas = Object.assign(document.createElement('canvas'), psdSize);
    const independent = psd('independent.psd', mutablePsdCanvas);
    if (!('document' in independent)) throw new Error('test expected a PSD');
    const layers = independent.document.layers;
    const attempted: Action = {
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'independent-document',
        history: [
          {
            id: 'independent-baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'psd-base',
            documentSource: { layers, size: psdSize, frame },
          },
        ],
        updates: { layers, totalSize: psdSize, documentFrame: frame, fileName: 'independent.psd', hasImage: true },
      },
    };
    const unchanged = () => {
      expect(live()).toBe(before);
      expect(documentImportRevision()).toBe(revision);
      expect(makeBitmap).toHaveBeenCalledTimes(nativeCalls);
      expect(onPublished).not.toHaveBeenCalled();
      expect(independentPublished).not.toHaveBeenCalled();
      expect(claim.receipt.accepted()).toBe(false);
      expect(claim.receipt.admits()).toBe(true);
      expect(openPhysicalScope().observe().decoding).toEqual(['doc.psd']);
    };
    let accepted = false;
    try {
      await act(async () => {
        await expect(probe.app.setImageFromUpload(independent, { onPublished: independentPublished })).resolves.toBe(
          false
        );
      });
      unchanged();

      // Bypass the public command intentionally: the actual Store must enforce the same authority.
      act(() => probe.dispatch(attempted));
      unchanged();
      // Even the legitimate decoding scope must not authorize an arbitrary replacement without its exact receipt.
      act(() => claim.runAsOwner(() => probe.dispatch(attempted)));
      unchanged();

      await act(async () => {
        accepted = await probe.app.setImageFromUpload(claim.data, {
          runAsOwner: claim.runAsOwner,
          receipt: claim.receipt,
          onPublished,
        });
      });
      expect(accepted).toBe(true);
      expect(claim.receipt.accepted()).toBe(true);
      expect(live().documentId).not.toBe(before.documentId);
      expect(live().fileName).toBe('doc.psd');
      expect(onPublished).toHaveBeenCalledExactlyOnceWith({ documentId: live().documentId });
      expect(documentImportRevision()).toBe(revision + 1);
    } finally {
      act(() => claim.release(accepted ? 'accepted' : 'refused'));
    }
    expect(openPhysicalScope().observe().decoding).toEqual([]);
    expect(makeBitmap).toHaveBeenCalledTimes(nativeCalls);

    // The identical mutable source succeeds once the first command no longer owns the page.
    const bitmap = { ...psdSize, close: vi.fn() } as unknown as ImageBitmap;
    makeBitmap.mockResolvedValueOnce(bitmap);
    await act(async () => {
      await expect(probe.app.setImageFromUpload(independent, { onPublished: independentPublished })).resolves.toBe(
        true
      );
    });
    expect(makeBitmap).toHaveBeenCalledTimes(nativeCalls + 1);
    expect(makeBitmap.mock.calls.at(-1)?.[0]).toBe(mutablePsdCanvas);
    expect(independentPublished).toHaveBeenCalledExactlyOnceWith({ documentId: live().documentId });
    expect(documentImportRevision()).toBe(revision + 2);
    expect(live().fileName).toBe('independent.psd');
    const layer = live().layers['psd-base'];
    expect(layer?.bitmap).toBe(bitmap);
    expect(layer?.source).toMatchObject({ kind: 'image', bitmap });
    expect(live().history).toHaveLength(1);
    expect(bitmap.close).not.toHaveBeenCalled();
    cleanup();
    expect(bitmap.close).toHaveBeenCalledOnce();
  });
});

describe('a New started while a decode holds the page', () => {
  it('is refused through the ordinary route and through an unrelated decode delegation', async () => {
    render(tree);
    const before = live();
    const revision = documentImportRevision();
    const claim = await decoded('photo.png', photo('photo.png'));
    const blank = { color: '#ff0000', opacity: 1, size: { width: 20, height: 10 }, isBedrock: true as const };

    try {
      act(() => probe.app.setBlankImage(blank, { hasUnsavedChanges: false }));
      expect(documentImportRevision()).toBe(revision);
      expect(live()).toBe(before);

      // The decoded result's delegation cannot authorize an unrelated New.
      act(() => claim.runAsOwner(() => probe.app.setBlankImage(blank, { hasUnsavedChanges: false })));
      expect(live()).toBe(before);
      expect(claim.receipt.admits()).toBe(true);
      expect(claim.receipt.accepted()).toBe(false);
    } finally {
      act(() => claim.release('refused'));
    }
  });
});

describe('a tool switch while a decode holds the page', () => {
  it('is refused before it commits or discards anything, leaves the tool alone, and works once the decode has ended', async () => {
    render(tree);
    const before = live().toolName;
    const target = before === 'brush' ? 'eraser' : 'brush';
    const claim = await decoded('photo.png', photo('photo.png'));
    let switched = true;
    act(() => {
      switched = probe.app.goToTool(target);
    });
    expect(switched).toBe(false);
    expect(live().toolName).toBe(before);
    act(() => claim.release('refused'));
    act(() => {
      switched = probe.app.goToTool(target);
    });
    expect(switched).toBe(true);
    expect(live().toolName).toBe(target);
  });

  it('says that a file is being opened when it refuses a switch, and says nothing for the tool that is already active', async () => {
    render(tree);
    const current = live().toolName;
    const target = current === 'brush' ? 'eraser' : 'brush';
    const claim = await decoded('photo.png', photo('photo.png'));
    // Beside the lane's own listener, which shows the notice: this one only counts what the page was told.
    const told = vi.fn();
    const key = {};
    const unwatch = openPhysicalScope().watchRefusals(key, told);
    try {
      act(() => {
        probe.app.goToTool(current);
      });
      expect(told).not.toHaveBeenCalled();
      act(() => {
        probe.app.goToTool(target);
      });
      expect(told).toHaveBeenCalledTimes(1);
    } finally {
      unwatch();
      act(() => claim.release('refused'));
    }
  });

  it('choosing the tool that is already active is not a switch, and is not refused', async () => {
    render(tree);
    const current = live().toolName;
    const claim = await decoded('photo.png', photo('photo.png'));
    let result = false;
    act(() => {
      result = probe.app.goToTool(current);
    });
    expect(result).toBe(true);
    act(() => claim.release('refused'));
  });
});

describe('a single image published while its own decode holds the page', () => {
  it('adds its layer and its name through the claim', async () => {
    render(tree);
    const before = live().documentId;
    const claim = await decoded('photo.png', photo('photo.png'));
    let opened: boolean | undefined;
    await act(async () => {
      opened = await probe.app.setImageFromUpload(claim.data, { runAsOwner: claim.runAsOwner, receipt: claim.receipt });
    });
    expect(opened).toBe(true);
    expect(live().documentId).not.toBe(before);
    expect(live().fileName).toBe('photo.png');
    expect(Object.keys(live().layers)).toHaveLength(1);
    act(() => claim.release('accepted'));
  });

  it('is refused without a delegation before conversion, then the exact claim can publish', async () => {
    render(tree);
    const before = live();
    const revision = documentImportRevision();
    const claim = await decoded('photo.png', photo('photo.png'));
    const makeBitmap = vi.mocked(globalThis.createImageBitmap);
    const calls = makeBitmap.mock.calls.length;
    let accepted = false;
    try {
      await act(async () => {
        await expect(probe.app.setImageFromUpload(photo('independent.png'), {})).resolves.toBe(false);
      });
      expect(makeBitmap).toHaveBeenCalledTimes(calls);
      expect(live()).toBe(before);
      expect(documentImportRevision()).toBe(revision);
      expect(claim.receipt.admits()).toBe(true);
      await act(async () => {
        accepted = await probe.app.setImageFromUpload(claim.data, {
          runAsOwner: claim.runAsOwner,
          receipt: claim.receipt,
        });
      });
      expect(accepted).toBe(true);
      expect(claim.receipt.accepted()).toBe(true);
      expect(live().documentId).not.toBe(before.documentId);
      expect(live().fileName).toBe('photo.png');
      expect(Object.keys(live().layers)).toHaveLength(1);
      expect(
        makeBitmap.mock.calls.filter(([source]) => source === ('image' in claim.data ? claim.data.image : null))
      ).toHaveLength(1);
    } finally {
      act(() => claim.release(accepted ? 'accepted' : 'refused'));
    }
  });
});
