/**
 * PEWORK-2430: a dense Eraser preview restores its private coverage into the retained raster backing. If giving back
 * that private surface cannot be confirmed, the page must keep the exact receipt and refuse the preview before it can
 * replace the last accepted presentation. The alternate route uses the real Eraser behind a wrapper, so it measures
 * the helper-owned opaque source without pretending the wrapper's returned coverage is ours to release.
 *
 * The open-defect cases are deliberately `it.fails`: today the best-effort `retireCanvas` path forgets failed
 * settlements and publishes the preview anyway. Convert these to ordinary tests when the runtime owns that receipt.
 */
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { installPixelCanvasElement, ownedBitmapFrom, readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../__tests__/fixtures/trackedCanvas.ts';
import { eraser } from '../../tools/eraser.ts';
import { defaultSettings } from '../../tools/settings.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { useHistory } from '../useHistory.ts';
import { useLayers } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const DOCUMENT = { width: 40, height: 30 };
const LAYER = { x: 6, y: 5, width: 12, height: 8 };
type Side = 'width' | 'height';
type Route = 'builtin coverage' | 'wrapped Eraser opaque source';
type ResetMode = 'ignored' | 'thrown';
type ResetFault = { mode: ResetMode; sides: readonly Side[]; healed: boolean };
type ReadFault = { nth: number; error: Error };

/** A tracked canvas whose ignored/thrown resets stay observable through the original exact object. */
class ScriptedCanvas extends TrackedCanvas {
  static made = 0;
  static resetFaults = new Map<number, ResetFault>();
  static readFaults = new Map<number, ReadFault>();

  readonly order: number;
  readonly resetAttempts: Record<Side, number> = { width: 0, height: 0 };
  private reads = 0;

  constructor(width: number, height: number) {
    super(width, height);
    this.order = ScriptedCanvas.made++;
    const resetFault = ScriptedCanvas.resetFaults.get(this.order);
    const readFault = ScriptedCanvas.readFaults.get(this.order);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value === 0) this.resetAttempts[side] += 1;
          if (
            value === 0 &&
            resetFault &&
            !resetFault.healed &&
            resetFault.sides.includes(side)
          ) {
            if (resetFault.mode === 'ignored') return;
            throw new Error(`the ${side} reset was refused`);
          }
          own.set!(value);
        },
      });
    }
    const read = this.ctx.getImageData.bind(this.ctx);
    this.ctx.getImageData = (...args: Parameters<typeof read>) => {
      const nth = this.reads++;
      if (readFault?.nth === nth) throw readFault.error;
      return read(...args);
    };
  }
}

type Plan = {
  resetFaults?: Map<number, ResetFault>;
  readFaults?: Map<number, ReadFault>;
};
const arm = (plan: Plan = {}) => {
  ScriptedCanvas.made = 0;
  ScriptedCanvas.resetFaults = plan.resetFaults ?? new Map();
  ScriptedCanvas.readFaults = plan.readFaults ?? new Map();
};

function useHarness() {
  const [store] = useStore();
  return { store, layers: useLayers(), history: useHistory() };
}
const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;
let made: readonly TrackedCanvas[] = [];
let logged: MockInstance<Console['error']>;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', ScriptedCanvas as unknown as typeof OffscreenCanvas);
  arm();
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const stroke = (variant = 0): ToolArgs =>
  ({
    toolName: 'eraser',
    mode: 'brush',
    lineWidth: 3 + (variant % 3),
    alpha: 0.5 + 0.1 * (variant % 5),
    hardness: 50,
    spacing: 25,
    flow: 100,
    color: '#000000',
    points: [
      { x: 2 + (variant % 4), y: 2 },
      { x: 7 + (variant % 3), y: 4 + (variant % 2) },
    ],
  }) as unknown as ToolArgs;

async function openDenseLayer() {
  const { result, unmount } = renderHook(useHarness, { wrapper: Providers });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: DOCUMENT }, true);
  });
  const bitmap = new OffscreenCanvas(24, 16) as unknown as TrackedCanvas;
  const paint = bitmap.getContext()!;
  for (let y = 0; y < bitmap.height; y++) {
    for (let x = 0; x < bitmap.width; x++) {
      paint.fillStyle = `rgba(${(x * 29) % 256}, ${(y * 31) % 256}, 90, ${0.4 + ((x + y) % 4) * 0.2})`;
      paint.fillRect(x, y, 1, 1);
    }
  }
  await act(async () => {
    await result.current.layers.createLayerFromBitmap({
      bitmap: bitmap as never,
      name: 'dense subject',
      pos: { ...LAYER },
    });
  });
  const id = result.current.store.activeLayerId!;
  const turned = { ...defaultSettings.transform, toolName: 'transform', rotate: 90 } as ToolArgs;
  await act(async () => {
    expect(await result.current.layers.updateLayerByTool({ id, toolArgs: turned })).toBe(true);
  });
  return { result, id, unmount };
}
type Handle = Awaited<ReturnType<typeof openDenseLayer>>;

