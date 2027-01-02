import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer } from '../layer-types.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import type { ToolArgs } from '../tool-types.ts';
import { readPixelSource } from '../../__tests__/fixtures/pixelCanvas.ts';
import { TrackedCanvas, installTrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * PEWORK-2422: a document rotation makes one private canvas for each layer that holds a picture, and a later layer can fail after
 * an earlier one has produced its canvas. The real store and hooks run, with three raster layers and one that only takes a
 * retained operation, and every canvas the rotation makes is tracked. Nothing is published when a layer fails, so what stays is
 * what the canvases the rotation made still hold: every one of them, the failing layer's included, is owed back to the page
 * through one genuine receipt. The rows that state that are `it.fails` until the rotation gives its unpublished canvases back;
 * the controls beside them pin the failure schedule they rely on, so a row cannot fail for a reason that is not the receipt.
 * A mock of `retireScratch` is not used: the receipts are the page's own.
 */

type Mode = 'healthy' | 'ignored' | 'thrown';
const plan = {
  reset: new Map<string, Mode>(),
  nullContext: new Set<number>(),
  drawThrows: new Set<number>(),
  healed: false,
  made: 0,
  /** The canvas whose context request takes the page for a command, so the store refuses the rotation's commit. */
  commandAt: null as number | null,
  command: null as (() => void) | null,
};

/** The canvases the rotation makes, numbered from 0 in the order it makes them: the layers' own canvases are made before. */
class Surface extends TrackedCanvas {
  readonly ordinal = plan.made++;

  constructor(width: number, height: number) {
    super(width, height);
    for (const side of ['width', 'height'] as const) {
      const own = Object.getOwnPropertyDescriptor(this, side)!;
      Object.defineProperty(this, side, {
        configurable: true,
        get: own.get,
        set: (value: number) => {
          const mode =
            value === 0 && !plan.healed ? (plan.reset.get(`${this.ordinal}:${side}`) ?? 'healthy') : 'healthy';
          if (mode === 'healthy') {
            own.set!.call(this, value);
            return;
          }
          this.record(`set-${side}:${value}`);
          if (mode === 'thrown') throw new Error(`surface ${this.ordinal} refused ${side}`);
        },
      });
    }
    const context = this.ctx;
    const draw = context.drawImage.bind(context) as (...args: unknown[]) => void;
    (context as unknown as { drawImage: (...args: unknown[]) => void }).drawImage = (...args) => {
      if (plan.drawThrows.has(this.ordinal)) throw new Error(`surface ${this.ordinal} refused a draw`);
      draw(...args);
    };
  }

  getContext() {
    if (plan.commandAt === this.ordinal && !plan.command) {
      const held = openPhysicalScope().holdOperation('a command that holds the page during the rotation');
      if ('held' in held) plan.command = held.held.owner;
    }
    if (plan.nullContext.has(this.ordinal)) return null as never;
    return super.getContext();
  }
}

let made: readonly TrackedCanvas[] = [];

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  plan.reset.clear();
  plan.nullContext.clear();
  plan.drawThrows.clear();
  plan.healed = false;
  plan.made = 0;
  plan.commandAt = null;
  plan.command = null;
  made = installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', Surface as unknown as typeof OffscreenCanvas);
});

afterEach(() => {
  plan.command?.();
  plan.healed = true;
  // A debt that the heal does not settle is a finding of the row, not something to hide by resetting the scope.
  const unsettled = pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  expect(unsettled).toBe(false);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owed = () => pageView().hasUnsettledMemory();
const pageRefusesHeavyWork = () => {
  const release = pageView().holdHeavy('a producer beside the rotation');
  release?.();
  return release === null;
};

const SIZE = { width: 800, height: 600 };
const RECT = { x1: 100, y1: 80, x2: 500, y2: 400 };
const ANGLE = 0.3;
const COLOURS = [
  [255, 0, 0, 255],
  [0, 255, 0, 255],
  [0, 0, 255, 255],
] as const;

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

/** A layer that holds a picture of its own, with the bounds that make the rotation draw it again. */
function rasterLayer(id: string, order: number, colour: readonly number[]): Layer {
  const pos = { x: 100 + order * 70, y: 100, width: 60, height: 40 };
  const canvas = new TrackedCanvas(60, 40);
  canvas.ctx.fillStyle = `rgb(${colour[0]}, ${colour[1]}, ${colour[2]})`;
  canvas.ctx.fillRect(0, 0, 60, 40);
  return {
    id,
    name: id,
    isBedrock: false,
    bitmap: null,
    tmpCanvas: canvas,
    pos,
    presentationBounds: { ...pos },
    source: { kind: 'tool', args: { toolName: 'shape' } as ToolArgs, pos },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    operations: [],
  } as unknown as Layer;
}

/** A layer with no picture of its own: the rotation only adds a retained operation to it and makes no canvas. */
function borrowedLayer(order: number): Layer {
  const pos = { x: 20, y: 20, width: 30, height: 30 };
  return {
    id: 'borrowed',
    name: 'Borrowed',
    isBedrock: false,
    bitmap: null,
    tmpCanvas: null,
    pos,
    presentationBounds: null,
    source: { kind: 'tool', args: { toolName: 'shape' } as ToolArgs, pos },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    operations: [],
  } as unknown as Layer;
}

/** Bottom to top: raster a, raster b, a layer that only takes the operation, raster c. The rotation makes canvases 0, 1 and 2. */
function setup() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  const layers = [
    rasterLayer('a', 0, COLOURS[0]),
    rasterLayer('b', 1, COLOURS[1]),
    borrowedLayer(2),
    rasterLayer('c', 3, COLOURS[2]),
  ];
  act(() => {
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: {
        layers: Object.fromEntries(layers.map((layer) => [layer.id, layer])),
        activeLayerId: 'a',
        totalSize: SIZE,
        documentFrame: documentFrameFromSize(SIZE),
        hasImage: true,
      },
    });
  });
  const own = layers.map((layer) => layer.tmpCanvas as TrackedCanvas | null);
  const pixels = own.map((canvas) => (canvas ? Array.from(readPixelSource(canvas)!.data) : null));
  plan.made = 0;
  return { result, layers, own, pixels };
}
type Editor = ReturnType<typeof setup>;

