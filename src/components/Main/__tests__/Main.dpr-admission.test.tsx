import { createOpenDecodeLane } from '../../../contexts/open-decode-lane.ts';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';
/**
 * PEWORK-1477: a display ratio change makes the overlay backings larger, so it is admitted on the shared ledger first.
 *
 * The real `Main` and workspace hold two 3 x 3 photos, and the ratio moves with no switch and no open. At ratio 1 an
 * overlay is 3 x 3 (36 bytes); at ratio 1.5 it is 5 x 5 (100 bytes). Nothing charged the three overlays yet, so the
 * growth needs 3 x (36 + 100) = 408 free bytes and keeps 300 of them.
 */
import { StrictMode, useLayoutEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import Main from '../Main.tsx';
import { StoreProvider, useStore, type Action } from '../../../contexts/StoreContext.tsx';
import { WorkspaceProvider, useEditorWorkspace, type EditorWorkspace } from '../../../contexts/WorkspaceContext.tsx';
import { UnsavedChangesProvider } from '../../../contexts/UnsavedChangesContext.tsx';
import { FileProvider } from '../../../contexts/useFile.tsx';
import { getAssetRegistry } from '../../../contexts/asset-registry.ts';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import { resizePeakBytes } from '../../../contexts/display-backing.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { claimDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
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

const size = { width: 3, height: 3 };
const frame = documentFrameFromSize(size);
const BUDGET = 1_000_000;
/** 3 x (36 old + 100 new). */
const NEEDED = 408;
const KEPT = 300;

function raster(id: string): Layer {
  const pos = { x: 0, y: 0, ...size };
  const pixels = new Uint8ClampedArray(36).fill(255);
  const bitmap = { ...size, pixels, close: vi.fn() } as unknown as ImageBitmap;
  return {
    id,
    name: id,
    order: 0,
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

function payload(documentId: string): Extract<Action, { type: 'REPLACE_DOCUMENT' }>['payload'] {
  const layers = { base: raster('base') };
  return {
    documentId,
    history: [
      {
        id: `open-${documentId}`,
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'base',
        documentSource: { layers, size, frame },
      },
    ],
    historyIndex: 0,
    updates: {
      layers,
      totalSize: size,
      documentFrame: frame,
      activeLayerId: 'base',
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

const documentIds = ['pe1477-a', 'pe1477-b'] as const;
let ledger: WorkspaceMemoryLedger;
const fillers: (() => void)[] = [];

const setRatio = (ratio: number) =>
  Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: ratio });
/** The live notification: the window says it may have moved to another display. */
const notify = (ratio = window.devicePixelRatio) =>
  act(() => {
    setRatio(ratio);
    window.dispatchEvent(new Event('resize'));
  });

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      const image = readPixelSource(source)!;
      return { width: image.width, height: image.height, pixels: image.data, close: vi.fn() };
    })
  );
  setRatio(1);
  ledger = new WorkspaceMemoryLedger(BUDGET);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
});

afterEach(() => {
  cleanup();
  fillers.splice(0).forEach((drain) => drain());
  setExportMemoryPolicy(null);
  setRatio(1);
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const id of documentIds) getAssetRegistry().disposeDocument(id);
});

const OVERLAYS = ['tool-overlay-canvas', 'rect-overlay-canvas', 'selection-ants-canvas'];
const overlays = () => OVERLAYS.map((id) => screen.getByTestId(id) as HTMLCanvasElement);
const backings = () =>
  overlays().map((canvas) => [canvas.width, canvas.height, canvas.getAttribute('data-hidpi-ratio')]);
const all = (side: number, ratio: number) => OVERLAYS.map(() => [side, side, ratio === 1 ? null : String(ratio)]);
const free = () => ledger.snapshot().availableBytes;

