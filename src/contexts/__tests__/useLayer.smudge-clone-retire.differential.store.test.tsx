/**
 * What the Smudge and Clone Stamp processors give back must never be something the document still reads.
 *
 * Seeded sequences of previews, commits, cancels, undos and redos run through the real hooks and the real layer renderer
 * over tracked canvases, twice: once as the code runs, and once with the retirement of the private scratch canvases of
 * smudgeV2.ts and cloneStamp.ts switched off (every other release stays real). A retirement that took something the
 * layer, a preview, the live preview session, the history replay or the cached composite readback still holds shows up
 * as a different picture, a different answer, a held canvas that was reset, or a read of a canvas that had been given back.
 *
 * It also pins what the retirement is for: canvases are given back exactly once per side, and the sequences do give
 * canvases back (a run in which nothing was retired proves nothing).
 *
 * The sequence count is 40 by default (every layer kind meets every tool); set SMUDGE_CLONE_RETIRE_SEEDS for a long run,
 * SMUDGE_CLONE_RETIRE_FIRST to move the window. Lives under src/, so no meta-test registration is needed.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  pixelCanvases,
  PixelContext,
  readPixelSource,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { installFaultCanvas, reachableCanvases } from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, usesAfterRelease, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { clearTextRasterCache, textRasterCacheHoldings } from '../../tools/text.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

const gate = vi.hoisted(() => ({ retire: true }));

vi.mock('../retire-scratch.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../retire-scratch.ts')>();
  return {
    ...actual,
    retireScratch: (canvas: { width: number; height: number }) => {
      if (!gate.retire && /smudgeV2|cloneStamp/.test(new Error().stack ?? '')) return true;
      return actual.retireScratch(canvas);
    },
  };
});

vi.mock('../retire-canvas.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../retire-canvas.ts')>();
  return {
    ...actual,
    // The control switches off only the retirements made from the two processor files under review.
    retireCanvas: (canvas: { width: number; height: number }) => {
      if (!gate.retire && /smudgeV2|cloneStamp/.test(new Error().stack ?? '')) return;
      actual.retireCanvas(canvas);
    },
  };
});

const SEEDS = Number(process.env.SMUDGE_CLONE_RETIRE_SEEDS ?? '40');
const FIRST = Number(process.env.SMUDGE_CLONE_RETIRE_FIRST ?? '1');
const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };

type Config = 'plain' | 'turned' | 'dense' | 'turned-dense';
const CONFIGS: readonly Config[] = ['plain', 'turned', 'dense', 'turned-dense'];
const TOOLS = ['smudge', 'smudge-sample', 'smudge-grow', 'clone-sample', 'clone-current'] as const;
type Tool = (typeof TOOLS)[number];

function seeded(seed: number) {
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    int: (n: number) => Math.floor(next() * n),
    pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!,
  };
}
type Random = ReturnType<typeof seeded>;

const selectionOf = () =>
  getSelectionProcessorSnapshot(
    createCommittedRectangleSelection({ id: 'sel-1', rect: { x1: 8, y1: 6, x2: 14, y2: 11 }, imageSize: DOCUMENT })!,
    { x: LAYER.x, y: LAYER.y }
  );
const stroke = (r: Random, count = 2 + r.int(3)) =>
  Array.from({ length: count }, () => ({ x: 1 + r.int(10), y: 1 + r.int(6) }));

function argsFor(tool: Tool, r: Random): ToolArgs {
  const withSelection = r.int(3) === 0 ? { selection: selectionOf() } : {};
  const settings = defaultSettings as unknown as Record<string, object>;
  const args: Record<Tool, () => Record<string, unknown>> = {
    smudge: () => ({
      toolName: 'smudge',
      algorithm: 2,
      size: 4 + r.int(4),
      hardness: 40,
      strength: 40 + r.int(50),
      mode: 'normal',
      points: stroke(r),
    }),
    'smudge-sample': () => ({
      toolName: 'smudge',
      algorithm: 2,
      size: 4 + r.int(4),
      hardness: 40,
      strength: 40 + r.int(50),
      mode: 'normal',
      sampleAllLayers: true,
      layerBounds: { ...LAYER },
      points: stroke(r),
    }),
    'smudge-grow': () => ({
      toolName: 'smudge',
      algorithm: 2,
      size: 6 + r.int(5),
      hardness: 60,
      strength: 100,
      mode: 'normal',
      fingerPainting: true,
      color: '#c83264',
      clipToDocument: true,
      layerBounds: { ...LAYER },
      documentBounds: { x: 0, y: 0, ...DOCUMENT },
      ...(r.int(2) === 0 ? { sampleAllLayers: true } : {}),
      points: Array.from({ length: 2 + r.int(3) }, () => ({ x: r.int(16) - 4, y: r.int(12) - 3 })),
    }),
    'clone-sample': () => ({
      ...settings['clone-stamp'],
      toolName: 'clone-stamp',
      size: 4 + r.int(4),
      source: { x: 1 + r.int(8), y: 1 + r.int(5) },
      sample: r.pick(['all-layers', 'current-and-below']),
      layerBounds: { ...LAYER },
      points: stroke(r),
    }),
    'clone-current': () => ({
      ...settings['clone-stamp'],
      toolName: 'clone-stamp',
      size: 4 + r.int(4),
      source: { x: 1 + r.int(8), y: 1 + r.int(5) },
      points: stroke(r),
    }),
  };
  return { ...args[tool](), ...withSelection } as unknown as ToolArgs;
}

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers(), history: useHistory() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];
const readAfterRelease: string[] = [];

const drawnFrom = PixelContext.prototype.drawImage;
beforeEach(() => {
  // The real renderer draws into page canvases: a draw whose source was already given back is a read of it.
  (PixelContext.prototype as unknown as { drawImage: unknown }).drawImage = function drawImage(
    this: unknown,
    source: unknown,
    ...rest: unknown[]
  ) {
    if (source instanceof TrackedCanvas && source.released) readAfterRelease.push(`#${source.index} drawImage`);
    return (drawnFrom as (...args: unknown[]) => unknown).call(this, source, ...rest);
  };
  made = installFaultCanvas({ cpuSelectionMask: true });
  installPixelCanvasElement();
  clearTextRasterCache();
  readAfterRelease.length = 0;
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => {
      if (source instanceof TrackedCanvas && source.released)
        readAfterRelease.push(`#${source.index} createImageBitmap`);
      return ownedBitmapFrom(readPixelSource(source) as unknown as ImageData);
    })
  );
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  (PixelContext.prototype as unknown as { drawImage: unknown }).drawImage = drawnFrom;
  gate.retire = true;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(config: Config, seed: number) {
  const r = seeded(seed * 7919 + 13);
  const { result, unmount } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const raster = config === 'dense' || config === 'turned-dense' ? { width: 24, height: 16 } : LAYER;
  const bitmap = new TrackedCanvas(raster.width, raster.height);
  const paint = bitmap.getContext();
  for (let y = 0; y < raster.height; y++) {
    for (let x = 0; x < raster.width; x++) {
      paint.fillStyle = `rgba(${r.int(256)}, ${r.int(256)}, ${r.int(256)}, ${0.35 + 0.1 * r.int(7)})`;
      paint.fillRect(x, y, 1, 1);
    }
  }
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  if (config === 'turned' || config === 'turned-dense') {
    const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
    await act(async () => {
      await result.current.layers.updateLayerByTool({ id, toolArgs: turned });
    });
  }
  return { result, id, unmount, baseIndex: result.current.store.historyIndex };
}
type Handle = Awaited<ReturnType<typeof open>>;

const fnv = (data: ArrayLike<number>) => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < data.length; index++) hash = Math.imul(hash ^ data[index]!, 0x01000193) >>> 0;
  return hash.toString(16);
};
const picture = (source: unknown) => {
  const read = source ? readPixelSource(source) : null;
  return read ? `${read.width}x${read.height}:${fnv(read.data)}` : 'none';
};

function shown(handle: Handle) {
  const { store } = handle.result.current;
  const live = (store.previewLayers as { current: Record<string, { layer: { tmpCanvas: unknown } }> }).current[
    handle.id
  ];
  const layer = store.layers[handle.id];
  return {
    preview: live ? picture(live.layer.tmpCanvas) : 'none',
    committed: layer ? picture(layer.tmpCanvas ?? layer.bitmap) : 'gone',
    history: [store.history.length, store.historyIndex],
  };
}

const held = (handle: Handle) => {
  const found = reachableCanvases(handle.result.current.store);
  for (const item of textRasterCacheHoldings()) if (item instanceof TrackedCanvas) found.add(item);
  return found;
};

const settle = () =>
  act(async () => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 0);
    });
  });

type Step = { op: string; tool: Tool; answer?: boolean; shown: ReturnType<typeof shown> };

/** One seeded sequence. Everything random is drawn from `seed` alone, so both runs make the same calls. */
async function runSequence(seed: number) {
  made = installFaultCanvas({ cpuSelectionMask: true });
  clearTextRasterCache();
  readAfterRelease.length = 0;
  pixelCanvases.length = 0;
  const r = seeded(seed);
  // Every layer kind meets every tool once in 56 seeds; the second tool is drawn.
  const config = CONFIGS[seed % CONFIGS.length]!;
  const tools = [TOOLS[Math.floor(seed / CONFIGS.length) % TOOLS.length]!, r.pick(TOOLS)];
  const handle = await open(config, seed);
  const steps: Step[] = [];
  const heldAndReset: string[] = [];
  // A fixed opening, so every pair is previewed, replaced, committed, previewed again over the committed raster, undone
  // and redone; then a few drawn steps.
  const opening = [0, 0, 4, 0, 7, 9];
  const length = opening.length + r.int(4);
  for (let step = 0; step < length; step++) {
    const roll = step < opening.length ? opening[step]! : r.int(10);
    const tool = step < opening.length ? tools[0]! : r.pick(tools);
    const args = argsFor(tool, r);
    const store = () => handle.result.current.store;
    let op: string;
    let answer: boolean | undefined;
    if (roll < 4) {
      op = 'preview';
      act(() => {
        answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs: args });
      });
    } else if (roll < 6) {
      op = 'commit';
      await act(async () => {
        answer = await handle.result.current.layers.updateLayerByTool({ id: handle.id, toolArgs: args });
      });
      await settle();
    } else if (roll < 7) {
      op = 'cancel';
      act(() => {
        handle.result.current.layers.cancelLayerPreview(handle.id);
      });
    } else if (roll < 9 && store().historyIndex > handle.baseIndex) {
      op = 'undo';
      await act(async () => {
        await handle.result.current.history.undo();
      });
      await settle();
    } else if (store().historyIndex < store().history.length - 1) {
      op = 'redo';
      await act(async () => {
        await handle.result.current.history.redo();
      });
      await settle();
    } else {
      op = 'preview';
      act(() => {
        answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs: args });
      });
    }
    for (const canvas of held(handle)) if (canvas.released) heldAndReset.push(`#${canvas.index} after ${op} ${tool}`);
    steps.push({ op, tool, ...(answer === undefined ? {} : { answer }), shown: shown(handle) });
  }
  act(() => {
    handle.result.current.layers.cancelLayerPreview(handle.id);
  });
  const given = made.filter((canvas) => zeroings(canvas) === '1w/1h').length;
  const wrongBooks = made
    .filter((canvas) => !['0w/0h', '1w/1h'].includes(zeroings(canvas)))
    .map((canvas) => `#${canvas.index} ${zeroings(canvas)}`);
  const usedAfterRelease = [...usesAfterRelease(made), ...readAfterRelease];
  handle.unmount();
  return { config, tools, steps, given, wrongBooks, heldAndReset, usedAfterRelease };
}

