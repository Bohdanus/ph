import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * PEWORK-1472: the composite a sampling stroke reads belongs to one gesture. A mounted `useLayers` must not keep
 * it (a document-sized surface and the layer graph it was built from) past that gesture, the photo or the hook.
 * The real store, hook, processors, photo workspace and durable compositor run; the sentinel is the surface's own
 * size, which the release sets to zero.
 */
const composed = vi.hoisted(() => ({ surfaces: [] as { width: number; height: number }[] }));
vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return {
    ...actual,
    composeDocumentSample: (...input: Parameters<typeof actual.composeDocumentSample>) => {
      const sample = actual.composeDocumentSample(...input);
      if (sample) composed.surfaces.push(sample.bitmap as OffscreenCanvas);
      return sample;
    },
  };
});
const admission = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => true,
  hasSecondPhotoOpenAdmission: () => true,
  reserveSecondPhotoOpen: (...args: unknown[]) => admission.reserve(...args),
}));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { reserveForHolder } from '../../engine/memory/workspace-holder-lease.ts';
import type { CloneStampSample, CloneStampToolArgs } from '../../tools/cloneStamp.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors, type ProcessorToolParams } from '../../tools/toolProcessors.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import type { Pos } from '../general-types.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import type { OutgoingPhoto } from '../outgoing-photo-admission.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { CurrentToolProvider } from '../useCurrentTool.tsx';
import { useLayers } from '../useLayer.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

/** Both photos have this size and file name, so only their identity can tell them apart. */
const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE };
const WHITE = [255, 255, 255, 255];
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEAR = [0, 0, 0, 0];

type Colour = (x: number, y: number) => number[];
const pixelData = (colour: Colour) => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let y = 0; y < SIZE.height; y++) {
    for (let x = 0; x < SIZE.width; x++) data.set(colour(x, y), (y * SIZE.width + x) * 4);
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData;
};

/** The one hook instance under test: it stays mounted while photos come and go. */
function useEditor() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    owner: useEditorWorkspace(),
    addPhoto: useSecondPhotoOpen(),
  };
}

const probe = { current: null as unknown as ReturnType<typeof useEditor> };
const Probe = () => {
  const value = useEditor();
  useLayoutEffect(() => {
    probe.current = value;
  });
  return null;
};

const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });
const live = () => probe.current.store.getCurrentState();
const sessions = () => probe.current.owner.workspace.getSnapshot().sessions;
const sessionOf = (documentId: string) => sessions().find((session) => session.data.documentId === documentId)!.id;

const addLayer = async (name: string, colour: Colour, isBedrock = false) => {
  await run(() =>
    probe.current.layers.createLayerFromBitmap(
      {
        bitmap: bitmapFrom(pixelData(colour)),
        name,
        pos: FULL as Pos,
        isBedrock,
        ...(isBedrock ? { size: SIZE } : {}),
      } as never,
      isBedrock
    )
  );
  return live().activeLayerId!;
};

/** Bottom to top: white Background, a band of `below`, the active clear layer, a `top` patch over the band. */
async function buildPhoto(below: number[], top: number[]) {
  const background = live().layers ? Object.values(live().layers).find(({ isBedrock }) => isBedrock)?.id : undefined;
  const bedrock = background ?? (await addLayer('Background', () => WHITE, true));
  const band = await addLayer('band', (x) => (x < 4 ? below : CLEAR));
  const target = await addLayer('paint', () => CLEAR);
  const above = await addLayer('above', (x, y) => (x < 4 && y < 5 ? top : CLEAR));
  await run(() => probe.current.layers.setActiveLayer(target));
  return { documentId: live().documentId, target, borrowed: [bedrock, band, above] };
}

async function mountPhotoA() {
  const view = render(
    <StoreProvider>
      <WorkspaceProvider>
        <CurrentToolProvider>
          <SecondPhotoProvider>
            <Probe />
          </SecondPhotoProvider>
        </CurrentToolProvider>
      </WorkspaceProvider>
    </StoreProvider>
  );
  act(() => {
    live().canvasRef.current = document.createElement('canvas');
    live().toolOverlayRef.current = document.createElement('canvas');
  });
  return { view, a: await buildPhoto(RED, GREEN) };
}

