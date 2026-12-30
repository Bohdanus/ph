/**
 * PEWORK-1466: the marching-ants canvas is a display surface like the other three, so it is staged, published, rolled back
 * and settled with them. The real `Main` owns the four canvases; the provider, the surfaces, the workspace and the ledger
 * are real. Only the admission verdict and the two decode steps are supplied here.
 */
import { StrictMode, useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Fault = 'create' | 'context';
/** What `prepareDocumentSurfaces` did, and the fault to put into the fourth canvas it creates. */
const staging = vi.hoisted(() => ({
  fault: undefined as undefined | 'create' | 'context',
  calls: [] as {
    created: HTMLCanvasElement[];
    /** The canvases on the page when staging returned, with their sizes then. */
    onScreen: { canvas: HTMLCanvasElement; width: number; height: number }[];
  }[],
  snapshot: () => [] as { canvas: HTMLCanvasElement; width: number; height: number }[],
}));

vi.mock('../../util/document-surfaces.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../util/document-surfaces.ts')>();
  return {
    ...actual,
    prepareDocumentSurfaces: (...args: Parameters<typeof actual.prepareDocumentSurfaces>) => {
      const create = document.createElement.bind(document);
      const created: HTMLCanvasElement[] = [];
      const spy = vi.spyOn(document, 'createElement').mockImplementation((tag: string, options?: object) => {
        if (tag !== 'canvas') return create(tag, options);
        const fourth = created.length === 3;
        if (fourth && staging.fault === 'create') throw new Error('No memory for a fourth canvas');
        const canvas = create('canvas');
        if (fourth && staging.fault === 'context') canvas.getContext = () => null;
        created.push(canvas);
        return canvas;
      });
      try {
        return actual.prepareDocumentSurfaces(...args);
      } finally {
        spy.mockRestore();
        staging.calls.push({ created, onScreen: staging.snapshot() });
      }
    },
  };
});

