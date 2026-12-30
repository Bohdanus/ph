/**
 * PEWORK-1417: two photos in the real providers, judged by their pixels and history.
 *
 * Both photos carry the same file name, layer IDs and size, so anything that routes by one of
 * those instead of by session shows up as the other photo's bytes. Expected pixels are written
 * out by hand, never read back from the renderer under test. Photo B enters through `addPhoto`,
 * which is a test seam: no file is decoded and no native open path runs.
 */
import { StrictMode, type ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace } from '../WorkspaceContext.tsx';
import { inspectWorkspaceRegistry, testPrivatePresentation } from '../../__tests__/fixtures/workspaceRegistryProbe.ts';
vi.mock('../store-workspace.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store-workspace.ts')>();
  const { observeWorkspaceFactory } = await import('../../__tests__/fixtures/workspaceRegistryProbe.ts');
  return observeWorkspaceFactory(actual);
});
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import type { DocumentSlice } from '../document-slice.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);

type Rgba = [number, number, number, number];
/** Four pixels of a 2x2 layer. Alphas are mixed, so a wrong blend or a lost channel shows. */
type Quad = [Rgba, Rgba, Rgba, Rgba];
type Photo = { left: Quad; right: Quad };

const A: Photo = {
  left: [
    [10, 20, 30, 255],
    [40, 50, 60, 128],
    [70, 80, 90, 64],
    [100, 110, 120, 255],
  ],
  right: [
    [1, 2, 3, 255],
    [4, 5, 6, 200],
    [7, 8, 9, 100],
    [11, 12, 13, 255],
  ],
};
const B: Photo = {
  left: [
    [210, 190, 170, 255],
    [150, 130, 110, 32],
    [90, 70, 50, 255],
    [30, 10, 5, 160],
  ],
  right: [
    [250, 240, 230, 255],
    [220, 210, 200, 255],
    [180, 160, 140, 90],
    [120, 100, 80, 255],
  ],
};
const RED: Rgba = [200, 0, 0, 255];
const GREEN: Rgba = [0, 200, 0, 255];
const BLUE: Rgba = [0, 0, 200, 255];

/** The photo with the first pixel of its left layer painted. */
const painted = (photo: Photo, color: Rgba): Photo => ({
  ...photo,
  left: [color, photo.left[1], photo.left[2], photo.left[3]],
});
/** The document the two side-by-side layers make: two rows of four pixels. */
const composite = ({ left, right }: Photo) =>
  [left[0], left[1], right[0], right[1], left[2], left[3], right[2], right[3]].flat();

type Carrier = ImageBitmap & { pixels: Uint8ClampedArray };
function makeBitmap(width: number, height: number, data: ArrayLike<number>): Carrier {
  const bytes = new Uint8ClampedArray(data);
  return { width, height, pixels: bytes, close: vi.fn(() => bytes.fill(0)) } as unknown as Carrier;
}

function raster(id: string, order: number, x: number, quad: Quad): Layer {
  const pos = { x, y: 0, width: 2, height: 2 };
  const bitmap = makeBitmap(2, 2, quad.flat());
  return {
    id,
    name: id,
    order,
    isBedrock: false,
    tmpCanvas: null,
    bitmap,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'image', bitmap, name: 'photo.png', isBedrock: false, pos },
  };
}

const selection = (id: string, x: number) => ({
  id,
  points: [
    [
      { x, y: 0 },
      { x: x + 1, y: 0 },
      { x: x + 1, y: 1 },
      { x, y: 1 },
    ],
  ],
  featherRadius: 0,
  antiAlias: false,
  isActive: false,
  pos: { x, y: 0, width: 1, height: 1 },
});

function payload(
  documentId: string,
  photo: Photo,
  selectionAt: number
): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = { left: raster('left', 0, 0, photo.left), right: raster('right', 1, 2, photo.right) };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'left',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'left',
      fileName: 'photo.png',
      hasImage: true,
      hasUnsavedChanges: false,
      selections: [selection(`${documentId}-selection`, selectionAt)],
      activeSelectionId: null,
    },
  };
}

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <StoreProvider>
        <WorkspaceProvider>{children}</WorkspaceProvider>
      </StoreProvider>
    </StrictMode>
  );
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory(), workspace: useEditorWorkspace() };
}

const documentIds = ['pe1417-a', 'pe1417-b', 'pe1417-single'] as const;
let stage: HTMLCanvasElement;
/** Held `createImageBitmap(stage)` calls, so a canvas-reading operation can be finished late. */
let held: (() => void)[];
let holdStageCopies: boolean;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  held = [];
  holdStageCopies = false;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const image = readPixelSource(source);
      if (!image) throw new Error('Cannot copy a source without pixels');
      const bitmap = makeBitmap(image.width, image.height, image.data);
      if (holdStageCopies && source === stage) {
        return new Promise<Carrier>((resolve) => {
          held.push(() => resolve(bitmap));
        });
      }
      return bitmap;
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const id of documentIds) getAssetRegistry().disposeDocument(id);
});

