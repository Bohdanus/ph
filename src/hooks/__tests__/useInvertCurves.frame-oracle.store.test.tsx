/**
 * PEWORK-1563: Invert and Curves inside a selection, over many seeded layers, through the real store and processors.
 *
 * Three independent answers are compared with what the hooks do:
 * - the frame the selection is expressed in is worked out here from the layer's box and its retained transform (the
 *   bounds of the rotated, scaled, mirrored box), not read from `describeProcessorStaging` or `stageProcessorInput`;
 * - the edit, its Undo and its Redo equal the same edit made from the staged path (stage the layer, express the selection
 *   in the staged frame, commit), run on the same store after the hook's own edit was undone;
 * - nothing is allocated between the call and the commit: no surface, no element, no pixel read or draw.
 *
 * The layers cover a box that matches its bitmap, a box that does not (larger, smaller, fractional), a layer resized by
 * the Reposition tool, a retained rotation with scale and mirror, and a layer whose operations an earlier whole-layer
 * edit baked. The selections are rectangles, polygons and pixel masks, some of them off the layer altogether.
 *
 * `PH_FRAME_ORACLE_SEEDS` sets how many seeds run (default 120, about two seconds). 2,000 is a good heavy run.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  pixelCanvases,
  PixelContext,
  PixelOffscreenCanvas,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { stageProcessorInput } from '../../contexts/presentation-evaluator.ts';
import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import type { ToolArgs } from '../../contexts/tool-types.ts';
import { useHistory } from '../../contexts/useHistory.ts';
import { useLayers } from '../../contexts/useLayer.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { TOOL_ACTION } from '../../util/constants.ts';
import { IDENTITY_CURVES, normalizeCurvesAdjustment, type CurvesAdjustment } from '../../util/curves-adjust.ts';
import { MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import {
  createCommittedPolygonSelection,
  createCommittedRasterSelection,
  createCommittedRectangleSelection,
  getSelectionAbsoluteContours,
  getSelectionProcessorSnapshot,
} from '../../util/selection.ts';
import { clearCommandStatus } from '../command-status-store.ts';
import type { RasterCommandResult } from '../raster-command-refusal.ts';
import { useApplyCurves } from '../useApplyCurves.ts';
import { useInvertLayer } from '../useInvertLayer.ts';

/** What had been allocated and read when each `updateLayerByTool` call started. */
const commits = vi.hoisted(
  () => [] as { canvases: number; elements: number; operations: number; selection: unknown; toolName: string }[]
);
const counted = vi.hoisted(() => ({ elements: 0, operations: 0 }));

vi.mock('../../contexts/useLayer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/useLayer.ts')>();
  const fixture = await import('../../__tests__/fixtures/pixelCanvas.ts');
  return {
    ...actual,
    useLayers: () => {
      const api = actual.useLayers();
      return {
        ...api,
        updateLayerByTool: (params: Parameters<typeof api.updateLayerByTool>[0]) => {
          const args = params.toolArgs as { toolName: string; selection?: unknown };
          commits.push({
            canvases: fixture.pixelCanvases.length,
            elements: counted.elements,
            operations: counted.operations,
            selection: args.selection,
            toolName: args.toolName,
          });
          return api.updateLayerByTool(params);
        },
      };
    },
  };
});
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 48, height: 36 };
const SEEDS = Number(process.env.PH_FRAME_ORACLE_SEEDS ?? 120);

// ---------------------------------------------------------------------------------------------------------- scenarios