async function addPhotoB() {
  const before = sessions().length;
  act(() => probe.current.addPhoto.openPicker());
  fireEvent.change(screen.getByTestId('second-photo-file-input'), {
    target: { files: [new File(['png'], 'photo.png', { type: 'image/png' })] },
  });
  await waitFor(() => expect(sessions().length).toBe(Math.max(2, before + 1)));
  return buildPhoto(BLUE, RED);
}

const show = async (documentId: string) => {
  let outcome: unknown;
  await run(async () => {
    outcome = await probe.current.owner.workspace.switchTo(sessionOf(documentId));
  });
  expect(outcome).toMatchObject({ ok: true });
  expect(live().documentId).toBe(documentId);
};

const close = async (documentId: string) => {
  let outcome: unknown;
  await run(async () => {
    outcome = await probe.current.owner.closePhoto(sessionOf(documentId), async () => 'discard');
  });
  expect(outcome).toMatchObject({ ok: true });
};

/** One hard dab at (10, 2) that reads document point (1, 2): the band, or the patch above it. */
const clone = (sample: CloneStampSample): CloneStampToolArgs => ({
  ...structuredClone(defaultSettings['clone-stamp']),
  size: 3,
  source: { x: 1, y: 2 },
  samplingOffset: { x: -9, y: 0 },
  points: [{ x: 10, y: 2 }],
  ...(sample === 'current-layer' ? {} : { sample, layerBounds: { ...FULL } }),
});

const preview = (id: string, sample: CloneStampSample) =>
  run(() => expect(probe.current.layers.tempUpdateLayer({ id, toolArgs: clone(sample) })).toBe(true));
const commit = (id: string, sample: CloneStampSample) =>
  run(async () => expect(await probe.current.layers.updateLayerByTool({ id, toolArgs: clone(sample) })).toBe(true));
const cancel = (id: string) => run(() => probe.current.layers.cancelLayerPreview(id));

const sizes = () => composed.surfaces.map(({ width, height }) => ({ width, height }));
const ZERO = { width: 0, height: 0 };

const rasterOf = (id: string) => {
  const layer = live().layers[id]!;
  return readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
};
const pixelsOf = (id: string) => Array.from(rasterOf(id).data);
const dabOf = (id: string) => Array.from(rasterOf(id).data.slice((2 * SIZE.width + 10) * 4, (2 * SIZE.width + 11) * 4));

const durablePixels = async (id: string) => {
  const { durableDocument, documentId, durableStatus } = live();
  expect(durableStatus).toBe('current');
  const composite = await composeDurableDocument(replayDurableDocument(durableDocument!), {
    documentId,
    baselineAssetGeneration: getAssetRegistry().getDocumentGeneration(documentId),
    operationSetRevision: durableDocument!.durableRevision,
    assetRegistry: getAssetRegistry(),
  });
  const pixels = Array.from(readPixelSource(composite.layers[id]!.bitmap)!.data);
  composite.release();
  return pixels;
};

const processor = toolProcessors['clone-stamp'].imageProcessor;
/** The composite's size at the moment each processor run was handed it. */
let handed: { width: number; height: number }[];
let documents: string[];