/** A mounted, then B added beside it: two photos resident, B shown. */
function mountAB() {
  const view = render(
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
  act(() => handle.dispatch({ type: 'REPLACE_DOCUMENT', payload: payload('pe1477-a') }));
  act(() => {
    expect(handle.owner.addPhoto({ label: 'b.png', payload: payload('pe1477-b') }).ok).toBe(true);
  });
  expect(backings()).toEqual(all(3, 1));
  expect(free()).toBe(BUDGET);
  return view;
}

/** Takes all but `bytes` of the budget; `drain` gives it back. */
function leaveFree(bytes: number) {
  const other = ledger.reserve(0, free() - bytes);
  const drain = () => {
    if (other.state === 'pending') other.fail();
  };
  fillers.push(drain);
  return drain;
}

/** What a denial must not touch. */
function snapshot() {
  const { documentId, history, layers } = handle.store.getCurrentState();
  const { sessions, activeId } = handle.owner.workspace.getSnapshot();
  return { documentId, history, layers, sessions, activeId, canvases: overlays() };
}

/** Makes one overlay refuse to become `height` tall, as a failed allocation would. */
function throwOnHeight(canvas: HTMLCanvasElement, height: number) {
  const native = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'height')!;
  Object.defineProperty(canvas, 'height', {
    configurable: true,
    get: () => native.get!.call(canvas) as number,
    set: (value: number) => {
      if (value === height) throw new Error('allocation failed');
      native.set!.call(canvas, value);
    },
  });
  return () => {
    delete (canvas as { height?: number }).height;
  };
}