function rotate(editor: Editor): boolean {
  let applied = true;
  act(() => {
    applied = editor.result.current.layers.applyDocumentCrop(RECT, ANGLE);
  });
  return applied;
}

/** The canvases the rotation made, in the order it made them: the first `count` of the canvases after the layers' own. */
const rotationCanvases = (): TrackedCanvas[] => made.filter((canvas): canvas is Surface => canvas instanceof Surface);

/** The failure a row asks for: the layer that is made third, the one for layer `c`, or the second, the one for layer `b`. */
type Failure = 'no context' | 'draw refused';
const fail = (ordinal: number, how: Failure) => {
  if (how === 'no context') plan.nullContext.add(ordinal);
  else plan.drawThrows.add(ordinal);
};

const SCHEDULES = [
  { label: 'the second layer has no context', ordinal: 1, how: 'no context' },
  { label: 'the second layer cannot be drawn', ordinal: 1, how: 'draw refused' },
  { label: 'the third layer has no context', ordinal: 2, how: 'no context' },
  { label: 'the third layer cannot be drawn', ordinal: 2, how: 'draw refused' },
] as const satisfies readonly { label: string; ordinal: number; how: Failure }[];

describe('a document rotation over three raster layers', () => {
  it('control: makes one canvas for each raster layer, none for the layer that only takes the operation, and owes nothing', () => {
    const editor = setup();

    expect(rotate(editor)).toBe(true);

    const stored = editor.result.current.store.layers;
    expect(rotationCanvases()).toHaveLength(3);
    expect(stored.a!.tmpCanvas).toBe(rotationCanvases()[0]);
    expect(stored.b!.tmpCanvas).toBe(rotationCanvases()[1]);
    expect(stored.borrowed!.tmpCanvas).toBeNull();
    expect(stored.c!.tmpCanvas).toBe(rotationCanvases()[2]);
    expect(stored.borrowed!.operations).toHaveLength(1);
    expect(owed()).toBe(false);
    expect(editor.result.current.store.history).toHaveLength(1);
    // What was published is kept: no canvas of an accepted layer is emptied, and the layers' own canvases are as they were.
    expect(rotationCanvases().map(zeroings)).toEqual(['0w/0h', '0w/0h', '0w/0h']);
    editor.own.forEach((canvas, index) => {
      if (canvas) expect(Array.from(readPixelSource(canvas)!.data)).toEqual(editor.pixels[index]);
    });
  });

  describe.each(SCHEDULES)('when $label', ({ ordinal, how }) => {
    const refusedAttempt = () => {
      const editor = setup();
      fail(ordinal, how);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const layersBefore = editor.result.current.store.layers;
      const historyBefore = editor.result.current.store.history;
      const frameBefore = editor.result.current.store.documentFrame;
      const applied = rotate(editor);
      return { editor, warn, layersBefore, historyBefore, frameBefore, applied };
    };

    it('control: refuses the rotation and publishes nothing, the layers\u2019 own canvases untouched', () => {
      const { editor, warn, layersBefore, historyBefore, frameBefore, applied } = refusedAttempt();

      expect(applied).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'applyDocumentCrop refused a document rotation that exceeds layer transform limits',
        expect.any(Error)
      );
      expect(editor.result.current.store.layers).toBe(layersBefore);
      expect(editor.result.current.store.history).toBe(historyBefore);
      expect(editor.result.current.store.documentFrame).toBe(frameBefore);
      // The canvases made up to the failing layer exist; none after it.
      expect(rotationCanvases()).toHaveLength(ordinal + 1);
      editor.own.forEach((canvas, index) => {
        if (!canvas) return;
        expect(zeroings(canvas)).toBe('0w/0h');
        expect(Array.from(readPixelSource(canvas)!.data)).toEqual(editor.pixels[index]);
      });
    });

    it.fails(
      'gives every canvas it made back through one receipt, the failing layer\u2019s included, and owes nothing',
      () => {
        const { applied } = refusedAttempt();
        expect(applied).toBe(false);

        expect(rotationCanvases().map(zeroings)).toEqual(Array.from({ length: ordinal + 1 }, () => '1w/1h'));
        expect(owed()).toBe(false);
      }
    );

    it('control: a fresh rotation after the failure publishes canvases of its own and one history entry', () => {
      const { editor } = refusedAttempt();
      plan.nullContext.clear();
      plan.drawThrows.clear();

      expect(rotate(editor)).toBe(true);

      const stored = editor.result.current.store.layers;
      const earlier = rotationCanvases().slice(0, ordinal + 1);
      for (const id of ['a', 'b', 'c']) {
        expect(earlier).not.toContain(stored[id]!.tmpCanvas);
        expect(stored[id]!.tmpCanvas).not.toBe(editor.layers.find((layer) => layer.id === id)!.tmpCanvas);
      }
      expect(editor.result.current.store.history).toHaveLength(1);
    });
  });

  describe.each(['ignored', 'thrown'] as const)(
    'when the first canvas made %s on emptying and the third layer has no context',
    (mode) => {
      const attempt = () => {
        const editor = setup();
        fail(2, 'no context');
        plan.reset.set('0:width', mode);
        plan.reset.set('0:height', mode);
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        return { editor, applied: rotate(editor) };
      };

      it('control: refuses the rotation with the layers as they were', () => {
        const { editor, applied } = attempt();

        expect(applied).toBe(false);
        expect(rotationCanvases()).toHaveLength(3);
        expect(editor.result.current.store.history).toHaveLength(0);
      });

      it.fails('owes the first canvas to the page, gives back the others, and the page takes no work beside it', () => {
        attempt();
        const [first, second, third] = rotationCanvases();

        expect(owed()).toBe(true);
        expect(pageView().retirementStarted(first!)).toBe(true);
        expect([second, third].map((canvas) => zeroings(canvas!))).toEqual(['1w/1h', '1w/1h']);
        expect(pageRefusesHeavyWork()).toBe(true);
      });

      it.fails('empties every canvas on the retry and lets the next rotation make its own', () => {
        const { editor } = attempt();
        plan.healed = true;

        expect(pageView().retryUnsettledMemory()).toBe(false);
        expect(
          rotationCanvases()
            .slice(0, 3)
            .map((canvas) => [canvas.width, canvas.height])
        ).toEqual([
          [0, 0],
          [0, 0],
          [0, 0],
        ]);
        plan.nullContext.clear();
        expect(rotate(editor)).toBe(true);
      });
    }
  );

  describe('when a command takes the page while the third canvas is made, so the store refuses the commit', () => {
    const attempt = () => {
      const editor = setup();
      plan.commandAt = 2;
      const { store } = editor.result.current;
      const before = {
        layers: store.layers,
        history: store.history,
        frame: store.documentFrame,
        branch: store.branchRevision,
        dirty: store.hasUnsavedChanges,
        active: store.activeLayerId,
      };
      const applied = rotate(editor);
      plan.command?.();
      plan.command = null;
      return { editor, layersBefore: before.layers, before, applied };
    };

    it('control: publishes nothing, the layers\u2019 own canvases untouched', () => {
      const { editor, layersBefore, before } = attempt();
      const { store } = editor.result.current;

      expect(store.layers).toBe(layersBefore);
      expect(store.history).toBe(before.history);
      expect(store.documentFrame).toBe(before.frame);
      expect(store.branchRevision).toBe(before.branch);
      expect(store.hasUnsavedChanges).toBe(before.dirty);
      expect(store.activeLayerId).toBe(before.active);
      // The made canvases were not adopted by any layer the store holds.
      const held = new Set<unknown>(Object.values(store.layers).map((layer) => layer.tmpCanvas));
      expect(rotationCanvases().some((canvas) => held.has(canvas))).toBe(false);
      expect(rotationCanvases()).toHaveLength(3);
      editor.own.forEach((canvas, index) => {
        if (!canvas) return;
        expect(zeroings(canvas)).toBe('0w/0h');
        expect(Array.from(readPixelSource(canvas)!.data)).toEqual(editor.pixels[index]);
      });
    });

    it.fails('answers false, as it does for every other refusal, when the store did not take the commit', () => {
      const { applied } = attempt();

      expect(applied).toBe(false);
    });

    it.fails('gives the three canvases it made back through one receipt each, and owes nothing', () => {
      attempt();

      expect(rotationCanvases().map(zeroings)).toEqual(['1w/1h', '1w/1h', '1w/1h']);
      expect(owed()).toBe(false);
    });
  });
});
