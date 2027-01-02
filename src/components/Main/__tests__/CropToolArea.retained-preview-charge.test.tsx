/**
 * PEWORK-2347: the retained-pixel preview is charged to the workspace ledger, and a backing whose reset is not
 * confirmed keeps its charge until a retry confirms it.
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UseRectProps } from '../../../hooks/useRect.ts';
import type { Layer } from '../../../contexts/layer-types.ts';
import { CropToolArea } from '../CropToolArea.tsx';
import { drawLayersToCanvas } from '../../../contexts/layer-renderer.ts';
import { openPhysicalScope, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { SET_DOCUMENT_FRAME_ACTION } from '../../../util/constants.ts';
import { createPixelCanvasContext } from '../../../test/setup.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';

const CURRENT_FRAME = { x: 80, y: 100, width: 800, height: 600 };
const useRectProps = vi.hoisted((): { current: UseRectProps | null } => ({ current: null }));
const toolArgs = vi.hoisted(() => ({
  current: { toolName: 'crop' as const, rect: null, preRatioRect: null, aspectRatio: null, angle: 0 },
}));
/** One object for the whole run: the component memoises on the identity of these. */
const store = vi.hoisted(() => ({
  totalSize: { width: 800, height: 600 },
  viewState: { panX: 0, panY: 0, zoom: 1, fitScaleCompensation: 1, rotation: 0 },
  documentFrame: { x: 80, y: 100, width: 800, height: 600 },
  layers: {} as Record<string, unknown>,
  history: [] as unknown[],
  historyIndex: 0,
}));

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const refs = { containerRef: { current: null }, toolOverlayRef: { current: null }, canvasRef: { current: null } };
  return { useStore: () => [{ ...refs, ...store }, vi.fn()] };
});
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolArgs.current, setToolArgs: vi.fn() }),
}));
vi.mock('../../../contexts/useLayer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../contexts/useLayer.ts')>()),
  useLayers: () => ({ applyDocumentCrop: vi.fn(() => true) }),
}));
// A spy around the real renderer, so a call can be counted without replacing what it does.
vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(actual.drawLayersToCanvas) };
});
vi.mock('../../../hooks/useDevicePixelRatio.ts', () => ({ useDevicePixelRatio: () => 1 }));
vi.mock('../../../hooks/useRect.ts', () => ({
  ROTATE_HANDLE_OFFSET: 36,
  computeOverlayColor: vi.fn(() => 'rgba(255, 255, 255, 0.8)'),
  drawCropOverlay: vi.fn(),
  useRect: (props: UseRectProps) => {
    useRectProps.current = props;
    return {
      pointerHandlers: {
        onPointerDown: vi.fn(),
        onPointerMove: vi.fn(),
        onPointerUp: vi.fn(),
        onPointerCancel: vi.fn(),
      },
      rectHandles: { redraw: vi.fn() },
      pointerState: {
        dimensionsRef: {
          current: {
            innerWidth: 800,
            innerHeight: 600,
            outerWidth: 1000,
            outerHeight: 800,
            offsetX: 100,
            offsetY: 100,
            scale: 1,
          },
        },
        isMouseDown: { current: false },
      },
    };
  },
}));

/** The accepted layer: a borrowed raster the preview reads and must never reset or close. */
const bitmap = { width: 880, height: 700, close: vi.fn() };
const layer = {
  id: 'retained',
  name: 'retained',
  isBedrock: false,
  tmpCanvas: null,
  bitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos: { x: 0, y: 0, width: 880, height: 700 },
  operations: [],
  source: undefined,
} as unknown as Layer;

/** Every width written to a canvas, in order. */
let backingWrites: number[];
let contexts: Map<HTMLCanvasElement, CanvasRenderingContext2D>;
const widthProperty = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'width')!;

const fullSizeWrites = () => backingWrites.filter((width) => width >= CURRENT_FRAME.width);
const layerDraws = () =>
  [...contexts.values()].flatMap((context) =>
    vi.mocked(context.drawImage).mock.calls.filter((call) => (call[0] as unknown) === bitmap)
  );
const composedSource = (): HTMLCanvasElement => vi.mocked(drawLayersToCanvas).mock.calls[0][0];