describe('Smudge and Clone Stamp strokes that retire their scratch canvases', () => {
  it('show, commit and replay exactly what they show with those retirements switched off, and retire only what nobody holds', async () => {
    const reports: string[] = [];
    let given = 0;
    let givenWithoutRelease = 0;
    for (let seed = FIRST; seed < FIRST + SEEDS; seed++) {
      gate.retire = true;
      const real = await runSequence(seed);
      gate.retire = false;
      const control = await runSequence(seed);
      gate.retire = true;
      given += real.given;
      givenWithoutRelease += control.given;
      const label = `seed ${seed} ${real.config} ${real.tools.join('+')}`;
      if (JSON.stringify(real.steps) !== JSON.stringify(control.steps)) {
        const at = real.steps.findIndex((step, index) => JSON.stringify(step) !== JSON.stringify(control.steps[index]));
        reports.push(
          `${label}: step ${at} differs: ${JSON.stringify(real.steps[at])} vs control ${JSON.stringify(control.steps[at])}`
        );
      }
      if (real.heldAndReset.length)
        reports.push(`${label}: held canvas reset: ${real.heldAndReset.slice(0, 3).join(', ')}`);
      if (real.usedAfterRelease.length)
        reports.push(`${label}: used after release: ${real.usedAfterRelease.slice(0, 3).join(', ')}`);
      if (real.wrongBooks.length)
        reports.push(`${label}: released other than once per side: ${real.wrongBooks.slice(0, 3).join(', ')}`);
    }
    expect(reports).toEqual([]);
    // Not vacuous: switching the two files' retirements off removes canvases from those given back.
    expect(given).toBeGreaterThan(givenWithoutRelease + SEEDS);
  }, 600_000);
});
