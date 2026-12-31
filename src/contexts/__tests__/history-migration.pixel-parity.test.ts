import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

import { AssetRegistry } from '../asset-registry.ts';
import { composeDurableDocument, type DurableComposite } from '../durable-compositor.ts';
import { pageView } from '../open-physical-scope.ts';
import { replayDurableAtCursor, type DurableReplayResult } from '../durable-replay.ts';
import { durableExportRecords, renderExportCanvas } from '../export-canvas.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { createLayerSource } from '../layer-utils.ts';
import type { HistoryItem } from '../history-types.ts';
import type { LayersRecord } from '../layer-types.ts';
import { durablePresentationIsRendererIdentical } from '../StoreContext.tsx';
import { durableEntryTitle } from '../history-provenance.ts';
import { selectHistoryPanelProjection, useHistory } from '../useHistory.ts';
import { overrideCanvasFilterSupport } from '../../util/canvas-filter.ts';
import { applyCurvesLuts, buildCurvesLuts } from '../../util/curves-adjust.ts';
import { HIDE_LAYER_ACTION, RENAME_LAYER_ACTION, SHOW_LAYER_ACTION } from '../../util/constants.ts';
import {
  installPixelCanvasElement,
  pixelHtmlCanvasContexts,
  filterAssignments,
  PixelContext as PixelContextClass,
  resetFilterAssignments,
  readPixelSource,
  resetUnresolvableDraws,
  stubPixelOffscreenCanvas,
  type PixelContext,
  unresolvableDraws,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  parityFrame,
  paritySize,
  curvesArgs,
  historyItem,
  layerA,
  rasterProcessorScenarios,
  rasterScenarioLayerPos,
  replayParityScenarios,
  type ReplayParityScenario,
} from './history-replay.scenarios.ts';

/**
 * # The pixel differential — the load-bearing gate for the history cutover
 *
 * `history-replay.parity.test.ts` proves the two replay MODELS agree on ids, orders, names,
 * booleans and kind labels. It cannot see a colour: it normalises both sides away from pixels
 * and it stubs `applyRasterTool` to identity, so the whole raster half of both authorities is
 * outside its reach. This file is the other half — the same thirteen scenarios at the same cursors
 * plus a fourteenth carrying a real raster processor, compared as BYTES.
 *
 * ## WHAT IS COMPARED, PER (SCENARIO, CURSOR)
 *
 * 1. **Runtime.** The legacy presentation `useHistory()` publishes to the visible canvas through
 *    `drawLayersToCanvas()`, against the durable composition `composeDurableDocument()` builds
 *    from `materializeDocument()`. Both are document-frame sized, so they are compared as one
 *    raster.
 * 2. **Export.** `renderExportCanvas()` on the legacy replay, against `renderExportCanvas()` on
 *    records built from the DURABLE side alone — `pos` from `materialized.bounds`, visibility,
 *    opacity, blend mode and order from the durable replay layer's own snapshot, `operations`
 *    empty because the retained presentation is already baked into the bitmap, and size and frame
 *    from the durable replay. An earlier version mounted durable bitmaps into the LEGACY records
 *    instead, and that axis could not fail: the only durable input was a `tmpCanvas` swap, every
 *    other field was the legacy value on both sides, and the accept predicate required
 *    `isEqual(bounds, existing.pos)` — so the bitmap was byte-identical to the legacy record's own
 *    and a 7px durable misplacement left this axis at zero differing bytes. `durableExportRecords()`
 *    is the rewrite, and it no longer depends on which layers
 *    `durablePresentationIsRendererIdentical()` happens to accept.
 *
 * Byte equality, with NO tolerance anywhere. A per-channel epsilon is how a wrong pixel survives
 * a green suite, and this file's whole purpose is to be the place that cannot be green by
 * admitting the wrong colour.
 *
 * ## WHAT IS REAL
 *
 * `useHistory()` is the production hook, not a re-implementation of it, so the legacy side runs
 * the real `replayHistory()`, the real `createLayerSource()`, and the real `applyRasterTool()`
 * closure — `stageProcessorInput()`, `findToolProcessor()`, `operationsRetainedAfterBake()` — that
 * `useHistory.ts` hands the replay. The durable side runs a real `AssetRegistry` (explicit, per
 * document, never the module singleton), the real `toolProcessors`, and the real materializer and
 * compositor. `src/test/setup.ts`'s `createImageBitmap` polyfill is DISABLED for this file: it
 * returns a carrier with `width`, `height` and `close` and no pixels, so with it in place
 * `toOwnedBitmap()` would hand every comparison a colourless bitmap and every axis would pass
 * against nothing. Without it `toOwnedBitmap()` returns the surface itself, which carries pixels.
 *
 * ## WHAT IS NOT REAL, AND THE PINS THAT SAY SO
 *
 * jsdom has no filter pipeline and no glyph rasteriser, so `PixelContext` records `ctx.filter`
 * and every path call without applying them. A comparison across either is a tautology, so those
 * scenarios carry an `it.fails` whose assertion is the thing jsdom cannot do. Every OTHER
 * mismatch — anything not named in one of those pins — is a hard failure.
 *
 * ## THE HISTORY-PANEL AXIS HAS AN EXPLICIT FALLBACK
 *
 * RQ-4 names history-panel state, so `selectHistoryPanelProjection()` compares the durable
 * provenance title and enabled state with the complete legacy projection. Durable rows are admitted
 * only for a one-to-one title/state match; timelines with a baseline row or any mismatch stay on the
 * complete legacy projection rather than mixing authorities.
 */

// --- the store `useHistory()` reads -------------------------------------------------------------------

const replayAttemptCounter = vi.hoisted(() => ({ value: 0 }));