describe('a display ratio change with two photos resident', () => {
  it('counts the backing that writing the width first passes through', () => {
    // 3 x 5 to 5 x 3 is 5 x 5 on the way: 100 bytes, though both ends are 60.
    expect(resizePeakBytes({ width: 3, height: 5 }, { width: 5, height: 3 })).toBe(100);
    expect(resizePeakBytes({ width: 3, height: 3 }, { width: 5, height: 5 })).toBe(100);
  });

  it('grows the three overlays when exactly the peak is free, and keeps their new bytes charged', () => {
    mountAB();
    leaveFree(NEEDED);
    notify(1.5);
    expect(backings()).toEqual(all(5, 1.5));
    expect(free()).toBe(NEEDED - KEPT);
    ledger.assertConsistent();
  });

  it('keeps the old backings, the photos and the ledger when one byte is missing', () => {
    mountAB();
    leaveFree(NEEDED - 1);
    const before = snapshot();
    notify(1.5);
    expect(backings()).toEqual(all(3, 1));
    expect(free()).toBe(NEEDED - 1);
    expect(snapshot()).toEqual(before);
    expect(overlays()).toEqual(before.canvases);
  });

  it('grants on a later notification once the memory drained', () => {
    mountAB();
    const drain = leaveFree(NEEDED - 1);
    notify(1.5);
    drain();
    notify();
    expect(backings()).toEqual(all(5, 1.5));
    expect(free()).toBe(BUDGET - KEPT);
  });

  it('holds a later grant back while a gesture is open', async () => {
    mountAB();
    const drain = leaveFree(0);
    notify(1.5);
    act(() => {
      expect(claimDocumentGesture('paint-stroke', 1)).toBe(true);
    });
    drain();
    notify();
    expect(backings()).toEqual(all(3, 1));
    act(() => resetDocumentGestures());
    await waitFor(() => expect(backings()).toEqual(all(5, 1.5)));
  });

  it('repaints the colour sampler overlay that a later grant wiped', async () => {
    mountAB();
    act(() => handle.dispatch({ type: 'SET_TOOL_NAME', payload: 'color-sampler' }));
    const drain = leaveFree(0);
    notify(1.5);
    const clear = vi.spyOn(overlays()[0].getContext('2d')!, 'clearRect');
    drain();
    notify();
    await waitFor(() => expect(backings()).toEqual(all(5, 1.5)));
    expect(clear).toHaveBeenCalled();
  });

  it('applies only the last of two ratios refused before either settled', () => {
    mountAB();
    const drain = leaveFree(0);
    notify(1.5);
    notify(2);
    drain();
    const height = vi.spyOn(HTMLCanvasElement.prototype, 'height', 'set');
    notify();
    expect(backings()).toEqual(all(6, 2));
    expect(height.mock.calls.map(([value]) => value)).not.toContain(5);
    expect(free()).toBe(BUDGET - 3 * 144);
  });

  it('forgets a refused growth when the ratio returns before it settled', () => {
    mountAB();
    const drain = leaveFree(0);
    notify(1.5);
    notify(1);
    drain();
    notify();
    expect(backings()).toEqual(all(3, 1));
    expect(free()).toBe(BUDGET);
  });

  it('gives the charge back as the overlays shrink', () => {
    mountAB();
    notify(1.5);
    notify(1);
    expect(backings()).toEqual(all(3, 1));
    expect(free()).toBe(BUDGET - 3 * 36);
    // Growing again asks only for the new backings: the old ones are charged already.
    leaveFree(3 * 100 - 1);
    notify(1.5);
    expect(backings()).toEqual(all(3, 1));
  });

  it('restores all three and returns the reservation when a resize throws, then retries', () => {
    mountAB();
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const repair = throwOnHeight(overlays()[1], 5);
    notify(1.5);
    expect(backings()).toEqual(all(3, 1));
    expect(free()).toBe(BUDGET);
    expect(ledger.snapshot().openReservations).toBe(0);
    expect(error).toHaveBeenCalled();
    repair();
    notify();
    expect(backings()).toEqual(all(5, 1.5));
    expect(free()).toBe(BUDGET - KEPT);
  });

  it('returns its charge on unmount', () => {
    const view = mountAB();
    notify(1.5);
    view.unmount();
    expect(free()).toBe(BUDGET);
    ledger.assertConsistent();
  });

  it('does not grant to an editor that unmounted while refused', () => {
    const view = mountAB();
    const drain = leaveFree(0);
    notify(1.5);
    const canvases = overlays();
    view.unmount();
    drain();
    notify();
    expect(canvases.map((canvas) => canvas.width)).toEqual([3, 3, 3]);
    expect(free()).toBe(BUDGET);
  });

  it('admits a later switch from the backings that are there, not the ones the ratio asked for', async () => {
    mountAB();
    const drain = leaveFree(0);
    notify(1.5);
    drain();
    // The document canvas and its copy at 1.5 (2 x 100), three overlays still at 1 (3 x 36), one decoded-size surface
    // (100), and the three overlays resized (300).
    const switching = 200 + 108 + 100 + 300;
    const give = leaveFree(switching - 1);
    const { id } = handle.owner.workspace.getSnapshot().sessions.find((s) => s.data.documentId === 'pe1477-a')!;
    await act(async () => {
      expect(await handle.owner.workspace.switchTo(id)).toMatchObject({ ok: false, reason: 'memory-denied' });
    });
    give();
    leaveFree(switching);
    await act(async () => {
      expect(await handle.owner.workspace.switchTo(id)).toMatchObject({ ok: true });
    });
    // The switch's own memory drains after its paint, and the overlays grow then.
    await waitFor(() => expect(backings()).toEqual(all(5, 1.5)));
  });

  it('does not ask a switch for the overlay bytes it already holds', async () => {
    mountAB();
    notify(1.5);
    // Five old surfaces and one new at 1.5, less the 300 held for the overlays.
    const give = leaveFree(600 - KEPT - 1);
    const { id } = handle.owner.workspace.getSnapshot().sessions.find((s) => s.data.documentId === 'pe1477-a')!;
    await act(async () => {
      expect(await handle.owner.workspace.switchTo(id)).toMatchObject({ ok: false, reason: 'memory-denied' });
    });
    give();
    const drain = leaveFree(600 - KEPT);
    await act(async () => {
      expect(await handle.owner.workspace.switchTo(id)).toMatchObject({ ok: true });
    });
    // The switch keeps the same canvases at the same size, so they stay charged once its own memory has drained.
    await waitFor(() => expect(ledger.snapshot().openReservations).toBe(1));
    drain();
    expect(free()).toBe(BUDGET - KEPT);
    expect(backings()).toEqual(all(5, 1.5));
  });

  it('resizes without asking when there is no memory policy', () => {
    setExportMemoryPolicy(null);
    mountAB();
    notify(1.5);
    expect(backings()).toEqual(all(5, 1.5));
    expect(free()).toBe(BUDGET);
  });
});