function mountAndPaint() {
  const view = render(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
  act(() => useRectProps.current!.onRepaint?.({ x1: 0, y1: 0, x2: 800, y2: 600 }));
  const preview = () => view.container.querySelector<HTMLCanvasElement>('[data-testid="crop-retained-pixels-preview"]');
  return { ...view, preview };
}

beforeEach(() => {
  useRectProps.current = null;
  toolArgs.current = { toolName: 'crop', rect: null, preRatioRect: null, aspectRatio: null, angle: 0 };
  store.layers = { retained: layer };
  store.history = [
    {
      actionName: SET_DOCUMENT_FRAME_ACTION,
      args: { previousFrame: { x: 0, y: 0, width: 800, height: 600 }, nextFrame: CURRENT_FRAME },
    },
  ];
  store.historyIndex = 0;
  vi.mocked(drawLayersToCanvas).mockClear();
  bitmap.close.mockClear();
  contexts = new Map();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    const context = contexts.get(this) ?? createPixelCanvasContext(this);
    contexts.set(this, context);
    return context as never;
  });
  backingWrites = [];
  Object.defineProperty(HTMLCanvasElement.prototype, 'width', {
    ...widthProperty,
    set(this: HTMLCanvasElement, width: number) {
      backingWrites.push(width);
      widthProperty.set!.call(this, width);
    },
  });
});

afterEach(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, 'width', widthProperty);
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
});

/** One 880 x 700 backing. Two are kept and the renderer's three are transient. */
const SURFACE = 880 * 700 * 4;

function ledgerOf(bytes: number) {
  const ledger = new WorkspaceMemoryLedger(bytes);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
}

