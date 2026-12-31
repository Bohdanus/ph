/**
 * Review additions for append admission (PEWORK-1443): cases the shipped tests leave open.
 *
 * Goes in src/contexts/__tests__/ beside layer-materialization-peak.test.tsx. No registration is needed: it is under src/.
 *
 * - a cropped document: Layer via Copy asks for the size of the copy in canvas space, so it refuses before the draft is
 *   discarded when the copy does not fit, and does not when the document-space rectangle would have been smaller;
 * - nothing awaits between Layer via Copy's question and the append's own admission, so no other append takes the room
 *   in between;
 * - a refusal reported for one history position is not carried over a step made from another;
 * - a source that is not square is charged for both sides;
 * - the order of effects: reserve, then flush the dirty tool, then allocate the copy;
 * - the gate is inactive, and an append and Layer via Copy behave as before, with no policy and with one that is not
 *   marked qualified.
 */
import { act, renderHook, screen } from '@testing-library/react';
import { useLayoutEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { getAssetRegistry } from '../asset-registry.ts';
import { createLayerSource } from '../layer-utils.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { setExportMemoryPolicy } from '../export-memory-gate.ts';
import { pageView } from '../open-physical-scope.ts';
import { useSelectionClipboard } from '../useSelectionClipboard.ts';
import { useFilterGallery } from '../../hooks/useFilterGallery.ts';
import { commandStatusScope, useCommandStatus } from '../../hooks/command-status-store.ts';
import { createCommittedRectangleSelection } from '../../util/selection.ts';
import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import Footer from '../../components/Footer/Footer.tsx';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import type { ToolArgs } from '../tool-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';

// Every action the append's own dispatch sends, in order, so the order of effects can be read.
const effects = vi.hoisted(() => [] as string[]);
vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: (() => {
      const [store, dispatch] = actual.useStore();
      const recording: typeof dispatch = (action) => {
        effects.push(action.type);
        dispatch(action);
      };
      return [store, recording] as unknown as ReturnType<typeof actual.useStore>;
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

function surface(color: string, width = 2, height = 2) {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return canvas;
}
function snapshot(source: unknown): Bitmap {
  const image = readPixelSource(source);
  if (!image) throw new Error('Expected pixel-bearing source');
  const bytes = new Uint8ClampedArray(image.data);
  return {
    width: image.width,
    height: image.height,
    pixels: bytes,
    close: vi.fn(() => bytes.fill(0)),
  } as unknown as Bitmap;
}
function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), status: useCommandStatus() };
}

type Probes = { gallery: ReturnType<typeof useFilterGallery>; clipboard: ReturnType<typeof useSelectionClipboard> };
function setup(id: string, options: { cropped?: boolean; probes?: Probes; footer?: boolean } = {}) {
  const activeFrame = options.cropped ? { x: 1, y: 1, width: 2, height: 2 } : frame;
  const activeSize = { width: activeFrame.width, height: activeFrame.height };
  const original = snapshot(surface('#123456', 4, 4));
  const background = createLayerSource({
    layerId: 'background',
    layers: {},
    source: { kind: 'image', bitmap: original, name: 'Background', isBedrock: true, size },
  });
  const { probes } = options;
  const Probe = () => {
    const gallery = useFilterGallery({ gpuAvailable: () => true, gpuMaxSide: () => 4096 });
    const clipboard = useSelectionClipboard();
    useLayoutEffect(() => {
      if (probes) Object.assign(probes, { gallery, clipboard });
    });
    return null;
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <StoreProvider>
      {children}
      {probes ? <Probe /> : null}
      {options.footer === false ? null : <Footer />}
    </StoreProvider>
  );
  const hook = renderHook(useHarness, { wrapper });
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
            documentSource: { layers: { [background.id]: background }, size: activeSize, frame: activeFrame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers: { [background.id]: background },
          activeLayerId: background.id,
          totalSize: activeSize,
          documentFrame: activeFrame,
          hasImage: true,
        },
      },
    });
  });
  const pending: { source: unknown; bitmap: Bitmap; release: () => void }[] = [];
  const created: Bitmap[] = [];
  let hold: (source: unknown) => boolean = () => false;
  const create = vi.fn(async (input: unknown) => {
    effects.push('allocate');
    const bitmap = snapshot(input);
    created.push(bitmap);
    if (hold(input)) {
      return await new Promise<Bitmap>((resolve) => {
        pending.push({ source: input, bitmap, release: () => resolve(bitmap) });
      });
    }
    return bitmap;
  });
  vi.stubGlobal('createImageBitmap', create);
  return {
    ...hook,
    pending,
    created,
    create,
    setHold: (predicate: (source: unknown) => boolean) => {
      hold = predicate;
    },
  };
}
type Harness = ReturnType<typeof setup>;

