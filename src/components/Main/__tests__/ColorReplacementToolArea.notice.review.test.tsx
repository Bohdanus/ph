// Goes to: src/components/Main/__tests__/ColorReplacementToolArea.notice.review.test.tsx (a new file under src/: no registration entry is needed).
// Independent-review additions for the over-budget notice of the Color Replacement tool area. Same mocked store as
// ColorReplacementToolArea.test.tsx; every test passes on the current implementation and names the mutants it kills.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';

import { COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE, ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { defaultSettings } from '../../../tools/settings.ts';
import { COLOR_REPLACEMENT_MAX_STAGING_PIXELS } from '../../../tools/colorReplacement.ts';
import type { ColorReplacementToolArgs } from '../../../tools/colorReplacement.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { fieldOf, stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 8;

const storeState = vi.hoisted(
  (): {
    layers: LayersRecord;
    activeLayerId: string | null;
    documentId: string;
    documentRevision: number;
    historyIndex: number;
    branchRevision: number;
  } => ({
    layers: {},
    activeLayerId: null,
    documentId: 'review-document',
    documentRevision: 0,
    historyIndex: 0,
    branchRevision: 0,
  })
);

const toolState = vi.hoisted(
  (): { toolArgs: Record<string, unknown>; patches: Array<{ toolName: string; patch: Record<string, unknown> }> } => ({
    toolArgs: {},
    patches: [],
  })
);

const updates = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      containerRef: { current: document.createElement('div') },
      totalSize: { width: SIZE, height: SIZE },
      get layers() {
        return storeState.layers;
      },
      color: '#ff0000',
      get activeLayerId() {
        return storeState.activeLayerId;
      },
      get documentId() {
        return storeState.documentId;
      },
      get documentRevision() {
        return storeState.documentRevision;
      },
      get historyIndex() {
        return storeState.historyIndex;
      },
      get branchRevision() {
        return storeState.branchRevision;
      },
      getCurrentState: () => ({
        color: '#ff0000',
        layers: storeState.layers,
        activeLayerId: storeState.activeLayerId,
        documentId: storeState.documentId,
        documentRevision: storeState.documentRevision,
        historyIndex: storeState.historyIndex,
        branchRevision: storeState.branchRevision,
        totalSize: { width: SIZE, height: SIZE },
        documentFrame: null,
      }),
      documentFrame: null,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool: updates }) }));

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({
    toolArgs: toolState.toolArgs,
    patchToolArgs: (toolName: string, patch: unknown) => {
      toolState.patches.push({ toolName, patch: patch as Record<string, unknown> });
      if (toolName === 'color-replacement' && patch && typeof patch === 'object') {
        toolState.toolArgs = { ...toolState.toolArgs, ...(patch as Record<string, unknown>) };
      }
    },
  }),
}));

const mouseDown = { current: false };
// A STABLE function, as the real hook's is: a new one per render would make the area abandon its gesture on every re-render.
const releaseMockPointer = () => {
  mouseDown.current = false;
};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => {
      mouseDown.current = true;
      return true;
    },
    isPointerMoveValid: () => true,
    isPointerUpValid: () => {
      mouseDown.current = false;
      return true;
    },
    releasePointer: releaseMockPointer,
    isMouseDown: mouseDown,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

const GROUPED_CAP = `${COLOR_REPLACEMENT_MAX_STAGING_PIXELS.toLocaleString()} pixels`;
const SAMPLE = { r: 200, g: 200, b: 10, a: 255 };

const layerOfSize = (width: number, height: number, id: string) => {
  const imageData = fieldOf(SIZE, [200, 200, 10]);
  const layer = {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: { width, height, pixels: imageData.data },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width, height },
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos: { x: 0, y: 0, width, height } },
    operations: [],
  } as unknown as Layer;
  return layer;
};

/** An 8 x 8 layer carrying a doubling transform, so that staging it must build a presentation surface. */
const transformedSmall = (id: string) => {
  const layer = layerOfSize(SIZE, SIZE, id);
  layer.operations = [
    { enabled: true, kind: 'affine-transform', transform: { a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 } },
  ] as unknown as typeof layer.operations;
  return layer;
};

const setLayers = (active: string, ...layers: Layer[]) => {
  storeState.layers = Object.fromEntries(layers.map((layer) => [layer.id, layer]));
  storeState.activeLayerId = active;
};

const armed = (overrides: Partial<ColorReplacementToolArgs> = {}) => {
  toolState.toolArgs = { ...defaultSettings['color-replacement'], ...overrides } as unknown as Record<string, unknown>;
};

