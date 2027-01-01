/**
 * PEWORK-1538: the raster the clipboard retains is charged to the shared workspace ledger, under the clipboard's own hold
 * on that very object.
 *
 * The store, the workspace, the append, the selection copy, the census and its admission, and the ledger are real. The
 * bitmaps are instances of a class standing for `ImageBitmap`, so that the census can measure them.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { openPhysicalScope } from '../open-physical-scope.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { observeOutgoingPhoto, type OutgoingCharge } from '../outgoing-photo-admission.ts';
import { takeOutgoingPhotoCensus, type PhotoCensusSources } from '../outgoing-photo-census.ts';
import { releaseWorkspaceCharge } from '../workspace-memory-charge.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import type { Selection } from '../general-types.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOC = 'charge-a';

/** The 2x2 selection's snapshot, the 3x3 one's, and the most the feathered 2x2 holds while it is copied (3x3 x 25). */
const A = 2 * 2 * 4;
const B = 3 * 3 * 4;
const FEATHERED_PEAK = 3 * 3 * 25;
/** What a paste of A asks on top of the clipboard: the layer's copy and the surface that stands beside it. */
const PASTE = 2 * A;

class FakeImageBitmap {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
  constructor(width: number, height: number, data: ArrayLike<number>) {
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(data);
  }
  close() {
    this.pixels.fill(0);
  }
}
const bitmapOf = (width: number, height: number, data: ArrayLike<number>) =>
  new FakeImageBitmap(width, height, data) as unknown as ImageBitmap;
const copyPixels = async (source: unknown) => {
  const image = readPixelSource(source);
  if (!image) throw new Error('Cannot copy a source without pixels');
  return bitmapOf(image.width, image.height, image.data);
};
let decode: ReturnType<typeof vi.fn<(source: unknown) => Promise<ImageBitmap>>>;

function documentPayload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: {
      kind: 'image',
      bitmap: bitmapOf(8, 8, new Uint8ClampedArray(8 * 8 * 4).fill(200)),
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    },
  });
  const layers = { [background.id]: background };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: background.id,
        documentSource: { layers, size: SIZE, frame: FRAME },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: SIZE,
      documentFrame: FRAME,
      activeLayerId: background.id,
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [],
      activeSelectionId: null,
    },
  };
}

function useEditor() {
  const [store, rawDispatch] = useStore();
  const dispatch = withFixtureTopology(store.getCurrentState, rawDispatch);
  return { store, dispatch, rawDispatch, layers: useLayers(), clipboard: useSelectionClipboard() };
}

const rect = (id: string, side: number, metadata?: Selection['metadata']) =>
  createCommittedRectangleSelection({ id, rect: { x1: 0, y1: 0, x2: side, y2: side }, imageSize: SIZE, metadata })!;

/** Photo A with a composite on its canvas and a 2x2 rectangle selected, `selection`. */
function setup(selection: Selection = rect('a', 2)) {
  const harness = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    harness.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: documentPayload(DOC) });
  });
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
    harness.result.current.store.canvasRef.current = composite;
  });
  select(harness, selection);
  return harness;
}
type Harness = ReturnType<typeof renderHook<ReturnType<typeof useEditor>, unknown>>;

function select(harness: Harness, selection: Selection) {
  act(() => {
    harness.result.current.dispatch({ type: 'COMMIT_SELECTION', payload: selection });
  });
}
const copy = (harness: Harness) => {
  let answer = false;
  act(() => {
    answer = harness.result.current.clipboard.copyActiveSelection();
  });
  return answer;
};
const send = (harness: Harness, action: Parameters<Harness['result']['current']['dispatch']>[0]) =>
  act(() => {
    harness.result.current.dispatch(action);
  });
const clear = (harness: Harness) => send(harness, { type: 'SET_SELECTION_CLIPBOARD', payload: null });

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const retained = (harness: Harness) => live(harness).selectionClipboard!.bitmap as object;

