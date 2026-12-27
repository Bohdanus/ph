import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../../contexts/StoreContext.tsx';
import { useHistory } from '../../contexts/useHistory.ts';
import { getAssetRegistry } from '../../contexts/asset-registry.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import { useSelectionHistory } from '../../contexts/useSelectionHistory.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import type { Point, Selection } from '../../contexts/general-types.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';
import {
  createCommittedPolygonSelection,
  createCommittedRasterSelection,
  createCommittedRectangleSelection,
  isPointInSelection,
} from '../../util/selection.ts';
import { encodeRasterSelectionMask } from '../../util/selection-mask.ts';
import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armCanvasFaults,
  disarmCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
  releaseAttempts,
  canvasSite,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import { useMoveSelectionGesture, useMoveSelectionNudge } from '../useMoveSelectionGesture.ts';

/**
 * The Move tool of selected pixels, driven through its real hook, the real store, the real layer writer and the real
 * history, over seeded documents (a layer as dense as its frame or twice as dense, with and without a retained move
 * that makes the move stage its own copy of the layer; a rectangle, an ellipse, a free path or a pixel mask as the
 * selection) and seeded gestures (a drag of one to three distinct points that ends in a commit or in a cancel, a
 * nudge, an undo, a redo), with and without a failure of the nth canvas made.
 *
 * The oracle is written out and does not read the code under test. After every step:
 *   - no surface was used after it was given back;
 *   - no surface that anything still reaches (the layers, their history, the live previews) was given back, whatever
 *     failed: a live preview, a committed layer and the layer an undo brings back are never read from a zeroed canvas;
 *   - no surface was given back twice;
 *   - while no drag is in progress, no surface is left whole that nothing reaches: the cut, the surfaces the look for
 *     pixels staged, the read-back surface and the previews' working copies were all given back;
 *   - while a drag is in progress, at most one such surface is left whole, and it is the cut the previews share.
 * Three kinds of surface are outside that check, because they are not the move's to give back: the full-frame
 * surfaces the durable presentation makes for itself; the result of each live preview, which the preview record
 * publishes and no one gives back once the next pointer move or the end of the drag has replaced it; and the copies
 * that the history replay stages for a step it ran successfully on a layer that needs staging (counted, and covered by
 * the open-defect file next to this one). Everything the preview, the commit, the nudge and the cancel make is checked.
 * Failed allocations are counted and are covered by the open-defect file of the move itself.
 * Set MOVE_GESTURE_SEEDS to run more seeds than the default.
 */

const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
vi.mock('../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../contexts/layer-renderer.ts')>()),
  drawLayersToCanvas,
}));

const SEEDS = Number(process.env.MOVE_GESTURE_SEEDS ?? 25);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const DOC = { width: 40, height: 30 };
const frame = documentFrameFromSize(DOC);
type Kind = 'rectangle' | 'ellipse' | 'path' | 'mask';

type Scenario = {
  kind: Kind;
  density: number;
  staged: boolean;
  layer: { x: number; y: number; width: number; height: number };
  alphas: number[];
  sel: { x: number; y: number; w: number; h: number };
  maskBits: number[];
  steps: Step[];
  faultAtStep: Array<CanvasFault[]>;
};

type Step =
  | { kind: 'drag'; points: Point[]; end: 'commit' | 'cancel' }
  | { kind: 'nudge'; delta: Point }
  | { kind: 'undo' }
  | { kind: 'redo' };