describe('PEDEC50 independent mounted DPR growth and Open use one physical admission', () => {
  function testLane() {
    const started = vi.fn(
      async () =>
        ({
          image: { removeAttribute: vi.fn() },
        }) as unknown as import('../../../contexts/useFile.tsx').ImageUploadResponse
    );
    const reports = { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn(), unconfirmed: vi.fn() };
    const lane = createOpenDecodeLane(started, reports, openPhysicalScope());
    lane.mount();
    return { lane, started, reports };
  }
  it.each([
    [true, 'reserved'],
    [false, 'reserved'],
    [true, 'decoding'],
    [false, 'decoding'],
  ] as const)('with qualified=%s, an independent %s Open excludes mounted overlay growth', async (qualified, phase) => {
    mountAB();
    if (!qualified) setExportMemoryPolicy(null);
    const { lane } = testLane();
    const hold = lane.reserve()!;
    const end = phase === 'decoding' ? lane.begin(hold, 'independent.png') : null;
    expect(hold).not.toBeNull();
    if (phase === 'decoding') expect(end).not.toBeNull();
    const before = snapshot();
    const beforeLedger = ledger.snapshot();
    try {
      notify(1.5);
      const first = { backings: backings(), bytes: ledger.snapshot().liveBytes };
      const unchanged = snapshot();
      // Assert a fresh display ratio event can finish after exact owner settles.
      if (end) end();
      else hold.release();
      notify();
      const second = { backings: backings(), bytes: ledger.snapshot().liveBytes };
      expect(first).toEqual({ backings: all(3, 1), bytes: beforeLedger.liveBytes });
      expect(unchanged).toEqual(before);
      expect(second).toEqual({ backings: all(5, 1.5), bytes: qualified ? 300 : 0 });
    } finally {
      if (end) end();
      else hold.release();
      lane.unmount();
    }
  });

  it.each([true, false])(
    'prevents a reentrant decoder start from the first mounted growth setter, qualified=%s',
    async (qualified) => {
      mountAB();
      if (!qualified) setExportMemoryPolicy(null);
      const { lane, started, reports } = testLane();
      const canvas = overlays()[0]!;
      const native = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;
      let entering: Promise<void> | undefined;
      let observed: number[] | undefined;
      Object.defineProperty(canvas, 'width', {
        configurable: true,
        get: () => native.get!.call(canvas),
        set: (v: number) => {
          if (v === 5 && !entering) {
            observed = [canvas.width, canvas.height];
            entering = (async () => {
              const claim = await lane.enter(new File(['x'], 'other.png'), () => true);
              claim?.release('refused');
            })();
          }
          native.set!.call(canvas, v);
        },
      });
      try {
        notify(1.5);
        await entering;
        const first = { starts: started.mock.calls.length, busy: reports.busy.mock.calls.length, backings: backings() };
        const claim = await lane.enter(new File(['x'], 'fresh.png'), () => true);
        claim?.release('refused');
        expect(observed).toEqual([3, 3]);
        expect(first).toEqual({ starts: 0, busy: 1, backings: all(5, 1.5) });
        expect(started).toHaveBeenCalledTimes(1);
      } finally {
        delete (canvas as { width?: number }).width;
        lane.unmount();
      }
    }
  );
});