let ledger: WorkspaceMemoryLedger;
/** What the test holds for itself, given back after it. */
const mine: (() => void)[] = [];
function installLedger(budgetBytes = 1 << 20) {
  ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const used = () => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, pending: unmaterializedBytes + headroomBytes };
};
/** Another user of the same object, as a census or any consumer holds it. */
function consumer(identity: object, bytes: number) {
  const capability = ledger.adopt(identity, bytes);
  mine.push(() => capability.release());
  return capability;
}
/** Whether the ledger already holds this object at this size: sharing it then costs no byte. */
function isHeld(identity: object, bytes: number) {
  const before = ledger.snapshot().liveBytes;
  const capability = ledger.adopt(identity, bytes);
  const shared = ledger.snapshot().liveBytes === before;
  capability.release();
  return shared;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  decode = vi.fn(copyPixels);
  vi.stubGlobal('createImageBitmap', decode);
  vi.stubGlobal('ImageBitmap', FakeImageBitmap);
});
afterEach(() => {
  // Unmounting gives the clipboard's hold back; a ledger that still holds anything cannot be replaced.
  cleanup();
  for (const release of mine.splice(0)) release();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  getAssetRegistry().disposeDocument(DOC);
});

describe('what a copy holds', () => {
  it('holds the canvas the clipboard retains, under that very object, and nothing else', () => {
    const harness = setup();
    installLedger();

    expect(copy(harness)).toBe(true);

    expect(used()).toEqual({ live: A, pending: 0 });
    expect(isHeld(retained(harness), A)).toBe(true);
  });

  it('reserves the whole copy before its first allocation, then turns the snapshot into the hold in one step', () => {
    const harness = setup(rect('a', 2, { featherRadius: 1 } as never));
    installLedger();
    const reserve = ledger.tryReserve.bind(ledger);
    const steps: { identity: unknown; before: ReturnType<typeof used>; after: ReturnType<typeof used> }[] = [];
    vi.spyOn(ledger, 'tryReserve').mockImplementation((final, extra) => {
      const granted = reserve(final, extra);
      if (granted.ok) {
        const materialize = granted.reservation.materialize.bind(granted.reservation);
        vi.spyOn(granted.reservation, 'materialize').mockImplementation((identity) => {
          const before = used();
          const capability = materialize(identity);
          steps.push({ identity, before, after: used() });
          return capability;
        });
      }
      return granted;
    });
    const atAllocation: ReturnType<typeof used>[] = [];
    const Real = globalThis.OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Real {
        constructor(width: number, height: number) {
          atAllocation.push(used());
          super(width, height);
        }
      }
    );

    expect(copy(harness)).toBe(true);

    expect(atAllocation[0]).toEqual({ live: 0, pending: FEATHERED_PEAK });
    expect(steps).toHaveLength(1);
    expect(steps[0]!.identity).toBe(retained(harness));
    expect(steps[0]!.before).toEqual({ live: 0, pending: FEATHERED_PEAK });
    expect(steps[0]!.after).toEqual({ live: B, pending: 0 });
    expect(used()).toEqual({ live: B, pending: 0 });
  });

  it.each([
    ['a clipped copy', () => rect('b', 3), B],
    ['a feathered copy', () => rect('b', 2, { featherRadius: 1 } as never), FEATHERED_PEAK],
  ] as const)('%s fits exactly beside the copy it replaces', (_label, make, peak) => {
    const harness = setup();
    installLedger(A + peak);
    expect(copy(harness)).toBe(true);
    select(harness, make());

    expect(copy(harness)).toBe(true);

    expect(used()).toEqual({ live: B, pending: 0 });
    expect(isHeld(retained(harness), B)).toBe(true);
  });

  it.each([
    ['a clipped copy', () => rect('b', 3), B],
    ['a feathered copy', () => rect('b', 2, { featherRadius: 1 } as never), FEATHERED_PEAK],
  ] as const)('%s one byte over keeps the previous copy and its charge', (_label, make, peak) => {
    const harness = setup();
    installLedger(A + peak - 1);
    expect(copy(harness)).toBe(true);
    const previous = live(harness).selectionClipboard;
    select(harness, make());

    expect(copy(harness)).toBe(false);

    expect(live(harness).selectionClipboard).toBe(previous);
    expect(used()).toEqual({ live: A, pending: 0 });
    expect(isHeld(retained(harness), A)).toBe(true);
  });

  it('holds only the retained one through copy A, copy B and copy A again', () => {
    const harness = setup();
    installLedger();
    const canvases: object[] = [];
    select(harness, rect('b', 3));

    for (const [id, bytes] of [
      ['a', A],
      ['b', B],
      ['a', A],
    ] as const) {
      send(harness, { type: 'SET_ACTIVE_SELECTION', payload: id });
      expect(copy(harness)).toBe(true);
      canvases.push(retained(harness));
      expect(used()).toEqual({ live: bytes, pending: 0 });
      expect(ledger.snapshot().liveAllocations).toBe(1);
    }

    expect(new Set(canvases).size).toBe(3);
    expect(isHeld(canvases[2]!, A)).toBe(true);
    expect(isHeld(canvases[0]!, A)).toBe(false);
  });

  it.each(['throws', 'finds no 2D context'])(
    'keeps the previous copy and its charge when the copy %s, and a retry fits exactly',
    (fault) => {
      const harness = setup();
      installLedger(A + B);
      expect(copy(harness)).toBe(true);
      const previous = live(harness).selectionClipboard;
      select(harness, rect('b', 3));
      const Real = globalThis.OffscreenCanvas;
      vi.stubGlobal(
        'OffscreenCanvas',
        class extends Real {
          getContext() {
            if (fault === 'throws') throw new Error('no context to be had');
            return null as never;
          }
        }
      );
      vi.spyOn(console, 'error').mockImplementation(() => undefined);

      if (fault === 'throws') expect(() => copy(harness)).toThrow('no context to be had');
      else expect(copy(harness)).toBe(false);

      expect(live(harness).selectionClipboard).toBe(previous);
      expect(used()).toEqual({ live: A, pending: 0 });

      vi.stubGlobal('OffscreenCanvas', Real);
      expect(copy(harness)).toBe(true);
      expect(used()).toEqual({ live: B, pending: 0 });
    }
  );

  it('holds nothing without a ledger, and charges from the next copy once there is one', () => {
    const harness = setup();
    expect(copy(harness)).toBe(true);
    installLedger();
    expect(used()).toEqual({ live: 0, pending: 0 });

    expect(copy(harness)).toBe(true);

    expect(used()).toEqual({ live: A, pending: 0 });
  });
});

