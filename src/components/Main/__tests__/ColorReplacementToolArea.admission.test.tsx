// PEWORK-2055: Color Replacement takes the page before it stages or reads anything, and a sample reads only the pixel it needs.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import { ColorReplacementToolArea } from '../ColorReplacementToolArea.tsx';
import { defaultSettings } from '../../../tools/settings.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { setExportMemoryPolicy } from '../../../contexts/export-memory-gate.ts';
import { WorkspaceMemoryLedger } from '../../../engine/memory/architecture-workspace-memory-ledger.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import type { ProcessorStaging } from '../../../contexts/presentation-evaluator.ts';
import { pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { fieldOf, stubPixelOffscreenCanvas } from '../../../__tests__/fixtures/pixelCanvas.ts';

const SIZE = 8;
const BUSY = /could not start while other work is using memory/;
const OWED =
  /could not be released, so editing and saving may be blocked\. If you have to reload the page, unsaved changes may be lost/;
const UNREAD = /changed nothing: memory from reading the picture could not be released/;
const FIELD = [200, 200, 10] as const;
const MARK = { r: 10, g: 20, b: 30, a: 255 };

const staged = vi.hoisted((): { results: ProcessorStaging[] } => ({ results: [] }));
vi.mock('../../../contexts/presentation-evaluator.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/presentation-evaluator.ts')>();
  return {
    ...actual,
    stageProcessorInput: (...args: Parameters<typeof actual.stageProcessorInput>) => {
      const result = actual.stageProcessorInput(...args);
      staged.results.push(result);
      return result;
    },
  };
});

const storeState = vi.hoisted((): { layers: LayersRecord } => ({ layers: {} }));
const toolState = vi.hoisted((): { toolArgs: Record<string, unknown> } => ({ toolArgs: {} }));
const updates = vi.hoisted(() => vi.fn());
const patches = vi.hoisted(() => vi.fn());

vi.mock('../../../contexts/StoreContext.tsx', () => {
  const state = () => ({
    color: '#ff0000',
    layers: storeState.layers,
    activeLayerId: 'a',
    documentId: 'admission-document',
    documentRevision: 0,
    historyIndex: 0,
    branchRevision: 0,
    totalSize: { width: SIZE, height: SIZE },
    documentFrame: null,
  });
  const containerRef = { current: document.createElement('div') };
  return { useStore: () => [{ ...state(), containerRef, getCurrentState: state }, vi.fn()] };
});
vi.mock('../../../contexts/useLayer.ts', () => ({ useLayers: () => ({ updateLayerByTool: updates }) }));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs, patchToolArgs: patches }),
}));
const releaseMockPointer = () => {};
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: () => true,
    isPointerMoveValid: () => true,
    isPointerUpValid: () => true,
    releasePointer: releaseMockPointer,
    isMouseDown: { current: true },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
  }),
}));

/** A layer with one marked pixel at (5, 2); `bitmapSide` other than the layer's size makes staging resample it. */
const layer = (bitmapSide = SIZE) =>
  ({
    id: 'a',
    name: 'a',
    isBedrock: false,
    tmpCanvas: null,
    bitmap: {
      width: bitmapSide,
      height: bitmapSide,
      pixels: fieldOf(bitmapSide, FIELD, [[5, 2, MARK.r, MARK.g, MARK.b]]).data,
    },
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock: false,
      pos: { x: 0, y: 0, width: SIZE, height: SIZE },
    },
    operations: [],
  }) as unknown as Layer;

