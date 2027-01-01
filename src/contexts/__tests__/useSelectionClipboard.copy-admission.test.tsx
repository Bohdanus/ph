/**
 * PEWORK-1538: ordinary Copy and Layer via Copy ask the shared workspace ledger before they allocate.
 *
 * The harness is the paste admission fixture's: the store, the workspace, the append, the selection copy and the ledger are real.
 */
import type { ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../image-load-save-utils.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../image-load-save-utils.ts')>()),
  loadDocumentFile: vi.fn(),
}));
const appendFault = vi.hoisted(() => ({ next: null as Error | null }));
vi.mock('../history-timeline.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-timeline.ts')>();
  return {
    ...actual,
    // The dispatcher's first step of an append, before anything is published.
    updateHistoryTimeline: (...args: Parameters<typeof actual.updateHistoryTimeline>) => {
      const fault = appendFault.next;
      appendFault.next = null;
      if (fault) throw fault;
      return actual.updateHistoryTimeline(...args);
    },
  };
});

import { loadDocumentFile } from '../image-load-save-utils.ts';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { useHistory } from '../useHistory.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createLayerSource } from '../layer-utils.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { useCommandStatus } from '../../hooks/command-status-store.ts';
import { markPaintedDocument } from '../painted-document.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = { width: 8, height: 8 };
const FRAME = documentFrameFromSize(SIZE);
const CLIP = [11, 22, 33, 255, 44, 55, 66, 255, 77, 88, 99, 255, 111, 122, 133, 255];
const DOCS = ['paste-a', 'paste-b', 'paste-next'];

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
function bitmapOf(width: number, height: number, data: ArrayLike<number>): Bitmap {
  const pixels = new Uint8ClampedArray(data);
  return { width, height, pixels, close: vi.fn(() => pixels.fill(0)) } as unknown as Bitmap;
}

/** Every bitmap the decoder double handed out. */
let bitmaps: Bitmap[] = [];
let decode: ReturnType<typeof vi.fn<(source: unknown) => Promise<Bitmap>>>;
const copyPixels = async (source: unknown) => {
  const image = readPixelSource(source);
  if (!image) throw new Error('Cannot copy a source without pixels');
  const bitmap = bitmapOf(image.width, image.height, image.data);
  bitmaps.push(bitmap);
  return bitmap;
};

function payloadFor(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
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
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    history: useHistory(),
    clipboard: useSelectionClipboard(),
    owner: useEditorWorkspace(),
    status: useCommandStatus(),
  };
}

function setup() {
  const hook = renderHook(useEditor, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    ),
  });
  act(() => {
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payloadFor('paste-a') });
  });
  return hook;
}
type Harness = ReturnType<typeof setup>;

const live = (harness: Harness) => harness.result.current.store.getCurrentState();
const names = (harness: Harness) => Object.values(live(harness).layers).map((layer) => layer.name);
const snapshot = (harness: Harness) => {
  const state = live(harness);
  return {
    documentId: state.documentId,
    layers: names(harness),
    history: state.history.map((entry) => entry.id),
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
    clipboard: state.selectionClipboard,
  };
};
function pasted(harness: Harness) {
  const layer = Object.values(live(harness).layers).find((candidate) => candidate.id !== 'background')!;
  return { layer, pixels: [...readPixelSource(layer.bitmap)!.data] };
}

function installLedger(budgetBytes: number) {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}
const used = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, pending: unmaterializedBytes + headroomBytes };
};
/** Other work holding `bytes` of the ledger until the returned function is called. */
function pressure(ledger: WorkspaceMemoryLedger, bytes: number) {
  const held = ledger.tryReserve(bytes);
  if (!held.ok) throw new Error('the pressure did not fit');
  const drain = () => {
    if (held.reservation.state === 'pending') held.reservation.fail();
  };
  // A case that fails before it drains must not leave the next one a ledger that cannot be replaced.
  drains.push(drain);
  return drain;
}
const drains: (() => void)[] = [];