describe('other users of the retained raster', () => {
  it('a consumer still holding the replaced raster keeps it counted until it lets go', () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const first = retained(harness);
    const other = consumer(first, A);
    expect(used()).toEqual({ live: A, pending: 0 });
    select(harness, rect('b', 3));

    expect(copy(harness)).toBe(true);
    expect(used()).toEqual({ live: A + B, pending: 0 });
    expect(isHeld(first, A)).toBe(true);

    other.release();
    expect(used()).toEqual({ live: B, pending: 0 });
  });

  it('a paste in flight blocks another copy until its raster pin is released', async () => {
    const harness = setup();
    installLedger(A + PASTE + B);
    expect(copy(harness)).toBe(true);
    const first = retained(harness);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    decode.mockImplementationOnce(async (source) => {
      const bitmap = await copyPixels(source);
      await gate;
      return bitmap;
    });
    let paste!: Promise<boolean>;
    act(() => {
      paste = harness.result.current.clipboard.pasteSelectionClipboard();
    });
    expect(used()).toEqual({ live: 2 * A, pending: A });
    select(harness, rect('b', 3));

    expect(copy(harness)).toBe(false);
    expect(used()).toEqual({ live: 2 * A, pending: A });
    expect(isHeld(first, A)).toBe(true);

    await act(async () => {
      finish();
      expect(await paste).toBe(true);
    });
    const layer = Object.values(live(harness).layers).find((candidate) => candidate.id !== 'background')!;
    expect([...readPixelSource(layer.bitmap)!.data]).toEqual(CLIP);
    expect(isHeld(first, A)).toBe(true);
    expect(used()).toEqual({ live: 2 * A, pending: 0 });

    // The same copy is admitted after the paste relinquishes the raster and heavy owner.
    expect(copy(harness)).toBe(true);
    expect(isHeld(first, A)).toBe(false);
    expect(used()).toEqual({ live: B + A, pending: 0 });
  });

  it('a paste that fails gives its hold on the raster back', async () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    decode.mockRejectedValueOnce(new Error('decode refused'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await act(async () => {
      expect(await harness.result.current.clipboard.pasteSelectionClipboard()).toBe(false);
    });

    expect(used()).toEqual({ live: A, pending: 0 });
    clear(harness);
    expect(used()).toEqual({ live: 0, pending: 0 });
  });

  it.each([
    ['fits exactly beside', 0, true],
    ['is refused one byte over', -1, false],
  ] as const)('a paste %s the charged clipboard, which stays', async (_label, delta, pasted) => {
    const harness = setup();
    installLedger(A + PASTE + delta);
    expect(copy(harness)).toBe(true);
    const clipboard = live(harness).selectionClipboard;

    await act(async () => {
      expect(await harness.result.current.clipboard.pasteSelectionClipboard()).toBe(pasted);
    });

    expect(live(harness).selectionClipboard).toBe(clipboard);
    expect(used()).toEqual({ live: pasted ? 2 * A : A, pending: 0 });
  });

  it('Layer via Copy leaves the retained copy and its charge alone', async () => {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const clipboard = live(harness).selectionClipboard;

    await act(async () => {
      expect(await harness.result.current.clipboard.layerViaCopy()).toBe(true);
    });

    expect(live(harness).selectionClipboard).toBe(clipboard);
    expect(used()).toEqual({ live: 2 * A, pending: 0 });
    expect(isHeld(retained(harness), A)).toBe(true);
  });
});