beforeEach(async () => {
  composed.surfaces.length = 0;
  handed = [];
  documents = [];
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const read = readPixelSource(source) ?? pixelData(() => WHITE);
    const { data, width, height } = read;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
  const ledger = new WorkspaceMemoryLedger(1 << 20);
  // This fixture accounts only for the incoming bitmap. It exercises the
  // provider handshake, not the production outgoing-photo memory census.
  admission.reserve.mockImplementation(async (_file: File, outgoing?: OutgoingPhoto) => {
    if (!outgoing || outgoing.sources.store.getCurrentState().documentId !== outgoing.documentId) {
      return { ok: false, reason: 'outgoing-unknown', message: 'Missing the current outgoing photo' };
    }
    const bytes = SIZE.width * SIZE.height * 4;
    const reservation = reserveForHolder(ledger, bytes);
    if (!reservation.ok) throw new Error('the test ledger is full');
    let result: 'open' | 'committed' | 'rolled-back' = 'open';
    let acceptedId: string | undefined;
    let drained = false;
    const drain = () => {
      if (reservation.pending.state === 'pending' || reservation.pending.state === 'cancelled') {
        return { ok: false as const, reason: 'unsettled', detail: 'The incoming bitmap has not settled' };
      }
      drained = true;
      return { ok: true as const };
    };
    return {
      ok: true,
      ...SIZE,
      finalBytes: bytes,
      peakExtraBytes: 0,
      pending: reservation.pending,
      isCurrent: () => true,
      qualifiesDecoded: (width: number, height: number) => width === SIZE.width && height === SIZE.height,
      scratch: {
        bytes: 0,
        get held() {
          return !drained;
        },
        drained() {
          if (!drain().ok) throw new Error('The incoming bitmap has not settled');
        },
      },
      outgoing: {
        bytes: { photo: 0, workspace: 0 },
        commit: (documentId: string) => {
          if (result === 'committed') return documentId === acceptedId;
          const workspace = probe.current.owner.workspace.getSnapshot();
          const active = workspace.sessions.find((session) => session.id === workspace.activeId);
          if (
            result !== 'open' ||
            reservation.pending.state !== 'materialized' ||
            documentId === outgoing.documentId ||
            outgoing.sources.store.getCurrentState().documentId !== documentId ||
            active?.data.documentId !== documentId
          )
            return false;
          result = 'committed';
          acceptedId = documentId;
          return true;
        },
        drain,
        rollback: () => {
          if (result === 'rolled-back') return true;
          const workspace = probe.current.owner.workspace.getSnapshot();
          const active = workspace.sessions.find((session) => session.id === workspace.activeId);
          if (
            result !== 'open' ||
            !drained ||
            outgoing.sources.store.getCurrentState().documentId !== outgoing.documentId ||
            active?.data.documentId !== outgoing.documentId
          )
            return false;
          result = 'rolled-back';
          return true;
        },
      },
    };
  });
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({
    fileName: 'photo.png',
    image: Object.assign(document.createElement('img'), SIZE),
  }));
  toolProcessors['clone-stamp'].imageProcessor = (params) => {
    const { documentSample } = params as ProcessorToolParams;
    if (documentSample) {
      const { width, height } = documentSample.bitmap as OffscreenCanvas;
      handed.push({ width, height });
    }
    return processor(params);
  };
});

