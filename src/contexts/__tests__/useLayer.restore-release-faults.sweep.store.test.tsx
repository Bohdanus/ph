/**
 * A refused preview on a layer that keeps more pixels than its frame shows leaves no canvas behind, whichever step of
 * whichever canvas the call made fails, driven through the real hook: the Eraser (which measures its coverage on a
 * canvas of its own and restores the backing with it) and a processor that grows the layer (a Smudge that carries
 * pixels past the frame; the growth makes the restoration allocate the grown raster).
 *
 * The books after every refused call: each canvas the call made and nothing holds is given back, each side once; nothing
 * the store holds (the layer's raster, the preview shown) is reset; the value that stopped the call is the value that
 * was reported, by identity, also when every reset is refused; the answer is `false` and the layer, its history and its
 * preview are as they were. An accepted call is not held to the books: its staged surface and the previous preview are
 * left to the garbage collector by design, and that is another card.
 */
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { reachableCanvases } from '../../__tests__/fixtures/canvasFaults.ts';
import {
  armSentinel,
  disarmSentinel,
  installSentinelCanvas,
  resetAttempts,
  sentinel,
  sentinelFired,
  wasResized,
  type SentinelCleanup,
  type SentinelStep,
} from '../../__tests__/fixtures/sentinelCanvas.ts';
import type { TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
const STEPS: readonly SentinelStep[] = ['construct', 'nullContext', 'contextThrows', 'read', 'draw', 'write'];
const CLEANUPS: readonly SentinelCleanup[] = ['none', 'both'];

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

let made: readonly TrackedCanvas[] = [];
let logged: MockInstance<Console['error']>;

beforeEach(() => {
  made = installSentinelCanvas();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  disarmSentinel();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function openDense(turned: boolean) {
  const { result, unmount } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const bitmap = new OffscreenCanvas(24, 16) as unknown as TrackedCanvas;
  for (let index = 0; index < 24 * 16; index++) {
    bitmap.ctx.pixels.set([(index * 29) % 256, (index * 31) % 256, 90, 100 + (index % 150)], index * 4);
  }
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({ bitmap: bitmap as never, name: 'subject', pos: { ...LAYER } });
  });
  const id = result.current.store.activeLayerId!;
  if (turned) {
    await act(async () => {
      await result.current.layers.updateLayerByTool({
        id,
        toolArgs: { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs,
      });
    });
  }
  return { result, id, unmount, bitmap };
}

const eraserStroke = (flow: boolean) =>
  ({
    toolName: 'eraser',
    mode: 'brush',
    lineWidth: 4,
    alpha: 0.8,
    hardness: 50,
    spacing: 25,
    ...(flow ? { flow: 100 } : {}),
    color: '#000000',
    points: [
      { x: 2, y: 2 },
      { x: 8, y: 5 },
    ],
  }) as unknown as ToolArgs;

/** The shown preview and the committed raster, as bytes, with the history length. */
type Handle = Awaited<ReturnType<typeof openDense>>;
const state = (handle: Handle) => {
  const { store } = handle.result.current;
  const live = (store.previewLayers as { current: Record<string, { layer: { tmpCanvas: unknown } }> }).current[
    handle.id
  ]?.layer.tmpCanvas;
  const layer = store.layers[handle.id]!;
  const bytes = (source: unknown) => {
    const read = source ? readPixelSource(source) : null;
    return read ? `${read.width}x${read.height}:${Array.from(read.data).join(',')}` : 'none';
  };
  return { preview: bytes(live), committed: bytes(layer.tmpCanvas ?? layer.bitmap), history: store.history.length };
};

type Plan = { step: SentinelStep; ordinal: number; cleanup: SentinelCleanup };

/** One refused-or-accepted preview under one fault; the problems found. */
function judge(handle: Handle, label: string, toolArgs: ToolArgs, plan: Plan): string[] {
  const before = state(handle);
  const heldBefore = reachableCanvases(handle.result.current.store);
  const mark = made.length;
  const errors = logged.mock.calls.length;
  armSentinel(plan);
  let answer = true;
  act(() => {
    answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs });
  });
  const marker = sentinel();
  const fired = sentinelFired();
  disarmSentinel();

  const problems: string[] = [];
  const say = (text: string) => problems.push(`${label}: ${text}`);
  if (marker && answer) say('a failing step was swallowed');
  if (!answer) {
    const reported = logged.mock.calls.slice(errors).map((call) => call[0]);
    if (marker && !reported.includes(marker)) say('the stopping value was not the one reported');
    if (reported.some((value) => value instanceof Error && value.message === 'The canvas cannot be resized')) {
      say('a refused reset was reported in place of the stopping value');
    }
    const heldAfter = reachableCanvases(handle.result.current.store);
    for (const canvas of made.slice(mark)) {
      const seen = resetAttempts(canvas);
      const want = heldAfter.has(canvas) ? { width: 0, height: 0 } : { width: 1, height: 1 };
      if (seen.width !== want.width || seen.height !== want.height) {
        say(`canvas #${canvas.index} (${canvas.constructedAs.join('x')}) reset ${seen.width}w/${seen.height}h`);
      }
    }
    const after = state(handle);
    if (JSON.stringify(after) !== JSON.stringify(before)) say('the layer, its history or its preview changed');
  }
  for (const canvas of heldBefore) if (wasResized(canvas)) say(`a held canvas #${canvas.index} was reset`);
  if (!fired && !answer) say('refused although no step failed');
  return problems;
}