describe('beside the outgoing-photo census', () => {
  /** The real census and its admission of photo A, the clipboard among its workspace holdings. */
  function admitCensus(harness: Harness) {
    send(harness, { type: 'CLEAR_SELECTIONS' });
    const sources: PhotoCensusSources = {
      get store() {
        return harness.result.current.store;
      },
      registry: getAssetRegistry(),
      openDocumentIds: () => [DOC],
    };
    const census = takeOutgoingPhotoCensus(sources);
    if (!census.ok) throw new Error(`${census.reason}: ${census.detail}`);
    expect(census.holdings.filter((holding) => holding.identity === retained(harness))).toEqual([
      expect.objectContaining({ bytes: A, owner: 'workspace' }),
    ]);
    const sum = (classes: Readonly<Record<string, number>>) => Object.values(classes).reduce((a, b) => a + b, 0);
    const photo = sum(census.totals.photo);
    const workspace = sum(census.totals.workspace) + census.displayBytes;
    const observed = observeOutgoingPhoto({
      sources,
      documentId: DOC,
      generation: getAssetRegistry().getDocumentGeneration(DOC),
      documentRevision: live(harness).documentRevision,
    });
    if (!observed.ok) throw new Error(`${observed.reason}: ${observed.detail}`);
    let charge!: OutgoingCharge;
    act(() => {
      const charged = observed.charge(ledger);
      if (!charged.ok) throw new Error(`${charged.reason}: ${charged.detail}`);
      charge = charged;
    });
    expect(charge.commit(DOC)).toBe(true);
    mine.push(() => {
      releaseWorkspaceCharge(sources);
      charge.releasePhoto();
    });
    return { sources, charge, total: photo + workspace, photo };
  }

  function copiedAndAdmitted() {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    const raster = retained(harness);
    return { harness, raster, ...admitCensus(harness) };
  }

  it('the two count the retained raster once', () => {
    const { raster, total } = copiedAndAdmitted();

    expect(used()).toEqual({ live: total, pending: 0 });
    expect(isHeld(raster, A)).toBe(true);
  });

  it('releasing the workspace charge leaves the clipboard its own hold', () => {
    const { harness, raster, sources, charge, photo } = copiedAndAdmitted();

    releaseWorkspaceCharge(sources);
    charge.releasePhoto();

    expect(used()).toEqual({ live: A, pending: 0 });
    expect(isHeld(raster, A)).toBe(true);
    expect(photo).toBeGreaterThan(0);
    clear(harness);
    expect(used()).toEqual({ live: 0, pending: 0 });
  });

  it('clearing the clipboard leaves the workspace its own hold', () => {
    const { harness, raster, sources, charge, total } = copiedAndAdmitted();

    clear(harness);

    expect(used()).toEqual({ live: total, pending: 0 });
    expect(isHeld(raster, A)).toBe(true);
    releaseWorkspaceCharge(sources);
    charge.releasePhoto();
    expect(used()).toEqual({ live: 0, pending: 0 });
  });
});

