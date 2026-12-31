/**
 * Document settlement when an adopted raster refuses its first close and closes on the page's retry.
 *
 * An appended copy is owned by an exact backing receipt, retired under a private object. The presentation scope owns the document's
 * settlement and keys everything on bitmap identity. The receipt's later success is not reported back to the scope, so the departed
 * document is never settled, and the page never learns that the bitmap itself was retired.
 *
 * Mounted File, Store and Workspace providers, a real append and a real replacement. Only the decoder, the canvas and the bitmap's
 * `close` are doubles. A case titled "as it is today" pins the behaviour and proves the setup its `it.fails` neighbour shares.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { DocumentPresentationScope } from '../layer-presentation.ts';
import type { LayersRecord } from '../layer-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { FreshBacking } from '../physical-backing-custody.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { FileProvider, useFile } from '../useFile.tsx';
import { useLayers } from '../useLayer.ts';
import { useEditorWorkspace, WorkspaceProvider } from '../WorkspaceContext.tsx';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));

const SIZE = { width: 2, height: 2 };
/** Bytes of one appended 2x2 copy, and of the charge each document gives back when it is settled. */
const COPY = 16;
const PHOTO = 64;
const RED = [255, 0, 0, 255];
const BLUE = [0, 0, 255, 255];
const CLEARED = [0, 0, 0, 0];

type Raster = ImageBitmap & { pixels: Uint8ClampedArray; fault: boolean; attempts: number; closed: number };

const rasters: Raster[] = [];
const charges: (() => void)[] = [];
let run = 0;
let policy: WorkspaceMemoryLedger | null = null;

/** A decoded copy. While `fault` is set `close()` throws before any effect; a close that returns clears the pixels. */
function raster(source: unknown): Raster {
  const image = readPixelSource(source)!;
  const pixels = new Uint8ClampedArray(image.data);
  const made = {
    fault: false,
    attempts: 0,
    closed: 0,
    pixels,
    get width() {
      return made.closed ? 0 : image.width;
    },
    get height() {
      return made.closed ? 0 : image.height;
    },
    close() {
      made.attempts++;
      if (made.fault) throw new Error('close refused');
      made.closed++;
      pixels.fill(0);
    },
  } as unknown as Raster;
  rasters.push(made);
  return made;
}

function surface(color: string) {
  const canvas = new OffscreenCanvas(SIZE.width, SIZE.height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = color;
  context.fillRect(0, 0, SIZE.width, SIZE.height);
  return canvas as unknown as ImageBitmap;
}

const pixel = (bitmap: Raster) => [...bitmap.pixels.slice(0, 4)];

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const base = createMockLayer({ id: 'base', order: 0, isBedrock: true, pos: { x: 0, y: 0, ...SIZE } });
  const layers = {
    base: { ...base, source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE } },
  } as LayersRecord;
  const frame = documentFrameFromSize(SIZE);
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size: SIZE, frame },
      },
    ],
    historyIndex: 0,
    updates: { layers, activeLayerId: 'base', totalSize: SIZE, documentFrame: frame, hasImage: true },
  };
}

function Wrapper({ children }: PropsWithChildren) {
  return (
    <FileProvider>
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </FileProvider>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), files: useFile(), owner: useEditorWorkspace() };
}

function mount(qualified: boolean) {
  const ledger = qualified ? new WorkspaceMemoryLedger(1 << 20) : null;
  policy = ledger;
  if (ledger) setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  const hook = renderHook(useHarness, { wrapper: Wrapper });
  const api = () => hook.result.current;
  const live = () => api().store.getCurrentState();
  const id = (label: string) => `${label}-${run}`;
  return {
    api,
    live,
    id,
    unmount: hook.unmount,
    session: () => api().owner.workspace.getSnapshot().activeId!,
    /** File > Open over the live photo: the semantic replacement, which does not keep the outgoing document. */
    replace: (label: string) => act(() => api().dispatch({ type: 'REPLACE_DOCUMENT', payload: payload(id(label)) })),
    /** Parks the live photo and shows a new one. */
    addPhoto: (label: string) =>
      act(() => {
        expect(api().owner.addPhoto({ label, payload: payload(id(label)) })).toMatchObject({ ok: true });
      }),
    async append(input: ImageBitmap) {
      await act(async () => {
        await expect(
          api().layers.createLayerFromBitmap({ bitmap: input, name: 'Appended', pos: { x: 0, y: 0, ...SIZE } })
        ).resolves.toBe(true);
      });
      // The accepted edit's own presentation is composed after it, under heavy custody of the page.
      await act(() => vi.waitFor(() => expect(pageView().heavyHeld()).toBe(false)));
      const source = live().layers[live().activeLayerId!]!.source;
      return (source?.kind === 'image' ? source.bitmap : undefined) as Raster;
    },
    /** The document's own release, attached where its memory charge is; `after` is what an observer does once it has run. */
    completion(label: string, after?: () => void) {
      const lease = ledger?.adopt({}, PHOTO);
      if (lease) charges.push(lease.release);
      const done = vi.fn(() => {
        lease?.release();
        after?.();
      });
      getAssetRegistry().attachDocumentRelease(id(label), done);
      return done;
    },
    held(bitmap: Raster) {
      const found = api()
        .store.censusPresentationHoldings()
        .find((holding) => holding.bitmap === bitmap);
      return found && { documentIds: [...found.documentIds].sort(), leases: found.leases };
    },
    registered: (bitmap: Raster) =>
      getAssetRegistry()
        .censusHoldings()
        .assets.filter((asset) => asset.bitmap === bitmap)
        .flatMap((asset) => asset.baselineDocumentIds)
        .sort(),
    bytes() {
      ledger?.assertConsistent();
      return ledger?.snapshot().liveBytes ?? 0;
    },
    /** An independent File > Open as far as its decode: whether it was given a claim. */
    async open() {
      let given = false;
      await act(async () => {
        const claim = await api().files.decodeForOpen(new File(['x'], 'next.png'), () => true);
        given = claim !== null;
        claim?.release('refused');
      });
      return given;
    },
    retry(bitmap: Raster) {
      bitmap.fault = false;
      act(() => {
        expect(pageView().retryUnsettledMemory()).toBe(false);
      });
    },
  };
}

