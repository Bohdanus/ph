// PEWORK-2056: Red Eye takes the page before it stages or reads anything, and gives back the raster it staged for the read.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { RedEyeToolArea } from '../RedEyeToolArea.tsx';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import type { ProcessorStaging } from '../../../contexts/presentation-evaluator.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { fieldOf, stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 8;
const BUSY = /could not start while other work is using memory/;
const OWED =
  /could not be released, so editing and saving may be blocked\. If you have to reload the page, unsaved changes may be lost/;
const SKIN = [200, 200, 200] as const;

const staged = vi.hoisted((): { results: ProcessorStaging[] } => ({ results: [] }));
vi.mock('../../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    stageProcessorInputForTool: (...args: Parameters<typeof actual.stageProcessorInputForTool>) => {
      const result = actual.stageProcessorInputForTool(...args);
      staged.results.push(result);
      return result;
    },
  };
});

const storeState = vi.hoisted((): { layers: LayersRecord } => ({ layers: {} }));
const updates = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const containerRef = { current: document.createElement('div') };
  return {
    useStore: () => [
      {
        getCurrentState() {
          return this;
        },
        containerRef,
        documentId: 'admission-document',
        totalSize: { width: SIZE, height: SIZE },
        documentFrame: null,
        get layers() {
          return storeState.layers;
        },
        activeLayerId: 'a',
      },
      vi.fn(),
    ],
  };
});
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool: updates }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'red-eye', pupilSize: 50, darkenAmount: 50, point: null } }),
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerUpValid: () => true,
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

/** One red layer pixel at (4, 4), or none. `bitmapSide` other than the layer's size makes staging build a raster of its own. */
const redAt = (bitmapSide: number) => {
  const scale = bitmapSide / SIZE;
  return Array.from({ length: scale * scale }, (_, index) => {
    const x = 4 * scale + (index % scale);
    const y = 4 * scale + Math.floor(index / scale);
    return [x, y, 240, 24, 18] as const;
  });
};
const layer = ({ bitmapSide = SIZE, red = true } = {}) =>
  ({
    id: 'a',
    name: 'a',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: {
      width: bitmapSide,
      height: bitmapSide,
      pixels: fieldOf(bitmapSide, SKIN, red ? redAt(bitmapSide) : []).data,
    },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    presentationBounds: null,
    operations: [],
  }) as unknown as Layer;

let reads = 0;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  stubPixelOffscreenCanvas();
  const probe = Object.getPrototypeOf(new OffscreenCanvas(1, 1).getContext('2d')) as CanvasRenderingContext2D;
  const read = probe.getImageData;
  reads = 0;
  vi.spyOn(probe, 'getImageData').mockImplementation(function (this: CanvasRenderingContext2D, ...args) {
    reads += 1;
    return read.apply(this, args);
  });
  storeState.layers = { a: layer() };
  staged.results.length = 0;
  updates.mockReset();
});
afterEach(() => {
  cleanup();
  resetOpenPhysicalScopeForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = () => {
  const { container } = render(<RedEyeToolArea className="area" />);
  const area = container.firstElementChild as HTMLElement;
  return (x = 4, y = 4) => fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y });
};

const expectRefused = (notice = BUSY) => {
  expect(staged.results).toHaveLength(0);
  expect(reads).toBe(0);
  expect(updates).not.toHaveBeenCalled();
  expect(screen.getByText(notice)).toBeInTheDocument();
};

describe('a Red Eye press while the page is taken', () => {
  it('reads and changes nothing beside other heavy work, and works once that has ended', () => {
    const press = mount();
    const other = pageView().holdHeavy('other work')!;

    press();
    expectRefused();
    other();
    press();

    expect(updates).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(BUSY)).not.toBeInTheDocument();
  });

  it('is refused while earlier memory is still owed', () => {
    const press = mount();
    // The test reset does not forget a debt, so this one is settled before the test ends.
    let owed = true;
    pageView().retire({}, () => !owed);

    press();
    expectRefused(OWED);
    owed = false;
    press();

    expect(updates).toHaveBeenCalledTimes(1);
  });

  it('is refused while a release is running', () => {
    const press = mount();
    const end = pageView().beginRelease();

    press();
    end();

    expectRefused();
  });

  it('says nothing about a press that cannot reach the raster', () => {
    const press = mount();
    const other = pageView().holdHeavy('other work')!;

    press(-200, -200);
    other();

    expect(staged.results).toHaveLength(0);
    expect(screen.queryByText(BUSY)).not.toBeInTheDocument();
  });
});