const admission = vi.hoisted(() => ({ reserve: vi.fn() }));
vi.mock('../second-photo-open-admission.ts', () => ({
  isSecondPhotoOpenFeatureEnabled: () => true,
  hasSecondPhotoOpenAdmission: () => true,
  reserveSecondPhotoOpen: (...args: unknown[]) => admission.reserve(...args),
}));
vi.mock('../image-load-save-utils.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../image-load-save-utils.ts')>();
  return { ...actual, loadDocumentFile: vi.fn() };
});
vi.mock('@jsquash/avif/encode', () => ({ init: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../ThemeContext.tsx', () => ({ useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() }) }));
vi.mock('../AutoSaveContext.tsx', () => ({ useAutoSave: () => ({ isCheckingAutosave: false }) }));
vi.mock('../useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ patchToolArgs: vi.fn(), toolArgs: { toolName: 'draw' } }),
}));
vi.mock('../../hooks/useWorkspaceFitScale.ts', () => ({ useWorkspaceFitScale: () => 1 }));
// A tool area needs the real tool provider; no tool is used here.
vi.mock('../../components/Main/DrawToolArea.tsx', () => ({ DrawToolArea: () => null }));
vi.mock('../../components/Main/MoveToolArea.tsx', () => ({ MoveToolArea: () => null }));

import Main from '../../components/Main/Main.tsx';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { admitPngOpen } from '../../engine/memory/open-admission.ts';
import { makeSyntheticPng } from '../../engine/memory/decoder-qualification-fixture.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { loadDocumentFile } from '../image-load-save-utils.ts';
import { useSecondPhotoOpen } from '../second-photo-open-context.ts';
import { SecondPhotoProvider } from '../SecondPhotoProvider.tsx';
import { StoreProvider, useStore, type Action } from '../StoreContext.tsx';
import { UnsavedChangesProvider } from '../UnsavedChangesContext.tsx';
import { FileProvider } from '../useFile.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../WorkspaceContext.tsx';

const FIRST = { width: 4, height: 2 };
const SECOND = { width: 6, height: 5 };
const SECOND_PNG = makeSyntheticPng({ width: SECOND.width, height: SECOND.height, pattern: 'noise', seed: 7 });
const RETAINED = SECOND.width * SECOND.height * 4;
const SCRATCH = 4096;
const BUDGET = 1024 * 1024;

const TEST_IDS = ['workspace-canvas', 'tool-overlay-canvas', 'rect-overlay-canvas', 'selection-ants-canvas'] as const;
const onScreen = () => TEST_IDS.map((id) => screen.getByTestId(id) as HTMLCanvasElement);
const sizes = (canvases: readonly HTMLCanvasElement[]) => canvases.map(({ width, height }) => [width, height]);
const four = <T,>(value: T) => [value, value, value, value];
const scaled = (size: typeof FIRST, ratio: number) => [size.width * ratio, size.height * ratio];

const bitmap = (size: typeof FIRST, close = vi.fn<() => void>()) =>
  ({
    ...size,
    pixels: new Uint8ClampedArray(size.width * size.height * 4).map((_, index) => (index % 4 === 3 ? 255 : index)),
    close,
  }) as unknown as ImageBitmap;

function firstPhoto(): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const frame = documentFrameFromSize(FIRST);
  const pixels = bitmap(FIRST);
  const layer = createMockLayer({ id: 'a-base', name: 'a.png', order: 0, isBedrock: true, pos: frame });
  const layers = {
    [layer.id]: { ...layer, bitmap: pixels, source: { ...layer.source!, kind: 'image' as const, bitmap: pixels } },
  };
  return {
    documentId: 'surfaces-a',
    history: [
      {
        id: 'a-open',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: layer.id,
        documentSource: { layers, size: FIRST, frame },
      },
    ],
    updates: {
      fileName: 'a.png',
      totalSize: FIRST,
      documentFrame: frame,
      layers,
      activeLayerId: layer.id,
      hasImage: true,
      hasUnsavedChanges: true,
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
  const secondPhoto = useSecondPhotoOpen();
  useLayoutEffect(() => {
    Object.assign(handle, { owner, store, dispatch });
  });
  return <button onClick={secondPhoto.openPicker}>Add Photo</button>;
}

let ledger: WorkspaceMemoryLedger;
let drained: ReturnType<typeof vi.fn<() => void>>;
let bitmapClose: ReturnType<typeof vi.fn<() => void>>;
const free = () => ledger.snapshot().availableBytes;
const refs = () => [
  handle.store.canvasRef.current,
  handle.store.toolOverlayRef.current,
  handle.store.rectOverlayRef.current,
  handle.store.selectionAntsOverlayRef.current,
];
const roster = () => handle.owner.workspace.getSnapshot().sessions.map((session) => session.id);

async function showFirst() {
  render(
    <StrictMode>
      <FileProvider>
        <StoreProvider>
          <WorkspaceProvider>
            <SecondPhotoProvider>
              <UnsavedChangesProvider>
                <Probe />
                <Main />
              </UnsavedChangesProvider>
            </SecondPhotoProvider>
          </WorkspaceProvider>
        </StoreProvider>
      </FileProvider>
    </StrictMode>
  );
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: firstPhoto() }));
  await waitFor(() =>
    expect(readPixelSource(screen.getByTestId('workspace-canvas'))!.data.some((value) => value > 0)).toBe(true)
  );
}

function pick() {
  const file = new File([new Uint8Array(SECOND_PNG.bytes)], 'b.png', { type: 'image/png' });
  fireEvent.click(screen.getByRole('button', { name: 'Add Photo' }));
  fireEvent.change(screen.getByTestId('second-photo-file-input'), { target: { files: [file] } });
}

const outgoingHold = {
  bytes: { photo: 0, workspace: 0 },
  commit: () => true,
  drain: () => ({ ok: true as const }),
  rollback: () => true,
};

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  staging.fault = undefined;
  staging.calls = [];
  staging.snapshot = () => onScreen().map((canvas) => ({ canvas, width: canvas.width, height: canvas.height }));
  ledger = new WorkspaceMemoryLedger(BUDGET);
  drained = vi.fn<() => void>();
  bitmapClose = vi.fn<() => void>();
  admission.reserve.mockReset();
  admission.reserve.mockImplementation(async () => {
    const grant = admitPngOpen(new Uint8Array(SECOND_PNG.bytes.slice(0, 33)), ledger, { scratchBytes: SCRATCH });
    if (!grant.ok) throw new Error('test reservation failed');
    const scratch = grant.scratch!;
    drained.mockImplementation(() => scratch.drained());
    return {
      ...grant,
      scratch: { drained },
      outgoing: outgoingHold,
      isCurrent: () => true,
      qualifiesDecoded: () => true,
    };
  });
  vi.mocked(loadDocumentFile).mockResolvedValue({ fileName: 'photo.png', image: document.createElement('img') });
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => (source instanceof HTMLImageElement ? bitmap(SECOND, bitmapClose) : bitmap(FIRST)))
  );
});

