// Open defect tripwire (PEWORK-2061): a paint stroke takes the document claim but no part of the page before its
// processor allocates and reads the layer.
//
// Real StoreProvider, `useLayers`, `useHistory`, `usePaintStroke`, tool areas and processors. The doubles are the pointer
// mapping (jsdom has no layout), the toolbar args and the pixel canvas, so this says nothing about native memory.
//
// Passing: an idle stroke, one refused while a file decodes or a release runs, and a page left free afterwards.
// `it.fails`: the refusal wanted beside other heavy work or owed memory, and the page held for the whole stroke. The
// "today" cases pin what happens now; a fix removes them and the `.fails`.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, type RefObject } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DodgeToolArea } from '../DodgeToolArea.tsx';
import { SpotHealingToolArea } from '../SpotHealingToolArea.tsx';
import HistoryControls from '../../HistoryControls/HistoryControls.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useHistory } from '../../../contexts/useHistory.ts';
import { clearCommandStatus, useCommandStatus } from '../../../hooks/command-status-store.ts';
import { isDocumentGestureOpen, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { createOpenDecodeLane } from '../../../contexts/open-decode-lane.ts';
import { openPhysicalScope, pageView, resetOpenPhysicalScopeForTests } from '../../../contexts/open-physical-scope.ts';
import { toolProcessors } from '../../../tools/toolProcessors.ts';
import { defaultSettings } from '../../../tools/settings.ts';
import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  PixelContext,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';

const toolState = vi.hoisted((): { toolArgs: unknown } => ({ toolArgs: null }));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return {
    ...actual,
    useCurrentTool: () => ({
      toolArgs: toolState.toolArgs,
      getToolArgs: () => toolState.toolArgs,
      patchToolArgs: vi.fn(),
    }),
  };
});

const pointer = vi.hoisted(() => ({ active: null as number | null }));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointer.active !== null) return false;
      pointer.active = event.pointerId;
      return true;
    },
    isPointerMoveValid: () => pointer.active !== null,
    isPointerUpValid: () => {
      const owned = pointer.active !== null;
      pointer.active = null;
      return owned;
    },
    releasePointer: () => {
      pointer.active = null;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: { current: false },
  }),
}));

const SIZE = { width: 16, height: 10 };
const FULL = { x: 0, y: 0, ...SIZE };

/** Flat grey with a dark mark in the middle: something for healing to remove and for dodging to lighten. */
const picture = (colour: (x: number, y: number) => number) => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let y = 0; y < SIZE.height; y++) {
    for (let x = 0; x < SIZE.width; x++) {
      const grey = colour(x, y);
      data.set([grey, grey, grey, 255], (y * SIZE.width + x) * 4);
    }
  }
  return { data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData;
};
const marked = (x: number, y: number) => (x >= 7 && x < 9 && y >= 4 && y < 6 ? 20 : 100);

type Probe = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
  status: ReturnType<typeof useCommandStatus>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store] = useStore();
  const layers = useLayers();
  const history = useHistory();
  const status = useCommandStatus();
  useLayoutEffect(() => {
    probeRef.current = { store, layers, history, status };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

const NO_OVERLAY = { current: null } as RefObject<CanvasRenderingContext2D | null>;

const openLane = () =>
  createOpenDecodeLane(
    vi.fn(),
    { dropped: vi.fn(), busy: vi.fn(), started: vi.fn(), idle: vi.fn() },
    openPhysicalScope(),
    isDocumentGestureOpen
  );

/** Whether another producer could take the page now; it is handed straight back. */
const pageIsFree = () => {
  const release = pageView().holdHeavy('other work');
  release?.();
  return release !== null;
};

const TOOLS = [
  {
    name: 'Spot Healing',
    tool: 'spot-healing',
    Area: SpotHealingToolArea,
    args: { ...defaultSettings['spot-healing'], size: 4 },
  },
  { name: 'Dodge', tool: 'dodge', Area: DodgeToolArea, args: { ...defaultSettings.dodge, size: 6 } },
] as const;

beforeEach(() => {
  resetOpenPhysicalScopeForTests();
  clearCommandStatus();
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const { data, width, height } = readPixelSource(source)!;
    return ownedBitmapFrom({ data, width, height, colorSpace: 'srgb' } as unknown as ImageData);
  });
});

