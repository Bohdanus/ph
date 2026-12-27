/**
 * Custody of the canvases a tool preview makes, over the real hook and real Invert and Curves processors.
 *
 * The books: every canvas a refused call made was given back, each side once, and nothing a layer or a preview holds was
 * touched; an accepted call touched nothing it did not make. The fault is planted at each canvas of one clean call in turn
 * (constructor, context, read, write, draw, either side of a resize), then in seeded sequences of previews, commits and
 * cancels. The sequence count is 30 by default; set CUSTODY_SWEEP_SEEDS for a long run.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import {
  armCanvasFaults,
  disarmCanvasFaults,
  firedCanvasFaults,
  installFaultCanvas,
  reachableCanvases,
  releaseAttempts,
  releasedOncePerSide,
  type CanvasFault,
} from '../../__tests__/fixtures/canvasFaults.ts';
import { TrackedCanvas, usesAfterRelease } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { IDENTITY_CURVES } from '../../util/curves-adjust.ts';
import { createCommittedRectangleSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const SEEDS = Number(process.env.CUSTODY_SWEEP_SEEDS ?? '30');

type Config = 'plain' | 'turned' | 'dense' | 'turned-dense';
type Tool = 'invert' | 'curves';
const CONFIGS: readonly Config[] = ['plain', 'turned', 'dense', 'turned-dense'];
const TOOLS: readonly Tool[] = ['invert', 'curves'];
const MIN_INJECTED: Record<Config, number> = { plain: 50, turned: 65, dense: 90, 'turned-dense': 90 };
const MIN_REFUSED: Record<Config, number> = { plain: 30, turned: 45, dense: 70, 'turned-dense': 70 };

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];
let logged: MockInstance<Console['error']>;

beforeEach(() => {
  made = installFaultCanvas({ cpuSelectionMask: true });
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  disarmCanvasFaults();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const lift = {
  ...IDENTITY_CURVES,
  rgb: [
    [0, 0],
    [0.5, 0.8],
    [1, 1],
  ],
};

const argsFor = (tool: Tool, selected: boolean): ToolArgs => {
  const selection = selected
    ? getSelectionProcessorSnapshot(
        createCommittedRectangleSelection({
          id: 'sel-1',
          rect: { x1: 8, y1: 6, x2: 14, y2: 11 },
          imageSize: DOCUMENT,
        })!,
        { x: LAYER.x, y: LAYER.y }
      )
    : undefined;
  return tool === 'invert'
    ? ({ toolName: 'invert', ...(selection ? { selection } : {}) } as ToolArgs)
    : ({ toolName: 'curves', curves: lift, ...(selection ? { selection } : {}) } as unknown as ToolArgs);
};

/** A document with one grey layer on top: `plain` is shown 1:1, `turned` carries a retained turn, `dense` has twice the pixels. */
async function open(config: Config) {
  const { result, unmount } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const raster = config === 'dense' || config === 'turned-dense' ? { width: 24, height: 16 } : LAYER;
  const bitmap = new TrackedCanvas(raster.width, raster.height);
  const paint = bitmap.getContext()!;
  paint.fillStyle = '#5a5a5a';
  paint.fillRect(0, 0, raster.width, raster.height);
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  if (config === 'turned' || config === 'turned-dense') {
    const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
    await act(async () => {
      expect(await result.current.layers.updateLayerByTool({ id, toolArgs: turned })).toBe(true);
    });
  }
  return { result, id, unmount };
}
type Handle = Awaited<ReturnType<typeof open>>;

type Fault = CanvasFault | { kind: 'none' | 'procThrow' | 'procNull' | 'restoreThrow' };
const isCanvasFault = (fault: Fault): fault is CanvasFault =>
  !['none', 'procThrow', 'procNull', 'restoreThrow'].includes(fault.kind);

type Books = {
  answer: boolean;
  fresh: TrackedCanvas[];
  /** made by the call, not held, not attempted once per side */
  unbalanced: number[];
  /** held before or after the call and given back or touched by it */
  heldTouched: number[];
  fired: readonly string[];
  errors: unknown[];
  threw: unknown;
};