const footerCode = () => screen.queryByTestId('footer-command-status')?.getAttribute('data-code') ?? null;
const append = (harness: Harness, bitmap: unknown, name = 'Appended') => {
  let request!: Promise<boolean>;
  act(() => {
    request = harness.result.current.layers.createLayerFromBitmap({ bitmap: bitmap as ImageBitmap, name, pos: box });
  });
  return request;
};
function installLedger(budgetBytes: number, qualified = true) {
  const ledger = new WorkspaceMemoryLedger(budgetBytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified });
  return ledger;
}
const used = (ledger: WorkspaceMemoryLedger) => {
  ledger.assertConsistent();
  const { liveBytes, unmaterializedBytes, headroomBytes } = ledger.snapshot();
  return { live: liveBytes, pending: unmaterializedBytes + headroomBytes };
};
const stagePreview = (harness: Harness) => {
  vi.spyOn(toolProcessors.brush, 'imageProcessor').mockImplementation((() => () => [
    surface('#00ff00', 4, 4),
  ]) as never);
  act(() => {
    harness.result.current.layers.tempUpdateLayer({
      id: 'background',
      toolArgs: { toolName: 'brush', lineWidth: 1 } as ToolArgs,
    });
  });
};
const done = (harness: Harness, ...ids: string[]) => {
  harness.unmount();
  for (const id of ids) getAssetRegistry().disposeDocument(id);
};

describe.each([true, false])('exact appended backing with qualified memory policy=%s (PEWORK-1940)', (qualified) => {
  async function expectRefused(harness: Harness, input: OffscreenCanvas, output: Bitmap, reason: RegExp) {
    const before = harness.result.current.store.getCurrentState();
    harness.create.mockResolvedValueOnce(output);
    await act(async () => {
      await expect(append(harness, input)).rejects.toThrow(reason);
    });
    const after = harness.result.current.store.getCurrentState();
    expect(harness.create).toHaveBeenCalledOnce();
    expect(harness.create.mock.calls[0]?.[0]).toBe(input);
    expect(after.layers).toBe(before.layers);
    expect(after.history).toBe(before.history);
    expect(after).toMatchObject({
      activeLayerId: before.activeLayerId,
      documentId: before.documentId,
      documentRevision: before.documentRevision,
      historyIndex: before.historyIndex,
      branchRevision: before.branchRevision,
      hasUnsavedChanges: before.hasUnsavedChanges,
    });
    expect(pageView().heavyHeld()).toBe(false);
    expect(pageView().hasUnsettledMemory()).toBe(false);
  }

  it('refuses a registry-owned result without closing it or borrowing its charge', async () => {
    const ledger = qualified ? installLedger(128) : null;
    const id = `append-aliased-result-${qualified}`;
    const foreignId = `${id}-parked`;
    const harness = setup(id, { footer: false });
    const registry = getAssetRegistry();
    const foreign = snapshot(surface('#ff0000'));
    registry.registerBaseline(foreignId, foreign, { ownership: 'adopt' });
    const foreignCharge = ledger?.adopt(foreign, COPY);
    const holding = () => registry.censusHoldings().assets.find((asset) => asset.bitmap === foreign);
    try {
      try {
        expect(holding()?.retainCount).toBe(1);
        await expectRefused(harness, surface('#00ff00'), foreign, /aliases/);
      } finally {
        done(harness, id);
      }
      expect(foreign.close).not.toHaveBeenCalled();
      expect([...foreign.pixels.slice(0, 4)]).toEqual([255, 0, 0, 255]);
      expect(holding()?.retainCount).toBe(1);
      if (ledger) expect(used(ledger)).toEqual({ live: COPY, pending: 0 });
    } finally {
      foreignCharge?.release();
      registry.disposeDocument(foreignId);
    }
  });

  it.each([
    { reason: 'larger', width: 4, height: 4 },
    { reason: 'transposed with the same byte count', width: 4, height: 2 },
  ])('retires a fresh result that is $reason before publishing', async ({ width, height }) => {
    const ledger = qualified ? installLedger(128) : null;
    const id = `append-result-${width}-${height}-${qualified}`;
    const harness = setup(id, { footer: false });
    const input = surface('#00ff00', 2, 4);
    const malformed = snapshot(surface('#00ff00', width, height));
    try {
      await expectRefused(harness, input, malformed, /dimensions do not match the reserved backing/);
      expect(malformed.close).toHaveBeenCalledOnce();
      if (ledger) expect(used(ledger)).toEqual({ live: 0, pending: 0 });

      const history = harness.result.current.store.getCurrentState().history;
      const fresh = snapshot(input);
      harness.create.mockResolvedValueOnce(fresh);
      await act(async () => {
        await expect(append(harness, input, 'Fresh exact copy')).resolves.toBe(true);
      });
      const live = harness.result.current.store.getCurrentState();
      expect(live.history).toHaveLength(history.length + 1);
      expect(live.activeLayerId).toBe(live.history.at(-1)?.layerId);
      const accepted = live.activeLayerId ? live.layers[live.activeLayerId] : undefined;
      expect(accepted?.source?.kind).toBe('image');
      expect(accepted?.source?.kind === 'image' && accepted.source.bitmap).toBe(fresh);
      expect(fresh.close).not.toHaveBeenCalled();
    } finally {
      done(harness, id);
    }
    expect(malformed.close).toHaveBeenCalledOnce();
  });
});

