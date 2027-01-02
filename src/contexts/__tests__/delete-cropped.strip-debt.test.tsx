/**
 * PEWORK-2279: the empty-step scan of Delete Cropped Pixels reads the four strips outside the frame, each in a
 * scratch canvas of its own. A scratch whose reset fails is neither recorded as owed to the page nor a reason to
 * stop, so the scan and the crop go on allocating beside it. The `it.fails` tests state the wanted behaviour; the
 * tests named "today" pin the current one and are to be removed with the fix.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelOffscreenCanvas,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../__tests__/fixtures/pixelCanvas.ts';
import { borrowedRaster } from '../../__tests__/fixtures/refusableCanvas.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import { hasCroppedPixels } from '../delete-cropped.ts';
import { pageView } from '../open-physical-scope.ts';
import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { WorkspaceProvider } from '../WorkspaceContext.tsx';

type Side = 'width' | 'height';
type Reset = Partial<Record<Side, 'throws' | 'ignored'>>;

const FAULTS: readonly (readonly [string, Reset])[] = [
  ['width and height throw', { width: 'throws', height: 'throws' }],
  ['width and height are ignored', { width: 'ignored', height: 'ignored' }],
  ['width alone is ignored', { width: 'ignored' }],
];

/** While false, an injected reset fault is in force. */
let healed = false;

function injectResetFault(canvas: { width: number; height: number }, reset: Reset): void {
  for (const side of ['width', 'height'] as const) {
    const how = reset[side];
    if (!how) continue;
    let value = canvas[side];
    Object.defineProperty(canvas, side, {
      configurable: true,
      get: () => value,
      set: (next: number) => {
        if (healed) value = next;
        else if (how === 'throws') throw new Error(`${side} reset refused`);
      },
    });
  }
}

/** Gives back whatever a test left owed, so the next one starts on a clean page. */
function settlePage(): void {
  healed = true;
  pageView().retryUnsettledMemory();
}