async function call(handle: Handle, tool: Tool, selected: boolean, fault: Fault, commit = false): Promise<Books> {
  const { result, id } = handle;
  const toolArgs = argsFor(tool, selected);
  const heldBefore = reachableCanvases(result.current.store);
  const mark = made.length;
  const errorsBefore = logged.mock.calls.length;
  const real = toolProcessors[tool].imageProcessor;
  let spy: MockInstance | undefined;
  if (fault.kind === 'procThrow') {
    spy = vi.spyOn(toolProcessors[tool], 'imageProcessor').mockImplementation(() => () => {
      throw new Error('processor failed');
    });
  } else if (fault.kind === 'procNull') {
    spy = vi.spyOn(toolProcessors[tool], 'imageProcessor').mockImplementation(() => () => null as never);
  } else if (fault.kind === 'restoreThrow') {
    // A position patch off the pixel grid is the one thing putting a result back on a denser raster refuses.
    spy = vi.spyOn(toolProcessors[tool], 'imageProcessor').mockImplementation(((params: never) => (args: never) => {
      const [output] = (real as unknown as (p: never) => (a: never) => [OffscreenCanvas])(params)(args);
      return [output, { x: LAYER.x + 0.5 }];
    }) as never);
  }
  armCanvasFaults(isCanvasFault(fault) ? [fault] : []);
  let answer = false;
  let threw: unknown = null;
  try {
    if (commit) {
      await act(async () => {
        answer = await result.current.layers.updateLayerByTool({ id, toolArgs });
      });
      await act(async () => {
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 0);
        });
      });
    } else {
      act(() => {
        answer = result.current.layers.tempUpdateLayer({ id, toolArgs });
      });
    }
  } catch (error) {
    threw = error;
  } finally {
    spy?.mockRestore();
    disarmCanvasFaults();
  }
  const fresh = made.slice(mark);
  const heldAfter = reachableCanvases(result.current.store);
  const freshSet = new Set(fresh);
  const unbalanced = answer
    ? []
    : fresh
        .filter((canvas) => !heldAfter.has(canvas) && !releasedOncePerSide(canvas))
        .map((canvas) => canvas.index - mark);
  const touched = (canvas: TrackedCanvas) => {
    const attempts = releaseAttempts(canvas);
    return attempts.width + attempts.height > 0;
  };
  const heldTouched = [...new Set([...heldBefore, ...heldAfter])]
    .filter((canvas) => touched(canvas) && (!freshSet.has(canvas) || answer))
    .map((canvas) => canvas.index - mark);
  return {
    answer,
    fresh,
    unbalanced,
    heldTouched,
    fired: firedCanvasFaults(),
    errors: logged.mock.calls.slice(errorsBefore).map(([first]) => first),
    threw,
  };
}

const faultsFor = (canvasesMade: number): Fault[] => {
  const faults: Fault[] = [{ kind: 'none' }, { kind: 'badAll' }, { kind: 'badWidthAll' }, { kind: 'badHeightAll' }];
  faults.push({ kind: 'procThrow' }, { kind: 'procNull' }, { kind: 'restoreThrow' });
  for (let ordinal = 0; ordinal < canvasesMade; ordinal++) {
    for (const kind of [
      'construct',
      'nullContext',
      'contextThrows',
      'read',
      'write',
      'draw',
      'badWidth',
      'badHeight',
      'badBoth',
    ] as const) {
      faults.push({ kind, ordinal });
    }
  }
  return faults;
};