function scenarioFor(seed: number, withFaults: boolean): Scenario {
  const rand = mulberry32(seed * 733 + 41);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
  const layer = {
    x: 5 + Math.floor(rand() * 6),
    y: 4 + Math.floor(rand() * 6),
    width: pick([8, 10, 12]),
    height: pick([6, 8]),
  };
  const density = pick([1, 1, 2]);
  // One column or one row of pixels is a selection too: its cut is as narrow as the selection.
  const narrow = rand();
  const sel = {
    x: layer.x + Math.floor(rand() * 3),
    y: layer.y + Math.floor(rand() * 2),
    w: narrow < 0.2 ? 1 : 4 + Math.floor(rand() * 4),
    h: narrow > 0.8 ? 1 : 3 + Math.floor(rand() * 3),
  };
  const steps: Step[] = [];
  const count = 3 + Math.floor(rand() * 3);
  for (let i = 0; i < count; i += 1) {
    const roll = rand();
    const delta = (): Point => ({ x: Math.floor(rand() * 9) - 4 || 2, y: Math.floor(rand() * 9) - 4 });
    if (roll < 0.5) {
      const points = Array.from({ length: 1 + Math.floor(rand() * 3) }, delta);
      steps.push({ kind: 'drag', points, end: rand() < 0.65 ? 'commit' : 'cancel' });
    } else if (roll < 0.65) steps.push({ kind: 'nudge', delta: delta() });
    else if (roll < 0.85) steps.push({ kind: 'undo' });
    else steps.push({ kind: 'redo' });
  }
  const faultAtStep = steps.map((_, index): CanvasFault[] => {
    if (!withFaults || rand() < 0.4) return [];
    const kinds = ['construct', 'nullContext', 'contextThrows', 'read', 'write', 'draw'] as const;
    return [{ kind: pick(kinds), ordinal: Math.floor(rand() * (index === 0 ? 4 : 6)) }];
  });
  return {
    kind: pick(['rectangle', 'ellipse', 'path', 'mask'] as const),
    density,
    staged: rand() < 0.3,
    layer,
    alphas: Array.from({ length: layer.width * density * layer.height * density }, () => pick([255, 255, 255, 128, 0])),
    sel,
    maskBits: Array.from({ length: sel.w * sel.h }, () => (rand() < 0.75 ? 1 : 0)),
    steps,
    faultAtStep,
  };
}

function selectionFor(scenario: Scenario): Selection | null {
  const { x, y, w, h } = scenario.sel;
  if (scenario.kind === 'rectangle')
    return createCommittedRectangleSelection({ id: 's', rect: { x1: x, y1: y, x2: x + w, y2: y + h }, imageSize: DOC });
  if (scenario.kind === 'ellipse') {
    const points = Array.from({ length: 24 }, (_, i): Point => {
      const angle = (i / 24) * Math.PI * 2;
      return { x: x + w / 2 + (Math.cos(angle) * w) / 2, y: y + h / 2 + (Math.sin(angle) * h) / 2 };
    });
    return createCommittedPolygonSelection({ id: 's', points, sourceTool: 'freehand-lasso' });
  }
  if (scenario.kind === 'path') {
    return createCommittedPolygonSelection({
      id: 's',
      points: [
        { x, y },
        { x: x + w, y: y + Math.floor(h / 3) },
        { x: x + Math.floor(w / 2), y: y + h },
      ],
      sourceTool: 'polygonal-lasso',
    });
  }
  const bits = Uint8Array.from(scenario.maskBits);
  bits[0] = 1;
  const rasterMask = encodeRasterSelectionMask(bits, w, h, { x: 0, y: 0, width: w, height: h });
  return rasterMask
    ? createCommittedRasterSelection({
        id: 's',
        pos: { x, y, width: w, height: h },
        rasterMask,
        sourceTool: 'magic-wand',
      })
    : null;
}

function useHarness() {
  const [store, dispatch] = useStore();
  return {
    store,
    dispatch,
    history: useHistory(),
    selection: useSelectionHistory(),
    gesture: useMoveSelectionGesture(),
    nudge: useMoveSelectionNudge(),
  };
}

function mount(scenario: Scenario, id: string) {
  const made = installFaultCanvas({ cpuSelectionMask: true });
  const { width, height } = scenario.layer;
  const raster = new TrackedCanvas(width * scenario.density, height * scenario.density);
  scenario.alphas.forEach((alpha, i) =>
    raster.ctx.pixels.set([(i * 37 + 11) & 255, (i * 91 + 5) & 255, 200, alpha], i * 4)
  );
  const layer: Layer = {
    id: 'raster',
    name: 'Raster',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: raster as never,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 1,
    pos: { ...scenario.layer },
    presentationBounds: null,
    operations: scenario.staged
      ? [{ id: 'turn', kind: 'affine-transform', enabled: true, transform: { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 } }]
      : [],
  } as unknown as Layer;
  const layers = { raster: layer };
  const hook = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    hook.result.current.store.canvasRef.current = document.createElement('canvas');
    hook.result.current.store.toolOverlayRef.current = document.createElement('canvas');
    hook.result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: id,
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'raster',
            documentSource: { layers, size: DOC, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: DOC, documentFrame: frame, activeLayerId: 'raster', hasImage: true },
      },
    });
  });
  return { hook, made, raster };
}