afterEach(() => {
  cleanup();
  for (const session of staging.calls) for (const canvas of session.created) canvas.width = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  getAssetRegistry().disposeDocument('surfaces-a');
});

describe.each([1, 2])('the four display canvases of a second photo at display ratio %i', (ratio) => {
  beforeEach(() => vi.stubGlobal('devicePixelRatio', ratio));

  it('stages all four before publication, shows exactly those and frees the four they replace', async () => {
    await showFirst();
    const before = onScreen();
    expect(refs()).toEqual(before);
    expect(sizes(before)).toEqual(four(scaled(FIRST, ratio)));

    pick();
    await waitFor(() => expect(roster()).toHaveLength(2));

    expect(staging.calls).toHaveLength(1);
    const [{ created, onScreen: atStaging }] = staging.calls;
    expect(created).toHaveLength(4);
    // Staged at the new size while the first photo was still on screen, untouched.
    atStaging.forEach(({ canvas, width, height }, index) => {
      expect(canvas).toBe(before[index]);
      expect([width, height]).toEqual(scaled(FIRST, ratio));
    });
    const after = onScreen();
    after.forEach((canvas, index) => {
      expect(canvas).toBe(created[index]);
      expect(refs()[index]).toBe(canvas);
      expect(canvas.className).toBe(before[index]!.className);
    });
    expect(sizes(after)).toEqual(four(scaled(SECOND, ratio)));
    expect(sizes(before)).toEqual(four([0, 0]));
    expect(drained).toHaveBeenCalledTimes(1);
    expect(free()).toBe(BUDGET - RETAINED);
  });

  it.each<[Fault]>([['create'], ['context']])(
    'refuses when only the fourth canvas fails at %s, keeping the first photo and returning memory once',
    async (fault) => {
      await showFirst();
      const before = onScreen();
      const shown = Array.from(readPixelSource(before[0]!)!.data);
      const { documentId, history, layers } = handle.store.getCurrentState();
      const sessions = roster();

      staging.fault = fault;
      pick();
      await waitFor(() => expect(drained).toHaveBeenCalled());

      expect(await screen.findByRole('status')).toHaveTextContent(
        fault === 'create' ? 'No memory for a fourth canvas' : 'Unable to prepare document canvas'
      );
      const live = handle.store.getCurrentState();
      expect(live.documentId).toBe(documentId);
      expect(live.history).toBe(history);
      expect(live.layers).toBe(layers);
      expect(live.hasUnsavedChanges).toBe(true);
      expect(roster()).toEqual(sessions);
      expect(onScreen()).toEqual(before);
      expect(refs()).toEqual(before);
      expect(sizes(before)).toEqual(four(scaled(FIRST, ratio)));
      expect(Array.from(readPixelSource(before[0]!)!.data)).toEqual(shown);
      const [{ created }] = staging.calls;
      expect(created).toHaveLength(fault === 'create' ? 3 : 4);
      expect(sizes(created)).toEqual(created.map(() => [0, 0]));
      expect(drained).toHaveBeenCalledTimes(1);
      expect(bitmapClose).toHaveBeenCalledTimes(1);
      expect(free()).toBe(BUDGET);
      expect(ledger.snapshot().openReservations).toBe(0);

      // Nothing is left pending: the same file opens once the fault is gone.
      staging.fault = undefined;
      pick();
      await waitFor(() => expect(roster()).toHaveLength(2));
      expect(sizes(onScreen())).toEqual(four(scaled(SECOND, ratio)));
      expect(free()).toBe(BUDGET - RETAINED);
    }
  );
});