/** Every OffscreenCanvas made from now on, with the size it was made at. */
function watchCanvases() {
  const made: { size: string; canvas: OffscreenCanvas }[] = [];
  const Real = globalThis.OffscreenCanvas;
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends Real {
      constructor(width: number, height: number) {
        super(width, height);
        made.push({ size: `${width}x${height}`, canvas: this });
      }
    }
  );
  return made;
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  bitmaps = [];
  appendFault.next = null;
  decode = vi.fn(copyPixels);
  vi.stubGlobal('createImageBitmap', decode);
  vi.mocked(loadDocumentFile).mockReset();
});
afterEach(() => {
  cleanup();
  for (const drain of drains.splice(0)) drain();
  setExportMemoryPolicy(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
  for (const id of DOCS) getAssetRegistry().disposeDocument(id);
});

/** Photo A with a composite on its canvas and a 2x2 rectangle selected. */
function selectInA(harness: Harness, featherRadius = 0) {
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = SIZE.width;
    composite.height = SIZE.height;
    composite.getContext('2d')!.drawImage(bitmapOf(2, 2, CLIP) as unknown as CanvasImageSource, 0, 0);
    harness.result.current.store.canvasRef.current = composite;
    const selection = createCommittedRectangleSelection({
      id: 'selection',
      rect: { x1: 0, y1: 0, x2: 2, y2: 2 },
      imageSize: SIZE,
    })!;
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: featherRadius ? { ...selection, metadata: { ...selection.metadata, featherRadius } } : selection,
    });
  });
}

const copy = (harness: Harness) => {
  let answer = false;
  act(() => {
    answer = harness.result.current.clipboard.copyActiveSelection();
  });
  return answer;
};
const layerViaCopy = async (harness: Harness) => {
  let answer = false;
  await act(async () => {
    answer = await harness.result.current.clipboard.layerViaCopy();
  });
  return answer;
};

/** A 2x2 rectangle's snapshot. */
const SNAPSHOT = 2 * 2 * 4;
/** The snapshot beside the append's immutable copy. */
const APPEND = 2 * SNAPSHOT;