const storeStateMock = vi.hoisted(() => ({
  canvasRef: { current: null as HTMLCanvasElement | null },
  history: [] as HistoryItem[],
  historyIndex: -1,
  layers: {} as LayersRecord,
  deletedLayers: {},
  activeLayerId: null as string | null,
  totalSize: { width: 400, height: 300 },
  documentFrame: null as { x: number; y: number; width: number; height: number } | null,
  branchRevision: 0,
  beginHistoryReplayPresentation: vi.fn(() => ++replayAttemptCounter.value),
  clearPreviewLayers: vi.fn(),
}));

const dispatchMock = vi.hoisted(() => vi.fn());

// `importOriginal` rather than a replacement: `durablePresentationIsRendererIdentical()` is
// exported from this module and is the mount's own accept/refuse rule. A replacement module
// would delete it and leave this file re-deriving the rule the mount uses, which is the one
// thing the mount axis must not do. Only `useStore` is replaced.
vi.mock('../StoreContext.tsx', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../StoreContext.tsx')>()),
  useStore: () => [storeStateMock, dispatchMock],
}));

// --- exact comparison ----------------------------------------------------------------------------------

type Raster = { data: Uint8ClampedArray; width: number; height: number };

type RasterDifference = {
  /** False when the two rasters are not the same shape at all, which is never a tolerance question. */
  comparable: boolean;
  extent: string;
  differing: number;
  firstIndex: number;
};

const compareRasters = (left: Raster, right: Raster): RasterDifference => {
  const extent = `${left.width}x${left.height} against ${right.width}x${right.height}`;
  if (left.width !== right.width || left.height !== right.height) {
    return { comparable: false, extent, differing: -1, firstIndex: -1 };
  }
  let differing = 0;
  let firstIndex = -1;
  for (let index = 0; index < left.data.length; index += 1) {
    if (left.data[index] === right.data[index]) continue;
    differing += 1;
    if (firstIndex < 0) firstIndex = index;
  }
  return { comparable: true, extent, differing, firstIndex };
};

const channelOf = (raster: Raster, index: number) => raster.data[index];
const tupleAt = (raster: Raster, index: number) =>
  [raster.data[index], raster.data[index + 1], raster.data[index + 2], raster.data[index + 3]] as const;

/** Names the first differing BYTE as a pixel coordinate and two RGBA tuples, so a failure is readable. */
const describeDifference = (left: Raster, right: Raster, difference: RasterDifference): string => {
  if (!difference.comparable) return `extents differ: ${difference.extent}`;
  if (difference.firstIndex < 0) return 'rasters are byte-identical';
  const pixel = Math.floor(difference.firstIndex / 4);
  const channel = difference.firstIndex % 4;
  const x = pixel % left.width;
  const y = Math.floor(pixel / left.width);
  return (
    `first difference at (${x}, ${y}) channel ${channel}: ` +
    `${channelOf(left, difference.firstIndex)} against ${channelOf(right, difference.firstIndex)}; ` +
    `legacy rgba ${tupleAt(left, pixel * 4).join(',')} durable rgba ${tupleAt(right, pixel * 4).join(',')}; ` +
    `${difference.differing} of ${left.data.length} bytes differ (${difference.extent})`
  );
};

const assertIdentical = (left: Raster, right: Raster, what: string): void => {
  const difference = compareRasters(left, right);
  expect(difference.comparable, `${what}: extents differ — ${difference.extent}`).toBe(true);
  expect(difference.differing, `${what}: ${describeDifference(left, right, difference)}`).toBe(0);
};

const readContext = (context: PixelContext): Raster => ({
  data: new Uint8ClampedArray(context.pixels),
  width: context.width,
  height: context.height,
});

const readElement = (canvas: HTMLCanvasElement, what: string): Raster => {
  const context = pixelHtmlCanvasContexts.get(canvas);
  if (!context) throw new Error(`${what} produced a canvas with no pixel context; the pixel stub is not installed`);
  return readContext(context);
};

const readBitmap = (bitmap: unknown, what: string): Raster => {
  const raster = readPixelSource(bitmap);
  if (!raster) throw new Error(`${what} produced a bitmap carrying no pixels`);
  return raster;
};

// --- refusals ------------------------------------------------------------------------------------------

/** Every `console.error` since the last drain, as one string per call. */
let refusals: string[] = [];

const drainRefusals = (): string[] => refusals.splice(0, refusals.length);

// --- one scenario, one cursor -------------------------------------------------------------------------

type RenderedPair = {
  label: string;
  legacyRuntime: Raster;
  legacyExport: Raster;
  durableRuntime: Raster;
  durableExport: Raster;
  accepted: string[];
  declined: string[];
  filters: string[];
};

const mountDurablePresentation = (
  legacyLayers: LayersRecord,
  replay: DurableReplayResult,
  composite: DurableComposite
): { layers: LayersRecord; accepted: string[]; declined: string[] } => {
  const layers: LayersRecord = { ...legacyLayers };
  const accepted: string[] = [];
  const declined: string[] = [];
  for (const [layerId, materialized] of Object.entries(composite.layers)) {
    const existing = layers[layerId];
    const replayLayer = replay.layers[layerId];
    // `publishDurableNavigationPresentation()` refuses the whole composition when a layer is
    // absent from legacy replay; this file declines it instead and records why, so one missing
    // layer cannot hide the rest of the document's comparison.
    if (
      !existing ||
      !replayLayer ||
      !durablePresentationIsRendererIdentical(replayLayer, existing, materialized.bounds)
    ) {
      declined.push(layerId);
      continue;
    }
    layers[layerId] = { ...existing, tmpCanvas: materialized.bitmap };
    accepted.push(layerId);
  }
  return { layers, accepted, declined };
};