const pixels = (source: unknown) => {
  const read = source ? readPixelSource(source) : null;
  return read ? `${read.width}x${read.height}:${Array.from(read.data).join(',')}` : 'none';
};

function snapshot(handle: Handle) {
  const store = handle.result.current.store;
  const state = store.getCurrentState();
  const layer = state.layers[handle.id]!;
  const preview = (store.previewLayers as { current: Record<string, { layer: { tmpCanvas: unknown } }> }).current[
    handle.id
  ]?.layer.tmpCanvas;
  const committed = layer.tmpCanvas ?? layer.bitmap;
  return {
    preview,
    previewPixels: pixels(preview),
    committed,
    committedPixels: pixels(committed),
    backing: layer.bitmap,
    backingPixels: pixels(layer.bitmap),
    position: { ...layer.pos },
    history: state.history,
    historyIndex: state.historyIndex,
    dirty: state.hasUnsavedChanges,
  };
}

function preview(handle: Handle, args: ToolArgs, plan: Plan = {}) {
  const mark = made.length;
  arm(plan);
  let answer = false;
  act(() => {
    answer = handle.result.current.layers.tempUpdateLayer({ id: handle.id, toolArgs: args });
  });
  const fresh = made.slice(mark);
  arm();
  return { answer, fresh };
}

function useWrappedEraser() {
  const spy = vi.spyOn(toolProcessors.eraser, 'imageProcessor');
  spy.mockImplementation((params) => eraser(params));
  return spy;
}

const ROUTES: readonly Route[] = ['builtin coverage', 'wrapped Eraser opaque source'];
const RESET_CASES = ROUTES.flatMap((route) =>
  (['ignored', 'thrown'] as const).flatMap((mode) =>
    (['width', 'height', 'both'] as const).map((side) => [route, mode, side] as const)
  )
);

describe('PEWORK-2430 healthy controls', () => {
  it('uses the actual built-in and wrapped Eraser paths with equal alpha pixels and geometry', async () => {
    const builtin = await openDenseLayer();
    const builtinCall = preview(builtin, stroke(2));
    const expected = snapshot(builtin);
    expect(builtinCall.answer).toBe(true);
    expect(builtinCall.fresh).toHaveLength(3); // staged raster, distinct processor output, private coverage
    expect(new Set(builtinCall.fresh).size).toBe(3);
    expect(expected.previewPixels).not.toBe('none');
    const builtinPreview = expected.preview;
    builtin.unmount();

    const wrapped = await openDenseLayer();
    const spy = useWrappedEraser();
    const wrappedCall = preview(wrapped, stroke(2));
    const actual = snapshot(wrapped);
    expect(spy).toHaveBeenCalledTimes(2); // layer output and opaque-input coverage, both from the real Eraser
    expect(wrappedCall.answer).toBe(true);
    expect(wrappedCall.fresh).toHaveLength(4); // plus the helper-owned opaque source
    expect(new Set(wrappedCall.fresh).size).toBe(4);
    expect(actual.previewPixels).toBe(expected.previewPixels);
    expect(actual.position).toEqual(expected.position);
    expect(actual.committedPixels).toBe(expected.committedPixels);
    expect(actual.preview).not.toBe(actual.committed);
    expect(builtinPreview).not.toBe(actual.preview);
    wrapped.unmount();
  });
});