describe('ordinary Copy', () => {
  it('copies when the snapshot exactly fits, and holds just the retained snapshot afterwards', () => {
    const harness = setup();
    selectInA(harness);
    const ledger = installLedger(SNAPSHOT);

    expect(copy(harness)).toBe(true);

    expect(live(harness).selectionClipboard).not.toBeNull();
    expect(used(ledger)).toEqual({ live: SNAPSHOT, pending: 0 });
  });

  it('one byte over: allocates nothing and keeps the clipboard, the selection and History', () => {
    const harness = setup();
    selectInA(harness);
    expect(copy(harness)).toBe(true);
    const kept = snapshot(harness);
    const selection = live(harness).selections.find((candidate) => candidate.id === 'selection');
    const ledger = installLedger(SNAPSHOT);
    pressure(ledger, 1);
    const made = watchCanvases();

    expect(copy(harness)).toBe(false);

    expect(made).toEqual([]);
    expect(snapshot(harness)).toEqual(kept);
    expect(live(harness).selections.find((candidate) => candidate.id === 'selection')).toBe(selection);
    expect(harness.result.current.status?.refusal.message).toMatch(/^Not copied: not enough memory/);
    expect(used(ledger)).toEqual({ live: 0, pending: 1 });
  });

  it('asks for the pixels alone where the shape is clipped straight into the snapshot', () => {
    const harness = setup();
    selectInA(harness);
    act(() => {
      const committed = live(harness).selections.find((candidate) => candidate.id === 'selection')!;
      // Under its own id: the store appends, and a second entry under the rectangle's id would leave the rectangle active.
      harness.result.current.dispatch({
        type: 'COMMIT_SELECTION',
        payload: {
          ...committed,
          id: 'polygon',
          geometry: 'polygon',
          sourceTool: 'magic-wand',
        },
      });
    });
    expect(harness.result.current.clipboard.activeSelection).toMatchObject({ id: 'polygon', geometry: 'polygon' });
    const ledger = installLedger(SNAPSHOT);

    expect(copy(harness)).toBe(true);
    expect(used(ledger)).toEqual({ live: SNAPSHOT, pending: 0 });
  });

  it('takes its refusal down once a copy fits', () => {
    const harness = setup();
    selectInA(harness);
    const ledger = installLedger(SNAPSHOT);
    const drain = pressure(ledger, 1);
    expect(copy(harness)).toBe(false);
    expect(harness.result.current.status).not.toBeNull();

    drain();

    expect(copy(harness)).toBe(true);
    expect(harness.result.current.status).toBeNull();
  });

  it('does not ask the ledger for a copy that cannot be made from a canvas holding another photo', () => {
    const harness = setup();
    selectInA(harness);
    const canvas = harness.result.current.store.canvasRef.current!;
    const ledger = installLedger(SNAPSHOT);
    const drain = pressure(ledger, 1);
    const made = watchCanvases();
    markPaintedDocument(canvas, 'paste-b');

    expect(copy(harness)).toBe(false);

    // A refusal for memory would blame the wrong thing: the copy never reached the ledger's question.
    expect(harness.result.current.status).toBeNull();
    expect(made).toEqual([]);
    expect(live(harness).selectionClipboard).toBeNull();
    expect(used(ledger)).toEqual({ live: 0, pending: 1 });

    drain();
    markPaintedDocument(canvas, 'paste-a');
    expect(copy(harness)).toBe(true);
  });

  it('does not ask the ledger for a copy when there is no canvas to copy from', () => {
    const harness = setup();
    selectInA(harness);
    const canvasRef = harness.result.current.store.canvasRef;
    const composite = canvasRef.current;
    const ledger = installLedger(SNAPSHOT);
    const drain = pressure(ledger, 1);
    canvasRef.current = null;

    expect(copy(harness)).toBe(false);

    expect(harness.result.current.status).toBeNull();
    expect(live(harness).selectionClipboard).toBeNull();
    expect(used(ledger)).toEqual({ live: 0, pending: 1 });

    drain();
    canvasRef.current = composite;
    expect(copy(harness)).toBe(true);
  });

  it('asks for the masks of a feathered rectangle, not for its pixels alone', () => {
    const harness = setup();
    selectInA(harness, 1);
    // The halo makes the snapshot 3x3: 36 bytes of pixels, 225 with the readback, its coverage (which also holds the result), drawn contour and planes.
    const ledger = installLedger(3 * 3 * 25 - 1);
    const made = watchCanvases();

    expect(copy(harness)).toBe(false);
    expect(made).toEqual([]);

    setExportMemoryPolicy(null);
    installLedger(3 * 3 * 25);
    expect(copy(harness)).toBe(true);
    expect(used(ledger)).toEqual({ live: 0, pending: 0 });
  });
});

describe('Layer via Copy', () => {
  it('appends when the snapshot and its copy fit, and gives the snapshot back', async () => {
    const harness = setup();
    selectInA(harness);
    installLedger(APPEND);
    const made = watchCanvases();

    expect(await layerViaCopy(harness)).toBe(true);

    expect(names(harness)).toHaveLength(2);
    expect(pasted(harness).pixels).toEqual(CLIP);
    // The snapshot is the first surface made, and is released once the append has its copy.
    expect([made[0]!.canvas.width, made[0]!.canvas.height]).toEqual([0, 0]);
  });

  it('one byte over: refuses before anything is allocated or recorded', async () => {
    const harness = setup();
    selectInA(harness);
    const before = snapshot(harness);
    const ledger = installLedger(APPEND);
    pressure(ledger, 1);
    const made = watchCanvases();

    expect(await layerViaCopy(harness)).toBe(false);

    expect(made).toEqual([]);
    expect(snapshot(harness)).toEqual(before);
    expect(harness.result.current.status?.refusal.message).toMatch(/^Layer not added: not enough memory/);
    expect(used(ledger)).toEqual({ live: 0, pending: 1 });
  });
});