/** `u` parked with a photo of its own; `a` live with one appended copy, accepted into its pixels and History. */
async function twoPhotos(qualified: boolean, afterA?: () => void) {
  const env = mount(qualified);
  env.replace('u');
  const kept = await env.append(surface('#0000ff'));
  const keptDone = env.completion('u');
  const keptSession = env.session();
  const keptState = env.live();
  env.addPhoto('a');
  const adopted = await env.append(surface('#ff0000'));
  const done = env.completion('a', afterA);

  expect(adopted).not.toBe(kept);
  expect(pixel(adopted)).toEqual(RED);
  expect(env.live().history).toHaveLength(2);
  expect(env.live().hasUnsavedChanges).toBe(true);
  expect(env.held(adopted)).toEqual({ documentIds: [env.id('a')], leases: 1 });
  expect(env.registered(adopted)).toEqual([env.id('a')]);
  expect(env.bytes()).toBe(qualified ? 2 * (COPY + PHOTO) : 0);

  /** Everything of the unrelated parked document that the departure of another must leave alone. */
  const expectUnrelatedUntouched = () => {
    expect(pixel(kept)).toEqual(BLUE);
    expect(kept.attempts).toBe(0);
    expect(env.held(kept)).toEqual({ documentIds: [env.id('u')], leases: 1 });
    expect(env.registered(kept)).toEqual([env.id('u')]);
    expect(keptDone).not.toHaveBeenCalled();
  };
  const expectUnrelatedReturns = async () => {
    await act(async () => {
      expect(await env.api().owner.workspace.switchTo(keptSession)).toMatchObject({ ok: true });
    });
    expect(env.live().documentId).toBe(env.id('u'));
    expect(env.live().history.map((entry) => entry.id)).toEqual(keptState.history.map((entry) => entry.id));
    expect(env.live().hasUnsavedChanges).toBe(keptState.hasUnsavedChanges);
    expect(pixel(kept)).toEqual(BLUE);
  };
  return { ...env, adopted, done, kept, keptDone, expectUnrelatedUntouched, expectUnrelatedReturns };
}

/** `a` and `b` both hold the copy appended in `a`; `a` has been closed while parked and `b` is replaced. */
async function twoHolders(qualified: boolean, fault: boolean) {
  const env = await twoPhotos(qualified, () => {
    throw new Error('observer of a');
  });
  const sessionA = env.session();
  env.addPhoto('b');
  expect(await env.append(env.adopted)).toBe(env.adopted);
  const doneB = env.completion('b');
  await act(async () => {
    expect(await env.api().owner.closePhoto(sessionA, async () => 'discard')).toMatchObject({ ok: true });
  });

  // Releasing one of two holders keeps the pixels and settles nobody.
  expect(env.adopted.attempts).toBe(0);
  expect(pixel(env.adopted)).toEqual(RED);
  expect(env.held(env.adopted)).toEqual({ documentIds: [env.id('a'), env.id('b')], leases: 1 });
  expect(env.registered(env.adopted)).toEqual([env.id('b')]);
  expect(env.done).not.toHaveBeenCalled();
  expect(doneB).not.toHaveBeenCalled();

  env.adopted.fault = fault;
  env.replace('next');
  expect(env.adopted.attempts).toBe(1);
  return { ...env, doneB };
}