/** Every `getImageData` size asked of any surface the test stubs. */
let reads: string[] = [];

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  resetDocumentGestures();
  stubPixelOffscreenCanvas();
  const probe = Object.getPrototypeOf(new OffscreenCanvas(1, 1).getContext('2d')) as CanvasRenderingContext2D;
  const read = probe.getImageData;
  reads = [];
  vi.spyOn(probe, 'getImageData').mockImplementation(function (this: CanvasRenderingContext2D, ...args) {
    reads.push(`${args[2]}x${args[3]}`);
    return read.apply(this, args);
  });
  storeState.layers = { a: layer() };
  staged.results.length = 0;
  updates.mockReset();
  patches.mockReset();
});
afterEach(() => {
  cleanup();
  resetOpenPhysicalScopeForTests();
  resetDocumentGestures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = (gesture: 'sample' | 'replace') => {
  toolState.toolArgs = {
    ...defaultSettings['color-replacement'],
    ...(gesture === 'replace' ? { sampleColor: { r: FIELD[0], g: FIELD[1], b: FIELD[2], a: 255 } } : {}),
    lineWidth: 4,
    smoothness: 0,
    limits: 'discontinuous',
  };
  const { container } = render(<ColorReplacementToolArea className="area" />);
  const area = container.firstElementChild as HTMLElement;
  return (x = 4, y = 4) => {
    fireEvent.pointerDown(area, { button: 0, clientX: x, clientY: y });
    fireEvent.pointerUp(area, { clientX: x, clientY: y });
  };
};

describe.each(['sample', 'replace'] as const)('a %s while the page is taken', (gesture) => {
  const acted = () => (gesture === 'replace' ? updates : patches);
  const expectRefused = (notice = BUSY) => {
    expect(staged.results).toHaveLength(0);
    expect(reads).toEqual([]);
    expect(acted()).not.toHaveBeenCalled();
    expect(screen.getByText(notice)).toBeInTheDocument();
  };

  it('reads and changes nothing beside other heavy work, and works once that has ended', () => {
    const press = mount(gesture);
    const other = pageView().holdHeavy('other work')!;

    press();
    expectRefused();
    other();
    press();

    expect(acted()).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(BUSY)).not.toBeInTheDocument();
  });

  it('is refused while earlier memory is still owed', () => {
    const press = mount(gesture);
    // The test reset does not forget a debt, so this one is settled before the test ends.
    let owed = true;
    pageView().retire({}, () => !owed);

    press();
    expectRefused(OWED);
    owed = false;
    press();

    expect(acted()).toHaveBeenCalledTimes(1);
  });

  it('is refused while a release is running', () => {
    const press = mount(gesture);
    const area = document.querySelector('.area') as HTMLElement;
    const inRelease = (act: () => void) => {
      const end = pageView().beginRelease();
      try {
        act();
      } finally {
        end();
      }
    };

    // A stroke that began before the release is refused where it would read; a sample is one press.
    if (gesture === 'replace') {
      fireEvent.pointerDown(area, { button: 0, clientX: 4, clientY: 4 });
      inRelease(() => fireEvent.pointerUp(area, { clientX: 4, clientY: 4 }));
    } else inRelease(() => press());

    expectRefused();
  });

  it('holds the page while it acts, and lets it go afterwards', () => {
    let during: unknown = 'not called';
    acted().mockImplementation(() => {
      during = pageView().holdHeavy('other work');
    });

    mount(gesture)();

    expect(during).toBeNull();
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it('keeps a raster it could not give back owed to the page until it can', () => {
    storeState.layers = { a: layer(SIZE * 2) };
    const press = mount(gesture);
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
    const read = OffscreenCanvas.prototype.getContext;
    vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (this: OffscreenCanvas, ...args) {
      if (staged.results[0] && !installed) refuseReset();
      return read.apply(this, args);
    } as typeof read);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    press();
    // A sample is only a setting. A replacement would start a second full pass beside the raster still owed.
    expect(acted()).toHaveBeenCalledTimes(gesture === 'sample' ? 1 : 0);
    if (gesture === 'replace') expect(screen.getByText(UNREAD)).toBeInTheDocument();
    expect(pageView().holdHeavy('other work')).toBeNull();
    stuck = false;
    acted().mockClear();
    press();

    expect(acted()).toHaveBeenCalledTimes(1);
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it('keeps the bytes reserved for as long as a raster it could not give back is owed', () => {
    storeState.layers = { a: layer(SIZE * 2) };
    const press = mount(gesture);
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
    const read = OffscreenCanvas.prototype.getContext;
    vi.spyOn(OffscreenCanvas.prototype, 'getContext').mockImplementation(function (this: OffscreenCanvas, ...args) {
      if (staged.results[0] && !installed) refuseReset();
      return read.apply(this, args);
    } as typeof read);
    vi.spyOn(console, 'error').mockImplementation(() => {});

    press();
    // A sample is only a setting. A replacement would start a second full pass beside the raster still owed.
    expect(acted()).toHaveBeenCalledTimes(gesture === 'sample' ? 1 : 0);
    if (gesture === 'replace') expect(screen.getByText(UNREAD)).toBeInTheDocument();
    expect(pageView().holdHeavy('other work')).toBeNull();
    expect(ledger.snapshot().openReservations).toBe(1);
    stuck = false;
    acted().mockClear();
    press();

    expect(acted()).toHaveBeenCalledTimes(1);
    expect(pageView().holdHeavy('other work')).not.toBeNull();
    expect(ledger.snapshot().openReservations).toBe(0);
    ledger.assertConsistent();
    setExportMemoryPolicy(null);
  });
});

describe('the pixel a sample reads', () => {
  it('reads only the pixel under the press, and takes that colour', () => {
    mount('sample')(5.9, 2.2);

    expect(reads).toEqual(['1x1']);
    expect(patches).toHaveBeenCalledWith('color-replacement', { sampleColor: MARK });
  });

  it('reads one pixel of the raster staging made for a layer it has to resample', () => {
    storeState.layers = { a: layer(SIZE * 2) };

    mount('sample')(1, 1);

    expect(staged.results[0]!.bitmap).not.toBe(storeState.layers.a!.bitmap);
    expect(reads).toEqual(['1x1']);
    expect(patches).toHaveBeenCalledWith('color-replacement', {
      sampleColor: { r: FIELD[0], g: FIELD[1], b: FIELD[2], a: 255 },
    });
  });

  it.each([
    [-0.5, 3],
    [3, SIZE],
    [3, -0.5],
  ])('allocates nothing for a press at (%s, %s), which misses the raster', (x, y) => {
    mount('sample')(x, y);

    expect(staged.results).toHaveLength(0);
    expect(reads).toEqual([]);
    expect(patches).not.toHaveBeenCalled();
  });
});

const installLedger = (capacity: number) => {
  const ledger = new WorkspaceMemoryLedger(capacity);
  setExportMemoryPolicy({ ledger, canvasCopies: 1, encoderCopies: 0, qualified: true });
  return ledger;
};

describe.each(['sample', 'replace'] as const)('a %s under a workspace ledger', (gesture) => {
  const acted = () => (gesture === 'replace' ? updates : patches);
  afterEach(() => {
    cleanup();
    setExportMemoryPolicy(null);
  });

  it('is refused without room, before anything is staged or read, and gives the page back', () => {
    installLedger(100);

    mount(gesture)();

    expect(staged.results).toHaveLength(0);
    expect(reads).toEqual([]);
    expect(acted()).not.toHaveBeenCalled();
    expect(screen.getByText(/not enough memory/)).toBeInTheDocument();
    expect(pageView().holdHeavy('other work')).not.toBeNull();
  });

  it('holds one reservation while it acts, and gives it back', () => {
    const ledger = installLedger(1 << 20);
    let during = 0;
    acted().mockImplementation(() => {
      during = ledger.snapshot().openReservations;
    });

    mount(gesture)();

    expect(during).toBe(1);
    expect(ledger.snapshot().openReservations).toBe(0);
    ledger.assertConsistent();
  });
});