describe('the outside-pixel scan', () => {
  /** An 8x8 source that keeps 4x4 has these strips, by the source corner each is read from. */
  const TOP = '0,0';
  const BOTTOM = '0,6';
  const FRAME = { x: 2, y: 2, width: 4, height: 4 };

  /** What each strip reads as; a strip not named here is transparent. */
  const content = new Map<string, 'visible' | 'unreadable'>();
  /** The reset fault of the first scratch made. */
  let firstReset: Reset = {};
  let made: Scratch[] = [];

  class Scratch {
    width: number;
    height: number;

    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      if (made.length === 0) injectResetFault(this, firstReset);
      made.push(this);
    }

    getContext() {
      let strip = '';
      return {
        drawImage: (_source: unknown, left: number, top: number) => {
          strip = `${left},${top}`;
        },
        getImageData: (_x: number, _y: number, width: number, height: number) => {
          if (content.get(strip) === 'unreadable') throw new Error('readback refused');
          const data = new Uint8ClampedArray(width * height * 4);
          if (content.get(strip) === 'visible') data[3] = 255;
          return { data };
        },
      };
    }
  }

  const sizes = () => made.map(({ width, height }) => [width, height]);

  function scan(pos = { x: 0, y: 0, width: 8, height: 8 }) {
    const { source, writes } = borrowedRaster(8, 8);
    const found = hasCroppedPixels({ only: createMockLayer({ id: 'only', bitmap: source, pos }) }, FRAME);
    expect(writes).toEqual([]);
    return found;
  }

  /** A fix may answer or throw to refuse; these tests judge only what it allocated and what it left owed. */
  function scanOrRefuse(): void {
    try {
      scan();
    } catch {
      // A refusal.
    }
  }

  beforeEach(() => {
    healed = false;
    firstReset = {};
    made = [];
    content.clear();
    vi.stubGlobal('OffscreenCanvas', Scratch);
  });

  afterEach(() => {
    settlePage();
    vi.unstubAllGlobals();
  });

  describe('with healthy resets', () => {
    it('reads all four strips of an empty outside and answers false', () => {
      expect(scan()).toBe(false);
      expect(sizes()).toEqual([
        [0, 0],
        [0, 0],
        [0, 0],
        [0, 0],
      ]);
      expect(pageView().hasUnsettledMemory()).toBe(false);
    });

    it('goes on past an empty first strip to a visible second one', () => {
      content.set(BOTTOM, 'visible');
      expect(scan()).toBe(true);
      expect(sizes()).toEqual([
        [0, 0],
        [0, 0],
      ]);
    });

    it('stops at a visible first strip', () => {
      content.set(TOP, 'visible');
      expect(scan()).toBe(true);
      expect(sizes()).toEqual([[0, 0]]);
    });

    it('answers a conservative true for an unreadable first strip', () => {
      content.set(TOP, 'unreadable');
      expect(scan()).toBe(true);
      expect(sizes()).toEqual([[0, 0]]);
    });

    it('allocates nothing and answers false when no part of the layer is outside', () => {
      expect(scan(FRAME)).toBe(false);
      expect(made).toHaveLength(0);
    });
  });

  describe.each(FAULTS)('when the first scratch reset fails: %s', (_name, reset) => {
    beforeEach(() => {
      firstReset = reset;
    });

    it('today allocates all four strips past an empty first one, and owes nothing', () => {
      expect(scan()).toBe(false);
      expect(made).toHaveLength(4);
      expect(made[0]!.width).toBeGreaterThan(0);
      expect(sizes().slice(1)).toEqual([
        [0, 0],
        [0, 0],
        [0, 0],
      ]);
      expect(pageView().hasUnsettledMemory()).toBe(false);
    });

    it.fails('allocates no further strip after an empty first one', () => {
      scanOrRefuse();
      expect(made).toHaveLength(1);
    });

    it.each(['visible', 'unreadable'] as const)(
      'today answers true from a %s first strip, keeps its backing and owes nothing',
      (kind) => {
        content.set(TOP, kind);
        expect(scan()).toBe(true);
        expect(made).toHaveLength(1);
        expect(made[0]!.width).toBeGreaterThan(0);
        expect(pageView().hasUnsettledMemory()).toBe(false);
      }
    );

    it.fails.each(['transparent', 'visible', 'unreadable'] as const)(
      'owes the page the exact backing of a %s first strip until a retry releases it',
      (kind) => {
        if (kind !== 'transparent') content.set(TOP, kind);
        scanOrRefuse();
        expect(pageView().hasUnsettledMemory()).toBe(true);

        healed = true;
        expect(pageView().retryUnsettledMemory()).toBe(false);
        expect(sizes()[0]).toEqual([0, 0]);
        expect(scan()).toBe(kind !== 'transparent');
      }
    );
  });
});

