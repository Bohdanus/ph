/**
 * PEWORK-1417: switching photos repaints the one mounted stage canvas, which has to be cleared first.
 *
 * The real `Main` owns the canvas and its own effect repaints it; nothing here draws on it or replaces
 * it. Both photos have the same size, layer IDs and file name, so the canvas is never resized (which
 * would clear it anyway), and each is transparent where the other is not, so a pixel left behind shows.
 * Expected pixels are written out by hand.
 */
import { StrictMode, useLayoutEffect } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Main from '../Main.tsx';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../contexts/ThemeContext.tsx', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }),
}));
vi.mock('../../../contexts/AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ patchToolArgs: vi.fn(), toolArgs: { toolName: 'draw' } }),
}));
vi.mock('../../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
// A tool area needs the real tool provider; no tool is used here.
vi.mock('../DrawToolArea.tsx', () => ({ DrawToolArea: () => null }));

const size = { width: 4, height: 2 };
const frame = documentFrameFromSize(size);

type Rgba = [number, number, number, number];
type Quad = [Rgba, Rgba, Rgba, Rgba];
type Photo = { left: Quad; right: Quad };

const CLEAR: Quad = [
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
  [0, 0, 0, 0],
];
/** Opaque and half-transparent pixels on the left only. */
const A: Photo = {
  left: [
    [10, 20, 30, 255],
    [40, 50, 60, 128],
    [70, 80, 90, 64],
    [100, 110, 120, 255],
  ],
  right: CLEAR,
};
/** Opaque and half-transparent pixels on the right only. */
const B: Photo = {
  left: CLEAR,
  right: [
    [250, 240, 230, 255],
    [220, 210, 200, 128],
    [180, 160, 140, 90],
    [120, 100, 80, 255],
  ],
};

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

function payload(documentId: string, photo: Photo): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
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
    },
  };
}

type Handle = {
  owner: EditorWorkspace;
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
};
const handle = {} as Handle;
function Probe() {
  const [store, dispatch] = useStore();
  const owner = useEditorWorkspace();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return null;
}

const documentIds = ['pe1417-stage-a', 'pe1417-stage-b'] as const;

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const image = readPixelSource(source);
      if (!image) throw new Error('Cannot copy a source without pixels');
      return makeBitmap(image.width, image.height, image.data);
    })
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const id of documentIds) getAssetRegistry().disposeDocument(id);
});

const stageElement = () => screen.getByTestId('workspace-canvas') as HTMLCanvasElement;
const shown = (stage: HTMLCanvasElement) => Array.from(readPixelSource(stage)!.data);

async function switchTo(documentId: string) {
  const { sessions } = handle.owner.workspace.getSnapshot();
  const { id } = sessions.find((session) => session.data.documentId === documentId)!;
  await act(async () => {
    expect(await handle.owner.workspace.switchTo(id)).toMatchObject({ ok: true });
  });
  expect(handle.store.getCurrentState().documentId).toBe(documentId);
}

/** A mounted and painted, then B added beside it and shown. Returns A's stage canvas. */
async function showAThenB(beforeB: (stage: HTMLCanvasElement) => void = () => undefined) {
  render(
    <StrictMode>
      <FileProvider>
        <StoreProvider>
          <WorkspaceProvider>
            <UnsavedChangesProvider>
              <Probe />
              <Main />
            </UnsavedChangesProvider>
          </WorkspaceProvider>
        </StoreProvider>
      </FileProvider>
    </StrictMode>
  );
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('pe1417-stage-a', A) }));
  const stage = stageElement();
  await waitFor(() => expect(shown(stage)).toEqual(composite(A)));
  beforeB(stage);
  act(() => {
    expect(handle.owner.addPhoto({ label: 'photo.png', payload: payload('pe1417-stage-b', B) }).ok).toBe(true);
  });
  return stage;
}

function expectSameStage(stage: HTMLCanvasElement) {
  expect(stageElement()).toBe(stage);
  expect(handle.store.canvasRef.current).toBe(stage);
  expect([stage.width, stage.height]).toEqual([size.width, size.height]);
}

describe('two photos on the one mounted stage', () => {
  it('leaves none of one photo on the stage it shows the other on, A to B to A', async () => {
    const stage = await showAThenB();
    await waitFor(() => expect(shown(stage)).toEqual(composite(B)));
    expectSameStage(stage);

    await switchTo('pe1417-stage-a');
    await waitFor(() => expect(shown(stage)).toEqual(composite(A)));
    expectSameStage(stage);

    await switchTo('pe1417-stage-b');
    await waitFor(() => expect(shown(stage)).toEqual(composite(B)));
    expectSameStage(stage);
  });

  // Negative control: the same steps must see the other photo when the stage is not cleared.
  it('shows what is left behind when the stage clearRect does nothing', async () => {
    let clear!: ReturnType<typeof vi.spyOn>;
    const stage = await showAThenB((mounted) => {
      clear = vi.spyOn(mounted.getContext('2d')!, 'clearRect').mockImplementation(() => undefined);
    });
    const both = composite({ left: A.left, right: B.right });
    await waitFor(() => expect(shown(stage)).toEqual(both));
    expect(clear).toHaveBeenCalled();
    expectSameStage(stage);

    await switchTo('pe1417-stage-a');
    // B's half is still there, and A's half-transparent pixels have been painted over themselves.
    await waitFor(() => expect(shown(stage)).not.toEqual(both));
    expect(shown(stage).slice(8, 16)).toEqual(B.right.slice(0, 2).flat());
    expect(shown(stage)).not.toEqual(composite(A));
  });
});
