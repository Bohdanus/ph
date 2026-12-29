/**
 * Review addition for append admission (PEWORK-1443): a seeded model of the charge ledger across an append's whole
 * life, driven through the real providers and hooks.
 *
 * Goes in src/contexts/__tests__/ beside layer-materialization-peak.test.tsx. No registration is needed: it is under src/.
 *
 * Each seed is a script of appends held and settled in any order, allocation failures, undo, redo, new edits that discard
 * the redo tail, a held append that is stale when it lands (document replaced, parked, closed, an
 * open gesture), a borrowed bitmap, an unmeasurable source, a refused retaining replacement that bypasses Workspace, and a dispatch that throws on either side of the store
 * accepting the layer. After EVERY step the real ledger must agree with a count taken from the doubles alone:
 *   - reserved and not yet materialized bytes are what the admitted, unsettled appends peak at, and nothing else;
 *   - live bytes are one copy for every published copy that has not been closed, and nothing else (so no charge leaks,
 *     none is returned twice, and none is returned for another append's copy);
 *   - a copy is closed at most once, and its charge is still held at the moment it is closed;
 *   - a refusal changes neither the ledger nor the document, and an append is refused exactly when it does not fit.
 * Once everything is torn down the ledger is back to nothing and every copy that was made was closed exactly once.
 */
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withFixtureTopology } from '../../__tests__/fixtures/editorAuthorityProbe.ts';
vi.mock('../editor-authority.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../editor-authority.ts')>();
  const { observeEditorAuthorityFactory } = await import('../../__tests__/fixtures/editorAuthorityProbe.ts');
  return observeEditorAuthorityFactory(actual);
});

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { createLayerSource } from '../layer-utils.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { claimDocumentGesture, releaseDocumentGesture, resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { ToolArgs } from '../tool-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// Makes the append's own dispatch throw, before or after the real store has taken it.
const dispatchFault = vi.hoisted(() => ({ when: null as 'before' | 'after' | null, error: new Error('dispatch') }));
vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: (() => {
      const [store, dispatch] = actual.useStore();
      const faulting: typeof dispatch = (action) => {
        const when = action.type === 'COMMIT_DOCUMENT_EDIT' ? dispatchFault.when : null;
        if (when === 'before') throw dispatchFault.error;
        dispatch(action);
        if (when === 'after') throw dispatchFault.error;
      };
      return [store, faulting] as unknown as ReturnType<typeof actual.useStore>;
    }) as typeof actual.useStore,
  };
});

const size = { width: 4, height: 4 };
const frame = documentFrameFromSize(size);
const box = { x: 0, y: 0, width: 2, height: 2 };
// A 2x2 copy is 16 bytes; while it is being made its 2x2 source stands beside it.
const COPY = 16;
const PEAK = 2 * COPY;

type Bitmap = ImageBitmap & { pixels: Uint8ClampedArray; close: ReturnType<typeof vi.fn> };
type Outcome = 'pending' | 'true' | 'false' | 'rejected';
type Request = {
  source: unknown;
  /** Set when the request reserved: the copy it asked `createImageBitmap` for. */
  copy: Bitmap | null;
  outcome: Outcome;
  held: boolean;
  borrowed: boolean;
  /** The ledger's free room just before the append was called, and whether the document could take an append at all. */
  fitted: boolean;
  mayAdmit: boolean;
};

const mulberry32 = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