async function sweep(turned: boolean, toolArgs: ToolArgs, label: string): Promise<string[]> {
  const handle = await openDense(turned);
  // How many canvases an accepted call makes, to know how far the ordinals go.
  const mark = made.length;
  armSentinel({ step: null, cleanup: 'none' });
  act(() => {
    handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs });
  });
  disarmSentinel();
  const count = made.length - mark;
  const problems: string[] = [];
  // A refused call changes nothing, so one document serves the whole sweep; an accepted one only replaces the preview.
  for (const cleanup of CLEANUPS) {
    for (const step of STEPS) {
      if (cleanup !== 'none' && step !== 'read' && step !== 'nullContext') continue;
      for (let ordinal = 0; ordinal <= count; ordinal++) {
        problems.push(
          ...judge(handle, `${label} ${step}@${ordinal} reset ${cleanup}`, toolArgs, { step, ordinal, cleanup })
        );
      }
    }
  }
  handle.unmount();
  return problems;
}

describe('a refused preview on a dense layer, one failing step at a time', () => {
  it.each([
    ['plain', false],
    ['turned', true],
  ] as const)('the Eraser (tip and flow) leaves nothing behind on a %s dense layer', async (_name, turned) => {
    expect(await sweep(turned, eraserStroke(false), 'eraser tip')).toEqual([]);
    expect(await sweep(turned, eraserStroke(true), 'eraser flow')).toEqual([]);
  });

  it.each([
    ['plain', false],
    ['turned', true],
  ] as const)('a processor that grows the layer leaves nothing behind on a %s dense layer', async (_name, turned) => {
    // A stand-in for a Smudge that carries pixels past the frame: it answers a canvas two columns wider and a position
    // patch, so the restoration has to make a grown raster to hold it.
    vi.spyOn(toolProcessors.invert, 'imageProcessor').mockImplementation(((params: {
        size: { width: number; height: number };
        layerOrigin: { x: number; y: number };
      }) =>
      () => {
        const output = new OffscreenCanvas(params.size.width + 2, params.size.height) as unknown as TrackedCanvas;
        output.ctx.pixels.fill(120);
        return [output, { x: params.layerOrigin.x - 2, width: params.size.width + 2 }];
      }) as never);

    expect(await sweep(turned, { toolName: 'invert' } as ToolArgs, 'growing processor')).toEqual([]);
  });
});