afterEach(() => {
  cleanup();
  pointer.active = null;
  resetDocumentGestures();
  resetOpenPhysicalScopeForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(TOOLS)('a $name stroke and the page', ({ tool, Area, args }) => {
  async function open() {
    toolState.toolArgs = structuredClone(args);
    const view = render(
      <StoreProvider>
        <ProbeHost />
        <HistoryControls />
        <Area className="paint-area" overlayCtxRef={NO_OVERLAY} />
      </StoreProvider>
    );
    act(() => {
      now().store.canvasRef.current = document.createElement('canvas');
      now().store.toolOverlayRef.current = document.createElement('canvas');
      now().store.previewLayers.current = {};
    });
    const add = (name: string, colour: (x: number, y: number) => number, isBedrock: boolean) =>
      run(() =>
        now().layers.createLayerFromBitmap(
          {
            bitmap: bitmapFrom(picture(colour)),
            name,
            pos: FULL,
            isBedrock,
            ...(isBedrock ? { size: SIZE } : {}),
          } as never,
          isBedrock
        )
      );
    await add('Background', () => 255, true);
    await add('paint', marked, false);
    const target = now().store.activeLayerId!;
    const processor = vi.spyOn(toolProcessors[tool], 'imageProcessor');
    const reads = vi.spyOn(PixelContext.prototype, 'getImageData');
    const pixels = () => {
      const layer = now().store.layers[target]!;
      return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
    };
    const before = pixels();
    const entries = now().store.history.length;
    reads.mockClear();

    const area = view.container.querySelector('.paint-area') as HTMLDivElement;
    const at = (x: number, y: number) => ({ button: 0, pointerId: 1, clientX: x, clientY: y });
    const press = async () => {
      await run(() => fireEvent.pointerDown(area, at(7, 4)));
      await run(() => fireEvent.pointerMove(area, at(9, 6)));
    };
    const release = () => run(() => fireEvent.pointerUp(area, at(9, 6)));
    const leave = () => run(() => fireEvent.pointerLeave(area, at(9, 6)));
    const stroke = async () => {
      await press();
      await release();
    };

    const expectUntouched = () => {
      expect(processor).not.toHaveBeenCalled();
      expect(reads).not.toHaveBeenCalled();
      expect(now().store.history).toHaveLength(entries);
      expect(pixels()).toEqual(before);
    };
    const expectPainted = () => {
      expect(processor).toHaveBeenCalled();
      expect(now().store.history).toHaveLength(entries + 1);
      expect(pixels()).not.toEqual(before);
    };
    return { press, release, leave, stroke, pixels, before, expectUntouched, expectPainted };
  }

  it('paints an idle page: one entry, and Undo and Redo are exact', async () => {
    const page = await open();

    await page.stroke();

    page.expectPainted();
    expect(pageIsFree(), 'the page is free after the commit').toBe(true);
    const painted = page.pixels();
    await run(() => now().history.undo());
    expect(page.pixels()).toEqual(page.before);
    await run(() => now().history.redo());
    expect(page.pixels()).toEqual(painted);
  });

  it('leaves the page free after a cancelled stroke', async () => {
    const page = await open();

    await page.press();
    await page.leave();

    expect(pageIsFree()).toBe(true);
  });

  it('today lets other heavy work start in the middle of a stroke', async () => {
    const page = await open();

    await page.press();
    const free = pageIsFree();
    await page.release();

    expect(free).toBe(true);
  });

  it.fails('holds the page for as long as the stroke is down', async () => {
    const page = await open();

    await page.press();
    const free = pageIsFree();
    await page.release();

    expect(free).toBe(false);
  });

  // These two go through the guards of the real routes: the Undo button, and the open lane as `useFile` builds it.
  it('refuses the Undo button while the stroke is down', async () => {
    const page = await open();
    const at = now().store.historyIndex;

    await page.press();
    await run(() => fireEvent.click(screen.getByRole('button', { name: 'Undo' })));

    expect(now().store.historyIndex).toBe(at);
    await page.release();
    page.expectPainted();
  });

  it('refuses a file while the stroke is down', async () => {
    const page = await open();
    const lane = openLane();

    await page.press();
    const finish = lane.begin(lane.reserve(), 'late.png');
    finish?.();
    await page.release();

    expect(finish).toBeNull();
    page.expectPainted();
  });

  it('starts nothing while a file decodes, and paints once it has', async () => {
    const page = await open();
    const lane = openLane();
    const finish = lane.begin(lane.reserve(), 'held.png')!;

    await page.stroke();

    page.expectUntouched();
    act(() => finish());
    await page.stroke();
    page.expectPainted();
  });

  it('starts nothing while a release runs', async () => {
    const page = await open();
    const end = pageView().beginRelease();
    try {
      await page.stroke();
    } finally {
      end();
    }

    page.expectUntouched();
  });

  /** Takes the page the given way for the length of `during`, and hands it back. */
  const TAKEN = {
    'beside other heavy work': async (during: () => Promise<void>) => {
      const other = pageView().holdHeavy('other work')!;
      try {
        await during();
      } finally {
        other();
      }
    },
    'while earlier memory is still owed': async (during: () => Promise<void>) => {
      let owed = true;
      pageView().retire({}, () => !owed);
      try {
        expect(pageView().holdHeavy('a second producer'), 'the debt refuses other producers').toBeNull();
        await during();
      } finally {
        // The test reset does not forget a debt: it is settled here.
        owed = false;
        pageView().holdHeavy('settle')?.();
      }
    },
  };

  describe.each(Object.entries(TAKEN))('%s', (_state, taken) => {
    it('today runs the processor and records the edit anyway', async () => {
      const page = await open();

      await taken(async () => {
        await page.stroke();
        expect(pageIsFree(), 'the other holder keeps the page').toBe(false);
      });

      page.expectPainted();
    });

    it.fails('starts nothing, says why, and paints once the page is free', async () => {
      const page = await open();
      const told = vi.fn();
      const unwatch = openPhysicalScope().watchRefusals({}, told);

      try {
        await taken(async () => {
          await page.stroke();
          expect(pageIsFree(), 'the refused stroke released nothing of the holder').toBe(false);
        });

        page.expectUntouched();
        // Whichever channel the fix uses: the footer status, a notice of the tool area's own, or the page's refusal.
        const said = told.mock.calls.length > 0 || now().status !== null || /memory/i.test(document.body.textContent!);
        expect(said, 'the refusal is said').toBe(true);
        await page.stroke();
        page.expectPainted();
      } finally {
        unwatch();
      }
    });
  });
});
