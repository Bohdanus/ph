/**
 * PEWORK-2423 witness: what Layer from Background does when the canvas it made will not empty.
 *
 * A Background with a retained move is drawn onto a canvas of the conversion's own, copied, and that canvas is
 * then emptied by two bare assignments. Nothing reads the result. An ignored assignment leaves the canvas held
 * while the conversion publishes; one that throws is repeated by the cleanup, which throws again before it
 * reaches the other side or closes the copy.
 *
 * Real Store, `useLayers` and page scope; the canvas is a test double whose setters are made to fail, and
 * `createImageBitmap` is a stub. No browser has been seen to refuse these assignments. Each `it.fails` states
 * the behaviour wanted and turns into an unexpected pass once the canvas is retired with a checked receipt.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TrackedCanvas, installTrackedCanvas } from '@/__tests__/fixtures/trackedCanvas.ts';
import { NEW_LAYER_ACTION } from '@/util/constants.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createHistoryItem } from '../history-utils.ts';
import type { Layer } from '../layer-types.ts';
import { createAffineLayerOperation, createLayerSource } from '../layer-utils.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { hasLayerWork } from '../../hooks/layer-work.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import type { ToolArgs } from '../tool-types.ts';
import { useLayers, type BackgroundEdit } from '../useLayer.ts';

vi.mock('../layer-renderer.ts', async (importActual) => ({
  ...(await importActual<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: () => true,
}));

type Side = 'width' | 'height';
type Mode = 'ignores' | 'throws on' | 'takes and then throws on';

const plan = {
  armed: false,
  made: 0,
  fault: null as { mode: Mode; sides: readonly Side[] } | null,
  noContext: false,
};
/** The canvases made while a conversion ran; the first is the one it draws its presentation on. */
let scratch: Surface[] = [];
/** Whether the document's layer work was still claimed, at each emptying of one of those canvases. */
let claimed: boolean[] = [];

class Surface extends TrackedCanvas {
  faulted = false;

  constructor(width: number, height: number) {
    super(width, height);
    if (!plan.armed) return;
    this.faulted = plan.made++ === 0;
    scratch.push(this);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          if (value === 0) claimed.push(hasLayerWork('background'));
          const fault = value === 0 && this.faulted && plan.fault?.sides.includes(side) ? plan.fault.mode : null;
          if (fault === null) {
            own.set!.call(this, value);
            return;
          }
          if (fault === 'takes and then throws on') own.set!.call(this, value);
          else this.record(`set-${side}:${value}`);
          if (fault !== 'ignores') throw new Error(`the canvas refused its ${side}`);
        },
      });
    }
  }

  override getContext() {
    return plan.noContext && this.faulted ? (null as never) : super.getContext();
  }
}

const size = { width: 80, height: 60 };
let copies: Array<{ close: ReturnType<typeof vi.fn> }> = [];
let copyFails = false;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', Surface);
  Object.assign(plan, { armed: false, made: 0, fault: null, noContext: false });
  scratch = [];
  claimed = [];
  copies = [];
  copyFails = false;
  vi.stubGlobal('createImageBitmap', async () => {
    if (copyFails) throw new Error('the copy failed');
    const copy = { ...size, close: vi.fn() };
    copies.push(copy);
    return copy;
  });
});

afterEach(() => {
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
});