describe('the page and the raster a Red Eye press holds', () => {
  it('holds the page while it corrects, and lets it go afterwards', () => {
    let during: unknown = 'not called';
    updates.mockImplementation(() => {
      during = pageView().holdHeavy('other work');
    });

    mount()();

    expect(during).toBeNull();
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it.each([
    ['red to correct', true, 1],
    ['nothing red', false, 0],
  ])('gives back the raster it staged when there is %s', (_name, red, corrections) => {
    storeState.layers = { a: layer({ bitmapSide: SIZE * 2, red }) };

    mount()();

    expect(staged.results).toHaveLength(1);
    const made = staged.results[0]!.bitmap;
    expect(made).not.toBe(storeState.layers.a!.bitmap);
    expect([made.width, made.height]).toEqual([0, 0]);
    expect(storeState.layers.a!.bitmap!.width).toBe(SIZE * 2);
    expect(updates).toHaveBeenCalledTimes(corrections);
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it('leaves the layer’s own bitmap alone when staging made nothing', () => {
    mount()();

    expect(staged.results[0]!.bitmap).toBe(storeState.layers.a!.bitmap);
    expect(storeState.layers.a!.bitmap!.width).toBe(SIZE);
  });

  it('keeps a raster it could not give back owed to the page until it can', () => {
    storeState.layers = { a: layer({ bitmapSide: SIZE * 2 }) };
    const press = mount();
    let stuck = true;
    let installed = false;
    const refuseReset = () => {
      installed = true;
      const made = staged.results[0]!.bitmap as unknown as { width: number };
      let width = made.width;
      Object.defineProperty(made, 'width', {
        configurable: true,
        get: () => width,
        set: (value: number) => {
          if (stuck) throw new Error('refused');
          width = value;
        },
      });
    };
    const context = OffscreenCanvas.prototype.getContext;
    vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (this: OffscreenCanvas, ...args) {
      if (staged.results[0] && !installed) refuseReset();
      return context.apply(this, args);
    } as typeof context);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    press();
    // The correction would start a second full pass beside the raster still owed.
    expect(updates).not.toHaveBeenCalled();
    expect(
      screen.getByText(/changed nothing: memory from reading the picture could not be released/)
    ).toBeInTheDocument();
    expect(pageView().holdHeavy('other work')).toBeNull();
    stuck = false;
    press();

    expect(updates).toHaveBeenCalledTimes(1);
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it('keeps the bytes reserved for as long as a raster it could not give back is owed', () => {
    storeState.layers = { a: layer({ bitmapSide: SIZE * 2 }) };
    const press = mount();
    const ledger = installLedger(1 << 20);
    let stuck = true;
    let installed = false;
    const refuseReset = () => {
      installed = true;
      const made = staged.results[0]!.bitmap as unknown as { width: number };
      let width = made.width;
      Object.defineProperty(made, 'width', {
        configurable: true,
        get: () => width,
        set: (value: number) => {
          if (stuck) throw new Error('refused');
          width = value;
        },
      });
    };
    const context = OffscreenCanvas.prototype.getContext;
    vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (this: OffscreenCanvas, ...args) {
      if (staged.results[0] && !installed) refuseReset();
      return context.apply(this, args);
    } as typeof context);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    press();
    // The correction would start a second full pass beside the raster still owed.
    expect(updates).not.toHaveBeenCalled();
    expect(
      screen.getByText(/changed nothing: memory from reading the picture could not be released/)
    ).toBeInTheDocument();
    expect(pageView().holdHeavy('other work')).toBeNull();
    expect(ledger.snapshot().openReservations).toBe(1);
    stuck = false;
    press();

    expect(updates).toHaveBeenCalledTimes(1);
    expect(pageView().holdHeavy('other work')).not.toBeNull();
    expect(ledger.snapshot().openReservations).toBe(0);
    ledger.assertConsistent();
    setExportMemoryPolicy(null);
  });
});

const installLedger = (capacity: number) => {
  const ledger = new WorkspaceMemoryLedger(capacity);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
};

describe('a Red Eye press under a workspace ledger', () => {
  afterEach(() => {
    cleanup();
    setExportMemoryPolicy(null);
  });

  it('is refused without room, before anything is staged or read, and gives the page back', () => {
    installLedger(100);

    mount()();

    expect(staged.results).toHaveLength(0);
    expect(reads).toBe(0);
    expect(updates).not.toHaveBeenCalled();
    expect(screen.getByText(/not enough memory/)).toBeInTheDocument();
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it('holds one reservation while it corrects, and gives it back', () => {
    const ledger = installLedger(1 << 20);
    let during = 0;
    updates.mockImplementation(() => {
      during = ledger.snapshot().openReservations;
    });

    mount()();

    expect(during).toBe(1);
    expect(ledger.snapshot().openReservations).toBe(0);
    ledger.assertConsistent();
  });
});

describe('a Red Eye press on a layer it may not write (PEWORK-2409)', () => {
  afterEach(() => {
    setExportMemoryPolicy(null);
  });

  const expectUntouched = () => {
    expect(staged.results).toHaveLength(0);
    expect(reads).toBe(0);
    expect(updates).not.toHaveBeenCalled();
  };

  it('reads nothing from a locked layer, and does not ask for the page', () => {
    storeState.layers = { a: { ...layer(), locked: true } };
    const press = mount();
    const other = pageView().holdHeavy('other work')!;

    press();
    other();

    expectUntouched();
    expect(screen.queryByText(BUSY)).not.toBeInTheDocument();
  });

  it.each([
    ['was locked', () => ({ ...layer(), locked: true })],
    ['was moved', () => ({ ...layer(), pos: { x: 2, y: 0, width: SIZE, height: SIZE } })],
  ])('reads nothing when the accepted layer %s after this render', (_, next) => {
    const press = mount();
    storeState.layers = { a: next() };

    press();

    expectUntouched();
  });

  it('asks again after admission, which can replace what is accepted', () => {
    const ledger = installLedger(1 << 20);
    const reserve = ledger.tryReserve.bind(ledger);
    vi.spyOn(ledger, 'tryReserve').mockImplementation((...args) => {
      storeState.layers = { a: { ...layer(), locked: true } };
      return reserve(...args);
    });

    mount()();

    expectUntouched();
    expect(ledger.snapshot().openReservations).toBe(0);
  });

  it('still corrects after a cache promotion swapped the bitmap', () => {
    const press = mount();
    storeState.layers = { a: layer() };

    press();

    expect(updates).toHaveBeenCalledTimes(1);
  });
});