function surface(color: string, width = 2, height = 2) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return canvas;
}
function snapshotOf(source: unknown, onClose: () => void): Bitmap {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected pixel-bearing source');
  const bytes = new Uint8ClampedArray(image.data);
  return {
    width: image.width,
    height: image.height,
    pixels: bytes,
    close: vi.fn(() => {
      onClose();
      bytes.fill(0);
    }),
  } as unknown as Bitmap;
}
function useHarness() {
  const [store, dispatch] = useStore();
  const internalDispatch = withFixtureTopology(store.getCurrentState, dispatch);
  return { store, dispatch, internalDispatch, layers: useLayers(), history: useHistory() };
}

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
let installed: WorkspaceMemoryLedger | null = null;
afterEach(() => {
  dispatchFault.when = null;
  // A failed seed leaves bytes held, and the policy refuses to be removed while it holds any: do not poison the next seed.
  if (installed)
    vi.spyOn(installed, 'snapshot').mockReturnValue({
      ...installed.snapshot(),
      liveAllocations: 0,
      openReservations: 0,
    });
  setExportMemoryPolicy(null);
  installed = null;
  resetDocumentGestures();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

type Op =
  | 'append'
  | 'appendHeld'
  | 'settle'
  | 'failAllocation'
  | 'undo'
  | 'redo'
  | 'edit'
  | 'borrowed'
  | 'unmeasurable'
  | 'gestureOpen'
  | 'gestureClose'
  | 'faultBefore'
  | 'faultAfter'
  | 'detour';
const OPS: readonly Op[] = [
  'append',
  'append',
  'appendHeld',
  'appendHeld',
  'appendHeld',
  'settle',
  'settle',
  'settle',
  'failAllocation',
  'undo',
  'undo',
  'redo',
  'edit',
  'borrowed',
  'unmeasurable',
  'gestureOpen',
  'gestureClose',
  'faultBefore',
  'faultAfter',
  'detour',
];
type Ending = 'drain' | 'replaced' | 'retainingBypass' | 'parked' | 'closed' | 'resetSameId' | 'unmounted';
const ENDINGS: readonly Ending[] = [
  'drain',
  'replaced',
  'retainingBypass',
  'parked',
  'closed',
  'resetSameId',
  'unmounted',
];

function runScript(seed: number) {
  const next = mulberry32(seed);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
  const id = `pe1443-model-${seed}`;
  const budget = pick([1, 2, 3, 4]) * PEAK + pick([0, COPY - 1, COPY]);
  const ledger = new WorkspaceMemoryLedger(budget);
  installed = ledger;
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });

  // The document under test.
  const original = snapshotOf(surface('#123456', 4, 4), () => {});
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: { kind: 'image', bitmap: original, name: 'Background', isBedrock: true, size },
  });
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: id,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: background.id,
            documentSource: { layers: { [background.id]: background }, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers: { [background.id]: background },
          activeLayerId: background.id,
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
        },
      },
    });
  });

  const requests: Request[] = [];
  const copies: Bitmap[] = [];
  const everPublished = new Set<Bitmap>();
  const releasers: { request: Request; resolve: () => void; reject: (error: unknown) => void }[] = [];
  const closeEvents: { copy: Bitmap; chargedLiveBytes: number }[] = [];
  let failNext = false;
  let heldNext = false;
  const create = vi.fn((input: unknown) => {
    const request = requests.find((candidate) => candidate.source === input);
    // Not an append: a presentation the store asks for after an edit. It is neither charged nor tracked here.
    if (!request) return Promise.resolve(snapshotOf(input, () => {}));
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error('allocation'));
    }
    const copy = snapshotOf(input, () => closeEvents.push({ copy, chargedLiveBytes: ledger.snapshot().liveBytes }));
    request.copy = copy;
    copies.push(copy);
    if (!heldNext) return Promise.resolve(copy);
    heldNext = false;
    request.held = true;
    return new Promise<Bitmap>((resolve, reject) => {
      releasers.push({ request, resolve: () => resolve(copy), reject });
    });
  });
  vi.stubGlobal('createImageBitmap', create);

  const ids: string[] = [id];
  let live: 'live' | 'parked' | 'closed' | 'gone' = 'live';
  let gesture = false;

  const room = () => {
    const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
    return budget - (liveBytes + unmaterializedBytes + headroomBytes);
  };
  const append = (source: unknown, options: { held?: boolean; borrowed?: boolean } = {}) => {
    const request: Request = {
      source,
      copy: null,
      outcome: 'pending',
      held: false,
      borrowed: !!options.borrowed,
      fitted: room() >= PEAK,
      // PEDEC-50 first-wins: a genuinely held earlier producer excludes independent append even with free bytes.
      mayAdmit: live === 'live' && !gesture && !requests.some((prior) => prior.held && prior.outcome === 'pending'),
    };
    requests.push(request);
    heldNext = !!options.held;
    const before = ledger.snapshot();
    const historyBefore = hook.result.current.store.history;
    act(() => {
      hook.result.current.layers
        .createLayerFromBitmap({ bitmap: source as ImageBitmap, name: 'Appended ' + requests.length, pos: box })
        .then(
          (done) => {
            request.outcome = done ? 'true' : 'false';
          },
          () => {
            request.outcome = 'rejected';
          }
        );
    });
    heldNext = false;
    return { request, before, historyBefore };
  };

  const everyCopyOnce = () => copies.every((copy) => copy.close.mock.calls.length <= 1);
  const scanPublished = () => {
    const state = hook.result.current.store.getCurrentState();
    for (const layer of Object.values(state.layers)) {
      if (copies.includes(layer.bitmap as Bitmap)) everPublished.add(layer.bitmap as Bitmap);
    }
    for (const entry of state.history) {
      const bitmap = (entry as { layerSource?: { bitmap?: unknown } }).layerSource?.bitmap;
      if (copies.includes(bitmap as Bitmap)) everPublished.add(bitmap as Bitmap);
    }
  };
  const audit = (step: string) => {
    ledger.assertConsistent();
    scanPublished();
    const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
    const inFlight = requests.filter((request) => request.copy && request.outcome === 'pending' && request.held);
    const openCopies = [...everPublished].filter((copy) => copy.close.mock.calls.length === 0);
    const where = `seed ${seed}, budget ${budget}, after ${step}`;
    expect({ reserved: unmaterializedBytes + headroomBytes }, where).toEqual({ reserved: inFlight.length * PEAK });
    expect({ live: liveBytes }, where).toEqual({ live: openCopies.length * COPY });
    expect(everyCopyOnce(), where + ': a copy was closed twice').toBe(true);
    for (const event of closeEvents) {
      expect(
        event.chargedLiveBytes,
        where + ': a charge was returned before its copy was closed'
      ).toBeGreaterThanOrEqual(everPublished.has(event.copy) ? COPY : 0);
    }
  };

  const ops = Array.from({ length: 6 + Math.floor(next() * 9) }, () => pick(OPS));
  const trail: string[] = [];
  const run = async (op: Op) => {
    trail.push(op);
    if (op === 'append' || op === 'appendHeld') {
      const { request, before, historyBefore } = append(
        surface('#' + (0x100000 + requests.length * 0x1111).toString(16)),
        {
          held: op === 'appendHeld',
        }
      );
      await flush();
      if (request.outcome === 'false' && !request.copy) {
        // A refusal (or a document that cannot take it) changes nothing.
        expect(ledger.snapshot()).toEqual(before);
        expect(hook.result.current.store.history).toBe(historyBefore);
      }
      if (request.mayAdmit && !failNext) {
        // Admitted exactly when it fits.
        expect(!!request.copy, `seed ${seed}: admitted ${!!request.copy}, fitted ${request.fitted}`).toBe(
          request.fitted
        );
      }
      if (!request.mayAdmit) expect(request.copy).toBeNull();
    } else if (op === 'borrowed') {
      const decoded = snapshotOf(surface('#abcdef'), () => {});
      const { request, before } = append(decoded, { borrowed: true });
      await flush();
      if (request.mayAdmit) expect(request.outcome).toBe('true');
      expect(request.copy).toBeNull();
      // Charges nothing of its own. Publishing after an undo may discard the redo tail, which returns those copies.
      const after = ledger.snapshot();
      expect(after.unmaterializedBytes + after.headroomBytes).toBe(before.unmaterializedBytes + before.headroomBytes);
      expect(after.liveBytes).toBeLessThanOrEqual(before.liveBytes);
      expect(decoded.close).not.toHaveBeenCalled();
    } else if (op === 'unmeasurable') {
      const { request, before } = append({ width: 0, height: 2 });
      await flush();
      expect(request.outcome).toBe('false');
      expect(ledger.snapshot()).toEqual(before);
    } else if (op === 'settle') {
      const index = releasers.findIndex((entry) => entry.request.outcome === 'pending');
      if (index < 0) return;
      const target = releasers.splice(Math.floor(next() * releasers.length) % releasers.length, 1)[0]!;
      await act(async () => {
        target.resolve();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      });
    } else if (op === 'failAllocation') {
      failNext = true;
      const { request, before } = append(surface('#00ff00'));
      await flush();
      failNext = false;
      if (request.mayAdmit && request.fitted) expect(request.outcome).toBe('rejected');
      if (request.outcome === 'rejected') expect(ledger.snapshot()).toEqual(before);
    } else if (op === 'undo' || op === 'redo') {
      if (gesture || live !== 'live') return;
      await act(async () => {
        await (op === 'undo' ? hook.result.current.history.undo() : hook.result.current.history.redo());
      });
    } else if (op === 'edit') {
      if (gesture || live !== 'live') return;
      vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => [
        surface('#00ff00', 4, 4),
      ]) as never);
      act(() => {
        hook.result.current.layers.tempUpdateLayer({
          id: 'background',
          toolArgs: { toolName: 'brush', lineWidth: 1 } as ToolArgs,
        });
      });
      act(() => {
        hook.result.current.layers.commitDirtyTool();
      });
    } else if (op === 'gestureOpen') {
      if (!gesture) gesture = claimDocumentGesture('paint-stroke', 1);
    } else if (op === 'gestureClose') {
      if (gesture) {
        releaseDocumentGesture('paint-stroke', 1);
        gesture = false;
      }
    } else if (op === 'faultBefore' || op === 'faultAfter') {
      // The next settle's own dispatch throws on one side of the store taking it.
      dispatchFault.when = op === 'faultBefore' ? 'before' : 'after';
      const index = releasers.findIndex((entry) => entry.request.outcome === 'pending');
      if (index >= 0) {
        const target = releasers.splice(index, 1)[0]!;
        await act(async () => {
          target.resolve();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        });
      }
      dispatchFault.when = null;
    } else if (op === 'detour') {
      if (gesture || live !== 'live') return;
      const outgoing = hook.result.current.store.getCurrentState();
      act(() => {
        hook.result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: {
            documentId: id + '-aside',
            history: [],
            historyIndex: -1,
            retainOutgoing: true,
            updates: { hasImage: true },
          },
        });
      });
      // A raw retaining replacement has no accepted Workspace transaction and must not manufacture a parked document.
      expect(hook.result.current.store.getCurrentState()).toBe(outgoing);
      audit('refused retaining detour');
    }
  };

  return {
    id,
    ledger,
    requests,
    copies,
    async play() {
      for (const op of ops) {
        await run(op);
        audit(trail.join(' > '));
      }
      if (gesture) {
        releaseDocumentGesture('paint-stroke', 1);
        gesture = false;
      }
      const ending = pick(ENDINGS);
      trail.push('END:' + ending);
      if (ending === 'replaced') {
        act(() =>
          hook.result.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: { documentId: id + '-new', history: [], historyIndex: -1, updates: { hasImage: true } },
          })
        );
        ids.push(id + '-new');
        live = 'gone';
      } else if (ending === 'retainingBypass') {
        const before = hook.result.current.store.getCurrentState();
        act(() =>
          hook.result.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: id + '-new',
              history: [],
              historyIndex: -1,
              retainOutgoing: true,
              updates: { hasImage: true },
            },
          })
        );
        expect(hook.result.current.store.getCurrentState()).toBe(before);
      } else if (ending === 'parked') {
        act(() => hook.result.current.internalDispatch({ type: 'PARK_LIVE_DOCUMENT' }));
        live = 'parked';
      } else if (ending === 'closed') {
        act(() => hook.result.current.internalDispatch({ type: 'CLOSE_LIVE_DOCUMENT' }));
        live = 'closed';
      } else if (ending === 'resetSameId') {
        act(() =>
          hook.result.current.dispatch({
            type: 'REPLACE_DOCUMENT',
            payload: {
              documentId: id,
              history: [],
              historyIndex: -1,
              updates: { layers: {}, activeLayerId: null, hasImage: true },
            },
          })
        );
        live = 'gone';
      }
      audit('ending ' + ending);
      // Whatever is still held lands after the document left: it must close its own copy and give its charge back.
      for (const entry of releasers.splice(0)) {
        await act(async () => {
          entry.resolve();
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          });
        });
        audit('late settle after ' + ending);
      }
      hook.unmount();
      for (const documentId of ids) getAssetRegistry().disposeDocument(documentId);
    },
    finish() {
      ledger.assertConsistent();
      const where = `seed ${seed}, budget ${budget}, ${trail.join(' > ')}`;
      expect(ledger.snapshot().liveBytes, where).toBe(0);
      expect(ledger.snapshot().unmaterializedBytes + ledger.snapshot().headroomBytes, where).toBe(0);
      expect(
        copies.map((copy) => copy.close.mock.calls.length),
        where
      ).toEqual(copies.map(() => 1));
      expect(
        requests.filter((request) => request.outcome === 'pending'),
        where
      ).toEqual([]);
    },
  };
}

describe("append admission: the ledger across an append's whole life (PEWORK-1443)", () => {
  it.each(Array.from({ length: 60 }, (_unused, index) => 1443 + index))(
    'returns to nothing on every path, seed %i',
    async (seed) => {
      const script = runScript(seed);
      await script.play();
      script.finish();
    }
  );
});

// Keep the unused-import linter honest about the helper types used only for documentation.
export type { ReactNode };