const randomFrom = (seed: number) => {
  let state = (seed * 2654435761) >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const pick = <T,>(random: () => number, options: readonly T[]): T => options[Math.floor(random() * options.length)]!;
const between = (random: () => number, low: number, high: number) => low + Math.floor(random() * (high - low + 1));

type Box = { x: number; y: number; width: number; height: number };
type Step =
  | { kind: 'resize'; box: Box }
  | { kind: 'transform'; rotate: number; resizeX: number; resizeY: number; mirrorH: boolean; mirrorV: boolean }
  | { kind: 'bake' };
type Marquee =
  | { kind: 'rectangle'; rect: { x1: number; y1: number; x2: number; y2: number }; feather: number }
  | { kind: 'polygon'; points: { x: number; y: number }[]; feather: number }
  | { kind: 'pixels'; pos: Box; bits: number[] };
type Scenario = {
  seed: number;
  command: 'Invert' | 'Curves';
  bitmap: { width: number; height: number };
  box: Box;
  steps: Step[];
  marquee: Marquee;
};

function scenarioFor(seed: number): Scenario {
  const random = randomFrom(seed);
  const bitmap = { width: between(random, 6, 16), height: between(random, 5, 12) };
  const fractional = random() < 0.3;
  const x = between(random, -6, 20) + (fractional ? pick(random, [0.25, 0.5, 0.75]) : 0);
  const y = between(random, -6, 16) + (fractional ? pick(random, [0.25, 0.5]) : 0);
  const mode = random();
  const widen = (side: number, extra: readonly number[]) =>
    mode < 0.55 ? side : mode < 0.75 ? side + pick(random, extra) : mode < 0.9 ? side * 2 : Math.ceil(side / 2);
  const box = { x, y, width: widen(bitmap.width, [0.5, 0.25, 0.9]), height: widen(bitmap.height, [0.5, 0.1]) };

  const steps: Step[] = [];
  if (random() < 0.3) {
    steps.push({
      kind: 'resize',
      box: { x, y, width: between(random, 4, 24) + (random() < 0.2 ? 0.5 : 0), height: between(random, 4, 20) },
    });
  }
  if (random() < 0.55) {
    const rotate = pick(random, [0, 90, 180, 270, 45, 17, -30, between(random, -179, 179)]);
    const resizeX = pick(random, [100, 100, 50, 150, between(random, 40, 220)]);
    const resizeY = pick(random, [100, 100, 50, 200, between(random, 40, 220)]);
    const mirrorV = random() < 0.25;
    const mirrorH = random() < 0.25;
    steps.push({ kind: 'transform', rotate, resizeX, resizeY, mirrorH, mirrorV });
    if (random() < 0.3) steps.push({ kind: 'bake' });
  }

  const kind = random();
  const feather = pick(random, [0, 0, 1, 3]);
  let marquee: Marquee;
  if (kind < 0.55) {
    const x1 = between(random, -4, 40);
    const y1 = between(random, -4, 28);
    marquee = {
      kind: 'rectangle',
      rect: { x1, y1, x2: x1 + between(random, 2, 20), y2: y1 + between(random, 2, 16) },
      feather,
    };
  } else if (kind < 0.85) {
    const cx = between(random, 0, 44);
    const cy = between(random, 0, 32);
    marquee = {
      kind: 'polygon',
      points: Array.from({ length: between(random, 3, 4) }, () => ({
        x: cx + between(random, -8, 14),
        y: cy + between(random, -8, 12),
      })),
      feather,
    };
  } else {
    const width = between(random, 2, 8);
    const height = between(random, 2, 8);
    marquee = {
      kind: 'pixels',
      pos: { x: between(random, 0, 40), y: between(random, 0, 28), width, height },
      bits: Array.from({ length: width * height }, () => (random() < 0.6 ? 1 : 0)),
    };
  }
  return { seed, command: seed % 2 === 0 ? 'Invert' : 'Curves', bitmap, box, steps, marquee };
}

/**
 * Where the staged raster sits, from the scenario alone: the box, or the bounds of the box under the retained
 * transform (scaled and rotated about its centre). A later resize replaces the box and the transform.
 */
function expectedFrame(scenario: Scenario): Box {
  let box = { ...scenario.box };
  let frame = { ...box };
  for (const step of scenario.steps) {
    if (step.kind === 'resize') {
      box = { ...step.box };
      frame = { ...box };
    } else if (step.kind === 'transform') {
      const centre = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const half = { x: (box.width * step.resizeX) / 200, y: (box.height * step.resizeY) / 200 };
      const turn = (step.rotate * Math.PI) / 180;
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [dx, dy] of [
        [-half.x, -half.y],
        [half.x, -half.y],
        [half.x, half.y],
        [-half.x, half.y],
      ] as const) {
        xs.push(centre.x + dx * Math.cos(turn) - dy * Math.sin(turn));
        ys.push(centre.y + dx * Math.sin(turn) + dy * Math.cos(turn));
      }
      frame = {
        x: Math.min(...xs),
        y: Math.min(...ys),
        width: Math.max(...xs) - Math.min(...xs),
        height: Math.max(...ys) - Math.min(...ys),
      };
    }
  }
  return frame;
}

