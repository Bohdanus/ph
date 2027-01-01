/**
 * PEWORK-2054: what a Paint Bucket or Magic Eraser click allocates to decide whether it replaces anything: admitted and
 * charged before it exists, and given back before the edit. The mocks repeat FillToolAreaPreflight.test.tsx's, which are
 * module-level and cannot be shared.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { FillToolArea } from '../FillToolArea.tsx';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { describeProcessorStaging } from '../../../contexts/presentation-evaluator.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { findToolProcessor } from '../../../tools/toolProcessors.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import type { BitmapSource, Selection } from '../../../contexts/general-types.ts';

const storeState = vi.hoisted(
  (): {
    color: string;
    documentFrame: { x: number; y: number; width: number; height: number } | null;
    layers: LayersRecord;
    activeLayerId: string | null;
    selections: Selection[];
    activeSelectionId: string | null;
  } => ({
    color: '#ff0000',
    documentFrame: null,
    layers: {},
    activeLayerId: null,
    selections: [],
    activeSelectionId: null,
  })
);
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));

/** Every surface the click drew on, and what of them was still sized when the edit was asked for. */
const probe = vi.hoisted(() => ({
  surfaces: new Set<{ width: number; height: number }>(),
  atCommit: [] as Array<{ unreleased: number; pageFree: boolean }>,
  refusals: [] as string[],
  ledger: null as unknown,
}));

vi.mock('../../../contexts/open-admission-gate.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getWorkspaceLedger: () => probe.ledger,
}));

vi.mock('../../../hooks/command-status-store.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  reportCommandRefusal: (refusal: { message: string }) => probe.refusals.push(refusal.message),
}));

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  composeDocumentSample: () => {
    const canvas = new OffscreenCanvas(6, 6);
    canvas.getContext('2d');
    return { bitmap: canvas, x: 0, y: 0 };
  },
}));

/** The `updateLayerByTool` calls the area made, each with the canvas the real processor returned. */
const committed = vi.hoisted((): Array<{ toolArgs: Record<string, unknown>; canvas: BitmapSource | null }> => []);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: 6, height: 6 },
      get layers() {
        return storeState.layers;
      },
      get color() {
        return storeState.color;
      },
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      get documentFrame() {
        return storeState.documentFrame;
      },
      get selections() {
        return storeState.selections;
      },
      get activeSelectionId() {
        return storeState.activeSelectionId;
      },
    },
    vi.fn(),
  ],
}));

/**
 * `updateLayerByTool` runs the REAL registered processor rather than recording the call and
 * returning. That is what lets the Opacity assertions below be about pixels: a test that only
 * checked "alpha reached the args" would pass even if the tool painted all-or-nothing.
 */
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    updateLayerByTool: ({ toolArgs }: { toolArgs: Record<string, unknown> }) => {
      const layer = storeState.layers[storeState.activeLayerId ?? ''];
      const owner = pageView().holdHeavy('the edit');
      probe.atCommit.push({
        unreleased: [...probe.surfaces].filter((surface) => surface.width || surface.height).length,
        pageFree: owner !== null,
      });
      owner?.();
      // The All Layers processor needs a composite that only the Store supplies.
      if (toolArgs.sampleAllLayers) return;
      const processor = findToolProcessor(toolArgs.toolName as never);
      if (!processor || !layer?.bitmap) return;
      const [canvas] = processor.imageProcessor({ bitmap: layer.bitmap, size: layer.pos })(toolArgs as never);
      committed.push({ toolArgs, canvas });
    },
    createLayerFromTool: vi.fn(),
  }),
}));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

type Raster = { width: number; height: number; data: Uint8ClampedArray };

let rasters = new WeakMap<object, Raster>();
let layerPixels: Uint8ClampedArray;

const makePixelContext = (raster: Raster) =>
  ({
    canvas: raster,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'high',
    save: () => {},
    restore: () => {},
    translate: () => {},
    scale: () => {},
    rotate: () => {},
    transform: () => {},
    setTransform: () => {},
    clearRect: () => {},
    globalCompositeOperation: 'source-over',
    globalAlpha: 1,
    fillStyle: '',
    // Every scratch canvas on this path is seeded from the layer's pixels, which is what
    // `drawImage(params.bitmap, 0, 0, w, h)` means for a real bitmap source.
    drawImage: vi.fn(() => {
      raster.data.set(layerPixels.subarray(0, raster.data.length));
    }),
    getImageData: vi.fn((_x: number, _y: number, width: number, height: number) => ({
      data: raster.data.slice(0, Math.max(0, width) * Math.max(0, height) * 4),
      width,
      height,
      colorSpace: 'srgb',
    })),
    putImageData: vi.fn((imageData: ImageData) => {
      raster.data.set(imageData.data.subarray(0, raster.data.length));
    }),
  }) as unknown as CanvasRenderingContext2D;

