/**
 * Every write to a display canvas's width or height while a second photo is staged, at the display ratios a screen can
 * report. The real `Main` owns the four canvases (the marching-ants one included); the provider, the surfaces, the
 * workspace and the ledger are real. Only the admission verdict and the two decode steps are supplied here.
 *
 * What it adds to the surface tests: a canvas that is on screen is never given a non-zero size (its old pixels would be
 * wiped and redrawn at the new size before the new photo is ready), each of the four staged canvases gets both axes
 * during staging and nothing afterwards, and the four replaced canvases are each zeroed once per axis.
 */
import { StrictMode, useLayoutEffect } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The canvases `prepareDocumentSurfaces` created, and what was on the page when it returned. */
const staging = vi.hoisted(() => ({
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
        const canvas = create('canvas');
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
const SCRATCH = 4096;
const BUDGET = 1024 * 1024;

const TEST_IDS = ['workspace-canvas', 'tool-overlay-canvas', 'rect-overlay-canvas', 'selection-ants-canvas'] as const;
const onScreen = () => TEST_IDS.map((id) => screen.getByTestId(id) as HTMLCanvasElement);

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

type Write = { phase: string; canvas: HTMLCanvasElement; prop: string; value: unknown };
const writes: Write[] = [];
let phase = 'idle';
function spyOnSizes() {
  const proto = HTMLCanvasElement.prototype;
  const restore: (() => void)[] = [];
  for (const prop of ['width', 'height'] as const) {
    const original = Object.getOwnPropertyDescriptor(proto, prop)!;
    Object.defineProperty(proto, prop, {
      configurable: true,
      get() {
        return original.get!.call(this);
      },
      set(value) {
        writes.push({ phase, canvas: this as HTMLCanvasElement, prop, value });
        original.set!.call(this, value);
      },
    });
    restore.push(() => Object.defineProperty(proto, prop, original));
  }
  return () => restore.forEach((undo) => undo());
}

describe.each([1, 1.25, 1.5, 2, 2.625, 3])('the writes to the four display canvases at display ratio %s', (ratio) => {
  beforeEach(() => vi.stubGlobal('devicePixelRatio', ratio));

  it('sizes all four staged canvases during staging only, resizes none on screen, and zeroes the four it replaces', async () => {
    const restore = spyOnSizes();
    try {
      await showFirst();
      const before = onScreen();
      writes.length = 0;
      const origPush = staging.calls.push.bind(staging.calls);
      staging.calls.push = (...items) => {
        phase = 'after-staging';
        return origPush(...items);
      };
      phase = 'staging';
      pick();
      await waitFor(() => expect(roster()).toHaveLength(2));
      expect(drained).toHaveBeenCalledTimes(1);
      const after = onScreen();
      const [{ created }] = staging.calls;
      const idOf = (canvas: HTMLCanvasElement) => {
        const old = before.indexOf(canvas);
        if (old >= 0) return `old:${TEST_IDS[old]}`;
        const staged = created.indexOf(canvas);
        if (staged >= 0) return `staged:${TEST_IDS[staged]}`;
        return 'other';
      };
      const log = writes.map((w) => ({ phase: w.phase, who: idOf(w.canvas), prop: w.prop, value: w.value }));
      // a canvas that was on screen is never resized to a non-zero size: its only writes are zeroing
      const resizedOld = log.filter((w) => w.who.startsWith('old:') && w.value !== 0);
      expect(resizedOld, JSON.stringify(resizedOld)).toEqual([]);
      // every staged canvas got both axes written during staging, none after it returned
      for (const id of TEST_IDS) {
        const mine = log.filter((w) => w.who === `staged:${id}`);
        expect(
          mine
            .filter((w) => w.phase === 'staging')
            .map((w) => w.prop)
            .sort(),
          id
        ).toEqual(['height', 'width']);
        expect(
          mine.filter((w) => w.phase !== 'staging' && w.value !== 0),
          id
        ).toEqual([]);
      }
      // the ants canvas on screen is the staged one, at the second photo's size; the one it replaced is 0x0
      expect(after[3]).toBe(created[3]);
      expect([after[3]!.width, after[3]!.height]).toEqual([
        Math.round(SECOND.width * ratio),
        Math.round(SECOND.height * ratio),
      ]);
      expect([before[3]!.width, before[3]!.height]).toEqual([0, 0]);
      // the four old canvases were zeroed after staging, each once per axis
      for (const id of TEST_IDS) {
        const zero = log.filter((w) => w.who === `old:${id}` && w.value === 0);
        expect(zero.map((w) => w.prop).sort(), id).toEqual(['height', 'width']);
      }
    } finally {
      restore();
      phase = 'idle';
    }
  });
});