beforeEach(() => {
  effects.length = 0;
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
});
afterEach(() => {
  setExportMemoryPolicy(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A Filter Gallery draft over the background, and a selection over the whole visible frame. */
function stageDraftAndSelection(
  harness: Harness,
  probes: Probes,
  rect: { x1: number; y1: number; x2: number; y2: number }
) {
  vi.spyOn(toolProcessors.filter, 'imageProcessor').mockImplementation((() => () => [
    surface('#00ff00', 4, 4),
  ]) as never);
  act(() => {
    const composite = document.createElement('canvas');
    composite.width = 2;
    composite.height = 2;
    harness.result.current.store.canvasRef.current = composite;
    harness.result.current.dispatch({
      type: 'COMMIT_SELECTION',
      payload: createCommittedRectangleSelection({ id: 'selection', rect, imageSize: size })!,
    });
  });
  act(() => {
    expect(
      probes.gallery.previewStack({ version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] })
    ).toEqual({ ok: true });
  });
  const [draft] = Object.values(harness.result.current.store.previewLayers.current);
  expect(draft).toBeDefined();
  return draft;
}

describe('Layer via Copy on a cropped document (PEWORK-1443)', () => {
  it('asks for the size of the copy it will make, and refuses before it discards the draft', async () => {
    const id = 'pe1443-review-cropped';
    const short = installLedger(PEAK - 1);
    const probes = {} as Probes;
    const harness = setup(id, { cropped: true, probes });
    try {
      // The visible frame is the 2x2 at (1, 1) of the document: the selection covers all of it.
      const draft = stageDraftAndSelection(harness, probes, { x1: 1, y1: 1, x2: 3, y2: 3 });
      const calls = harness.create.mock.calls.length;
      await act(async () => {
        expect(await probes.clipboard.layerViaCopy()).toBe(false);
      });
      // Refused by the probe, not by the append after the discard.
      expect(Object.values(harness.result.current.store.previewLayers.current)).toEqual([draft]);
      expect(harness.create.mock.calls).toHaveLength(calls);
      expect(used(short)).toEqual({ live: 0, pending: 0 });
      expect(footerCode()).toBe('over-memory-budget');

      setExportMemoryPolicy(null);
      const roomy = installLedger(PEAK);
      await act(async () => {
        expect(await probes.clipboard.layerViaCopy()).toBe(true);
      });
      expect(harness.result.current.store.previewLayers.current).toEqual({});
      expect(used(roomy)).toEqual({ live: COPY, pending: 0 });
      const layers = Object.values(harness.result.current.store.layers);
      expect(layers).toHaveLength(2);
      expect(readPixelSource(layers[1]!.bitmap)).toMatchObject({ width: 2, height: 2 });
    } finally {
      done(harness, id);
    }
  });
});

describe('append admission: what happens between the question and the answer (PEWORK-1443)', () => {
  it("lets nothing else take the room between Layer via Copy's question and its own admission", async () => {
    const id = 'pe1443-review-no-gap';
    const ledger = installLedger(PEAK);
    const probes = {} as Probes;
    const harness = setup(id, { probes });
    try {
      const draft = stageDraftAndSelection(harness, probes, { x1: 0, y1: 0, x2: 2, y2: 2 });
      expect(draft).toBeDefined();
      let viaCopy!: Promise<boolean>;
      let other!: Promise<boolean>;
      await act(async () => {
        // Both start in one turn: whatever Layer via Copy was told, the other cannot have changed before it asks again.
        viaCopy = probes.clipboard.layerViaCopy();
        other = harness.result.current.layers.createLayerFromBitmap({
          bitmap: surface('#0000ff') as unknown as ImageBitmap,
          name: 'Other',
          pos: box,
        });
        expect(await viaCopy).toBe(true);
        expect(await other).toBe(false);
      });
      expect(used(ledger)).toEqual({ live: COPY, pending: 0 });
      expect(footerCode()).toBe('over-memory-budget');
      expect(Object.values(harness.result.current.store.layers).map((layer) => layer.name)).toHaveLength(2);
    } finally {
      done(harness, id);
    }
  });

  it('puts the reserve before the flush of a dirty tool and the flush before the copy is allocated', async () => {
    const id = 'pe1443-review-order';
    const ledger = installLedger(PEAK);
    const reserve = vi.spyOn(ledger, 'tryReserve');
    reserve.mockImplementation(((...args: Parameters<typeof ledger.tryReserve>) => {
      effects.push('reserve');
      return WorkspaceMemoryLedger.prototype.tryReserve.apply(ledger, args);
    }) as typeof ledger.tryReserve);
    const harness = setup(id);
    try {
      stagePreview(harness);
      effects.length = 0;
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        expect(await request).toBe(true);
      });
      const trail = effects.filter((effect) => ['reserve', 'COMMIT_DOCUMENT_EDIT', 'allocate'].includes(effect));
      // The reserve is the first thing done; the dirty tool's own commit follows it; the copy is the last thing allocated
      // and is committed after it.
      expect(trail[0]).toBe('reserve');
      expect(trail.filter((effect) => effect === 'reserve')).toHaveLength(1);
      const flush = trail.indexOf('COMMIT_DOCUMENT_EDIT');
      expect(flush).toBeGreaterThan(0);
      expect(trail.lastIndexOf('allocate')).toBeGreaterThan(flush);
      expect(trail.at(-1)).toBe('COMMIT_DOCUMENT_EDIT');
    } finally {
      done(harness, id);
    }
  });

  it('leaves a refusal where it was reported when the append in flight publishes a step made from another position', async () => {
    const id = 'pe1443-review-carry-scope';
    installLedger(PEAK);
    // No footer: nothing retires the reason when the position moves, so only the carry decides where it ends up.
    const harness = setup(id, { footer: false });
    const red = surface('#ff0000');
    try {
      harness.setHold((source) => source === red);
      const first = append(harness, red);
      stagePreview(harness);
      const reported = commandStatusScope(harness.result.current.store.getCurrentState());
      const refused = append(harness, surface('#0000ff'), 'Refused');
      await act(async () => {
        expect(await refused).toBe(false);
      });
      expect(harness.result.current.status).toMatchObject({ scope: reported, refusal: { code: 'over-memory-budget' } });
      act(() => {
        harness.result.current.layers.commitDirtyTool();
      });
      expect(commandStatusScope(harness.result.current.store.getCurrentState())).not.toBe(reported);
      await act(async () => {
        harness.pending[0]!.release();
        expect(await first).toBe(true);
      });
      // The append in flight was made from the later position, so the reason is not carried over its step.
      expect(harness.result.current.status).toMatchObject({ scope: reported });
    } finally {
      done(harness, id);
    }
  });

  it('carries a refusal over the step of the append it was refused behind', async () => {
    const id = 'pe1443-review-carry-same-scope';
    installLedger(PEAK);
    const harness = setup(id, { footer: false });
    const red = surface('#ff0000');
    try {
      harness.setHold((source) => source === red);
      const first = append(harness, red);
      const reported = commandStatusScope(harness.result.current.store.getCurrentState());
      const refused = append(harness, surface('#0000ff'), 'Refused');
      await act(async () => {
        expect(await refused).toBe(false);
        harness.pending[0]!.release();
        expect(await first).toBe(true);
      });
      const after = commandStatusScope(harness.result.current.store.getCurrentState());
      expect(after).not.toBe(reported);
      expect(harness.result.current.status).toMatchObject({ scope: after, refusal: { code: 'over-memory-budget' } });
    } finally {
      done(harness, id);
    }
  });
});