describe('a same-frame crop with Delete Cropped Pixels when the first scratch reset fails', () => {
  const FRAME = { x: 2, y: 2, width: 4, height: 4 };
  const REFUSED = { applied: false, reason: expect.any(String) };
  /** Every canvas made since the fault was armed, in order, or null while it is not armed. */
  let made: PixelOffscreenCanvas[] | null = null;
  /** The size each of them was asked for. */
  let asked: [number, number][] = [];
  let reset: Reset = {};

  class FaultyCanvas extends PixelOffscreenCanvas {
    constructor(width: number, height: number) {
      super(width, height);
      if (!made) return;
      if (made.length === 0) injectResetFault(this, reset);
      made.push(this);
      asked.push([width, height]);
    }
  }

  function useHarness() {
    const [store, dispatch] = useStore();
    return { store, dispatch, layers: useLayers() };
  }

  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <StoreProvider>
      <WorkspaceProvider>{children}</WorkspaceProvider>
    </StoreProvider>
  );

  /** One 8x8 Background already cropped to its middle, which kept the pixels outside. */
  async function setup(firstStrip: 'transparent' | 'visible') {
    const data = new Uint8ClampedArray(8 * 8 * 4).fill(255);
    // The top strip is the two rows above the frame.
    if (firstStrip === 'transparent') data.fill(0, 0, 2 * 8 * 4);
    const { result } = renderHook(useHarness, { wrapper });
    act(() => {
      result.current.store.canvasRef.current = document.createElement('canvas');
      result.current.store.toolOverlayRef.current = document.createElement('canvas');
      result.current.store.previewLayers.current = {};
    });
    await act(async () => {
      await result.current.layers.createLayerFromBitmap(
        {
          bitmap: bitmapFrom({ data, width: 8, height: 8, colorSpace: 'srgb' } as unknown as ImageData),
          name: 'Background',
          size: { width: 8, height: 8 },
          isBedrock: true,
        },
        true
      );
    });
    await act(async () => {
      expect(result.current.layers.applyDocumentCrop({ x1: 2, y1: 2, x2: 6, y2: 6 })).toBe(true);
    });
    act(() => result.current.dispatch({ type: 'SET_HAS_UNSAVED_CHANGES', payload: false }));
    expect(result.current.store.documentFrame).toEqual(FRAME);
    expect(result.current.store.hasUnsavedChanges).toBe(false);
    return result;
  }

  type Harness = Awaited<ReturnType<typeof setup>>;

  async function deleteCroppedPixels(result: Harness) {
    const onRefused = vi.fn<(reason: string) => void>();
    let applied = false;
    await act(async () => {
      applied = result.current.layers.applyDocumentCrop({ x1: 0, y1: 0, x2: 4, y2: 4 }, 0, {
        deleteCropped: true,
        onRefused,
      });
    });
    return { applied, reason: onRefused.mock.lastCall?.[0] ?? null };
  }

  const documentOf = ({ current: { store } }: Harness) => ({
    layers: store.layers,
    history: store.history,
    historyIndex: store.historyIndex,
    frame: store.documentFrame,
    size: store.totalSize,
    dirty: store.hasUnsavedChanges,
    pixels: Object.values(store.layers).map((layer) => [...readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data]),
  });

  beforeEach(() => {
    healed = false;
    made = null;
    asked = [];
    stubPixelOffscreenCanvas();
    vi.stubGlobal('OffscreenCanvas', FaultyCanvas);
    installPixelCanvasElement();
    vi.stubGlobal('createImageBitmap', async (source: unknown) => {
      const { data, width, height } = readPixelSource(source)!;
      return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    settlePage();
    made = null;
    resetDocumentGestures();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('applies with healthy resets, as one entry', async () => {
    const result = await setup('transparent');
    const entries = result.current.store.history.length;
    reset = {};
    made = [];

    expect(await deleteCroppedPixels(result)).toEqual({ applied: true, reason: null });
    expect(result.current.store.history).toHaveLength(entries + 1);
    expect(result.current.store.hasUnsavedChanges).toBe(true);
  });

  describe.each(FAULTS)('%s', (_name, fault) => {
    it.each(['transparent', 'visible'] as const)(
      'today commits the crop past a %s first strip and allocates beside its backing',
      async (firstStrip) => {
        const result = await setup(firstStrip);
        reset = fault;
        made = [];

        expect(await deleteCroppedPixels(result)).toEqual({ applied: true, reason: null });
        // The top strip's scratch, the bottom one's after an empty top, then the 8x8 clip.
        const bottomScan: [number, number][] = firstStrip === 'transparent' ? [[8, 2]] : [];
        expect(asked).toEqual([[8, 2], ...bottomScan, [8, 8]]);
        expect(made[0]!.width).toBe(8);
        expect(pageView().hasUnsettledMemory()).toBe(false);
      }
    );

    it.fails.each(['transparent', 'visible'] as const)(
      'refuses past a %s first strip, changes nothing, and succeeds after the release is retried',
      async (firstStrip) => {
        const result = await setup(firstStrip);
        const before = documentOf(result);
        reset = fault;
        made = [];

        expect(await deleteCroppedPixels(result)).toEqual(REFUSED);
        expect(made).toHaveLength(1);
        const after = documentOf(result);
        expect(after.layers).toBe(before.layers);
        expect(after.history).toBe(before.history);
        expect(after).toEqual(before);

        healed = true;
        expect(pageView().retryUnsettledMemory()).toBe(false);
        expect([made![0]!.width, made![0]!.height]).toEqual([0, 0]);
        expect(await deleteCroppedPixels(result)).toEqual({ applied: true, reason: null });
      }
    );
  });
});