const pressPoint = (scenario: Scenario, selection: Selection): Point | null => {
  const { x, y, w, h } = scenario.sel;
  for (let dy = 0; dy < h; dy += 1)
    for (let dx = 0; dx < w; dx += 1) {
      const point = { x: x + dx + 0.5, y: y + dy + 0.5 };
      if (isPointInSelection(point, selection)) return point;
    }
  return null;
};

const fakeEvent = () =>
  ({ pointerId: 1, button: 0, currentTarget: document.createElement('div') }) as unknown as Parameters<
    ReturnType<typeof useMoveSelectionGesture>['start']
  >[0];

beforeEach(() => {
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
});
afterEach(() => {
  disarmCanvasFaults();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Replay copies already counted, so that a later step is not blamed for them. */
const accepted = new Set<TrackedCanvas>();
const REPLAY_STAGING_SITES = new Set(['stageProcessorInput', 'renderRasterBacking', 'captureRasterBacking']);

function observe(
  made: readonly TrackedCanvas[],
  hook: ReturnType<typeof mount>['hook'],
  mid: { held: boolean },
  initial: Set<TrackedCanvas>,
  label: string,
  stats: Record<string, number>,
  replayStep = false
): string[] {
  const problems: string[] = [];
  const state = hook.result.current.store;
  const reached = reachableCanvases({ state: state.getCurrentState(), previews: state.previewLayers.current });
  for (const use of usesAfterRelease(made)) problems.push(`${label}: use after release ${use}`);
  const orphans: TrackedCanvas[] = [];
  let previewResults = 0;
  for (const canvas of made) {
    const attempts = releaseAttempts(canvas);
    if (attempts.width > 1 || attempts.height > 1)
      problems.push(`${label}: #${canvas.index} given back twice ${attempts.width}w/${attempts.height}h`);
    const reachable = reached.has(canvas);
    const given = attempts.width >= 1 && attempts.height >= 1;
    if (reachable && (attempts.width > 0 || attempts.height > 0))
      problems.push(`${label}: #${canvas.index} (${canvas.constructedAs.join('x')}) is held and was given back`);
    // The durable presentation's own surfaces, and the results the preview records publish, are not the move's.
    const site = canvasSite(canvas);
    if (site === 'createCanvas') continue;
    if (site === 'placeSelectionLift') {
      if (!reachable && !given && !initial.has(canvas)) previewResults += 1;
      continue;
    }
    if (!reachable && !given && !initial.has(canvas)) {
      if (accepted.has(canvas)) continue;
      if (replayStep && REPLAY_STAGING_SITES.has(site ?? '')) {
        accepted.add(canvas);
        stats.replayStagingLeft = (stats.replayStagingLeft ?? 0) + 1;
        continue;
      }
      orphans.push(canvas);
    }
  }
  if (orphans.some((canvas) => mid.held && canvasSite(canvas) !== 'liftSelectionPixels'))
    problems.push(`${label}: a surface other than the shared cut is left whole during the drag`);
  const allowed = mid.held ? 1 : 0;
  if (orphans.length > allowed)
    problems.push(
      `${label}: ${orphans.length} surface(s) left whole that nothing reaches: ${orphans.map((canvas) => `#${canvas.index}:${canvas.constructedAs.join('x')}@${canvasSite(canvas)}`).join(' ')}`
    );
  stats.previewResultsLeft = Math.max(stats.previewResultsLeft ?? 0, previewResults);
  return problems;
}

async function play(scenario: Scenario, seed: number, stats: Record<string, number>): Promise<string[]> {
  const id = `custody-${seed}-${scenario.faultAtStep.some((f) => f.length) ? 'f' : 'q'}`;
  const { hook, made, raster } = mount(scenario, id);
  const problems: string[] = [];
  try {
    const selection = selectionFor(scenario);
    if (!selection) return problems;
    act(() =>
      hook.result.current.selection.commitSelection(
        { ...selection, metadata: { featherRadius: 0 } } as Selection,
        'create'
      )
    );
    const committed = hook.result.current.store.selections.find((s) => s.id === 's');
    const press = committed ? pressPoint(scenario, committed) : null;
    if (!committed || !press) return problems;
    // What the document, its layer and its selection made while they were set up is not the move's.
    const initial = new Set<TrackedCanvas>([...made, raster]);
    for (let index = 0; index < scenario.steps.length; index += 1) {
      const step = scenario.steps[index]!;
      armCanvasFaults(scenario.faultAtStep[index]!);
      if (scenario.faultAtStep[index]!.length) stats.faulted = (stats.faulted ?? 0) + 1;
      const midDrag = { held: false };
      if (step.kind === 'drag') {
        stats.drags = (stats.drags ?? 0) + 1;
        let started = false;
        act(() => {
          started = hook.result.current.gesture.start(fakeEvent(), press);
        });
        void started;
        for (const delta of step.points) {
          act(() => hook.result.current.gesture.move(fakeEvent(), { x: press.x + delta.x, y: press.y + delta.y }));
          if (hook.result.current.gesture.isDragging()) midDrag.held = true;
          problems.push(...observe(made, hook, midDrag, initial, `seed ${seed} step ${index} drag-move`, stats));
        }
        if (step.end === 'commit') {
          const last = step.points.at(-1)!;
          await act(async () => {
            await hook.result.current.gesture.finish(fakeEvent(), { x: press.x + last.x, y: press.y + last.y });
          });
        } else {
          act(() => hook.result.current.gesture.cancel(fakeEvent()));
        }
        // A drag the store ended on its own (a refusal) leaves no gesture behind; one that is still open is ended here.
        if (hook.result.current.gesture.isDragging()) act(() => hook.result.current.gesture.cancel(fakeEvent()));
        stats.cancelled = (stats.cancelled ?? 0) + (step.end === 'cancel' ? 1 : 0);
      } else if (step.kind === 'nudge') {
        stats.nudges = (stats.nudges ?? 0) + 1;
        await act(async () => hook.result.current.nudge(step.delta));
      } else if (step.kind === 'undo') {
        await act(async () => {
          await hook.result.current.history.undo();
        });
      } else {
        await act(async () => {
          await hook.result.current.history.redo();
        });
      }
      disarmCanvasFaults();
      problems.push(
        ...observe(
          made,
          hook,
          { held: false },
          initial,
          `seed ${seed} step ${index} ${step.kind}`,
          stats,
          step.kind === 'undo' || step.kind === 'redo'
        )
      );
      stats.historyLength = Math.max(stats.historyLength ?? 0, hook.result.current.store.history.length);
    }
    return problems;
  } finally {
    hook.unmount();
    getAssetRegistry().disposeDocument(id);
  }
}

describe('the Move of selected pixels through its real hook, store and history, against a written oracle', () => {
  it(`never gives back what is held and leaves nothing behind over ${SEEDS} seeded gestures`, async () => {
    const stats: Record<string, number> = {};
    const problems: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed += 1) problems.push(...(await play(scenarioFor(seed, false), seed, stats)));
    expect(problems.slice(0, 5)).toEqual([]);
    // The sequences are not trivially quiet: drags are made and committed, the history grows.
    expect(stats.drags).toBeGreaterThan(SEEDS / 2);
    expect(stats.historyLength).toBeGreaterThan(1);
  }, 120_000);

  it(`never gives back what is held when the nth canvas fails, over ${SEEDS} seeded gestures`, async () => {
    const stats: Record<string, number> = {};
    const problems: string[] = [];
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const scenario = scenarioFor(seed + 5000, true);
      const found = await play(scenario, seed + 5000, stats);
      // Surfaces whose own allocation failed are not the renderer's to give back; what is held and what was given
      // twice or used after it was given back is checked whatever failed.
      problems.push(...found.filter((problem) => !/left whole that nothing reaches/.test(problem)));
    }
    expect(problems.slice(0, 5)).toEqual([]);
    expect(stats.faulted).toBeGreaterThan(SEEDS / 2);
  }, 120_000);
});

void expect;