describe('append admission: charge for a source that is not square (PEWORK-1443)', () => {
  it.each([
    ['a wide source', 4, 2],
    ['a tall source', 2, 4],
  ])('charges both sides of %s', async (_name, width, height) => {
    const id = `pe1443-review-${width}x${height}`;
    const peak = 2 * (width * height * 4);
    const ledger = installLedger(peak);
    const harness = setup(id);
    try {
      const request = append(harness, surface('#ff0000', width, height));
      await act(async () => {
        expect(await request).toBe(true);
      });
      expect(used(ledger)).toEqual({ live: width * height * 4, pending: 0 });
      expect(footerCode()).toBeNull();
      act(() => {
        harness.result.current.dispatch({
          type: 'REPLACE_DOCUMENT',
          payload: { documentId: id + '-new', history: [], historyIndex: -1, updates: { hasImage: true } },
        });
      });
      expect(used(ledger)).toEqual({ live: 0, pending: 0 });

      setExportMemoryPolicy(null);
      const short = installLedger(peak - 1);
      const refused = append(harness, surface('#00ff00', width, height));
      await act(async () => {
        expect(await refused).toBe(false);
      });
      expect(used(short)).toEqual({ live: 0, pending: 0 });
    } finally {
      done(harness, id, id + '-new');
    }
  });
});