beforeEach(() => {
  run++;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (input: unknown) => raster(input))
  );
  vi.mocked(loadDocumentFile).mockReset();
  vi.mocked(loadDocumentFile).mockImplementation(async () => ({
    fileName: 'next.png',
    image: { removeAttribute: vi.fn() } as unknown as HTMLImageElement,
  }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const bitmap of rasters.splice(0)) bitmap.fault = false;
  // A switch keeps its grant until the browser has painted, and a policy cannot be replaced while one is open.
  if (policy) await vi.waitFor(() => expect(policy!.snapshot().openReservations).toBe(0));
  policy = null;
  cleanup();
  expect(pageView().retryUnsettledMemory()).toBe(false);
  // A charge the defect stranded would keep the next case from installing its own policy.
  for (const release of charges.splice(0)) release();
  resetOpenPhysicalScopeForTests();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each([
  { policy: 'a qualified memory policy', qualified: true },
  { policy: 'no memory policy', qualified: false },
])('settlement of an appended raster with $policy', ({ qualified }) => {
  const q = (bytes: number) => (qualified ? bytes : 0);

  it('control: a successful close settles the replaced document once and leaves the others alone', async () => {
    const env = await twoPhotos(qualified);
    env.replace('next');
    const next = env.live();

    expect(env.adopted.attempts).toBe(1);
    expect(env.adopted.closed).toBe(1);
    expect(pixel(env.adopted)).toEqual(CLEARED);
    expect(env.done).toHaveBeenCalledOnce();
    expect(env.held(env.adopted)).toBeUndefined();
    expect(env.registered(env.adopted)).toEqual([]);
    expect(env.bytes()).toBe(q(COPY + PHOTO));

    env.retry(env.adopted);
    env.retry(env.adopted);
    expect(env.adopted.attempts).toBe(1);
    expect(env.done).toHaveBeenCalledOnce();
    expect(env.live()).toBe(next);
    env.expectUnrelatedUntouched();
    await env.expectUnrelatedReturns();
  });

  /** A replacement whose outgoing raster refuses to close. */
  async function refusedClose() {
    const env = await twoPhotos(qualified);
    env.adopted.fault = true;
    env.replace('next');
    return env;
  }

  it('as it is today: a refused close that succeeds on retry frees the raster but never settles its document', async () => {
    const env = await refusedClose();
    const next = env.live();
    const owed = { documentIds: [env.id('a')], leases: 0 };

    expect(env.adopted.attempts).toBe(1);
    expect(env.adopted.closed).toBe(0);
    expect(pixel(env.adopted)).toEqual(RED);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(env.held(env.adopted)).toEqual(owed);
    expect(env.done).not.toHaveBeenCalled();
    // The registry dropped its entry at the departure. What it still owes is the held release.
    expect(env.registered(env.adopted)).toEqual([]);
    expect(env.bytes()).toBe(q(2 * (COPY + PHOTO)));

    // An independent Open retries the owed close, is refused, and never reaches its decoder.
    expect(await env.open()).toBe(false);
    expect(loadDocumentFile).not.toHaveBeenCalled();
    expect(env.adopted.attempts).toBe(2);
    // So does an append of the retiring bitmap itself: the user's route to adopting it is shut while the debt is owed.
    await act(async () => {
      await expect(
        env.api().layers.createLayerFromBitmap({ bitmap: env.adopted, name: 'Again', pos: { x: 0, y: 0, ...SIZE } })
      ).resolves.toBe(false);
    });
    expect(env.adopted.attempts).toBe(3);
    expect(env.live()).toBe(next);

    env.retry(env.adopted);
    env.retry(env.adopted);
    expect(env.adopted.attempts).toBe(4);
    expect(env.adopted.closed).toBe(1);
    expect(pixel(env.adopted)).toEqual(CLEARED);
    expect(pageView().hasUnsettledMemory()).toBe(false);
    expect(env.registered(env.adopted)).toEqual([]);
    // The copy's bytes came back. The document's own charge, its completion and its census entry did not.
    expect(env.bytes()).toBe(q(COPY + 2 * PHOTO));
    expect(env.done).not.toHaveBeenCalled();
    expect(env.held(env.adopted)).toEqual(owed);
    expect(env.live()).toBe(next);
    env.expectUnrelatedUntouched();

    // The page is usable again: a new Open decodes and a distinct bitmap is appended.
    expect(await env.open()).toBe(true);
    expect(loadDocumentFile).toHaveBeenCalledOnce();
    const fresh = await env.append(surface('#00ff00'));
    expect(fresh).not.toBe(env.adopted);
    expect(env.held(fresh)).toEqual({ documentIds: [env.id('next')], leases: 1 });
    await env.expectUnrelatedReturns();

    // Tearing the providers down does not settle it either.
    env.unmount();
    expect(env.done).not.toHaveBeenCalled();
  });

  it.fails('settles the replaced document once, and drops its census entry, after the retried close', async () => {
    const env = await refusedClose();
    env.retry(env.adopted);
    expect({ done: env.done.mock.calls.length, held: env.held(env.adopted), bytes: env.bytes() }).toEqual({
      done: 1,
      held: undefined,
      bytes: q(COPY + PHOTO),
    });
  });

  for (const when of ['while its close is owed', 'after its close succeeded'] as const) {
    /** The replaced document's bitmap, offered to the replacement through the Store's adoption. */
    async function offered() {
      const env = await twoPhotos(qualified);
      env.adopted.fault = when === 'while its close is owed';
      env.replace('next');
      expect(env.adopted.attempts).toBe(1);
      expect(env.adopted.closed).toBe(env.adopted.fault ? 0 : 1);
      expect(pageView().hasUnsettledMemory()).toBe(env.adopted.fault);
      try {
        env.api().store.adoptLayerBitmaps([env.adopted]);
      } catch {
        // A refusal may be thrown.
      }
      return { takers: env.held(env.adopted)?.documentIds ?? [], next: env.id('next') };
    }

    it(`as it is today: another document adopts the bitmap ${when}`, async () => {
      const { takers, next } = await offered();
      expect(takers).toContain(next);
    });

    it.fails(`refuses another document the bitmap ${when}`, async () => {
      const { takers, next } = await offered();
      expect(takers).not.toContain(next);
    });
  }

  it('control: two holders each settle once on a successful close, though the observer of the first throws', async () => {
    const env = await twoHolders(qualified, false);
    expect(env.adopted.closed).toBe(1);
    expect(env.done).toHaveBeenCalledOnce();
    expect(env.doneB).toHaveBeenCalledOnce();
    expect(env.held(env.adopted)).toBeUndefined();
    expect(env.registered(env.adopted)).toEqual([]);
    expect(env.bytes()).toBe(q(COPY + PHOTO));
    env.expectUnrelatedUntouched();
  });

  it('as it is today: after a retried close neither of two holders is settled', async () => {
    const env = await twoHolders(qualified, true);
    expect(pixel(env.adopted)).toEqual(RED);
    env.retry(env.adopted);
    env.retry(env.adopted);

    expect(env.adopted.attempts).toBe(2);
    expect(env.adopted.closed).toBe(1);
    expect(env.done).not.toHaveBeenCalled();
    expect(env.doneB).not.toHaveBeenCalled();
    expect(env.held(env.adopted)).toEqual({ documentIds: [env.id('a'), env.id('b')], leases: 0 });
    expect(env.bytes()).toBe(q(COPY + 3 * PHOTO));
    env.expectUnrelatedUntouched();
  });

  it.fails('settles each of two holders once after the retried close', async () => {
    const env = await twoHolders(qualified, true);
    env.retry(env.adopted);
    expect({ a: env.done.mock.calls.length, b: env.doneB.mock.calls.length, held: env.held(env.adopted) }).toEqual({
      a: 1,
      b: 1,
      held: undefined,
    });
  });
});

/** Direct class, not reachable through the Store: its own observer cannot throw, because the registry catches. */
describe('DocumentPresentationScope alone: an observer that throws', () => {
  function releaseWithThrowingObserver() {
    const scope = new DocumentPresentationScope();
    const bitmap = createMockImageBitmap(2, 2);
    const backing = new FreshBacking(null, 2, 2);
    backing.bind(bitmap);
    backing.confirm();
    scope.trackPublishedLease('a', bitmap, backing.release);
    scope.trackPublished('b', bitmap);
    scope.releaseDocument('a');
    const effectA = vi.fn();
    scope.whenClosed('a', () => {
      effectA();
      throw new Error('observer of a');
    });
    // Not asserted here: a fix may swallow the observer's error or throw it on after telling everyone.
    let thrown: unknown;
    try {
      scope.releaseDocument('b');
    } catch (error) {
      thrown = error;
    }
    const settledB = vi.fn();
    scope.whenClosed('b', settledB);
    expect(effectA).toHaveBeenCalledOnce();
    expect(bitmap.close).toHaveBeenCalledOnce();
    return { scope, bitmap, settledB, thrown };
  }

  it('as it is today: the second holder of a leased raster is never told', () => {
    const { scope, bitmap, settledB, thrown } = releaseWithThrowingObserver();
    expect(thrown).toHaveProperty('message', 'observer of a');
    expect(settledB).not.toHaveBeenCalled();
    expect(scope.censusHoldings()).toEqual([{ bitmap, documentIds: ['b'], leases: 0 }]);
  });

  it.fails('tells the second holder although the observer of the first threw', () => {
    const { settledB } = releaseWithThrowingObserver();
    expect(settledB).toHaveBeenCalledOnce();
  });
});