describe('how the hold ends', () => {
  function copied() {
    const harness = setup();
    installLedger();
    expect(copy(harness)).toBe(true);
    return { harness, raster: retained(harness) };
  }

  it('clearing gives back the clipboard’s own hold once, however often it is cleared', () => {
    const { harness, raster } = copied();
    const other = consumer(raster, A);

    clear(harness);
    clear(harness);

    expect(used()).toEqual({ live: A, pending: 0 });
    other.release();
    expect(used()).toEqual({ live: 0, pending: 0 });
  });

  it('a new document takes the clipboard with it, and its hold', async () => {
    const { harness } = copied();

    await act(async () => {
      const added = await harness.result.current.layers.createLayerFromBitmap(
        { bitmap: bitmapOf(2, 2, CLIP), name: 'next', pos: { x: 0, y: 0, width: 2, height: 2 } },
        true
      );
      expect(added).toBe(true);
    });

    expect(live(harness).selectionClipboard).toBeNull();
    expect(used()).toEqual({ live: 0, pending: 0 });
    const next = live(harness).documentId;
    cleanup();
    getAssetRegistry().disposeDocument(next);
  });

  it.each(['CLOSE_LIVE_DOCUMENT', 'PARK_LIVE_DOCUMENT'] as const)(
    '%s keeps the clipboard and its hold, which a later clear gives back',
    (type) => {
      const { harness, raster } = copied();

      send(harness, { type });

      expect(live(harness).documentId).toBe('uninitialized');
      expect(used()).toEqual({ live: A, pending: 0 });
      expect(isHeld(raster, A)).toBe(true);
      clear(harness);
      expect(used()).toEqual({ live: 0, pending: 0 });
    }
  );

  it.each(['CLOSE_LIVE_DOCUMENT', 'PARK_LIVE_DOCUMENT'] as const)(
    'a bare %s through the real Store dispatch is refused, so the document and the clipboard hold stay',
    (type) => {
      const { harness, raster } = copied();
      const before = live(harness).documentId;

      act(() => {
        harness.result.current.rawDispatch({ type });
      });

      expect(live(harness).documentId).toBe(before);
      expect(used()).toEqual({ live: A, pending: 0 });
      expect(isHeld(raster, A)).toBe(true);
    }
  );

  it('refuses a copy while another owner holds the page, allocating nothing and replacing nothing, and copies once it is free (PEMSG-8121)', () => {
    const harness = setup();
    installLedger();
    const owner = {};
    expect(openPhysicalScope().beginTopology(owner)).toBe(true);
    try {
      expect(copy(harness)).toBe(false);
      expect(used()).toEqual({ live: 0, pending: 0 });
    } finally {
      openPhysicalScope().endTopology(owner);
    }
    const token = Symbol('open');
    expect(openPhysicalScope().hold(token)).toBe(true);
    try {
      expect(copy(harness)).toBe(false);
      expect(used()).toEqual({ live: 0, pending: 0 });
    } finally {
      openPhysicalScope().release(token);
    }
    expect(copy(harness)).toBe(true);
    expect(used().live).toBe(A);
  });

  it('unmounting gives the hold back once, and a copy asked afterwards keeps none', () => {
    const { harness, raster } = copied();
    const other = consumer(raster, A);
    const stale = harness.result.current.clipboard.copyActiveSelection;

    harness.unmount();

    expect(used()).toEqual({ live: A, pending: 0 });
    other.release();
    expect(used()).toEqual({ live: 0, pending: 0 });
    act(() => {
      stale();
    });
    expect(used()).toEqual({ live: 0, pending: 0 });
  });
});