function openBoth() {
  stage = document.createElement('canvas');
  stage.width = size.width;
  stage.height = size.height;
  const hook = renderHook(useHarness, { wrapper: Wrapper });
  act(() => {
    hook.result.current.store.canvasRef.current = stage;
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('pe1417-a', A, 0) });
  });
  return hook;
}

type Hook = ReturnType<typeof openBoth>;
const now = (hook: Hook) => hook.result.current;
const live = (hook: Hook) => now(hook).store.getCurrentState();

/** What the layers of a document composite to, drawn on a canvas of its own. */
function rendered(layers: LayersRecord) {
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  expect(drawLayersToCanvas(canvas, Object.values(layers), frame)).toBe(true);
  return Array.from(readPixelSource(canvas)!.data);
}

/** Everything about a document that must not move unless its own photo is edited. */
const facts = (slice: DocumentSlice | ReturnType<typeof live>) => ({
  documentId: slice.documentId,
  layerIds: Object.keys(slice.layers).sort(),
  pixels: rendered(slice.layers),
  actions: slice.history.map((entry) => entry.actionName),
  entryIds: slice.history.map((entry) => entry.id),
  cursor: slice.historyIndex,
  dirty: slice.hasUnsavedChanges,
  selections: slice.selections.map((s) => ({ id: s.id, points: s.points })),
});

const session = (hook: Hook, documentId: string) => {
  const found = inspectWorkspaceRegistry(now(hook).workspace).sessions.find((s) => s.data.documentId === documentId);
  if (!found) throw new Error(`no session for ${documentId}`);
  return found;
};

/** Paints the left layer's first pixel through the real tool path and waits for its history row. */
async function paint(hook: Hook, color: string) {
  const before = live(hook).historyIndex;
  await act(async () => {
    await now(hook).layers.updateLayerByTool({
      toolArgs: {
        toolName: 'paint-bucket',
        pos: { x: 0, y: 0 },
        color,
        tolerance: 0,
        contiguous: true,
        alpha: 1,
      },
    });
  });
  await waitFor(() => expect(live(hook).historyIndex).toBe(before + 1));
}

async function step(hook: Hook, direction: 'undo' | 'redo') {
  const target = live(hook).historyIndex + (direction === 'undo' ? -1 : 1);
  await act(async () => {
    await now(hook).history[direction]();
  });
  await waitFor(() => expect(live(hook).historyIndex).toBe(target));
}

async function switchTo(hook: Hook, documentId: string) {
  const { id } = session(hook, documentId);
  await act(async () => {
    await now(hook).workspace.workspace.switchTo(id);
  });
  expect(live(hook).documentId).toBe(documentId);
}

function addB(hook: Hook) {
  act(() => {
    expect(now(hook).workspace.addPhoto({ label: 'photo.png', payload: payload('pe1417-b', B, 2) }).ok).toBe(true);
  });
}

/** Changes when a document's assets are disposed. */
const assetGeneration = (documentId: string) => getAssetRegistry().getDocumentGeneration(documentId);

/** A edited red and parked, B live and edited green. */
async function twoEditedPhotos() {
  const hook = openBoth();
  await paint(hook, '#c80000');
  const a = facts(live(hook));
  addB(hook);
  await paint(hook, '#00c800');
  const b = facts(live(hook));
  expect(a.pixels).toEqual(composite(painted(A, RED)));
  expect(b.pixels).toEqual(composite(painted(B, GREEN)));
  return { hook, a, b };
}