describe('a tool preview that fails at any one step keeps the books', () => {
  it.each(CONFIGS)('%s layer, Invert and Curves, with and without a selection', async (config) => {
    let injected = 0;
    let refused = 0;
    const problems: string[] = [];
    for (const tool of TOOLS) {
      for (const selected of [false, true]) {
        const dry = await open(config);
        const clean = await call(dry, tool, selected, { kind: 'none' });
        dry.unmount();
        expect(clean.answer).toBe(true);
        for (const fault of faultsFor(clean.fresh.length)) {
          const handle = await open(config);
          const books = await call(handle, tool, selected, fault);
          handle.unmount();
          const canvasFault = !['none', 'procThrow', 'procNull', 'restoreThrow'].includes(fault.kind);
          if (canvasFault && books.fired.length === 0) continue;
          injected += 1;
          if (!books.answer) refused += 1;
          const label = `${tool}/${selected ? 'selection' : 'whole layer'}/${JSON.stringify(fault)}`;
          if (books.threw) problems.push(`${label}: threw ${String(books.threw)}`);
          if (books.unbalanced.length)
            problems.push(`${label}: canvases ${books.unbalanced} not given back once per side`);
          if (books.heldTouched.length) problems.push(`${label}: held canvases ${books.heldTouched} were released`);
          if (usesAfterRelease(made).length) problems.push(`${label}: a canvas was used after it was given back`);
        }
      }
    }
    expect(problems).toEqual([]);
    // The sweep is only as good as the faults that landed: a fixture change that stops them firing fails here.
    expect(injected).toBeGreaterThanOrEqual(MIN_INJECTED[config]);
    expect(refused).toBeGreaterThanOrEqual(MIN_REFUSED[config]);
  });
});

describe('a refused preview', () => {
  it.each(['badAll', 'badWidthAll', 'badHeightAll'] as const)(
    'reports the processor error and tries both sides of every surface once when %s',
    async (kind) => {
      const handle = await open('turned-dense');
      const mark = made.length;
      const fault = new Error('processor failed');
      const processor = vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation(() => () => {
        throw fault;
      });
      armCanvasFaults([{ kind }]);

      let answer = true;
      act(() => {
        answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs: argsFor('invert', false) });
      });

      expect(answer).toBe(false);
      expect(logged.mock.calls.map(([error]) => error)).toEqual([fault]);
      const staged = made.slice(mark);
      expect(staged.length).toBeGreaterThanOrEqual(2);
      expect(staged.map(releaseAttempts)).toEqual(staged.map(() => ({ width: 1, height: 1 })));
      processor.mockRestore();
    }
  );

  it('gives back a surface that is both the staged one and the output once per side, not twice', async () => {
    const handle = await open('turned-dense');
    const mark = made.length;
    // The processor answers the very raster it was given, on a position that cannot be put back on the dense raster.
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation(((params: { bitmap: OffscreenCanvas }) =>
      () => [params.bitmap, { x: LAYER.x + 0.5 }]) as never);

    let answer = true;
    act(() => {
      answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs: argsFor('invert', false) });
    });

    expect(answer).toBe(false);
    const staged = made.slice(mark);
    expect(staged.map(releaseAttempts)).toEqual(staged.map(() => ({ width: 1, height: 1 })));
  });

  it('never gives back a raster it was handed unstaged: the layer bitmap, or a cache the renderer left on the record', async () => {
    const handle = await open('plain');
    const layer = handle.result.current.store.layers[handle.id]!;
    const own = layer.bitmap as unknown as TrackedCanvas;
    const cached = new TrackedCanvas(LAYER.width, LAYER.height);
    (layer as { tmpCanvas: unknown }).tmpCanvas = cached;

    for (const bitmap of [cached, own]) {
      if (bitmap === own) (layer as { tmpCanvas: unknown }).tmpCanvas = null;
      const books = await call(handle, 'invert', false, { kind: 'procThrow' });

      expect(books.answer).toBe(false);
      expect(books.fresh).toHaveLength(0);
      if (bitmap instanceof TrackedCanvas) expect(releaseAttempts(bitmap)).toEqual({ width: 0, height: 0 });
      expect([bitmap.width, bitmap.height]).toEqual([LAYER.width, LAYER.height]);
    }
  });

  it('is refused, not thrown, when the processor answers nothing at all', async () => {
    const handle = await open('turned-dense');
    const books = await call(handle, 'invert', false, { kind: 'procNull' });

    expect(books.threw).toBeNull();
    expect(books.answer).toBe(false);
    expect(books.errors).toHaveLength(1);
    expect(books.unbalanced).toEqual([]);
  });

  it.each(CONFIGS)('on a %s layer never grows over 200 pointer moves', async (config) => {
    const handle = await open(config);
    const mark = made.length;
    let answers = 0;
    for (let move = 0; move < 200; move++) {
      const books = await call(handle, 'curves', false, {
        kind: 'read',
        ordinal: config === 'plain' ? 0 : config === 'turned' ? 1 : 2,
      });
      if (books.answer) answers += 1;
    }
    const fresh = made.slice(mark);

    expect(answers).toBe(0);
    expect(fresh.length).toBeGreaterThanOrEqual(200);
    expect(fresh.filter((canvas) => !releasedOncePerSide(canvas))).toHaveLength(0);
  });
});