const renderPair = async (rawScenario: ReplayParityScenario, cursor: number): Promise<RenderedPair> => {
  const scenario: ReplayParityScenario = { ...rawScenario, history: withProductionBitmaps(rawScenario.history) };
  const label = `${scenario.name} at cursor ${cursor}`;
  storeStateMock.history = [...scenario.history];
  storeStateMock.historyIndex = scenario.history.length - 1;
  storeStateMock.totalSize = paritySize;
  storeStateMock.documentFrame = parityFrame;
  storeStateMock.activeLayerId = null;
  storeStateMock.deletedLayers = {};
  storeStateMock.branchRevision = 0;
  Object.assign(storeStateMock, {
    documentId: `pixel-parity-${scenario.name}`,
    documentRevision: 0,
    getCurrentState: () => storeStateMock,
  });
  const visibleCanvas = document.createElement('canvas');
  storeStateMock.canvasRef.current = visibleCanvas;
  dispatchMock.mockClear();
  dispatchMock.mockImplementation((rawAction: unknown) => {
    const action = rawAction as {
      type?: string;
      payload?: {
        updates?: Record<string, unknown>;
        timeline?: { entries: HistoryItem[]; cursor: number; branchRevision: number };
      };
    };
    if (action.type !== 'APPLY_HISTORY_REPLAY' || !action.payload?.timeline) return;
    const { entries, cursor: timelineCursor, branchRevision } = action.payload.timeline;
    Object.assign(storeStateMock, action.payload.updates, {
      history: [...entries],
      historyIndex: timelineCursor,
      branchRevision,
    });
  });

  const { result, unmount } = renderHook(() => useHistory());
  try {
    await result.current.resetHistoryTo(cursor);
  } finally {
    unmount();
  }

  const applied = dispatchMock.mock.calls
    .map(([action]) => action as { type?: string; payload?: { updates?: Record<string, unknown> } })
    .find((action) => action?.type === 'APPLY_HISTORY_REPLAY');
  if (!applied?.payload?.updates) {
    throw new Error(`${label} published no replay; console.error refusals: ${JSON.stringify(drainRefusals())}`);
  }
  const updates = applied.payload.updates as {
    layers: LayersRecord;
    totalSize: { width: number; height: number };
    documentFrame: { x: number; y: number; width: number; height: number };
  };

  const legacyRuntime = readElement(visibleCanvas, `legacy runtime for ${label}`);
  const legacyExportCanvas = renderExportCanvas(updates.layers, updates.totalSize, updates.documentFrame);
  const legacyExport = readElement(legacyExportCanvas, `legacy export for ${label}`);

  const documentId = `pixel-parity-${scenario.name}`;
  const assetRegistry = new AssetRegistry();
  let composite: DurableComposite | undefined;
  try {
    const converted = legacyHistoryToDurable(scenario.history, {
      documentId,
      registry: assetRegistry,
      initialSize: paritySize,
      initialFrame: parityFrame,
    });
    if (converted.diagnostics.length > 0) {
      throw new Error(`${label} did not convert cleanly: ${JSON.stringify(converted.diagnostics)}`);
    }
    const durableCursor = converted.legacyCursorToDurableCursor[cursor];
    if (typeof durableCursor !== 'number') throw new Error(`${label} legacy cursor ${cursor} did not map`);

    const replay = replayDurableAtCursor(converted.document, durableCursor);
    composite = await composeDurableDocument(replay, {
      documentId,
      baselineAssetGeneration: assetRegistry.getDocumentGeneration(documentId),
      operationSetRevision: converted.document.durableRevision,
      assetRegistry,
    });

    const durableRuntime = readBitmap(composite.bitmap, `durable composition for ${label}`);
    const mounted = mountDurablePresentation(updates.layers, replay, composite);
    const durableRecords = durableExportRecords(replay, composite);
    const durableExportCanvas = renderExportCanvas(durableRecords.layers, durableRecords.size, durableRecords.frame);
    const durableExport = readElement(durableExportCanvas, `durable export for ${label}`);

    // Every filter assignment the fixture saw, across EVERY canvas it created — not just the three
    // surfaces this file reads back. `drawLayersToCanvas()` composites into an internal staging canvas
    // and blits the result, so the target surfaces never receive a filter assignment themselves; a
    // collection that read only them was empty and made the pin below fail on its FIRST assertion.
    const filters = [...new Set(filterAssignments())].filter((filter) => filter !== 'none');

    return {
      label,
      legacyRuntime,
      legacyExport,
      durableRuntime,
      durableExport,
      accepted: mounted.accepted,
      declined: mounted.declined,
      filters,
    };
  } finally {
    // All four readbacks are independent byte snapshots. Release the actual composition before the next cursor owns the page.
    try {
      composite?.release();
    } finally {
      assetRegistry.shutdown();
    }
    expect(pageView().heavyHeld(), label + ': composition owner released').toBe(false);
    expect(pageView().hasUnsettledMemory(), label + ': physical composition settled').toBe(false);
  }
};

const allScenarios: readonly ReplayParityScenario[] = [...replayParityScenarios, ...rasterProcessorScenarios];

/**
 * Puts real pixels on a scenario's baseline layers, through the production creator.
 *
 * `runtimeLayer()` — the shared scenario helper — is a REPLAY-STATE record: it carries
 * `bitmap: null` and `tmpCanvas: null` because the logical differential compares ids, orders and
 * booleans and never reads a colour. Production baseline records are the opposite: the
 * `OPEN_DOCUMENT` entry carries layers that were rasterized when the document opened, so
 * `getLayerBitmap()` finds one and `drawLayerSource()` draws them. Without this, every scenario
 * renders an empty document and the axes compare two transparent rectangles.
 *
 * `createLayerSource()` also derives `name` and `order` from the layer set it is handed. Those
 * are replay STATE, which is the logical differential's subject and not this file's, so only the
 * two bitmap slots are taken from the created layer and every other field is the record's own.
 * The SAME history then goes to both sides, so the two authorities are handed the same document.
 */