describe('append admission: the gate is inactive unless a qualified policy is installed (PEWORK-1443)', () => {
  it.each([
    ['no policy', null],
    ['a policy that is not qualified', false as boolean | undefined],
    ['a policy that does not say', undefined],
  ])('appends and copies a selection as before with %s', async (name, qualified) => {
    const id = 'pe1443-review-inactive-' + name.replaceAll(' ', '-');
    let ledger: WorkspaceMemoryLedger | null = null;
    if (qualified !== null) {
      ledger = new WorkspaceMemoryLedger(0);
      setExportMemoryPolicy({
        ledger,
        canvasCopies: 1,
        encoderCopies: 0,
        ...(qualified === undefined ? {} : { qualified }),
      });
    }
    const reserve = ledger ? vi.spyOn(ledger, 'tryReserve') : null;
    const probes = {} as Probes;
    const harness = setup(id, { probes });
    try {
      const request = append(harness, surface('#ff0000'));
      await act(async () => {
        expect(await request).toBe(true);
      });
      expect(harness.create).toHaveBeenCalledTimes(1);
      expect(footerCode()).toBeNull();

      const draft = stageDraftAndSelection(harness, probes, { x1: 0, y1: 0, x2: 2, y2: 2 });
      expect(draft).toBeDefined();
      await act(async () => {
        expect(await probes.clipboard.layerViaCopy()).toBe(true);
      });
      expect(harness.result.current.store.previewLayers.current).toEqual({});
      expect(Object.keys(harness.result.current.store.layers)).toHaveLength(3);
      expect(footerCode()).toBeNull();
      if (ledger) {
        expect(reserve).not.toHaveBeenCalled();
        expect(used(ledger)).toEqual({ live: 0, pending: 0 });
      }
      const appended = harness.created[0]!;
      expect(appended.close).not.toHaveBeenCalled();
      harness.unmount();
      expect(appended.close).toHaveBeenCalledTimes(1);
    } finally {
      done(harness, id);
    }
  });
});