const mulberry = (seed: number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const FAULT_KINDS = [
  'none',
  'none',
  'none',
  'construct',
  'nullContext',
  'contextThrows',
  'read',
  'draw',
  'write',
  'badWidth',
  'badHeight',
  'badBoth',
  'badAll',
  'procThrow',
  'procNull',
  'restoreThrow',
] as const;

const pixelsOf = (handle: Handle): string => {
  const layer = handle.result.current.store.layers[handle.id]!;
  const read = readPixelSource(layer.tmpCanvas ?? layer.bitmap)!;
  return `${read.width}x${read.height}:${Array.from(read.data).join(',')}`;
};

describe('seeded sequences of previews, commits and cancels', () => {
  it(`keep the books and the document: ${SEEDS} seeds`, async () => {
    const reference = new Map<string, { pixels: string; history: number }>();
    const referenceFor = async (config: Config, tool: Tool, selected: boolean, commits: number) => {
      const key = `${config}/${tool}/${selected}/${commits}`;
      const hit = reference.get(key);
      if (hit) return hit;
      const handle = await open(config);
      const base = handle.result.current.store.history.length;
      for (let index = 0; index < commits; index++) await call(handle, tool, selected, { kind: 'none' }, true);
      const value = { pixels: pixelsOf(handle), history: handle.result.current.store.history.length - base };
      handle.unmount();
      reference.set(key, value);
      return value;
    };
    const problems: string[] = [];
    let refusals = 0;
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = mulberry(seed);
      const config = CONFIGS[Math.floor(rand() * CONFIGS.length)]!;
      const tool = TOOLS[Math.floor(rand() * TOOLS.length)]!;
      const selected = rand() < 0.5;
      const handle = await open(config);
      const baseHistory = handle.result.current.store.history.length;
      let commits = 0;
      const steps = 3 + Math.floor(rand() * 8);
      for (let step = 0; step < steps; step++) {
        const roll = rand();
        if (roll < 0.15) {
          act(() => handle.result.current.layers.cancelLayerPreview(handle.id));
          continue;
        }
        const kind = FAULT_KINDS[Math.floor(rand() * FAULT_KINDS.length)]!;
        const fault = (
          ['none', 'badAll', 'procThrow', 'procNull', 'restoreThrow'].includes(kind)
            ? { kind }
            : { kind, ordinal: Math.floor(rand() * 4) }
        ) as Fault;
        const commit = roll < 0.4;
        const books = await call(handle, tool, selected, fault, commit);
        if (!books.answer) refusals += 1;
        if (books.answer && commit) commits += 1;
        const label = `seed ${seed} step ${step} ${config}/${tool}/${selected} ${commit ? 'commit' : 'preview'} ${JSON.stringify(fault)}`;
        if (books.threw) problems.push(`${label}: threw ${String(books.threw)}`);
        if (books.unbalanced.length)
          problems.push(`${label}: canvases ${books.unbalanced} not given back once per side`);
        if (books.heldTouched.length) problems.push(`${label}: held canvases ${books.heldTouched} were released`);
      }
      // After everything above, a valid commit gives what a document that never saw a failure gives.
      const last = await call(handle, tool, selected, { kind: 'none' }, true);
      if (!last.answer) problems.push(`seed ${seed}: the closing commit was refused`);
      else {
        const clean = await referenceFor(config, tool, selected, commits + 1);
        if (pixelsOf(handle) !== clean.pixels) problems.push(`seed ${seed}: pixels differ from a clean run`);
        if (handle.result.current.store.history.length - baseHistory !== clean.history)
          problems.push(`seed ${seed}: history differs`);
      }
      expect(() => handle.unmount()).not.toThrow();
    }
    expect(problems).toEqual([]);
    expect(refusals).toBeGreaterThan(0);
  }, 120_000);
});