const withProductionBitmaps = (history: readonly HistoryItem[]): HistoryItem[] =>
  history.map((item) => {
    const documentSource = item.documentSource;
    if (!documentSource) return item;
    const layers = Object.fromEntries(
      Object.entries(documentSource.layers).map(([layerId, layer]) => {
        if (layer.tmpCanvas || layer.bitmap || !layer.source) return [layerId, layer];
        const created = createLayerSource({ layerId, layers: documentSource.layers, source: layer.source });
        return [layerId, { ...layer, bitmap: created.bitmap, tmpCanvas: created.tmpCanvas }];
      })
    );
    return { ...item, documentSource: { ...documentSource, layers } };
  });

beforeAll(() => overrideCanvasFilterSupport(true));
afterAll(() => overrideCanvasFilterSupport(null));

beforeEach(() => {
  replayAttemptCounter.value = 0;
  stubPixelOffscreenCanvas();
  // The setup polyfill answers with a colourless carrier, which would make `toOwnedBitmap()`
  // hand every durable surface to the comparator with no pixels in it.
  vi.stubGlobal('createImageBitmap', undefined);
  installPixelCanvasElement();
  refusals = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    refusals.push(args.map((argument) => String(argument)).join(' '));
  });
});

afterEach(() => {
  drainRefusals();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// --- the cursor matrix, and the divergences in it ------------------------------------------------------

type CursorCase = { label: string; scenario: ReplayParityScenario; cursor: number };

const everyCursorCase: readonly CursorCase[] = allScenarios.flatMap((scenario) =>
  scenario.history.map((_entry, cursor) => ({
    label: `${scenario.name} at cursor ${cursor}`,
    scenario,
    cursor,
  }))
);

// Measured divergences are paired with `it.fails` assertions below until fixed.
const DECLARED_DIVERGENCES: ReadonlyArray<{ scenario: string; cursor: number; reason: string }> = [];

const declaredDivergenceFor = (cursorCase: CursorCase) =>
  DECLARED_DIVERGENCES.find(
    (declared) => declared.scenario === cursorCase.scenario.name && declared.cursor === cursorCase.cursor
  );

const hardCursorCases = everyCursorCase.filter((cursorCase) => !declaredDivergenceFor(cursorCase));

const assertPixelParity = async (cursorCase: CursorCase, note = ''): Promise<void> => {
  resetUnresolvableDraws();
  resetFilterAssignments();
  const pair = await renderPair(cursorCase.scenario, cursorCase.cursor);
  const suffix = note ? ` [${note}]` : '';
  const reported = drainRefusals();
  expect(reported, `${pair.label}: console.error refusals`).toEqual([]);
  // A comparison over two blank surfaces is EQUAL with zero bytes examined, which is the one way this
  // harness could report success while the product is wrong. The mechanism is a source the fixture
  // cannot resolve: `src/test/setup.ts`'s `createImageBitmap` polyfill is `{ width, height, close }`
  // with no pixels, and `materialization.ts` — `toOwnedBitmap()` runs it inside every retained
  // operation. Assert nothing was dropped.
  //
  // Deliberately NOT "a surface painted something": a hidden layer legitimately paints nothing
  // (`layer properties` at the cursor that hides it), so that assertion would be wrong rather than
  // strict. The check that would be right needs to know what the document SHOULD paint, which is a
  // separate derivation.
  const unresolvable = unresolvableDraws();
  expect(unresolvable, `${pair.label}: drawImage sources the fixture could not resolve`).toEqual([]);
  assertIdentical(pair.legacyRuntime, pair.durableRuntime, `${pair.label} runtime presentation${suffix}`);
  assertIdentical(pair.legacyExport, pair.durableExport, `${pair.label} export bytes${suffix}`);
};

describe('legacy/durable pixel parity', () => {
  it('covers every reachable cursor exactly once across the hard axes and the declared pins', () => {
    // The matrix is derived from the scenario list, so a new scenario cannot be forgotten — but
    // a pin whose scenario or cursor does not exist is a pin asserting nothing, and a reason that
    // reads as a placeholder is a pin with no evidence behind it.
    for (const declared of DECLARED_DIVERGENCES) {
      const match = everyCursorCase.find(
        (cursorCase) => cursorCase.scenario.name === declared.scenario && cursorCase.cursor === declared.cursor
      );
      expect(
        match,
        `declared divergence "${declared.scenario}" at cursor ${declared.cursor} names no cursor`
      ).toBeDefined();
      expect(
        declared.reason.trim().length,
        `declared divergence "${declared.scenario}" must name a reason`
      ).toBeGreaterThan(40);
    }
    expect(hardCursorCases.length + DECLARED_DIVERGENCES.length).toBe(everyCursorCase.length);
  });

  it.each(hardCursorCases)(
    'compares rendered pixels and export bytes: $label',
    async (cursorCase) => {
      await assertPixelParity(cursorCase);
    },
    120_000
  );

  // One pin per DECLARED_DIVERGENCES row, generated from the same list the coverage test reads,
  // so a row cannot be declared and left unasserted.
  for (const declared of DECLARED_DIVERGENCES) {
    const cursorCase = everyCursorCase.find(
      (candidate) => candidate.scenario.name === declared.scenario && candidate.cursor === declared.cursor
    );
    if (!cursorCase) continue;
    it.fails(
      `diverges today: ${cursorCase.label} — ${declared.reason}`,
      async () => {
        await assertPixelParity(cursorCase, `declared divergence: ${declared.reason}`);
      },
      120_000
    );
  }

  it('reports a drawImage source it could not resolve, so a blank comparison cannot pass as agreement', () => {
    // The guard the parity matrix relies on, proved sharp. `src/test/setup.ts` polyfills
    // `createImageBitmap` to exactly this shape, and `materialization.ts` — `toOwnedBitmap()` feeds
    // it to `drawImage` inside every retained operation, so a draw that silently contributed
    // nothing would make both authorities blank and the comparison EQUAL over zero bytes.
    resetUnresolvableDraws();
    expect(unresolvableDraws()).toEqual([]);

    const context = new PixelContextClass(4, 4);
    // A resolvable carrier contributes, and records nothing.
    context.drawImage({ width: 2, height: 2, pixels: new Uint8ClampedArray(16).fill(255) }, 0, 0, 2, 2);
    expect(unresolvableDraws()).toEqual([]);
    expect(context.getImageData(0, 0, 4, 4).data.some((byte) => byte !== 0)).toBe(true);

    // The polyfill's shape resolves to nothing, draws nothing, and is RECORDED.
    const before = context.getImageData(0, 0, 4, 4).data.join(',');
    context.drawImage({ width: 2, height: 2, close: () => undefined }, 0, 0, 2, 2);
    expect(unresolvableDraws()).toHaveLength(1);
    expect(context.getImageData(0, 0, 4, 4).data.join(',')).toBe(before);

    resetUnresolvableDraws();
    expect(unresolvableDraws()).toEqual([]);
  });

  it('detects a one-pixel perturbation of a surface it compared', async () => {
    const scenario = rasterProcessorScenarios[0]!;
    const pair = await renderPair(scenario, scenario.history.length - 1);
    expect(drainRefusals()).toEqual([]);

    const perturbed: Raster = {
      data: new Uint8ClampedArray(pair.legacyExport.data),
      width: pair.legacyExport.width,
      height: pair.legacyExport.height,
    };
    // One channel of one pixel, by one.
    perturbed.data[0] = (perturbed.data[0] + 1) % 256;

    const difference = compareRasters(pair.legacyExport, perturbed);
    expect(difference.comparable, 'a same-shape perturbation is comparable').toBe(true);
    expect(difference.differing, 'one perturbed byte is one differing byte').toBe(1);
    expect(difference.firstIndex, 'the perturbation is located').toBe(0);
    expect(() => assertIdentical(pair.legacyExport, perturbed, 'negative control')).toThrow(
      /first difference at \(0, 0\) channel 0/
    );

    const wrongExtent = compareRasters(pair.legacyExport, {
      data: new Uint8ClampedArray(4),
      width: 2,
      height: 2,
    });
    expect(wrongExtent.comparable, 'a different extent is never a tolerance question').toBe(false);
    expect(() =>
      assertIdentical(pair.legacyExport, { data: new Uint8ClampedArray(4), width: 2, height: 2 }, 'x')
    ).toThrow(/extents differ/);
  });

  it('accepts a zero-operation vector source through the durable runtime and export parity path', async () => {
    resetUnresolvableDraws();
    resetFilterAssignments();
    const scenario = replayParityScenarios.find((entry) => entry.name === 'vector source')!;
    const pair = await renderPair(scenario, scenario.history.length - 1);

    expect(drainRefusals(), `${pair.label}: console.error refusals`).toEqual([]);
    expect(unresolvableDraws(), `${pair.label}: drawImage sources the fixture could not resolve`).toEqual([]);

    expect(pair.declined, `${pair.label}: durable mount declined`).toEqual([]);

    assertIdentical(pair.legacyRuntime, pair.durableRuntime, `${pair.label} runtime presentation`);
    assertIdentical(pair.legacyExport, pair.durableExport, `${pair.label} export bytes`);
  });

  it.fails(
    'sees the pixels a filter chain produces — jsdom applies no ctx.filter, so both authorities draw unfiltered',
    async () => {
      const scenario = replayParityScenarios.find((entry) => entry.name === 'filter chain')!;
      const cursor = scenario.history.length - 1;
      const pair = await renderPair(scenario, cursor);
      expect(drainRefusals()).toEqual([]);

      // PASSES today: the filter reached a canvas context, which is the most this environment can
      // prove about a filter. It lands on the renderer's INTERNAL staging canvas as the whole
      // composed chain rather than as the bare `blur(4px)`, because `drawLayersToCanvas()`
      // composites into staging and blits — so the assertion is that some assignment CONTAINS the
      // blur, not that the array holds it as an element.
      expect(
        pair.filters.some((filter) => filter.includes('blur(4px)')),
        `the filter chain reached a canvas context: ${JSON.stringify(pair.filters)}`
      ).toBe(true);

      // FAILS today, and is the whole reason this is a pin: `PixelContext` records `ctx.filter`
      // and cannot apply it, so the blurred document is byte-identical to the unfiltered one and
      // the runtime axis above proves nothing about filter pixels. It passes the day a host
      // applies the filter, and the pin goes with it.
      const baseline = await renderPair({ name: 'filter chain baseline', history: scenario.history.slice(0, 1) }, 0);
      expect(
        compareRasters(baseline.durableRuntime, pair.durableRuntime).differing,
        'a blurred composition must differ from the unfiltered one it was blurred from'
      ).toBeGreaterThan(0);
    },
    120_000
  );

  it.fails(
    'sees the pixels a text source produces — jsdom rasterizes no glyph, so both authorities draw an empty surface',
    async () => {
      const scenario = replayParityScenarios.find((entry) => entry.name === 'text source')!;
      const pair = await renderPair(scenario, scenario.history.length - 1);
      expect(drainRefusals()).toEqual([]);

      // FAILS today: `text` reaches `PixelContext.fillText()`, which is recorded and rasterizes
      // nothing, so the glyphs a text layer is made of contribute no pixel. Both authorities
      // agree on that absence, which is why the runtime axis above is green here and is worth
      // nothing about text. It passes on a host with a glyph rasteriser.
      const untexted = await renderPair({ name: 'text source baseline', history: scenario.history.slice(0, 1) }, 0);
      expect(
        compareRasters(untexted.durableRuntime, pair.durableRuntime).differing,
        'the text layer composited at least one pixel the untexted document does not carry'
      ).toBeGreaterThan(0);
    },
    120_000
  );

  it.fails(
    'sees the pixels a vector source produces — jsdom records but does not rasterize canvas paths, so both authorities draw an empty surface',
    async () => {
      const scenario = replayParityScenarios.find((entry) => entry.name === 'vector source')!;
      const pair = await renderPair(scenario, scenario.history.length - 1);
      expect(drainRefusals()).toEqual([]);

      // FAILS today: the shape tool reaches `PixelContext.beginPath()`, `moveTo()` and
      // `stroke()`, which are recorded and rasterize nothing, so the figure a shape layer
      // is made of contributes no pixel. Both authorities agree on that absence, which is
      // why the runtime axis above is green here and is worth nothing about vector shapes.
      // It passes on a host that rasterizes paths — `OffscreenCanvas` in a browser.
      const unmodified = await renderPair({ name: 'vector source baseline', history: scenario.history.slice(0, 1) }, 0);
      expect(
        compareRasters(unmodified.durableRuntime, pair.durableRuntime).differing,
        'the shape layer composited at least one pixel the unshaped document does not carry'
      ).toBeGreaterThan(0);
    },
    120_000
  );

  it.fails(
    'mounts every composed layer — durablePresentationIsRendererIdentical() accepts only the unfiltered raster/blank subset',
    async () => {
      const declined: string[] = [];
      for (const scenario of allScenarios) {
        for (let cursor = 0; cursor < scenario.history.length; cursor += 1) {
          const pair = await renderPair(scenario, cursor);
          expect(drainRefusals(), `${pair.label}: console.error refusals`).toEqual([]);
          declined.push(...pair.declined.map((layerId) => `${scenario.name}@${cursor}:${layerId}`));
        }
      }
      // FAILS today, and it is the divergence list S1 exists to produce: the mount's own rule is
      // "no retained operations, matching bounds, and a raster, blank or vector source", so every
      // filtered, transformed and text layer composes correctly on the durable side and is then
      // refused by the mount — leaving the export axis comparing the legacy presentation against
      // itself for exactly the layers worth comparing. `reposition and affine transform` and
      // `filter chain` are declined here, and so is any layer carrying a retained operation.
      expect(declined, `durable mount declined: ${JSON.stringify(declined, null, 2)}`).toEqual([]);
    },
    300_000
  );
});

// --- what this file cannot compare, and why ------------------------------------------------------------

/**
 * The panel axis compares one complete projection, just like the pixel axes compare one complete
 * raster. Opening-document timelines intentionally exercise the legacy fallback below; a separate
 * no-baseline fixture reaches the durable branch so titles, enabled flags and current state are
 * compared rather than merely checking that fallback happened.
 *
 * RQ-4 names history-panel state. The panel may use durable provenance only when every legacy row
 * maps one-to-one to a durable entry. The ordinary scenarios intentionally begin with an opening
 * document row, which is absorbed into the durable baseline and therefore forces the complete
 * legacy projection.
 */
/**
 * # Curves, replayed on real pixels
 *
 * The three `curves …` scenarios in `rasterProcessorScenarios` already run through the
 * parity loop above, which proves the legacy and durable authorities AGREE. Agreement alone is
 * weak evidence for a new processor: two authorities that both leave the pixels untouched also
 * agree. So each test here also computes the answer independently, by applying
 * `buildCurvesLuts()` / `applyCurvesLuts()` to the baseline raster the same harness rendered, and
 * requires every byte of all four rendered surfaces — runtime and export, legacy and durable — to
 * equal it. No tolerance. (The durable runtime surface is the legacy presentation for a layer the
 * mount declines, which is every processed layer today; the durable export is the surface built from
 * the durable replay alone, so it is the one that proves the durable authority ran Curves.) A processor that was never entered, was entered with the wrong args, or
 * whose args were damaged by the durable round trip cannot produce those bytes.
 */
describe('Curves on real pixels, replayed by both authorities', () => {
  const layer = rasterScenarioLayerPos;
  const lutsOf = buildCurvesLuts(curvesArgs.curves);
  const scenarioNamed = (name: string): ReplayParityScenario =>
    rasterProcessorScenarios.find((entry) => entry.name === name)!;
  const tipOf = (scenario: ReplayParityScenario) => renderPair(scenario, scenario.history.length - 1);
  const baselineOf = (scenario: ReplayParityScenario) =>
    renderPair({ name: `${scenario.name} baseline`, history: scenario.history.slice(0, 1) }, 0);
  const byteIndex = (lx: number, ly: number) => ((layer.y + ly) * paritySize.width + (layer.x + lx)) * 4;
  const copyOf = (raster: Raster): Raster => ({ ...raster, data: new Uint8ClampedArray(raster.data) });

  const expectCleanReplay = (pair: Awaited<ReturnType<typeof renderPair>>) => {
    expect(drainRefusals(), `${pair.label}: console.error refusals`).toEqual([]);
    expect(unresolvableDraws(), `${pair.label}: unresolvable draws`).toEqual([]);
    // `pair.declined` is deliberately NOT asserted empty. The durable mount refuses any layer that
    // carries a retained operation, Sharpen's included, and that is already pinned by the
    // `it.fails('mounts every composed layer …')` test. For a declined layer the durable RUNTIME
    // surface is the legacy presentation again, so the independent durable evidence is
    // `durableExport`, which `durableExportRecords()` builds from the durable replay alone.
  };
  const expectAllSurfaces = (pair: Awaited<ReturnType<typeof renderPair>>, expected: Raster) => {
    assertIdentical(expected, pair.legacyExport, `${pair.label}: legacy export against the independent answer`);
    assertIdentical(expected, pair.durableExport, `${pair.label}: durable export against the independent answer`);
    assertIdentical(expected, pair.legacyRuntime, `${pair.label}: legacy runtime against the independent answer`);
    assertIdentical(expected, pair.durableRuntime, `${pair.label}: durable runtime against the independent answer`);
  };

  it('replays a whole-layer Curves apply to exactly the independently computed pixels', async () => {
    const scenario = scenarioNamed('curves on a non-flat baseline');
    const before = await baselineOf(scenario);
    const pair = await tipOf(scenario);
    expectCleanReplay(pair);

    const expected = copyOf(before.legacyExport);
    applyCurvesLuts(expected.data, lutsOf, null);

    // Non-vacuous: the answer is not the baseline, and about every byte of the layer moved.
    expect(compareRasters(before.legacyExport, expected).differing).toBeGreaterThan(layer.width * layer.height);
    expectAllSurfaces(pair, expected);
  });

  // A PIN, not a pass, and the reason is the environment's. `createSelectionAlphaMask()` fills the
  // selection polygon through `ctx.fill()`, and `PixelContext` records path calls without drawing
  // them (the same limit that pins the filter, text and vector scenarios above), so here every
  // selection mask is empty and a clipped apply adjusts nothing. The `curves clipped by a selection`
  // scenario therefore agrees between the authorities by comparing two untouched layers, which proves
  // nothing about selections. The real expectation is built below and compared against every surface;
  // it is asserted to FAIL, and to fail the way the empty mask predicts (a pixel difference, with the
  // layer left exactly as the baseline was). It is an ordinary test rather than `it.fails` because
  // `it.fails` also passes on a typo, a missing scenario or any other unrelated throw. The day the host
  // rasterises paths the last two assertions stop holding and this test fails: delete the untouched-layer
  // assertion and the `toThrow` wrapper, and what remains is the real expectation. Selection clipping is
  // covered where the mask does build: `src/tools/__tests__/curves.test.ts`. Not covered anywhere yet: a
  // selection-clipped Curves apply replayed through the durable path on a host that rasterises paths.
  it('pins that a selection-clipped Curves apply adjusts nothing here — PixelContext fills no path, so the selection mask is empty', async () => {
    const scenario = scenarioNamed('curves clipped by a selection');
    const before = await baselineOf(scenario);
    const pair = await tipOf(scenario);
    expectCleanReplay(pair);

    // Mapped inside the polygon (x < 60), baseline outside. The band around the polygon edge is not
    // asserted here: where a pixel centre falls relative to the edge is the selection rasteriser's
    // business and has its own tests. Everything else is exact.
    const edgeBand = { from: 56, to: 64 };
    const expected = copyOf(before.legacyExport);
    for (let ly = 0; ly < layer.height; ly += 1) {
      for (let lx = 0; lx < layer.width; lx += 1) {
        const index = byteIndex(lx, ly);
        if (lx >= edgeBand.from && lx <= edgeBand.to) {
          for (let channel = 0; channel < 4; channel += 1) {
            expected.data[index + channel] = pair.legacyExport.data[index + channel]!;
          }
        } else if (lx < edgeBand.from) {
          const pixel = expected.data.subarray(index, index + 4);
          applyCurvesLuts(pixel, lutsOf, null);
        }
      }
    }

    const moved = compareRasters(before.legacyExport, expected).differing;
    expect(moved, 'the clipped half must really have changed').toBeGreaterThan((edgeBand.from * layer.height) / 2);
    expect(moved, 'and the other half must not have').toBeLessThan(layer.width * layer.height * 4);

    // The reason, not just a failure: the empty mask left the layer as the baseline was, so the
    // real expectation differs from the answer only in the pixels the clipped apply should have moved.
    assertIdentical(before.legacyExport, pair.legacyExport, 'the clipped apply left the layer untouched');
    expect(() => expectAllSurfaces(pair, expected)).toThrow(/first difference at \(\d+, \d+\) channel \d/);
  }, 120_000);

  it('replays a raster-selection-clipped Curves apply: left half adjusted, right half and the rest untouched', async () => {
    const scenario = scenarioNamed('curves clipped by a raster selection');
    const before = await baselineOf(scenario);
    const pair = await tipOf(scenario);
    expectCleanReplay(pair);

    // A packed raster mask has hard 0/1 coverage, so the split is exact: no edge band is exempted.
    const expected = copyOf(before.legacyExport);
    for (let ly = 0; ly < layer.height; ly += 1) {
      for (let lx = 0; lx < layer.width / 2; lx += 1) {
        const index = byteIndex(lx, ly);
        applyCurvesLuts(expected.data.subarray(index, index + 4), lutsOf, null);
      }
    }

    const moved = compareRasters(before.legacyExport, expected).differing;
    expect(moved, 'the selected half must really have changed').toBeGreaterThan((layer.width * layer.height) / 2);
    expect(moved, 'and the unselected half must not have').toBeLessThan(layer.width * layer.height * 4);
    expectAllSurfaces(pair, expected);
  });

  it('replays Curves on the second layer only, leaving the first layer untouched', async () => {
    const scenario = scenarioNamed('curves on the second layer only');
    const before = await baselineOf(scenario);
    const pair = await tipOf(scenario);
    expectCleanReplay(pair);

    const secondLayerX = 220;
    const expected = copyOf(before.legacyExport);
    for (let ly = 0; ly < layer.height; ly += 1) {
      for (let lx = 0; lx < layer.width; lx += 1) {
        const index = ((layer.y + ly) * paritySize.width + (secondLayerX + lx)) * 4;
        applyCurvesLuts(expected.data.subarray(index, index + 4), lutsOf, null);
      }
    }

    // The first layer's whole rectangle is identical to the baseline; the second layer's is mapped.
    for (let ly = 0; ly < layer.height; ly += 1) {
      const row = byteIndex(0, ly);
      const stride = layer.width * 4;
      expect([...pair.legacyExport.data.subarray(row, row + stride)]).toEqual([
        ...before.legacyExport.data.subarray(row, row + stride),
      ]);
      expect([...pair.durableExport.data.subarray(row, row + stride)]).toEqual([
        ...before.durableExport.data.subarray(row, row + stride),
      ]);
    }
    expect(compareRasters(before.legacyExport, expected).differing).toBeGreaterThan(layer.width * layer.height);
    expectAllSurfaces(pair, expected);
  });

  it('replays two Curves applies as the adjustment applied twice, each re-quantised to 8 bits', async () => {
    const scenario = scenarioNamed('curves applied twice');
    const before = await baselineOf(scenario);
    const pair = await tipOf(scenario);
    expectCleanReplay(pair);

    const expected = copyOf(before.legacyExport);
    applyCurvesLuts(expected.data, lutsOf, null);
    applyCurvesLuts(expected.data, lutsOf, null);

    const once = copyOf(before.legacyExport);
    applyCurvesLuts(once.data, lutsOf, null);
    expect(compareRasters(once, expected).differing, 'the second apply must change something').toBeGreaterThan(0);
    expectAllSurfaces(pair, expected);
  });

  it('the independent answer is not the baseline, so a never-entered processor would fail these tests', async () => {
    const scenario = scenarioNamed('curves on a non-flat baseline');
    const before = await baselineOf(scenario);
    const pair = await tipOf(scenario);

    expect(compareRasters(before.legacyExport, pair.legacyExport).differing).toBeGreaterThan(
      layer.width * layer.height
    );
    expect(compareRasters(before.durableExport, pair.durableExport).differing).toBeGreaterThan(
      layer.width * layer.height
    );
    expect(() => assertIdentical(before.legacyExport, pair.durableExport, 'baseline against curves')).toThrow(
      /first difference at/
    );
  });
});

describe('history-panel state', () => {
  it('preserves converted provenance but falls back for the opening baseline row', () => {
    const legacyHistory = replayParityScenarios[0]!.history;
    const { document, diagnostics } = legacyHistoryToDurable(legacyHistory, {
      documentId: 'history-panel-axis',
    });
    expect(diagnostics).toEqual([]);
    expect(document.history.every((entry) => entry.provenance)).toBe(true);
    expect(document.history.length).toBeLessThan(legacyHistory.length);
    expect(
      selectHistoryPanelProjection({
        history: legacyHistory,
        historyIndex: document.cursor,
        documentId: document.documentId,
        documentRevision: document.documentRevision,
        branchRevision: document.branchRevision,
        durableStatus: 'current',
        durableDocument: document,
      }).source
    ).toBe('legacy');
  });

  it('compares durable and legacy titles, enabled flags, and current state', () => {
    const legacyHistory: HistoryItem[] = [
      historyItem('hide', HIDE_LAYER_ACTION, layerA),
      historyItem('show', SHOW_LAYER_ACTION, layerA),
      historyItem('rename', RENAME_LAYER_ACTION, layerA, { name: 'Renamed' }),
    ];
    const { document, diagnostics } = legacyHistoryToDurable(legacyHistory, {
      documentId: 'history-panel-differential',
    });
    expect(diagnostics).toEqual([]);
    expect(document.history).toHaveLength(legacyHistory.length);

    const durableProjection = selectHistoryPanelProjection({
      history: legacyHistory,
      historyIndex: document.cursor,
      documentId: document.documentId,
      documentRevision: document.documentRevision,
      branchRevision: document.branchRevision,
      durableStatus: 'current',
      durableDocument: document,
    });
    const legacyProjection = selectHistoryPanelProjection({
      history: legacyHistory,
      historyIndex: document.cursor,
      documentId: document.documentId,
      documentRevision: document.documentRevision,
      branchRevision: document.branchRevision,
      durableStatus: 'unavailable',
      durableDocument: null,
    });

    expect(durableProjection.source).toBe('durable');
    expect(legacyProjection.source).toBe('legacy');
    expect(document.history.map((entry) => entry.enabled)).toEqual(legacyHistory.map((item) => !item.disabled));
    expect(durableProjection.rows.map((row) => row.title)).toEqual(legacyProjection.rows.map((row) => row.title));
    expect(durableProjection.rows.map((row) => row.isActive)).toEqual(legacyProjection.rows.map((row) => row.isActive));
    expect(durableProjection.rows.map((row) => row.isCurrent)).toEqual(
      legacyProjection.rows.map((row) => row.isCurrent)
    );
    expect(durableProjection.rows.map((row) => row.title)).toEqual(
      document.history.map((entry) => durableEntryTitle(entry.provenance!))
    );
    expect(durableProjection.rows.findIndex((row) => row.isCurrent)).toBe(document.cursor);
  });
});