function openBackground(options: { retained: boolean }) {
  const { result } = renderHook(() => ({ store: useStore(), layers: useLayers() }), { wrapper: StoreProvider });
  const bitmap = options.retained ? new OffscreenCanvas(size.width, size.height) : { ...size, close: vi.fn() };
  const source = {
    kind: 'image' as const,
    bitmap: bitmap as ImageBitmap,
    name: 'Background',
    isBedrock: true as const,
    size,
  };
  const base = createLayerSource({ layerId: 'background', layers: {}, source });
  const background: Layer = options.retained
    ? { ...base, operations: [createAffineLayerOperation({ a: 1, b: 0, c: 0, d: 1, e: 6, f: 2 }, 'moved')] }
    : base;
  act(() => {
    result.current.store[0].canvasRef.current = document.createElement('canvas');
    result.current.store[0].toolOverlayRef.current = document.createElement('canvas');
    result.current.store[0].previewLayers.current = {};
    result.current.store[1]({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'background',
        history: [createHistoryItem({ layerId: background.id, actionName: NEW_LAYER_ACTION, layerSource: source })],
        updates: {
          layers: { [background.id]: background },
          activeLayerId: background.id,
          totalSize: size,
          documentFrame: documentFrameFromSize(size),
          hasImage: true,
        },
      },
    });
  });
  const state = () => result.current.store[0].getCurrentState();
  const convert = async (edit?: BackgroundEdit) => {
    let outcome: { value?: unknown; error?: Error } = {};
    plan.armed = true;
    await act(async () => {
      outcome = await result.current.layers.convertBedrockLayer(background.id, edit).then(
        (value) => ({ value }),
        (error: Error) => ({ error })
      );
    });
    plan.armed = false;
    return outcome;
  };
  return { state, convert, bitmap };
}

const canvas = () => scratch[0]!;
const reached = (side: Side) => canvas().events.some(({ kind }) => kind === `set-${side}:0`);

describe('a healthy conversion', () => {
  it('control: publishes the copy once and empties its canvas', async () => {
    const photo = openBackground({ retained: true });

    const { value } = await photo.convert();

    expect(value).toMatchObject({ isBedrock: false });
    expect([canvas().width, canvas().height]).toEqual([0, 0]);
    expect(photo.state().history).toHaveLength(2);
    expect(copies).toHaveLength(1);
    expect(copies[0]!.close).not.toHaveBeenCalled();
    expect(pageView().hasUnsettledMemory()).toBe(false);
  });

  it('control: a Background with its own bitmap makes no canvas and keeps that bitmap open', async () => {
    const photo = openBackground({ retained: false });

    const { value } = await photo.convert();

    expect(value).toMatchObject({ isBedrock: false, bitmap: photo.bitmap });
    expect(scratch).toHaveLength(0);
    expect((photo.bitmap as unknown as ImageBitmap).close).not.toHaveBeenCalled();
  });
});

/** The same canvas is owed, nothing heavy is admitted beside it, and once it behaves one retry empties it. */
function expectOwedUntilRetried(owed: Surface) {
  const page = pageView();
  expect(page.retirementStarted(owed)).toBe(true);
  expect(page.holdHeavy('the next producer')).toBeNull();
  plan.fault = null;
  expect(page.retryUnsettledMemory()).toBe(false);
  expect([owed.width, owed.height]).toEqual([0, 0]);
}

const BOTH: readonly Side[] = ['width', 'height'];
const SIDES = [
  ['width', ['width']],
  ['height', ['height']],
  ['width and height', BOTH],
] as const;

describe.each(SIDES)('a canvas that ignores the emptying of its %s', (_, sides) => {
  const run = async () => {
    plan.fault = { mode: 'ignores', sides };
    const photo = openBackground({ retained: true });
    return { photo, outcome: await photo.convert() };
  };

  it('control: the assignment is reached and the canvas keeps that side', async () => {
    await run();

    for (const side of sides) {
      expect(reached(side)).toBe(true);
      expect(canvas()[side]).toBeGreaterThan(0);
    }
  });

  it.fails('owes that canvas to the page until a retry empties it', async () => {
    await run();

    expectOwedUntilRetried(canvas());
  });

  it.fails('publishes nothing while the canvas is still held', async () => {
    const { outcome } = await run();

    expect(outcome.value).toBeNull();
  });
});