describe('two photos in the real providers', () => {
  it('parks an edited photo intact and starts the second from its own pixels', async () => {
    const hook = openBoth();
    await paint(hook, '#c80000');
    const a = facts(live(hook));
    expect(a.pixels).toEqual(composite(painted(A, RED)));
    expect(a).toMatchObject({ cursor: 1, dirty: true, layerIds: ['left', 'right'] });
    const aAssets = assetGeneration('pe1417-a');

    addB(hook);
    expect(assetGeneration('pe1417-a')).toBe(aAssets);

    expect(facts(live(hook))).toMatchObject({
      documentId: 'pe1417-b',
      pixels: composite(B),
      cursor: 0,
      dirty: false,
      layerIds: ['left', 'right'],
    });
    expect(facts(session(hook, 'pe1417-a').data as DocumentSlice)).toEqual(a);
    expect(a.selections).not.toEqual(facts(live(hook)).selections);
  });

  it('undoes and redoes one photo without moving the other, through A, B, A, B', async () => {
    const { hook, a, b } = await twoEditedPhotos();
    expect(b.pixels).toEqual(composite(painted(B, GREEN)));
    expect(facts(session(hook, 'pe1417-a').data as DocumentSlice)).toEqual(a);

    await switchTo(hook, 'pe1417-a');
    expect(facts(live(hook))).toEqual(a);
    await step(hook, 'undo');
    expect(facts(live(hook)).pixels).toEqual(composite(A));
    expect(facts(session(hook, 'pe1417-b').data as DocumentSlice)).toEqual(b);
    await step(hook, 'redo');
    expect(facts(live(hook))).toMatchObject({ pixels: composite(painted(A, RED)), cursor: 1, entryIds: a.entryIds });

    await switchTo(hook, 'pe1417-b');
    expect(facts(live(hook))).toEqual(b);
  });

  it('keeps the parked photo redo when the other branches its own history', async () => {
    const { hook } = await twoEditedPhotos();
    await step(hook, 'undo');
    const bUndone = facts(live(hook));
    expect(bUndone).toMatchObject({ pixels: composite(B), cursor: 0 });
    expect(bUndone.actions).toHaveLength(2);

    await switchTo(hook, 'pe1417-a');
    await step(hook, 'undo');
    await paint(hook, '#0000c8');
    expect(facts(live(hook))).toMatchObject({ pixels: composite(painted(A, BLUE)), cursor: 1 });
    expect(live(hook).history).toHaveLength(2);
    expect(facts(session(hook, 'pe1417-b').data as DocumentSlice)).toEqual(bUndone);

    await switchTo(hook, 'pe1417-b');
    await step(hook, 'redo');
    expect(facts(live(hook)).pixels).toEqual(composite(painted(B, GREEN)));
  });

  /** A live and about to merge its layers, with the canvas copy held until `finish`. */
  async function heldMergeOfA() {
    const { hook, b } = await twoEditedPhotos();
    await switchTo(hook, 'pe1417-a');
    const a = facts(live(hook));
    expect(drawLayersToCanvas(stage, Object.values(live(hook).layers), frame)).toBe(true);

    holdStageCopies = true;
    let merge!: Promise<Layer | null>;
    act(() => {
      merge = now(hook).layers.mergeAllLayers();
    });
    expect(held).toHaveLength(1);
    const finish = async () => {
      let merged: Layer | null = null;
      await act(async () => {
        held[0]!();
        merged = await merge;
      });
      return merged as Layer | null;
    };
    return { hook, a, b, finish };
  }

  it('refuses a merge of A that finishes after File > Open replaced A', async () => {
    const { hook, b, finish } = await heldMergeOfA();
    act(() => now(hook).dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('pe1417-single', B, 2) }));
    const opened = facts(live(hook));
    const shown = Array.from(readPixelSource(stage)!.data);

    expect(await finish()).toBeNull();
    expect(Array.from(readPixelSource(stage)!.data)).toEqual(shown);

    expect(facts(live(hook))).toEqual(opened);
    expect(facts(session(hook, 'pe1417-b').data as DocumentSlice)).toEqual(b);
  });

  it('keeps A on screen until a merge of A has finished, and publishes it onto A alone', async () => {
    const { hook, a, b, finish } = await heldMergeOfA();
    const { id } = session(hook, 'pe1417-b');
    await act(async () => {
      expect(await now(hook).workspace.workspace.switchTo(id)).toMatchObject({ ok: false });
    });
    expect(facts(live(hook))).toEqual(a);

    expect(await finish()).not.toBeNull();

    expect(facts(live(hook))).toMatchObject({ documentId: 'pe1417-a', pixels: a.pixels, cursor: a.cursor + 1 });
    expect(
      live(hook)
        .history.slice(0, -1)
        .map((entry) => entry.id)
    ).toEqual(a.entryIds);
    expect(Object.keys(live(hook).layers)).toHaveLength(1);
    expect(facts(session(hook, 'pe1417-b').data as DocumentSlice)).toEqual(b);
    await switchTo(hook, 'pe1417-b');
    expect(facts(live(hook))).toEqual(b);
  });

  it('what was on screen for one visit to A is stale on the next', async () => {
    const { hook } = await twoEditedPhotos();
    await switchTo(hook, 'pe1417-a');
    const { captureLivePresentationToken, checkLivePresentationToken } = now(hook).workspace;
    const token = captureLivePresentationToken()!;
    expect(checkLivePresentationToken(token)).toEqual({ ok: true });
    await switchTo(hook, 'pe1417-b');
    await switchTo(hook, 'pe1417-a');
    expect(checkLivePresentationToken(token)).toEqual({ ok: false, reason: 'activation-changed' });
  });

  const MARKER: Rgba = [9, 99, 199, 255];
  /** A canvas result computed for what was on screen when it was requested, delivered later. */
  function lateMarker(hook: Hook) {
    const token = now(hook).workspace.captureLivePresentationToken();
    expect(token).not.toBeNull();
    return () =>
      testPrivatePresentation(now(hook).workspace, token, () => {
        const context = stage.getContext('2d')!;
        context.fillStyle = 'rgb(9, 99, 199)';
        context.fillRect(0, 0, 1, 1);
      });
  }
  const shown = () => Array.from(readPixelSource(stage)!.data);
  /** Repaints the one stage canvas with the live document. */
  function showLive(hook: Hook) {
    expect(drawLayersToCanvas(stage, Object.values(live(hook).layers), frame)).toBe(true);
  }

  it('never paints a late canvas result over an Undo or a new edit of the same activation', async () => {
    const hook = openBoth();
    await paint(hook, '#c80000');
    const beforeUndo = lateMarker(hook);
    await step(hook, 'undo');
    showLive(hook);
    expect(beforeUndo()).toEqual({ ok: false, reason: 'revision-changed' });
    expect(shown()).toEqual(composite(A));

    const beforeEdit = lateMarker(hook);
    await paint(hook, '#0000c8');
    showLive(hook);
    expect(beforeEdit()).toEqual({ ok: false, reason: 'branch-changed' });
    expect(shown()).toEqual(composite(painted(A, BLUE)));

    expect(lateMarker(hook)()).toMatchObject({ ok: true });
    expect(shown()).toEqual(composite(painted(A, MARKER)));
  });

  // Redo returns to the same rows at the same cursor, so the result was computed for the pixels now on screen.
  it('publishes a late canvas result after an Undo and Redo back to the content it was made for', async () => {
    const hook = openBoth();
    await paint(hook, '#c80000');
    const late = lateMarker(hook);
    await step(hook, 'undo');
    await step(hook, 'redo');
    showLive(hook);

    expect(late()).toMatchObject({ ok: true });
    expect(shown()).toEqual(composite(painted(A, MARKER)));
  });

  it('refuses a late canvas result of a closed photo after the same file is opened again', async () => {
    const hook = openBoth();
    const late = lateMarker(hook);
    act(() => now(hook).dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('pe1417-single', A, 0) }));
    showLive(hook);

    expect(late()).toEqual({ ok: false, reason: 'other-session' });
    expect(shown()).toEqual(composite(A));
  });

  it('closes the parked photo on an explicit discard, then the last one', async () => {
    const { hook, a, b } = await twoEditedPhotos();
    const close = async (documentId: string, answer: 'discard' | 'cancel') => {
      const { id } = session(hook, documentId);
      const decide = vi.fn(async (_record: { id: string }) => answer);
      let outcome: unknown;
      await act(async () => {
        outcome = await now(hook).workspace.closePhoto(id, decide);
      });
      expect(decide.mock.calls.map(([record]) => record.id)).toEqual([id]);
      return outcome;
    };
    const bAssets = assetGeneration('pe1417-b');
    const aAssets = assetGeneration('pe1417-a');

    expect(await close('pe1417-a', 'cancel')).toEqual({ ok: false, reason: 'cancelled' });
    expect(facts(session(hook, 'pe1417-a').data as DocumentSlice)).toEqual(a);
    expect(assetGeneration('pe1417-a')).toBe(aAssets);

    expect(await close('pe1417-a', 'discard')).toMatchObject({ ok: true });
    expect(assetGeneration('pe1417-a')).not.toBe(aAssets);
    expect(assetGeneration('pe1417-b')).toBe(bAssets);
    expect(facts(live(hook))).toEqual(b);
    expect(now(hook).workspace.workspace.getSnapshot().sessions).toHaveLength(1);

    expect(await close('pe1417-b', 'discard')).toMatchObject({ ok: true });
    expect(now(hook).workspace.workspace.getSnapshot()).toMatchObject({ activeId: null, sessions: [] });
    expect(live(hook).hasImage).toBe(false);
  });

  it('still replaces the one photo in place when a second is not added', async () => {
    const hook = openBoth();
    await paint(hook, '#c80000');
    const { id } = session(hook, 'pe1417-a');

    act(() => now(hook).dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('pe1417-single', B, 2) }));

    expect(facts(live(hook))).toMatchObject({ pixels: composite(B), cursor: 0, dirty: false });
    const { sessions } = now(hook).workspace.workspace.getSnapshot();
    expect(sessions.map((s) => [s.id, s.data.documentId])).toEqual([[id, 'pe1417-single']]);
  });
});