const click = (container: HTMLElement, x = 4, y = 4) => {
  const area = container.firstElementChild as HTMLElement;
  fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y });
  fireEvent.pointerUp(area, { clientX: x, clientY: y });
};

beforeEach(() => {
  resetDocumentGestures();
  stubPixelOffscreenCanvas();
  updates.mockClear();
  toolState.patches.length = 0;
  toolState.toolArgs = {};
  storeState.documentId = 'review-document';
  storeState.documentRevision = 0;
  storeState.historyIndex = 0;
  storeState.branchRevision = 0;
  mouseDown.current = false;
  storeState.layers = {};
  storeState.activeLayerId = null;
});

afterEach(() => {
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Counts canvas allocations without making them. */
const countingCanvas = () => {
  const allocations: Array<{ width: number; height: number }> = [];
  vi.stubGlobal(
    'OffscreenCanvas',
    class {
      constructor(width: number, height: number) {
        allocations.push({ width, height });
      }
      getContext() {
        // Any drawing call is accepted and does nothing; a read-back gives nothing.
        return new Proxy({}, { get: (_target, key) => vi.fn(() => (key === 'getImageData' ? null : undefined)) });
      }
    }
  );
  return allocations;
};

describe('the over-budget notice as the user meets it', () => {
  it('is one polite status that names the limit in pixels, however often the user tries again, and takes no focus', () => {
    countingCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setLayers('big', layerOfSize(3000, 3000, 'big'));
    armed({ sampleColor: null });
    const { container, getAllByRole } = render(
      <>
        <button type="button">elsewhere</button>
        <ColorReplacementToolArea className="area" />
      </>
    );
    const elsewhere = container.querySelector('button') as HTMLButtonElement;
    elsewhere.focus();
    const area = container.querySelector('.area') as HTMLElement;
    const clickArea = () => {
      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      fireEvent.pointerUp(area, { clientX: 4, clientY: 4 });
    };

    clickArea();
    const first = getAllByRole('status');
    expect(first).toHaveLength(1);
    const notice = first[0] as HTMLElement;
    expect(notice.getAttribute('aria-live')).toBe('polite');
    expect(notice.dataset.code).toBe('over-pixel-limit');
    expect(notice.textContent).toContain(GROUPED_CAP);
    expect(notice.textContent).toMatch(/Nothing was changed\.$/);
    expect(notice.querySelector('button, a, input, [tabindex]')).toBeNull();

    clickArea();
    clickArea();
    // The same node, not a new one each time: a status that is replaced is announced again, one that stays is not.
    expect(getAllByRole('status')).toHaveLength(1);
    expect(getAllByRole('status')[0]).toBe(notice);
    expect(document.activeElement).toBe(elsewhere);
    expect(isDocumentGestureOpen()).toBe(false);
    expect(toolState.patches).toEqual([]);
    expect(updates).not.toHaveBeenCalled();
  });

  it('schedules nothing: no timer is left when the notice is up or after the tool area unmounts', () => {
    vi.useFakeTimers();
    countingCanvas();
    setLayers('big', layerOfSize(3000, 3000, 'big'));
    armed({ sampleColor: null });
    const { container, getByRole, unmount } = render(<ColorReplacementToolArea className="area" />);
    click(container);
    expect(getByRole('status')).toBeTruthy();
    expect(vi.getTimerCount()).toBe(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is removed by the next staging that succeeds, in the same document, layer and tool (kills K01)', () => {
    setLayers('layer', layerOfSize(3000, 3000, 'layer'));
    armed({ sampleColor: null });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    click(container);
    expect(getByRole('status')).toBeTruthy();

    // The layer is now small (it was cropped, say): same id, so the same scope.
    setLayers('layer', layerOfSize(SIZE, SIZE, 'layer'));
    rerender(<ColorReplacementToolArea className="area" />);
    click(container);

    expect(queryByRole('status')).toBeNull();
    expect(toolState.patches).toEqual([{ toolName: 'color-replacement', patch: { sampleColor: SAMPLE } }]);
  });

  it('lets a stroke succeed after a refusal, with no notice left over (kills K01)', () => {
    setLayers('layer', layerOfSize(3000, 3000, 'layer'));
    armed({ sampleColor: SAMPLE, lineWidth: 4, smoothness: 0, limits: 'discontinuous' });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    click(container);
    expect(getByRole('status')).toBeTruthy();
    expect(updates).not.toHaveBeenCalled();

    setLayers('layer', layerOfSize(SIZE, SIZE, 'layer'));
    rerender(<ColorReplacementToolArea className="area" />);
    click(container);

    expect(updates).toHaveBeenCalledTimes(1);
    expect(queryByRole('status')).toBeNull();
  });

  it('does not come back when the user returns to the layer it was raised for (kills K09, K10)', () => {
    countingCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const big = layerOfSize(3000, 3000, 'big');
    const small = layerOfSize(SIZE, SIZE, 'small');
    setLayers('big', big, small);
    armed({ sampleColor: null });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    click(container);
    expect(getByRole('status')).toBeTruthy();

    storeState.activeLayerId = 'small';
    rerender(<ColorReplacementToolArea className="area" />);
    expect(queryByRole('status')).toBeNull();

    storeState.activeLayerId = 'big';
    rerender(<ColorReplacementToolArea className="area" />);
    expect(queryByRole('status')).toBeNull();

    // Only a new attempt raises it again.
    click(container);
    expect(getByRole('status')).toBeTruthy();
  });

  it('does not come back when the tool is left and chosen again without unmounting (kills K08)', () => {
    countingCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setLayers('big', layerOfSize(3000, 3000, 'big'));
    armed({ sampleColor: null });
    const { container, getByRole, queryByRole, rerender } = render(<ColorReplacementToolArea className="area" />);
    click(container);
    expect(getByRole('status')).toBeTruthy();

    toolState.toolArgs = { ...toolState.toolArgs, toolName: 'eraser' };
    rerender(<ColorReplacementToolArea className="area" />);
    expect(queryByRole('status')).toBeNull();
    toolState.toolArgs = { ...toolState.toolArgs, toolName: 'color-replacement' };
    rerender(<ColorReplacementToolArea className="area" />);
    expect(queryByRole('status')).toBeNull();
  });
});

describe('what counts as the size budget', () => {
  it.each([
    ['a plain Error', new Error('canvas lost')],
    ['a RangeError that is not the budget', new RangeError('Invalid canvas size')],
    ['a TypeError', new TypeError('not a constructor')],
  ])('%s while staging is logged and does not show the size notice (kills K03, K05)', (_name, failure) => {
    setLayers('layer', transformedSmall('layer'));
    armed({ sampleColor: null });
    vi.stubGlobal(
      'OffscreenCanvas',
      class {
        constructor() {
          throw failure;
        }
      }
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container, queryByRole } = render(<ColorReplacementToolArea className="area" />);

    click(container);

    expect(queryByRole('status')).toBeNull();
    expect(consoleError).toHaveBeenCalledWith(
      COLOR_REPLACEMENT_PRESENTATION_UNAVAILABLE,
      expect.stringContaining('cannot be staged'),
      failure
    );
    expect(toolState.patches).toEqual([]);
    expect(updates).not.toHaveBeenCalled();
  });

  it('measures what is presented, not the source: a 9 MP bitmap shown at half size is staged', () => {
    const allocations = countingCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const layer = layerOfSize(3000, 3000, 'layer');
    layer.operations = [
      { enabled: true, kind: 'affine-transform', transform: { a: 0.5, b: 0, c: 0, d: 0.5, e: 0, f: 0 } },
    ] as unknown as typeof layer.operations;
    setLayers('layer', layer);
    armed({ sampleColor: null });
    const { container, queryByRole } = render(<ColorReplacementToolArea className="area" />);

    click(container);

    expect(3000 * 3000).toBeGreaterThan(COLOR_REPLACEMENT_MAX_STAGING_PIXELS);
    // The presentation surface and the read-back canvas are both the presented 1500 x 1500, never the 3000 x 3000 source.
    expect(allocations.length).toBeGreaterThan(0);
    expect(allocations.every(({ width, height }) => width === 1500 && height === 1500)).toBe(true);
    expect(queryByRole('status')).toBeNull();
  });

  it('measures the area, not a side: a thin layer over the cap and a wide one at it', () => {
    countingCanvas();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    armed({ sampleColor: null });
    setLayers('thin', layerOfSize(COLOR_REPLACEMENT_MAX_STAGING_PIXELS + 1, 1, 'thin'));
    const over = render(<ColorReplacementToolArea className="area" />);
    click(over.container);
    expect(over.getByRole('status')).toBeTruthy();
    over.unmount();

    setLayers('wide', layerOfSize(COLOR_REPLACEMENT_MAX_STAGING_PIXELS, 1, 'wide'));
    const at = render(<ColorReplacementToolArea className="area" />);
    click(at.container);
    expect(at.queryByRole('status')).toBeNull();
  });
});