/**
 * Opt-in pixel read-back, exactly as the canvas stand-in in `src/test/setup.ts` documents it: the globally
 * installed context deliberately has no `getImageData`, so a test that needs pixels installs them.
 */
const installPixelCanvases = () => {
  vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (this: OffscreenCanvas) {
    probe.surfaces.add(this);
    let raster = rasters.get(this);
    if (!raster) {
      raster = {
        width: this.width,
        height: this.height,
        data: new Uint8ClampedArray(Math.max(0, this.width) * Math.max(0, this.height) * 4),
      };
      rasters.set(this, raster);
    }
    return makePixelContext(raster) as unknown as OffscreenCanvasRenderingContext2D;
  });
};

const solidPixels = (size: number, rgba: [number, number, number, number]) => {
  const data = new Uint8ClampedArray(size * size * 4);
  for (let index = 0; index < size * size; index++) {
    data[index * 4] = rgba[0];
    data[index * 4 + 1] = rgba[1];
    data[index * 4 + 2] = rgba[2];
    data[index * 4 + 3] = rgba[3];
  }
  return data;
};

const makeLayer = (id: string, pos: Layer['pos'], hasBitmap = true): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: hasBitmap
    ? ({ id: `${id}-bitmap`, width: Math.ceil(pos.width), height: Math.ceil(pos.height) } as unknown as BitmapSource)
    : null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  operations: [],
});

const renderArea = () => {
  const { container } = render(<FillToolArea className="test-fill-area" />);
  return container.firstElementChild as HTMLDivElement;
};

const click = (toolArea: HTMLDivElement, x: number, y: number, button = 0) => {
  fireEvent.pointerDown(toolArea, { button, clientX: x, clientY: y });
};

const scaled = {
  kind: 'affine-transform',
  enabled: true,
  transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 },
};

const transformedLayer = (): Layer => ({
  ...makeLayer('base', { x: 0, y: 0, width: 4, height: 4 }),
  operations: [scaled] as unknown as Layer['operations'],
});

const staged = () => {
  const layer = storeState.layers.base!;
  return describeProcessorStaging(layer, layer.bitmap!);
};

/** A document click on the first pixel of the presented raster. */
const clickOnLayer = (area: HTMLDivElement) =>
  click(area, Math.max(0, staged().bounds.x), Math.max(0, staged().bounds.y));

const sizes = () => [...probe.surfaces].map((surface) => surface.width + surface.height);

