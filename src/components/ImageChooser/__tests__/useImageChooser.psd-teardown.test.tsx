// Goes in src/components/ImageChooser/__tests__/useImageChooser.psd-teardown.test.tsx (a new test file under src/: no registration needed).
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider } from '../../../contexts/StoreContext.tsx';
import type { Layer } from '../../../contexts/layer-types.ts';
import type { ImageUploadResponse } from '../../../contexts/useFile.tsx';
import { useImageChooser } from '../useImageChooser.ts';

/**
 * The "Open image" action of the chooser, through the real `useImageChooser`, `useApp` and `StoreProvider`.
 *
 * It hands the decoded file to `setImageFromUpload` and keeps nothing of it. When the editor is torn down while
 * the picker or the decode is still outstanding, the import must refuse, the chooser must not report completion,
 * and nothing of the decoded document may be closed on the way (the chooser never takes ownership of it).
 */

const picker = vi.hoisted(() => ({
  openLoadImageDialog: vi.fn(),
  openNewImageDialog: vi.fn(),
  // The one open custody (PEWORK-1642) is free: the chooser takes a hold and gives it back.
  reserveOpen: () => ({ isLive: () => true, release: () => undefined }),
}));
vi.mock('../../../contexts/useFile.tsx', () => ({ useFile: () => picker }));

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});

afterEach(() => vi.unstubAllGlobals());

const size = { width: 20, height: 10 };

type Raster = { width: number; height: number; close: ReturnType<typeof vi.fn> };

function layer(id: string, order: number, source: unknown): Layer {
  const pos = { x: 0, y: 0, ...size };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: source as ImageBitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap: source as ImageBitmap, pos, isBedrock: false },
  } as Layer;
}

function decodedFile() {
  const borrowed: Raster = { ...size, close: vi.fn() };
  const mutable = { ...size } as unknown as HTMLCanvasElement;
  const upload: ImageUploadResponse = {
    fileName: 'chooser.psd',
    document: {
      size,
      warnings: [],
      layers: { borrowed: layer('borrowed', 0, borrowed), mutable: layer('mutable', 1, mutable) },
    },
  };
  return { borrowed, mutable, upload };
}

function stubDecode(mutable: unknown) {
  const owned: Raster = { ...size, close: vi.fn() };
  const stub = vi.fn((source: unknown) => Promise.resolve(source === mutable ? owned : { ...size, close: vi.fn() }));
  vi.stubGlobal('createImageBitmap', stub);
  return { owned, decodes: () => stub.mock.calls.filter(([source]) => source === mutable).length };
}

function mountChooser() {
  const onComplete = vi.fn();
  const mounted = renderHook(() => useImageChooser({ onComplete }), { wrapper: StoreProvider });
  return { ...mounted, onComplete };
}

describe('the chooser opens a file after its editor was torn down', () => {
  it('a live editor opens the file and reports completion (control)', async () => {
    const { result, onComplete } = mountChooser();
    const { borrowed, mutable, upload } = decodedFile();
    const { decodes } = stubDecode(mutable);
    picker.openLoadImageDialog.mockResolvedValue(upload);

    await act(async () => {
      await result.current.openFile();
    });

    expect(decodes()).toBe(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBeNull();
    expect(borrowed.close).not.toHaveBeenCalled();
  });

  it('refuses without decoding, completing, failing or closing anything of the decoded document', async () => {
    const { result, unmount, onComplete } = mountChooser();
    const { borrowed, mutable, upload } = decodedFile();
    const { owned, decodes } = stubDecode(mutable);
    let deliver!: (value: ImageUploadResponse) => void;
    picker.openLoadImageDialog.mockReturnValue(
      new Promise<ImageUploadResponse>((resolve) => {
        deliver = resolve;
      })
    );
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    let opened!: Promise<void>;
    await act(async () => {
      opened = result.current.openFile();
    });
    unmount();
    deliver(upload);
    await opened;

    expect(decodes()).toBe(0);
    expect(onComplete).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    expect(borrowed.close).not.toHaveBeenCalled();
    expect(owned.close).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
