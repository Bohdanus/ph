import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { createHistoryItem } from '../history-utils.ts';
import type { Layer, LayerOperation } from '../layer-types.ts';
import { createLayerSource, createAffineLayerOperation } from '../layer-utils.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../open-physical-scope.ts';
import { NEW_LAYER_ACTION } from '../../util/constants.ts';
import type { TextToolArgs } from '../../tools/text.ts';
import type { ToolArgs } from '../tool-types.ts';
import { TrackedCanvas, installTrackedCanvas, zeroings } from '../../__tests__/fixtures/trackedCanvas.ts';

/**
 * PEWORK-2398: the three consumers of the presentation canvas factory (a document rotation, the Small Caps draft and a Background
 * that becomes a layer) in the real hooks and the real store. Each asks the factory for a canvas in a browser with no offscreen
 * canvas, and the canvas takes its width and refuses its height. The real factory runs, in the one call that makes the canvas, in
 * that browser; everything around it is the ordinary test environment. A canvas the consumer never receives cannot be given back by
 * the consumer: the factory has already taken it to the page, so what these cases check is what the consumer does with the failure.
 * It keeps the failure, allocates nothing more, leaves the document as it was, and the page owes the canvas until one retry settles it.
 */

type Mode = 'healthy' | 'ignored' | 'thrown';
const browser = vi.hoisted(() => ({ withoutOffscreen: false }));
const plan = { sizeRefused: new Set<string>(), reset: new Map<string, Mode>(), healed: false, made: 0 };
const drawLayersToCanvas = vi.hoisted(() => vi.fn(() => true));
const rendered = vi.hoisted(() => ({ calls: 0 }));

vi.mock('../layer-renderer.ts', async (importActual) => {
  const actual = await importActual<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas };
});
vi.mock('../../tools/text.ts', async (importActual) => {
  const actual = await importActual<typeof import('../../tools/text.ts')>();
  return {
    ...actual,
    renderText: ((...args: Parameters<typeof actual.renderText>) => {
      rendered.calls += 1;
      return actual.renderText(...args);
    }) as typeof actual.renderText,
  };
});

/** The DOM canvases of the test in the order they were made: `0` is the first one the factory makes. */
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
          const key = `${this.ordinal}:${side}`;
          if (value !== 0 && plan.sizeRefused.has(key)) {
            this.record(`set-${side}:${value}`);
            throw new Error(`surface ${this.index} refused a ${side} of ${value}`);
          }
          const mode = value === 0 && !plan.healed ? (plan.reset.get(key) ?? 'healthy') : 'healthy';
          if (mode === 'healthy') {
            own.set!.call(this, value);
            return;
          }
          this.record(`set-${side}:${value}`);
          if (mode === 'thrown') throw new Error(`surface ${this.index} refused ${side}`);
        },
      });
    }
  }
}

/** The real factory, run in a browser with no offscreen canvas for the one call that asks it for a canvas. */
vi.mock('../presentation-canvas.ts', async (importActual) => {
  const actual = await importActual<typeof import('../presentation-canvas.ts')>();
  return {
    ...actual,
    createPresentationCanvas: (width: number, height: number) => {
      if (!browser.withoutOffscreen) return actual.createPresentationCanvas(width, height);
      const offscreen = Object.getOwnPropertyDescriptor(globalThis, 'OffscreenCanvas');
      const createElement = document.createElement;
      Object.defineProperty(globalThis, 'OffscreenCanvas', { configurable: true, value: undefined });
      document.createElement = ((tag: string) =>
        tag === 'canvas' ? new Surface(300, 150) : createElement.call(document, tag)) as typeof document.createElement;
      try {
        return actual.createPresentationCanvas(width, height);
      } finally {
        document.createElement = createElement;
        if (offscreen) Object.defineProperty(globalThis, 'OffscreenCanvas', offscreen);
      }
    },
  };
});

let made: readonly TrackedCanvas[] = [];
const dom = () => made.filter((canvas) => canvas instanceof Surface);

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  plan.sizeRefused.clear();
  plan.reset.clear();
  plan.healed = false;
  plan.made = 0;
  browser.withoutOffscreen = false;
  rendered.calls = 0;
  drawLayersToCanvas.mockReset();
  drawLayersToCanvas.mockReturnValue(true);
  made = installTrackedCanvas();
});

afterEach(() => {
  plan.healed = true;
  pageView().retryUnsettledMemory();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const owed = () => pageView().hasUnsettledMemory();
const pageRefusesHeavyWork = () => {
  const release = pageView().holdHeavy('a producer beside the canvas');
  release?.();
  return release === null;
};

/** The canvas the factory makes is surface 0 of the DOM canvases: it takes its width and refuses its height. */
const failing = (resets: Mode) => {
  browser.withoutOffscreen = true;
  plan.sizeRefused.add('0:height');
  if (resets !== 'healthy') {
    plan.reset.set('0:width', resets);
    plan.reset.set('0:height', resets);
  }
};
const REFUSED = ['ignored', 'thrown'] as const;

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

const SIZE = { width: 800, height: 600 };

function mount() {
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
  });
  return result;
}