describe('FillToolArea preflight custody (PEWORK-2054)', () => {
  let constructed: string[];
  let blockRetirement = 0;
  let resetWorks = true;
  let failureMode: 'throw-both' | 'ignore-both' | 'ignore-width' | 'ignore-height' = 'throw-both';
  let broken: { width: number; height: number } | null = null;

  beforeEach(() => {
    resetOpenPhysicalScopeForTests();
    committed.length = 0;
    probe.surfaces.clear();
    probe.atCommit.length = 0;
    probe.refusals.length = 0;
    probe.ledger = null;
    rasters = new WeakMap();
    constructed = [];
    blockRetirement = 0;
    resetWorks = true;
    failureMode = 'throw-both';
    broken = null;
    const Native = OffscreenCanvas;
    vi.stubGlobal(
      'OffscreenCanvas',
      class extends Native {
        constructor(width: number, height: number) {
          super(width, height);
          constructed.push(`${width}x${height}`);
          if (constructed.length === blockRetirement) {
            broken = this;
            let w = width,
              h = height;
            Object.defineProperties(this, {
              width: {
                get: () => w,
                set: (n: number) => {
                  if (n === 0 && !resetWorks) {
                    if (failureMode === 'throw-both') throw new Error('forced width retirement failure');
                    if (failureMode === 'ignore-both' || failureMode === 'ignore-width') return;
                  }
                  w = n;
                },
              },
              height: {
                get: () => h,
                set: (n: number) => {
                  if (n === 0 && !resetWorks) {
                    if (failureMode === 'throw-both') throw new Error('forced height retirement failure');
                    if (failureMode === 'ignore-both' || failureMode === 'ignore-height') return;
                  }
                  h = n;
                },
              },
            });
          }
        }
      }
    );
    storeState.documentFrame = null;
    storeState.activeLayerId = 'base';
    storeState.selections = [];
    storeState.activeSelectionId = null;
    storeState.layers = { base: transformedLayer() };
    toolState.toolArgs = { toolName: 'paint-bucket', tolerance: 0, contiguous: true, alpha: 1, color: '#ff0000' };
    layerPixels = solidPixels(16, [255, 255, 255, 255]);
    installPixelCanvases();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    resetWorks = true;
    pageView().retryUnsettledMemory();
    expect(pageView().hasUnsettledMemory()).toBe(false);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    resetOpenPhysicalScopeForTests();
  });

  it('meets a layer whose staging makes a raster of its own', () => {
    expect(staged().makesSurface).toBe(true);
  });

  describe.each(['paint-bucket', 'magic-eraser'] as const)('with the %s', (toolName) => {
    beforeEach(() => {
      toolState.toolArgs = { ...toolState.toolArgs, toolName };
    });

    it('gives back every raster the question made before the edit is asked for', () => {
      clickOnLayer(renderArea());

      expect(probe.atCommit).toEqual([{ unreleased: 0, pageFree: true }]);
    });

    const refused = () => {
      expect(constructed).toEqual([]);
      expect(committed).toEqual([]);
    };

    it('allocates nothing while another heavy operation holds the page', () => {
      const area = renderArea();
      const other = pageView().holdHeavy('other work');

      clickOnLayer(area);

      refused();
      expect(probe.refusals).toHaveLength(1);
      other?.();
    });

    it('allocates nothing while memory is unconfirmed, and fills once it is confirmed', () => {
      const area = renderArea();
      let confirmed = false;
      pageView().retire({}, () => confirmed);

      clickOnLayer(area);

      refused();
      expect(probe.refusals).toHaveLength(1);
      confirmed = true;
      clickOnLayer(area);
      expect(committed).toHaveLength(1);
    });

    it('allocates nothing while a release callback is running', () => {
      const area = renderArea();

      pageView().runRelease(() => clickOnLayer(area));

      refused();
    });

    it('allocates nothing when the memory is not there, and leaves no charge', () => {
      const ledger = new WorkspaceMemoryLedger(64);
      probe.ledger = ledger;

      clickOnLayer(renderArea());

      expect(constructed).toEqual([]);
      expect(committed).toEqual([]);
      expect(probe.refusals[0]).toContain('not enough memory');
      expect(ledger.snapshot()).toMatchObject({ availableBytes: 64, openReservations: 0 });
    });

    it.each<[string, number, () => void]>([
      ['a layer that is staged', 16, () => {}],
      [
        'a layer matched as it is',
        12,
        () => {
          storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 4, height: 4 }) };
        },
      ],
    ])('asks for the whole working set of %s: one byte less is refused', (_name, perPixel, arrange) => {
      arrange();
      const layer = storeState.layers.base;
      const { rasterSize } = describeProcessorStaging(layer, layer.bitmap!);
      const need = rasterSize.width * rasterSize.height * perPixel;
      const area = renderArea();

      probe.ledger = new WorkspaceMemoryLedger(need - 1);
      click(area, 1, 1);
      expect(committed).toEqual([]);
      expect(probe.refusals[0]).toContain('not enough memory');

      probe.ledger = new WorkspaceMemoryLedger(need);
      click(area, 1, 1);
      expect(committed).toHaveLength(1);
    });

    it('returns its charge before the edit is asked for', () => {
      const ledger = new WorkspaceMemoryLedger(1_000_000);
      probe.ledger = ledger;

      clickOnLayer(renderArea());

      expect(committed).toHaveLength(1);
      expect(ledger.snapshot()).toMatchObject({ availableBytes: 1_000_000, openReservations: 0 });
    });

    it('leaves the layer’s own bitmap as it was when staging hands it back', () => {
      storeState.layers = { base: makeLayer('base', { x: 0, y: 0, width: 4, height: 4 }) };

      click(renderArea(), 1, 1);

      expect(committed).toHaveLength(1);
      expect(storeState.layers.base!.bitmap).toMatchObject({ width: 4, height: 4 });
    });

    it('stages nothing for a click beside the presented raster', () => {
      storeState.layers = { base: { ...transformedLayer(), operations: [] as Layer['operations'] } };
      storeState.layers.base!.bitmap = { width: 8, height: 8 } as unknown as BitmapSource;

      click(renderArea(), 5, 5);

      expect(constructed).toEqual([]);
      expect(committed).toEqual([]);
    });
  });

  it.each([
    ['paint-bucket stage', 'paint-bucket', false, 1, true, 'throw-both'],
    ['magic-eraser stage', 'magic-eraser', false, 1, true, 'throw-both'],
    ['paint-bucket readback', 'paint-bucket', false, 2, true, 'throw-both'],
    ['magic-eraser readback', 'magic-eraser', false, 2, true, 'throw-both'],
    ['all layers composite', 'paint-bucket', true, 1, true, 'throw-both'],
    ['all layers nested readback', 'paint-bucket', true, 2, true, 'throw-both'],
    ['ungated readback', 'paint-bucket', false, 2, false, 'throw-both'],
    ['readback silently ignores both resets', 'paint-bucket', false, 2, true, 'ignore-both'],
    ['readback silently ignores width reset', 'paint-bucket', false, 2, true, 'ignore-width'],
    ['readback silently ignores height reset', 'paint-bucket', false, 2, true, 'ignore-height'],
  ] as const)(
    'records actual unsettled private surface and refuses edit: %s',
    (_label, toolName, allLayers, index, qualified, mode) => {
      failureMode = mode;
      toolState.toolArgs = { ...toolState.toolArgs, toolName, sampleAllLayers: allLayers };
      const ledger = qualified ? new WorkspaceMemoryLedger(1_000_000) : null;
      probe.ledger = ledger;
      blockRetirement = index;
      resetWorks = false;
      const area = renderArea();
      clickOnLayer(area);
      expect(broken).not.toBeNull();
      expect(broken!.width > 0 || broken!.height > 0).toBe(true);
      if (failureMode !== 'ignore-height') expect(broken!.width).toBeGreaterThan(0);
      if (failureMode !== 'ignore-width') expect(broken!.height).toBeGreaterThan(0);
      expect({
        debt: pageView().hasUnsettledMemory(),
        commits: probe.atCommit.length,
        reservations: ledger?.snapshot().openReservations ?? 1,
      }).toEqual({ debt: true, commits: 0, reservations: 1 });
      expect(pageView().holdHeavy('unrelated work')).toBeNull();
      expect(probe.refusals.at(-1)).toMatch(/could not be released/);
      resetWorks = true;
      const next = pageView().holdHeavy('retry');
      expect(next).not.toBeNull();
      next?.();
      expect(broken!.width).toBe(0);
      expect(broken!.height).toBe(0);
      expect(pageView().hasUnsettledMemory()).toBe(false);
      if (ledger) expect(ledger.snapshot()).toMatchObject({ availableBytes: 1_000_000, openReservations: 0 });
      clickOnLayer(area);
      expect(probe.atCommit).toHaveLength(1);
    }
  );

  it('reports an unsettled composite even when All Layers matches nothing', () => {
    toolState.toolArgs = { ...toolState.toolArgs, sampleAllLayers: true };
    storeState.layers = { base: { ...transformedLayer(), pos: { x: 40, y: 40, width: 4, height: 4 } } };
    probe.ledger = new WorkspaceMemoryLedger(1_000_000);
    blockRetirement = 1;
    resetWorks = false;
    const area = renderArea();
    click(area, 1, 1);
    expect(probe.atCommit).toHaveLength(0);
    expect(pageView().hasUnsettledMemory()).toBe(true);
    expect(probe.refusals.at(-1)).toMatch(/could not be released/);
    expect(pageView().holdHeavy('independent producer')).toBeNull();
    resetWorks = true;
    pageView().retryUnsettledMemory();
    expect(pageView().hasUnsettledMemory()).toBe(false);
    click(area, 1, 1);
    expect(probe.atCommit).toHaveLength(0);
  });

  it('gives back what an All Layers click made when it matches nothing on the layer', () => {
    toolState.toolArgs = { ...toolState.toolArgs, sampleAllLayers: true };
    // Far outside the 6x6 composite, so no region found there reaches the layer.
    storeState.layers = { base: { ...transformedLayer(), pos: { x: 40, y: 40, width: 4, height: 4 } } };

    click(renderArea(), 1, 1);

    expect(committed).toEqual([]);
    expect(constructed.length).toBeGreaterThan(0);
    expect(sizes().filter(Boolean)).toEqual([]);
    expect(pageView().holdHeavy('next work')).not.toBeNull();
  });

  it('never stages the layer for an All Layers question', () => {
    toolState.toolArgs = { ...toolState.toolArgs, sampleAllLayers: true };
    const { width, height } = staged().rasterSize;
    let atCommit: string[] = [];
    probe.atCommit.push = ((entry: (typeof probe.atCommit)[number]) => {
      atCommit = [...constructed];
      return Array.prototype.push.call(probe.atCommit, entry);
    }) as typeof probe.atCommit.push;

    clickOnLayer(renderArea());

    expect(atCommit).not.toContain(`${width}x${height}`);
    expect(probe.atCommit[0]).toEqual({ unreleased: 0, pageFree: true });
  });
});