afterEach(() => {
  cleanup();
  toolProcessors['clone-stamp'].imageProcessor = processor;
  for (const documentId of documents) getAssetRegistry().disposeDocument(documentId);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openA() {
  const opened = await mountPhotoA();
  documents.push(opened.a.documentId);
  return opened;
}
async function openB() {
  const b = await addPhotoB();
  documents.push(b.documentId);
  return b;
}

describe('useLayers: the composite a sampling stroke reads', () => {
  it('refuses a second open with no outgoing receipt before decoding', async () => {
    const { a } = await openA();
    const reserve = admission.reserve.getMockImplementation()!;
    admission.reserve.mockImplementationOnce((file: File) => reserve(file, undefined));
    vi.mocked(loadDocumentFile).mockClear();
    act(() => probe.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], 'photo.png', { type: 'image/png' })] },
    });
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Missing the current outgoing photo'));
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(live().documentId).toBe(a.documentId);
    expect(sessions()).toHaveLength(1);
  });

  it('binds its committed outgoing receipt to the accepted second document', async () => {
    const { a } = await openA();
    const b = await openB();
    const grant = await admission.reserve.mock.results.at(-1)!.value;
    expect(grant.ok).toBe(true);
    expect(grant.outgoing.commit(b.documentId)).toBe(true);
    expect(grant.outgoing.commit(a.documentId)).toBe(false);
    expect(grant.outgoing.commit('unrelated-document')).toBe(false);
    expect(grant.outgoing.rollback()).toBe(false);
  });

  it('does not commit or roll back while the incoming decode is unsettled', async () => {
    const { a } = await openA();
    let finishDecode!: () => void;
    const decoding = new Promise<void>((resolve) => {
      finishDecode = resolve;
    });
    vi.mocked(loadDocumentFile).mockImplementationOnce(async () => {
      await decoding;
      return { fileName: 'photo.png', image: Object.assign(document.createElement('img'), SIZE) };
    });
    admission.reserve.mockClear();
    act(() => probe.current.addPhoto.openPicker());
    fireEvent.change(screen.getByTestId('second-photo-file-input'), {
      target: { files: [new File(['png'], 'photo.png', { type: 'image/png' })] },
    });
    try {
      await waitFor(() => expect(admission.reserve).toHaveBeenCalledOnce());
      const grant = await admission.reserve.mock.results[0]!.value;
      expect(grant.outgoing.commit('unrelated-document')).toBe(false);
      expect(grant.outgoing.drain().ok).toBe(false);
      expect(grant.outgoing.rollback()).toBe(false);
      expect(live().documentId).toBe(a.documentId);
    } finally {
      finishDecode();
    }
    await waitFor(() => expect(sessions()).toHaveLength(2));
    documents.push(live().documentId);
  });

  it.each(['commit', 'cancel'] as const)(
    'is released when the gesture ends by %s, and stays released through a switch and a close',
    async (ending) => {
      const { a } = await openA();
      await preview(a.target, 'all-layers');
      expect(sizes()).toEqual([SIZE]);

      if (ending === 'commit') await commit(a.target, 'all-layers');
      else await cancel(a.target);
      expect(sizes()).toEqual([ZERO]);

      await openB();
      await close(a.documentId);
      expect(sizes()).toEqual([ZERO]);
    }
  );

  it('is one surface for every preview and the commit, whichever layer is selected meanwhile', async () => {
    const { a } = await openA();
    const entries = live().history.length;
    await preview(a.target, 'all-layers');
    await preview(a.target, 'all-layers');
    await run(() => probe.current.layers.setActiveLayer(a.borrowed[1]!));
    await run(() => probe.current.layers.setActiveLayer(a.target));
    expect(sizes()).toEqual([SIZE]);

    await commit(a.target, 'all-layers');

    expect(sizes()).toEqual([ZERO]);
    expect(handed.length).toBeGreaterThanOrEqual(3);
    expect(handed.every(({ width, height }) => width === SIZE.width && height === SIZE.height)).toBe(true);
    expect(live().history).toHaveLength(entries + 1);
  });

  // PEWORK-1806, what the hook does today: a cancel naming ANOTHER layer also retires a held stroke's composite. No tool
  // route reaches this mid-stroke (shortcuts are refused then, and a toolbar switch ends the stroke first), and the next
  // preview composes again, so this records the behaviour rather than asking the hook to keep it.
  it.each(['current-and-below', 'all-layers'] as const)(
    'is composed again, with the same result, after an unrelated cancel in the middle of a %s stroke',
    async (sample) => {
      const { a } = await openA();
      const entries = live().history.length;
      const sources = a.borrowed.map(pixelsOf);
      await preview(a.target, sample);
      expect(sizes()).toEqual([SIZE]);

      await cancel(a.borrowed[1]!);
      expect(sizes()).toEqual([ZERO]);
      expect(live().history).toHaveLength(entries);
      expect(a.borrowed.map(pixelsOf)).toEqual(sources);

      await preview(a.target, sample);
      expect(sizes()).toEqual([ZERO, SIZE]);

      await commit(a.target, sample);
      expect(sizes()).toEqual([ZERO, ZERO]);
      expect(live().history).toHaveLength(entries + 1);
      expect(dabOf(a.target)).toEqual(sample === 'all-layers' ? GREEN : RED);
      expect(a.borrowed.map(pixelsOf)).toEqual(sources);
    }
  );

  it('stays while a preview is held, and goes with the photo when a draft commit bypassed the gesture', async () => {
    const { a } = await openA();
    const b = await openB();
    await show(a.documentId);
    await preview(a.target, 'all-layers');

    // The workspace will not leave a photo that holds a draft.
    await run(async () => {
      expect(await probe.current.owner.workspace.switchTo(sessionOf(b.documentId))).toMatchObject({ ok: false });
    });
    expect(sizes()).toEqual([SIZE]);

    // Export and tool switches publish the draft without `updateLayerByTool` or a cancel.
    await run(() => expect(probe.current.layers.commitDirtyTool()).not.toBeNull());
    await show(b.documentId);

    expect(sizes()).toEqual([ZERO]);
    await close(a.documentId);
    expect(sizes()).toEqual([ZERO]);
  });

  it('is released when the hook unmounts in the middle of a gesture', async () => {
    const { view, a } = await openA();
    await preview(a.target, 'current-and-below');
    expect(sizes()).toEqual([SIZE]);
    view.unmount();
    expect(sizes()).toEqual([ZERO]);
  });

  it.each(['commit', 'cancel'] as const)(
    'does not let a width that will not reset stop the %s, and still resets the height',
    async (ending) => {
      const { a } = await openA();
      const entries = live().history.length;
      await preview(a.target, 'all-layers');
      const surface = composed.surfaces[0]!;
      Object.defineProperty(surface, 'width', {
        configurable: true,
        get: () => SIZE.width,
        set: () => {
          throw new Error('the surface cannot be reset');
        },
      });

      if (ending === 'commit') await commit(a.target, 'all-layers');
      else await cancel(a.target);

      expect(surface.height).toBe(0);
      expect(live().history).toHaveLength(entries + (ending === 'commit' ? 1 : 0));
      expect(probe.current.store.previewLayers.current).toEqual({});
    }
  );

  it('is released when a composite of another depth replaces it', async () => {
    const { a } = await openA();
    await preview(a.target, 'all-layers');
    await preview(a.target, 'current-and-below');
    expect(sizes()).toEqual([ZERO, SIZE]);
  });

  it('is built from its own photo on A, B and A again, and replays the committed pixels', async () => {
    const { a } = await openA();
    const b = await openB();
    const photos = [
      { photo: a, sample: 'all-layers', colour: GREEN },
      { photo: b, sample: 'current-and-below', colour: BLUE },
      { photo: a, sample: 'current-and-below', colour: RED },
    ] as const;
    for (const { photo, sample, colour } of photos) {
      await show(photo.documentId);
      const entries = live().history.length;
      const borrowed = photo.borrowed.map(pixelsOf);

      await preview(photo.target, sample);
      await commit(photo.target, sample);

      expect(dabOf(photo.target)).toEqual(colour);
      expect(live().history).toHaveLength(entries + 1);
      // The layers' own rasters were only read.
      expect(photo.borrowed.map(pixelsOf)).toEqual(borrowed);
      expect(await durablePixels(photo.target)).toEqual(pixelsOf(photo.target));
    }
    expect(sizes()).toEqual([ZERO, ZERO, ZERO]);
  });

  it('is never built with Sample off', async () => {
    const { a } = await openA();
    const entries = live().history.length;
    await preview(a.target, 'current-layer');
    await commit(a.target, 'current-layer');
    expect(sizes()).toEqual([]);
    expect(live().history).toHaveLength(entries + 1);
  });

  it.each(['another layer of the photo', 'a layer of the other photo', 'a layer that does not exist'] as const)(
    'ending %s while a Sample All Layers stroke is held leaves its preview, committed pixels and History as they were',
    async (what) => {
      const { a } = await openA();
      const b = await openB();
      await show(a.documentId);
      const entries = live().history.length;
      const previewPixels = (id: string) => {
        const canvas = probe.current.store.previewLayers.current[id]?.layer.tmpCanvas;
        return canvas ? Array.from(readPixelSource(canvas)!.data) : null;
      };
      await preview(a.target, 'all-layers');
      await preview(a.target, 'all-layers');
      const held = previewPixels(a.target);
      expect(held).not.toBeNull();

      const unrelated =
        what === 'another layer of the photo'
          ? a.borrowed[2]!
          : what === 'a layer of the other photo'
            ? b.target
            : 'no-such-layer';
      await cancel(unrelated);

      expect(previewPixels(a.target)).toEqual(held);
      handed.length = 0;
      await preview(a.target, 'all-layers');
      // The processor is handed a whole composite, never a released one.
      expect(handed).toEqual([SIZE]);
      expect(previewPixels(a.target)).toEqual(held);

      await commit(a.target, 'all-layers');
      expect(dabOf(a.target)).toEqual(GREEN);
      expect(live().history).toHaveLength(entries + 1);
      expect(await durablePixels(a.target)).toEqual(pixelsOf(a.target));
      expect(sizes().every(({ width, height }) => width === 0 && height === 0)).toBe(true);
    }
  );

  it('is released when the editor goes to a photo that has the same revision as the one it leaves', async () => {
    const { a } = await openA();
    const b = await openB();
    await show(a.documentId);
    const c = await addPhotoB();
    documents.push(c.documentId);
    await show(b.documentId);
    await show(c.documentId);
    expect(live().documentRevision).toBe(2);
    await show(b.documentId);
    expect(live().documentRevision).toBe(2);
    await show(c.documentId);

    await preview(c.target, 'all-layers');
    expect(sizes()).toEqual([SIZE]);
    // A draft publishes without a gesture end, so the workspace lets the editor leave.
    await run(() => expect(probe.current.layers.commitDirtyTool()).not.toBeNull());
    await show(b.documentId);

    expect(live().documentRevision).toBe(2);
    expect(sizes()).toEqual([ZERO]);
  });
});