/** Settles the canvas the factory took to the page: one retry empties it and the page takes heavy work again. */
function settle(surface: TrackedCanvas) {
  plan.healed = true;
  expect(pageView().retryUnsettledMemory()).toBe(false);
  expect(owed()).toBe(false);
  expect(pageRefusesHeavyWork()).toBe(false);
  expect([surface.width, surface.height]).toEqual([0, 0]);
}

describe('the Small Caps draft preview', () => {
  const rect = { x1: 12, y1: 8, x2: 112, y2: 58 };
  const draft = () =>
    ({
      toolName: 'text',
      text: 'Hello',
      angle: 0,
      fontSize: 64,
      lineHeight: 1.1,
      rect,
      bold: false,
      italic: false,
      fontFamily: 'Arial',
      color: '#000000',
      align: 'left',
      smallCaps: true,
    }) as TextToolArgs;

  function setup() {
    const result = mount();
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { totalSize: SIZE, documentFrame: documentFrameFromSize(SIZE), hasImage: true },
      });
      result.current.dispatch({ type: 'SET_TOOL_NAME', payload: 'text' });
    });
    // A document canvas that accepts the paint, so the preview can be rendered by the compositor.
    const canvas = document.createElement('canvas');
    canvas.width = SIZE.width;
    canvas.height = SIZE.height;
    Object.defineProperty(canvas, 'getContext', { configurable: true, value: vi.fn(() => null) });
    result.current.store.canvasRef.current = canvas;
    return result;
  }

  it('control: renders the draft and owes nothing', () => {
    const result = setup();

    let answer: string | undefined;
    act(() => {
      answer = result.current.layers.publishSmallCapsTextDraftPreview(draft(), rect);
    });

    expect(answer).toBe('rendered');
    expect(Object.keys(result.current.store.previewLayers.current)).toHaveLength(1);
    expect(owed()).toBe(false);
  });

  it('is unavailable, with nothing rendered or installed, when the canvas takes its width and refuses its height and empties', () => {
    const result = setup();
    failing('healthy');

    let answer: string | undefined;
    act(() => {
      answer = result.current.layers.publishSmallCapsTextDraftPreview(draft(), rect);
    });

    expect(answer).toBe('unavailable');
    expect(rendered.calls).toBe(0);
    expect(result.current.store.previewLayers.current).toEqual({});
    expect(dom()).toHaveLength(1);
    expect(dom().map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)(
    'is unavailable and the page owes the canvas when it %s on emptying, and the next draft renders',
    (mode) => {
      const result = setup();
      failing(mode);

      let answer: string | undefined;
      act(() => {
        answer = result.current.layers.publishSmallCapsTextDraftPreview(draft(), rect);
      });

      expect(answer).toBe('unavailable');
      expect(rendered.calls).toBe(0);
      expect(result.current.store.previewLayers.current).toEqual({});
      expect(dom()).toHaveLength(1);
      expect(dom().map(zeroings)).toEqual(['1w/1h']);
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(dom()[0]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      settle(dom()[0]!);
      browser.withoutOffscreen = false;
      act(() => {
        answer = result.current.layers.publishSmallCapsTextDraftPreview(draft(), rect);
      });
      expect(answer).toBe('rendered');
    }
  );
});

describe('a Background that becomes a layer', () => {
  const retained: LayerOperation = createAffineLayerOperation({ a: 1, b: 0, c: 0, d: 1, e: 6, f: 2 }, 'retained-move');

  function setupBackground() {
    const result = mount();
    const source = {
      kind: 'image',
      bitmap: new OffscreenCanvas(SIZE.width, SIZE.height),
      name: 'Background',
      isBedrock: true,
      size: SIZE,
    } as const;
    const base = createLayerSource({ layerId: 'background', layers: {}, source });
    const background: Layer = { ...base, operations: [retained] };
    const historyEntry = createHistoryItem({
      layerId: background.id,
      actionName: NEW_LAYER_ACTION,
      layerSource: source,
    });
    act(() => {
      result.current.dispatch({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'background-with-a-retained-move',
          history: [historyEntry],
          updates: {
            layers: { [background.id]: background },
            activeLayerId: background.id,
            totalSize: SIZE,
            documentFrame: documentFrameFromSize(SIZE),
            hasImage: true,
          },
        },
      });
    });
    return { result, background };
  }

  it('control: is converted through a canvas made for its retained move and owes nothing', async () => {
    const { result, background } = setupBackground();

    const converted = await act(async () => result.current.layers.convertBedrockLayer(background.id));

    expect(converted).not.toBeNull();
    expect(owed()).toBe(false);
  });

  it('is left as it was, and owes nothing, when the canvas takes its width, refuses its height and empties', async () => {
    const { result, background } = setupBackground();
    const layersBefore = result.current.store.layers;
    const historyBefore = result.current.store.history;
    failing('healthy');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    const converted = await act(async () => result.current.layers.convertBedrockLayer(background.id));

    expect(converted).toBeNull();
    expect(errors).toHaveBeenCalledWith('Unable to materialize the Background layer presentation', expect.any(Error));
    expect(result.current.store.layers).toEqual(layersBefore);
    expect(result.current.store.history).toEqual(historyBefore);
    expect(dom()).toHaveLength(1);
    expect(dom().map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)(
    'is left as it was and the page owes the canvas when it %s on emptying, and the next conversion succeeds',
    async (mode) => {
      const { result, background } = setupBackground();
      const layersBefore = result.current.store.layers;
      const historyBefore = result.current.store.history;
      failing(mode);
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const converted = await act(async () => result.current.layers.convertBedrockLayer(background.id));

      expect(converted).toBeNull();
      expect(result.current.store.layers).toEqual(layersBefore);
      expect(result.current.store.history).toEqual(historyBefore);
      expect(dom()).toHaveLength(1);
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(dom()[0]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      settle(dom()[0]!);
      browser.withoutOffscreen = false;
      const again = await act(async () => result.current.layers.convertBedrockLayer(background.id));
      expect(again).not.toBeNull();
    }
  );
});

describe('a document rotation', () => {
  const rect = { x1: 100, y1: 80, x2: 500, y2: 400 };
  const ANGLE = 0.3;

  function setupRaster() {
    const result = mount();
    const pos = { x: 100, y: 100, width: 60, height: 40 };
    const raster: Layer = {
      id: 'raster',
      name: 'Raster',
      isBedrock: false,
      bitmap: null,
      tmpCanvas: new OffscreenCanvas(60, 40),
      pos,
      presentationBounds: { ...pos },
      source: { kind: 'tool', args: { toolName: 'shape' } as ToolArgs, pos },
      visible: true,
      opacity: 1,
      locked: false,
      blendMode: 'source-over',
      order: 0,
      operations: [],
    } as unknown as Layer;
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: {
          layers: { [raster.id]: raster },
          activeLayerId: raster.id,
          totalSize: SIZE,
          documentFrame: documentFrameFromSize(SIZE),
          hasImage: true,
        },
      });
    });
    return { result, raster };
  }

  it('control: rotates the layer through a canvas of its own and owes nothing', () => {
    const { result, raster } = setupRaster();

    let applied = false;
    act(() => {
      applied = result.current.layers.applyDocumentCrop(rect, ANGLE);
    });

    expect(applied).toBe(true);
    expect(result.current.store.layers[raster.id]!.tmpCanvas).not.toBe(raster.tmpCanvas);
    expect(owed()).toBe(false);
  });

  it('is refused with the layers as they were, owing nothing, when the canvas takes its width, refuses its height and empties', () => {
    const { result } = setupRaster();
    const layersBefore = result.current.store.layers;
    const historyBefore = result.current.store.history;
    failing('healthy');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    let applied = true;
    act(() => {
      applied = result.current.layers.applyDocumentCrop(rect, ANGLE);
    });

    expect(applied).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      'applyDocumentCrop refused a document rotation that exceeds layer transform limits',
      expect.any(Error)
    );
    expect(result.current.store.layers).toBe(layersBefore);
    expect(result.current.store.history).toBe(historyBefore);
    expect(dom().map(zeroings)).toEqual(['1w/1h']);
    expect(owed()).toBe(false);
  });

  it.each(REFUSED)(
    'is refused and the page owes the canvas when it %s on emptying, and the next rotation succeeds',
    (mode) => {
      const { result, raster } = setupRaster();
      const layersBefore = result.current.store.layers;
      const historyBefore = result.current.store.history;
      failing(mode);
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      let applied = true;
      act(() => {
        applied = result.current.layers.applyDocumentCrop(rect, ANGLE);
      });

      expect(applied).toBe(false);
      expect(result.current.store.layers).toBe(layersBefore);
      expect(result.current.store.history).toBe(historyBefore);
      expect(result.current.store.layers[raster.id]!.tmpCanvas).toBe(raster.tmpCanvas);
      expect(dom()).toHaveLength(1);
      expect(owed()).toBe(true);
      expect(pageView().retirementStarted(dom()[0]!)).toBe(true);
      expect(pageRefusesHeavyWork()).toBe(true);

      settle(dom()[0]!);
      browser.withoutOffscreen = false;
      act(() => {
        applied = result.current.layers.applyDocumentCrop(rect, ANGLE);
      });
      expect(applied).toBe(true);
    }
  );
});