describe.each(['throws on', 'takes and then throws on'] as const)('a canvas that %s an emptying', (mode) => {
  describe.each(SIDES)('of its %s', (_, sides) => {
    const run = async () => {
      plan.fault = { mode, sides };
      const photo = openBackground({ retained: true });
      const before = photo.state();
      return { photo, before, outcome: await photo.convert() };
    };

    it('control: the conversion rejects and the document is unchanged', async () => {
      const { photo, before, outcome } = await run();

      expect(outcome.error?.message).toMatch(/^the canvas refused its/);
      expect(photo.state().layers).toBe(before.layers);
      expect(photo.state().history).toBe(before.history);
    });

    it.fails('closes the copy it never published', async () => {
      await run();

      expect(copies[0]!.close).toHaveBeenCalledTimes(1);
    });

    // A width or height that took effect before throwing has left nothing to owe.
    if (mode === 'throws on') {
      it.fails('owes that canvas to the page until a retry empties it', async () => {
        await run();

        expectOwedUntilRetried(canvas());
      });
    }

    it('control: once the canvas behaves, a retry converts the Background once', async () => {
      const { photo } = await run();
      plan.fault = null;

      const { value } = await photo.convert();

      expect(value).toMatchObject({ isBedrock: false });
      expect(photo.state().history).toHaveLength(2);
    });
  });

  it.fails('still tries the height after the width', async () => {
    plan.fault = { mode, sides: ['width'] };
    await openBackground({ retained: true }).convert();

    expect(reached('height')).toBe(true);
  });
});

describe('a failure before the canvas is emptied', () => {
  it('control: a failed copy rejects with its own error and the canvas is emptied', async () => {
    copyFails = true;

    const { error } = await openBackground({ retained: true }).convert();

    expect(error?.message).toBe('the copy failed');
    expect([canvas().width, canvas().height]).toEqual([0, 0]);
  });

  it.fails('reports the copy failure when the canvas then refuses to empty', async () => {
    copyFails = true;
    plan.fault = { mode: 'throws on', sides: BOTH };

    const { error } = await openBackground({ retained: true }).convert();

    expect(error?.message).toBe('the copy failed');
  });

  it('control: a canvas with no context is answered with null', async () => {
    plan.noContext = true;

    const outcome = await openBackground({ retained: true }).convert();

    expect(outcome).toEqual({ value: null });
  });

  it.fails('still answers null when that canvas refuses to empty', async () => {
    plan.noContext = true;
    plan.fault = { mode: 'throws on', sides: BOTH };

    const outcome = await openBackground({ retained: true }).convert();

    expect(outcome).toEqual({ value: null });
  });
});

// The Background Eraser hands the conversion a canvas of its own in place of the presentation one.
const erased: BackgroundEdit = () => ({
  canvas: new OffscreenCanvas(size.width, size.height),
  args: { toolName: 'eraser' } as ToolArgs,
});

describe('an edit that returns its own canvas', () => {
  it('control: both canvases are emptied and the edited copy is published once', async () => {
    const photo = openBackground({ retained: true });

    const { value } = await photo.convert(erased);

    expect(value).toMatchObject({ isBedrock: false });
    expect(scratch.map(({ width, height }) => [width, height])).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(photo.state().history).toHaveLength(2);
    expect(copies).toHaveLength(1);
    expect(copies[0]!.close).not.toHaveBeenCalled();
  });

  describe.each(['ignores', 'throws on'] as const)('when the canvas it replaces %s its emptying', (mode) => {
    const run = async () => {
      plan.fault = { mode, sides: BOTH };
      const photo = openBackground({ retained: true });
      return { photo, outcome: await photo.convert(erased) };
    };

    it('control: that canvas keeps its size while the edited one is emptied', async () => {
      await run();

      // The retained move makes the presentation canvas larger than the document.
      expect([canvas().width, canvas().height]).toEqual([86, 62]);
      expect([scratch[1]!.width, scratch[1]!.height]).toEqual([0, 0]);
    });

    it.fails('starts no copy while the replaced canvas is still held', async () => {
      await run();

      expect(copies).toHaveLength(0);
    });

    it.fails('owes the replaced canvas to the page', async () => {
      await run();

      expect(pageView().hasUnsettledMemory()).toBe(true);
    });
  });
});

describe('the layer work claim and the emptying', () => {
  it('control: after a good copy the canvas is emptied while the work is still claimed', async () => {
    await openBackground({ retained: true }).convert();

    expect(claimed).toEqual([true, true]);
  });

  it.fails('is still held when a failed copy leaves the canvas to the cleanup', async () => {
    copyFails = true;

    await openBackground({ retained: true }).convert();

    expect(claimed).toEqual([true, true]);
  });
});