describe('PEWORK-2430 private-surface reset debt', () => {
  it.fails.each(RESET_CASES)(
    '(open defect) %s with a %s %s reset keeps the old preview and refuses another producer until its exact receipt settles',
    async (route, mode, side) => {
      if (route === 'wrapped Eraser opaque source') useWrappedEraser();
      const handle = await openDenseLayer();
      const first = preview(handle, stroke(0));
      expect(first.answer).toBe(true);
      const accepted = snapshot(handle);

      const fault: ResetFault = {
        mode,
        sides: side === 'both' ? ['width', 'height'] : [side],
        healed: false,
      };
      const refused = preview(handle, stroke(1), { resetFaults: new Map([[2, fault]]) });
      const privateSurface = refused.fresh[2] as ScriptedCanvas;
      expect(privateSurface.order).toBe(2); // owned coverage on the built-in route; owned opaque source when wrapped
      expect(privateSurface.resetAttempts).toEqual({ width: 1, height: 1 });
      expect(privateSurface.width > 0 || privateSurface.height > 0).toBe(true);

      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(refused.answer).toBe(false);
      const afterRefusal = snapshot(handle);
      expect(afterRefusal.preview).toBe(accepted.preview);
      expect(afterRefusal.previewPixels).toBe(accepted.previewPixels);
      expect(afterRefusal.committed).toBe(accepted.committed);
      expect(afterRefusal.committedPixels).toBe(accepted.committedPixels);
      expect(afterRefusal.backing).toBe(accepted.backing);
      expect(afterRefusal.backingPixels).toBe(accepted.backingPixels);
      expect({ history: afterRefusal.history, cursor: afterRefusal.historyIndex, dirty: afterRefusal.dirty }).toEqual({
        history: accepted.history,
        cursor: accepted.historyIndex,
        dirty: accepted.dirty,
      });

      const sibling = pageView().holdHeavy('independent producer');
      sibling?.();
      expect(sibling).toBeNull();
      const countBeforeSameOwner = made.length;
      const sameOwner = preview(handle, stroke(2));
      expect(sameOwner.answer).toBe(false);
      expect(made.length).toBe(countBeforeSameOwner);
      expect(snapshot(handle).preview).toBe(accepted.preview);

      const beforeRetry = { ...privateSurface.resetAttempts };
      fault.healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect([privateSurface.width, privateSurface.height]).toEqual([0, 0]);
      expect(privateSurface.resetAttempts).toEqual({ width: beforeRetry.width + 1, height: beforeRetry.height + 1 });

      const startFresh = made.length;
      const fresh = preview(handle, stroke(3));
      expect(fresh.answer).toBe(true);
      expect(fresh.fresh).toHaveLength(route === 'builtin coverage' ? 3 : 4);
      expect(made.length - startFresh).toBe(route === 'builtin coverage' ? 3 : 4);
      const freshSnapshot = snapshot(handle);
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect(snapshot(handle).preview).toBe(freshSnapshot.preview);
      expect(pixels(freshSnapshot.preview)).toBe(freshSnapshot.previewPixels);
      handle.unmount();
    }
  );
});

describe('PEWORK-2430 primary restore failure', () => {
  it.fails.each(ROUTES)(
    '(open defect) %s preserves the prior accepted pixels when backing restoration fails, and remembers the private cleanup receipt',
    async (route) => {
      if (route === 'wrapped Eraser opaque source') useWrappedEraser();
      const handle = await openDenseLayer();
      preview(handle, stroke(0));
      const accepted = snapshot(handle);
      const restoreError = new Error('injected backing coverage read failure');
      const coverageOrder = route === 'builtin coverage' ? 2 : 3;
      const fault: ResetFault = { mode: 'ignored', sides: ['width', 'height'], healed: false };
      const failed = preview(handle, stroke(1), {
        resetFaults: new Map([[2, fault]]),
        readFaults: new Map([[coverageOrder, { nth: 1, error: restoreError }]]),
      });
      const privateSurface = failed.fresh[2] as ScriptedCanvas;

      expect(failed.answer).toBe(false);
      expect(logged.mock.calls.some(([error]) => error === restoreError)).toBe(true);
      expect(pageView().hasUnsettledMemory()).toBe(true);
      expect(privateSurface.resetAttempts).toEqual({ width: 1, height: 1 });
      const after = snapshot(handle);
      expect(after.preview).toBe(accepted.preview);
      expect(after.previewPixels).toBe(accepted.previewPixels);
      expect(after.committed).toBe(accepted.committed);
      expect(after.committedPixels).toBe(accepted.committedPixels);
      expect(after.backing).toBe(accepted.backing);
      expect(after.backingPixels).toBe(accepted.backingPixels);
      expect({ history: after.history, cursor: after.historyIndex, dirty: after.dirty }).toEqual({
        history: accepted.history,
        cursor: accepted.historyIndex,
        dirty: accepted.dirty,
      });

      fault.healed = true;
      expect(pageView().retryUnsettledMemory()).toBe(false);
      expect([privateSurface.width, privateSurface.height]).toEqual([0, 0]);
      handle.unmount();
    }
  );
});