// --------------------------------------------------------------------------------------------------------- the store

const lift: CurvesAdjustment = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.8],
    [1, 1],
  ],
};

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    layers: useLayers(),
    history: useHistory(),
    selection: useSelectionHistory(),
    invert: useInvertLayer(),
    curves: useApplyCurves(),
  };
}
type Harness = { current: ReturnType<typeof useHarness> };
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

/** Every pixel differs from its neighbours, so a frame that is off by one changes the result. */
const patternOf = (width: number, height: number, seed: number) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data.set(
        [(20 + x * 17 + seed) % 256, (30 + y * 23) % 256, (x * y * 7 + 13 + seed * 3) % 256, 255],
        (y * width + x) * 4
      );
    }
  }
  return ownedBitmapFrom({ data, width, height } as unknown as ImageData);
};

const activeId = (hook: Harness) => hook.current.store.activeLayerId!;

async function build(scenario: Scenario) {
  const { result } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({
      bitmap: patternOf(scenario.bitmap.width, scenario.bitmap.height, scenario.seed),
      name: 'subject',
      pos: { ...scenario.box },
    });
  });
  for (const step of scenario.steps) {
    const toolArgs =
      step.kind === 'resize'
        ? { toolName: 'reposition', resize: { ...step.box } }
        : step.kind === 'transform'
          ? {
              ...defaultSettings.transform,
              toolName: 'transform',
              rotate: step.rotate,
              resizeX: step.resizeX,
              resizeY: step.resizeY,
              mirrorH: step.mirrorH,
              mirrorV: step.mirrorV,
            }
          : { toolName: 'invert' };
    await act(async () => {
      const accepted = await result.current.layers.updateLayerByTool({
        id: activeId(result),
        toolArgs: toolArgs as ToolArgs,
      });
      // A transform that nets out to the identity (a half turn with both flips) is refused and changes nothing.
      if (step.kind !== 'transform') expect(accepted).toBe(true);
    });
  }
  const { marquee } = scenario;
  const selection =
    marquee.kind === 'rectangle'
      ? createCommittedRectangleSelection({
          id: 'sel-1',
          rect: marquee.rect,
          imageSize: DOCUMENT,
          metadata: { featherRadius: marquee.feather },
        })
      : marquee.kind === 'polygon'
        ? createCommittedPolygonSelection({
            id: 'sel-1',
            points: marquee.points,
            sourceTool: 'polygonal-lasso',
            metadata: { featherRadius: marquee.feather },
          })
        : (() => {
            const bytes = new Uint8Array(Math.ceil(marquee.bits.length / 8));
            marquee.bits.forEach((bit, index) => {
              if (bit) bytes[index >>> 3]! |= 1 << (index & 7);
            });
            return createCommittedRasterSelection({
              id: 'sel-1',
              pos: marquee.pos,
              rasterMask: {
                width: marquee.pos.width,
                height: marquee.pos.height,
                data: btoa(String.fromCharCode(...bytes)),
              },
              sourceTool: 'magic-wand',
              metadata: { featherRadius: 0 },
            });
          })();
  if (selection) act(() => result.current.selection.commitSelection(selection, 'create'));
  act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
  return { hook: result, selection };
}