describe('Crop retained-pixel preview charge (PEWORK-2347)', () => {
  afterEach(() => setExportMemoryPolicy(null));

  it('fits a ledger of exactly five surfaces, keeps two charged and returns them on close', () => {
    const ledger = ledgerOf(5 * SURFACE);

    const view = mountAndPaint();

    expect(layerDraws()).toHaveLength(1);
    expect(ledger.snapshot().liveBytes).toBe(2 * SURFACE);
    view.unmount();
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('allocates nothing when the ledger is one byte short', () => {
    const ledger = ledgerOf(5 * SURFACE - 1);

    const view = mountAndPaint();

    expect(fullSizeWrites()).toEqual([]);
    expect(layerDraws()).toHaveLength(0);
    expect(view.preview()!.style.visibility).toBe('hidden');
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('keeps the charge while a reset is unconfirmed and returns it on the next retry', () => {
    const ledger = ledgerOf(5 * SURFACE);
    const view = mountAndPaint();
    const source = composedSource();
    let refuse = true;
    Object.defineProperty(source, 'width', {
      configurable: true,
      get: () => widthProperty.get!.call(source) as number,
      set: (width: number) => {
        if (refuse) throw new Error('reset refused');
        widthProperty.set!.call(source, width);
      },
    });

    view.unmount();

    expect(ledger.snapshot().liveBytes).toBe(2 * SURFACE);
    expect(openPhysicalScope().holdHeavy('next')).toBeNull();

    refuse = false;
    const release = openPhysicalScope().holdHeavy('next');
    expect(release).not.toBeNull();
    release!();
    expect([source.width, source.height]).toEqual([1, 1]);
    expect(ledger.snapshot().liveBytes).toBe(0);
    // The layer's own bitmap is borrowed: nothing here closes or resizes it.
    expect([bitmap.width, bitmap.height, bitmap.close.mock.calls.length]).toEqual([880, 700, 0]);
  });

  /** A frame before the crop that makes the recovery preview 960 x 720. */
  function grow(view: ReturnType<typeof mountAndPaint>) {
    store.history = [
      {
        actionName: SET_DOCUMENT_FRAME_ACTION,
        args: { previousFrame: { x: 0, y: 0, width: 960, height: 720 }, nextFrame: CURRENT_FRAME },
      },
    ];
    view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
  }

  const GROWN = 960 * 720 * 4;
  const backing = (canvas: HTMLCanvasElement) => [canvas.width, canvas.height];
  const pageIsFree = () => {
    const release = openPhysicalScope().holdHeavy('next');
    release?.();
    return release !== null;
  };

  it('moves the charge to the larger backing before the shown canvas grows', () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();

    grow(view);

    expect(backing(view.preview()!)).toEqual([960, 720]);
    expect(ledger.snapshot().liveBytes).toBe(2 * GROWN);
    view.unmount();
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it.each(['drawImage', 'clearRect'] as const)(
    'empties the grown canvas and its charge when %s throws on screen',
    (call) => {
      const ledger = ledgerOf(20 * SURFACE);
      const view = mountAndPaint();
      const shown = view.preview()!;
      vi.mocked(contexts.get(shown)![call] as () => void).mockImplementationOnce(() => {
        throw new Error('presentation refused');
      });
      vi.spyOn(console, 'error').mockImplementation(() => {});

      grow(view);

      expect(backing(shown)).toEqual([1, 1]);
      expect(shown.style.visibility).toBe('hidden');
      expect(ledger.snapshot().liveBytes).toBe(0);
      expect(pageIsFree()).toBe(true);
    }
  );

  it('keeps the previous preview and its charge when the larger one cannot be charged', () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...input) => {
      const granted = reserve(...input);
      if (granted.ok && input[0] > 0) {
        vi.spyOn(granted.reservation, 'materialize').mockImplementationOnce(() => {
          throw new Error('materialize refused');
        });
      }
      return granted;
    });

    grow(view);

    expect(backing(view.preview()!)).toEqual([880, 700]);
    expect(ledger.snapshot().liveBytes).toBe(2 * SURFACE);
    expect(pageIsFree()).toBe(true);
    view.unmount();
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('keeps the larger charge while the shown canvas can neither grow nor be reset, and retries', () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();
    const shown = view.preview()!;
    let refuse = true;
    Object.defineProperty(shown, 'width', {
      configurable: true,
      get: () => widthProperty.get!.call(shown) as number,
      set: (width: number) => {
        if (refuse) throw new Error('resize refused');
        widthProperty.set!.call(shown, width);
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    grow(view);

    expect(shown.style.visibility).toBe('hidden');
    expect(ledger.snapshot().liveBytes).toBe(2 * GROWN);
    expect(pageIsFree()).toBe(false);
    refuse = false;
    expect(pageIsFree()).toBe(true);
    expect(backing(shown)).toEqual([1, 1]);
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('frees the page and owes the reservation when neither the charge nor its return succeeds', () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const reserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...input) => {
      const granted = reserve(...input);
      if (granted.ok && input[0] > 0) {
        const { reservation } = granted;
        const fail = reservation.fail.bind(reservation);
        vi.spyOn(reservation, 'materialize').mockImplementationOnce(() => {
          throw new Error('materialize refused');
        });
        vi.spyOn(reservation, 'fail')
          .mockImplementationOnce(() => {
            throw new Error('return refused');
          })
          .mockImplementation(fail);
      }
      return granted;
    });

    grow(view);

    expect(backing(view.preview()!)).toEqual([880, 700]);
    // The retry that admits the next heavy work returns the reservation.
    expect(pageIsFree()).toBe(true);
    expect(ledger.snapshot().openReservations).toBe(0);
    view.unmount();
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('grows nothing when the composition for a larger preview leaves memory owed', async () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();
    const shown = view.preview()!;
    const compose = vi.mocked(drawLayersToCanvas).getMockImplementation()!;
    let owed = true;
    vi.mocked(drawLayersToCanvas).mockImplementationOnce((...args) => {
      openPhysicalScope().retire({}, () => !owed);
      return compose(...args);
    });

    grow(view);

    expect(backing(shown)).toEqual([880, 700]);
    expect(shown.style.visibility).toBe('hidden');
    expect(ledger.snapshot().liveBytes).toBe(2 * SURFACE);
    owed = false;
    openPhysicalScope().retryUnsettledMemory();
    // The next repaint, here of the same layers in a new object.
    store.layers = { retained: layer };
    await act(async () => view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />));
    expect(backing(view.preview()!)).toEqual([960, 720]);
    expect(view.preview()!.style.visibility).toBe('');
    view.unmount();
  });

  it('shows the larger preview before it resets the old source', () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();
    const source = composedSource();
    let owed = true;
    const shownAtReset: number[][] = [];
    Object.defineProperty(source, 'width', {
      configurable: true,
      get: () => widthProperty.get!.call(source) as number,
      set: (value: number) => {
        if (value !== 1 || !owed) return widthProperty.set!.call(source, value);
        shownAtReset.push(backing(view.preview()!));
      },
    });

    grow(view);

    expect(shownAtReset[0]).toEqual([960, 720]);
    expect(openPhysicalScope().hasUnsettledMemory()).toBe(true);
    owed = false;
    openPhysicalScope().retryUnsettledMemory();
    expect(backing(source)).toEqual([1, 1]);
    view.unmount();
    expect(ledger.snapshot().liveBytes).toBe(0);
  });

  it('drops the preview when the shown canvas will not take the size of a redraw', () => {
    const ledger = ledgerOf(20 * SURFACE);
    const view = mountAndPaint();
    const shown = view.preview()!;
    Object.defineProperty(shown, 'width', { configurable: true, get: () => 1, set: () => {} });
    store.history = [
      {
        actionName: SET_DOCUMENT_FRAME_ACTION,
        args: { previousFrame: { x: 160, y: 200, width: 800, height: 600 }, nextFrame: CURRENT_FRAME },
      },
    ];

    view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);

    expect(view.preview()!.style.visibility).toBe('hidden');
    expect(ledger.snapshot().liveBytes).toBe(0);
    expect(pageIsFree()).toBe(true);
    view.unmount();
  });

  it('does not copy a source composed for other layers than the ones shown', () => {
    const view = mountAndPaint();
    const context = contexts.get(view.preview()!)!;
    const shownLayers = store.layers;
    const compose = vi.mocked(drawLayersToCanvas).getMockImplementation()!;
    let owed = true;
    // The debt appears once the source holds the new layers: the renderer begins no composition beside memory owed.
    vi.mocked(drawLayersToCanvas).mockImplementationOnce((...args) => {
      const composed = compose(...args);
      openPhysicalScope().retire({}, () => !owed);
      return composed;
    });
    const rerender = () => view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);
    store.layers = { retained: layer };
    rerender();
    owed = false;
    openPhysicalScope().retryUnsettledMemory();
    const copies = vi.mocked(context.drawImage).mock.calls.length;

    // Back to the layers on screen, and their composition fails without touching the source.
    vi.mocked(drawLayersToCanvas).mockImplementationOnce(() => false);
    store.layers = shownLayers;
    rerender();

    // Nothing is copied over what is on screen, and it stays hidden until a composition succeeds.
    expect(context.drawImage).toHaveBeenCalledTimes(copies);
    expect(view.preview()!.style.visibility).toBe('hidden');
    view.unmount();
  });

  it('does not move the overlay to a frame whose pixels could not be presented', () => {
    const view = mountAndPaint();
    const shown = view.preview()!;
    const placed = shown.style.left;
    // Only the shown canvas loses its context; the composed source keeps drawing.
    Object.defineProperty(shown, 'getContext', { configurable: true, value: () => null });
    // The same retained size around another origin, so the shown canvas is reused.
    store.history = [
      {
        actionName: SET_DOCUMENT_FRAME_ACTION,
        args: { previousFrame: { x: 160, y: 200, width: 800, height: 600 }, nextFrame: CURRENT_FRAME },
      },
    ];

    view.rerender(<CropToolArea className="crop" overlayCtxRef={{ current: null }} />);

    expect(backing(view.preview()!)).toEqual([880, 700]);
    expect(view.preview()!.style.left).toBe(placed);
    expect(view.preview()!.style.visibility).toBe('hidden');
    view.unmount();
  });

  it('hides the preview cut around an older frame while the page is held, then redraws it', async () => {
    const view = mountAndPaint();
    const release = openPhysicalScope().holdHeavy('independent work')!;
    backingWrites.length = 0;

    await act(async () => grow(view));

    expect(view.preview()!.style.visibility).toBe('hidden');
    expect(fullSizeWrites()).toEqual([]);
    await act(async () => release());
    expect(view.preview()!.style.visibility).toBe('');
    expect(backing(view.preview()!)).toEqual([960, 720]);
  });

  it('allocates nothing inside a release, and renders once after it', async () => {
    const end = openPhysicalScope().beginRelease();

    const view = mountAndPaint();

    expect(fullSizeWrites()).toEqual([]);
    expect(layerDraws()).toHaveLength(0);
    await act(async () => end());
    expect(layerDraws()).toHaveLength(1);
    expect(view.preview()!.style.visibility).toBe('');
  });
});