/** What the user can see and undo, with ids reduced to whether an entry is about the edited layer. */
function snapshot(hook: Harness) {
  const { layers, history, historyIndex } = hook.current.store;
  const id = activeId(hook);
  const layer = layers[id]!;
  const raster = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return {
    pos: layer.pos,
    presentationBounds: layer.presentationBounds,
    operations: layer.operations.map((operation) => ({ ...operation, id: '' })),
    pixels: { width: raster.width, height: raster.height, data: Array.from(raster.data) },
    historyIndex,
    history: history.map((entry) => ({
      actionName: entry.actionName,
      onTarget: entry.layerId === id,
      args: entry.actionName === TOOL_ACTION ? entry.args : null,
    })),
  };
}

const undo = (hook: Harness) =>
  act(async () => {
    await hook.current.history.undo();
  });
const redo = (hook: Harness) =>
  act(async () => {
    await hook.current.history.redo();
  });

/** The path before the frame was measured without staging: stage, express the selection in the staged frame, commit. */
async function stagedEdit(hook: Harness, scenario: Scenario) {
  const { layers, selections } = hook.current.store;
  const layer = layers[activeId(hook)]!;
  const staged = stageProcessorInput(layer, (layer.tmpCanvas ?? layer.bitmap)!, {
    maxPixelCount: MAX_RASTER_SELECTION_PIXELS,
  });
  const selection = getSelectionProcessorSnapshot(selections[0]!, staged.bounds);
  const toolArgs =
    scenario.command === 'Invert'
      ? { toolName: 'invert', selection }
      : { toolName: 'curves', curves: normalizeCurvesAdjustment(lift), selection };
  await act(async () => {
    expect(await hook.current.layers.updateLayerByTool({ id: layer.id, toolArgs: toolArgs as ToolArgs })).toBe(true);
  });
}

const callHook = (hook: Harness, scenario: Scenario): Promise<RasterCommandResult> =>
  scenario.command === 'Invert' ? hook.current.invert.invertActiveLayer() : hook.current.curves.applyCurves(lift);

/** The origin the stored selection was expressed against: its absolute outline minus its local one. */
function originOf(stored: unknown, selection: NonNullable<ReturnType<typeof createCommittedRectangleSelection>>) {
  const arg = stored as { points: { x: number; y: number }[][]; rasterMask?: { x: number; y: number } };
  if (arg.rasterMask) return { x: selection.pos.x - arg.rasterMask.x, y: selection.pos.y - arg.rasterMask.y };
  const absolute = getSelectionAbsoluteContours(selection)[0]![0]!;
  const local = arg.points[0]![0]!;
  return { x: absolute.x - local.x, y: absolute.y - local.y };
}

beforeEach(() => {
  clearCommandStatus();
  stubPixelOffscreenCanvas();
  // The pixel double records path fills without rasterising them; refusing that read makes the mask use its own path.
  vi.stubGlobal(
    'OffscreenCanvas',
    class extends PixelOffscreenCanvas {
      constructor(width: number, height: number) {
        super(width, height);
        const read = this.ctx.getImageData.bind(this.ctx);
        this.ctx.getImageData = (...rect: Parameters<typeof read>) => {
          if (this.ctx.recordedMarks.includes('fill')) throw new Error('paths are not rasterised here');
          return read(...rect);
        };
      }
    }
  );
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  counted.elements = 0;
  counted.operations = 0;
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: ElementCreationOptions) => {
    if (tag.toLowerCase() === 'canvas') counted.elements += 1;
    return createElement(tag, options);
  }) as typeof document.createElement);
  const context = PixelContext.prototype as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['getImageData', 'createImageData', 'putImageData', 'drawImage']) {
    const original = context[name]!;
    vi.spyOn(context, name).mockImplementation(function (this: unknown, ...args: unknown[]) {
      counted.operations += 1;
      return original.apply(this, args);
    });
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearCommandStatus();
});

describe('Invert and Curves inside a selection, over seeded layers', () => {
  it(`measure the staged frame without a surface, in the frame the layer's transform gives, and edit as the staged path does (${SEEDS} seeds)`, async () => {
    const problems: string[] = [];
    const seen = { selected: 0, frames: 0, bakedLayers: 0, transformed: 0, changed: 0, partial: 0 };
    for (let seed = 0; seed < SEEDS; seed++) {
      const scenario = scenarioFor(seed);
      pixelCanvases.length = 0;
      const { hook, selection } = await build(scenario);
      const label = `seed ${seed} ${scenario.command} ${scenario.steps.map((step) => step.kind).join('+') || 'plain'}`;
      if (scenario.steps.some((step) => step.kind === 'bake')) seen.bakedLayers += 1;
      if (scenario.steps.some((step) => step.kind === 'transform')) seen.transformed += 1;
      const before = snapshot(hook);

      commits.length = 0;
      const canvasesAtStart = pixelCanvases.length;
      const elementsAtStart = counted.elements;
      const operationsAtStart = counted.operations;
      let answer!: RasterCommandResult;
      await act(async () => {
        answer = await callHook(hook, scenario);
      });
      if (!answer.ok) {
        problems.push(`${label}: refused ${answer.refusal.code}`);
        continue;
      }
      const edited = snapshot(hook);
      if (commits.length !== 1) {
        problems.push(`${label}: ${commits.length} commits`);
        continue;
      }
      const [commit] = commits;
      if (selection) {
        seen.selected += 1;
        const allocated = [
          commit!.canvases - canvasesAtStart,
          commit!.elements - elementsAtStart,
          commit!.operations - operationsAtStart,
        ];
        if (allocated.some((count) => count !== 0)) problems.push(`${label}: allocated before the edit ${allocated}`);
        const origin = originOf(commit!.selection, selection);
        const frame = expectedFrame(scenario);
        if (Math.abs(origin.x - frame.x) > 1e-6 || Math.abs(origin.y - frame.y) > 1e-6) {
          problems.push(`${label}: frame at ${origin.x},${origin.y}, expected ${frame.x},${frame.y}`);
        } else seen.frames += 1;
      }

      // Undo, Redo, and the staged path on the state Undo restored.
      await undo(hook);
      const undone = snapshot(hook);
      if (JSON.stringify(undone.pixels) !== JSON.stringify(before.pixels)) problems.push(`${label}: Undo pixels`);
      if (JSON.stringify(undone.pos) !== JSON.stringify(before.pos)) problems.push(`${label}: Undo position`);
      await redo(hook);
      const redone = snapshot(hook);
      if (JSON.stringify(redone.pixels) !== JSON.stringify(edited.pixels)) problems.push(`${label}: Redo pixels`);
      if (JSON.stringify(redone.history) !== JSON.stringify(edited.history)) problems.push(`${label}: Redo history`);
      await undo(hook);
      if (selection) {
        await stagedEdit(hook, scenario);
        if (JSON.stringify(snapshot(hook)) !== JSON.stringify(edited)) problems.push(`${label}: not the staged edit`);
      }

      let changedPixels = 0;
      for (let at = 0; at < before.pixels.data.length; at += 4) {
        if (
          before.pixels.data[at] !== edited.pixels.data[at] ||
          before.pixels.data[at + 1] !== edited.pixels.data[at + 1]
        )
          changedPixels += 1;
      }
      if (changedPixels > 0) seen.changed += 1;
      if (changedPixels > 0 && changedPixels < before.pixels.data.length / 4) seen.partial += 1;
    }

    expect(problems.slice(0, 10)).toEqual([]);
    // The sweep is not vacuous: most seeds select part of the layer, and every kind of layer is among them.
    const floor = (share: number) => Math.floor(SEEDS * share);
    expect(seen.selected).toBeGreaterThanOrEqual(floor(0.95));
    expect(seen.frames).toBe(seen.selected);
    expect(seen.transformed).toBeGreaterThanOrEqual(floor(0.4));
    expect(seen.bakedLayers).toBeGreaterThanOrEqual(floor(0.08));
    expect(seen.partial).toBeGreaterThanOrEqual(floor(0.3));
  }, 120_000);
});
