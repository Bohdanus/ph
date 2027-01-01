import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  bitmapFrom,
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
  stubPixelOffscreenCanvas,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import { createOpenDecodeLane } from '../../../contexts/open-decode-lane.ts';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { readDocumentGesture, resetDocumentGestures } from '../../../hooks/document-gesture.ts';
import { toolProcessors } from '../../../tools/toolProcessors.ts';
import Footer from '../../Footer/Footer.tsx';
import { BurnToolArea } from '../BurnToolArea.tsx';
import { DodgeToolArea } from '../DodgeToolArea.tsx';
import { SpongeToolArea } from '../SpongeToolArea.tsx';

/**
 * A Dodge, Burn or Sponge stroke the editor turns down is said in the footer (PEWORK-1255). Over the real Store, the
 * real writer, the real processors and the real tool areas: what is asserted is the History, the layer's pixels, the
 * preview slot and the rendered notice.
 */

const TOOL_ARGS = vi.hoisted(() => ({
  dodge: { toolName: 'dodge', exposure: 100, range: 'midtones', size: 6, hardness: 1, points: [] },
  burn: { toolName: 'burn', exposure: 100, range: 'midtones', size: 6, hardness: 1, points: [] },
  sponge: { toolName: 'sponge', mode: 'saturate', flow: 100, vibrance: false, size: 6, hardness: 1, points: [] },
}));
vi.mock('../../../contexts/useCurrentTool.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/useCurrentTool.tsx')>();
  return {
    ...actual,
    useCurrentTool: () => ({ getToolArgs: (name: keyof typeof TOOL_ARGS) => TOOL_ARGS[name] }),
  };
});

const pointer = vi.hoisted(() => ({ id: null as number | null }));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointer.id !== null) return false;
      pointer.id = event.pointerId;
      return true;
    },
    isPointerMoveValid: (event: PointerEvent) => pointer.id === event.pointerId,
    isPointerUpValid: (event: PointerEvent) => {
      if (pointer.id !== event.pointerId) return false;
      pointer.id = null;
      return true;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    releasePointer: () => {
      pointer.id = null;
    },
  }),
}));

const SIZE = { width: 12, height: 8 };
const COLOUR = [160, 90, 60, 255];

const raster = () => {
  const data = new Uint8ClampedArray(SIZE.width * SIZE.height * 4);
  for (let index = 0; index < data.length; index += 4) data.set(COLOUR, index);
  return bitmapFrom({ data, ...SIZE, colorSpace: 'srgb' } as unknown as ImageData);
};

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  layers: ReturnType<typeof useLayers>;
};
const probeRef: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probeRef.current = { store, dispatch, layers };
  });
  return null;
};
const now = () => probeRef.current!;
const run = (action: () => unknown) =>
  act(async () => {
    await action();
  });

/** A foreground Open that has taken the page: the Store then turns every other document write down. */
function holdOpen() {
  const lane = createOpenDecodeLane(
    async () => {
      throw new Error('A command-owned decode has no file-loader callback');
    },
    { busy: vi.fn(), dropped: vi.fn(), started: vi.fn(), idle: vi.fn() },
    openPhysicalScope()
  );
  lane.mount();
  const held = lane.begin(lane.reserve(), 'other-photo.png');
  if (!held) throw new Error('The Open lane did not take custody');
  return () => {
    held();
    lane.unmount();
  };
}

const releases: (() => void)[] = [];

beforeEach(() => {
  stubPixelOffscreenCanvas();
  installPixelCanvasElement();
  vi.stubGlobal('createImageBitmap', async (source: unknown) => {
    const pixels = readPixelSource(source)!;
    return ownedBitmapFrom({ ...pixels, colorSpace: 'srgb' } as unknown as ImageData);
  });
  resetDocumentGestures();
  pointer.id = null;
});

afterEach(() => {
  while (releases.length) releases.pop()!();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each([
  ['Dodge', 'dodge', DodgeToolArea],
  ['Burn', 'burn', BurnToolArea],
  ['Sponge', 'sponge', SpongeToolArea],
] as const)('a %s stroke the editor turns down', (label, toolName, Area) => {
  const message = `${label} could not be applied to this layer. Nothing was changed.`;

  /** What the next processor run does besides its work: nothing, until a test says otherwise. */
  let beforeProcessing: () => void = () => {};

  async function openDocument() {
    beforeProcessing = () => {};
    const definition = toolProcessors[toolName];
    const process = definition.imageProcessor;
    vi.spyOn(definition, 'imageProcessor').mockImplementation(((params: never) => {
      const apply = (process as (params: never) => (args: never) => unknown)(params);
      return (args: never) => {
        beforeProcessing();
        return apply(args);
      };
    }) as never);

    const view = render(
      <StoreProvider>
        <ProbeHost />
        <Area className="tonal-area" overlayCtxRef={{ current: null }} />
        <Footer />
      </StoreProvider>
    );
    act(() => {
      now().store.canvasRef.current = document.createElement('canvas');
      now().store.toolOverlayRef.current = document.createElement('canvas');
      now().store.previewLayers.current = {};
    });
    const pos = { x: 0, y: 0, ...SIZE };
    await run(() =>
      now().layers.createLayerFromBitmap(
        { bitmap: raster(), name: 'Background', pos, isBedrock: true, size: SIZE } as never,
        true
      )
    );
    await run(() => now().layers.createLayerFromBitmap({ bitmap: raster(), name: 'photo', pos } as never, false));
    const layerId = now().store.activeLayerId!;
    const area = view.container.querySelector('.tonal-area') as HTMLDivElement;

    const press = () =>
      run(() => {
        fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 3, clientY: 4 });
      });
    const drag = () =>
      run(() => {
        fireEvent.pointerMove(area, { pointerId: 1, clientX: 8, clientY: 4 });
      });
    const release = () =>
      run(() => {
        fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 8, clientY: 4 });
      });
    const pixels = () => {
      const layer = now().store.layers[layerId];
      return Array.from(readPixelSource(layer.tmpCanvas ?? layer.bitmap)!.data);
    };
    const snapshot = () => ({
      history: now().store.history.length,
      cursor: now().store.historyIndex,
      pixels: pixels(),
    });
    const expectSettled = () => {
      expect(Object.keys(now().store.previewLayers.current!)).toEqual([]);
      expect(readDocumentGesture()).toBeNull();
    };

    /** The stroke after a refusal: one entry, new pixels, and no notice left behind. */
    const expectNextStrokeAccepted = async () => {
      const before = snapshot();
      await press();
      await drag();
      await release();
      expect(now().store.history).toHaveLength(before.history + 1);
      expect(pixels()).not.toEqual(before.pixels);
      expect(screen.queryByTestId('footer-command-status')).toBeNull();
      expectSettled();
    };

    return { layerId, area, press, drag, release, snapshot, expectSettled, expectNextStrokeAccepted };
  }

  it('is not said of a stroke that is accepted', async () => {
    const { expectNextStrokeAccepted } = await openDocument();
    await expectNextStrokeAccepted();
  });

  it('is said when the processor fails, with nothing changed', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stroke = await openDocument();
    const before = stroke.snapshot();
    beforeProcessing = () => {
      throw new Error('injected processor failure');
    };

    await stroke.press();
    await stroke.drag();
    expect(screen.queryByTestId('footer-command-status')).toBeNull();
    await stroke.release();

    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(screen.getByTestId('footer-command-status')).toHaveAttribute('data-code', 'commit-refused');
    expect(stroke.snapshot()).toEqual(before);
    stroke.expectSettled();
    expect(errors).toHaveBeenCalled();

    beforeProcessing = () => {};
    await stroke.expectNextStrokeAccepted();
  });

  it('is said when the Store turns the commit down after the processor ran', async () => {
    const stroke = await openDocument();
    const before = stroke.snapshot();

    await stroke.press();
    await stroke.drag();
    let releaseOpen: (() => void) | null = null;
    beforeProcessing = () => {
      releaseOpen = holdOpen();
      releases.push(releaseOpen);
    };
    await stroke.release();

    expect(releaseOpen).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(message);
    expect(stroke.snapshot()).toEqual(before);
    stroke.expectSettled();

    beforeProcessing = () => {};
    act(() => releases.pop()!());
    await stroke.expectNextStrokeAccepted();
  });

  it('drops the preview and is said when a command holds the page at release', async () => {
    const stroke = await openDocument();
    const before = stroke.snapshot();

    await stroke.press();
    await stroke.drag();
    const operation = openPhysicalScope().holdOperation('a History command');
    if (!('held' in operation)) throw new Error(`The page was not held: ${operation.refused}`);
    releases.push(() => operation.held.release());
    await stroke.release();

    expect(screen.getByRole('status')).toHaveTextContent(message);
    stroke.expectSettled();
    act(() => releases.pop()!());
    // A tool switch flushes whatever preview is left: a stroke said to be refused must not be written by it.
    await run(() => now().layers.commitDirtyTool());
    expect(stroke.snapshot()).toEqual(before);
  });

  it('leaves the preview of a stroke begun before its refusal arrived', async () => {
    const stroke = await openDocument();
    const before = stroke.snapshot();
    await stroke.press();
    await stroke.drag();
    const preview = () => now().store.previewLayers.current[stroke.layerId];
    const refused = preview();
    const operation = openPhysicalScope().holdOperation('a History command');
    if (!('held' in operation)) throw new Error(`The page was not held: ${operation.refused}`);

    let newer: unknown;
    let kept: unknown;
    // One task, so the next stroke starts before the refused commit's answer is read.
    await act(async () => {
      fireEvent.pointerUp(stroke.area, { button: 0, pointerId: 1, clientX: 8, clientY: 4 });
      operation.held.release();
      fireEvent.pointerDown(stroke.area, { button: 0, pointerId: 2, clientX: 2, clientY: 2 });
      fireEvent.pointerMove(stroke.area, { pointerId: 2, clientX: 5, clientY: 2 });
      newer = preview();
      await Promise.resolve();
      kept = preview();
      fireEvent.pointerUp(stroke.area, { button: 0, pointerId: 2, clientX: 5, clientY: 2 });
    });

    expect(newer).toBeDefined();
    expect(newer).not.toBe(refused);
    expect(kept).toBe(newer);
    const after = stroke.snapshot();
    expect(after.history).toBe(before.history + 1);
    const at = (pixels: number[], x: number, y: number) =>
      pixels.slice((y * SIZE.width + x) * 4, (y * SIZE.width + x) * 4 + 4);
    // The accepted stroke is written, and the refused one, which alone reached the far right, is not.
    expect(at(after.pixels, 3, 2)).not.toEqual(at(before.pixels, 3, 2));
    expect(at(after.pixels, 10, 4)).toEqual(at(before.pixels, 10, 4));
    stroke.expectSettled();
  });

  it('is not carried to another layer, and does not come back', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stroke = await openDocument();
    const other = Object.keys(now().store.layers).find((id) => id !== stroke.layerId)!;
    beforeProcessing = () => {
      throw new Error('injected processor failure');
    };
    await stroke.press();
    await stroke.drag();
    await stroke.release();
    expect(screen.getByRole('status')).toHaveTextContent(message);

    act(() => {
      now().layers.setActiveLayer(other);
    });
    expect(screen.queryByTestId('footer-command-status')).toBeNull();
    act(() => {
      now().layers.setActiveLayer(stroke.layerId);
    });
    expect(screen.queryByTestId('footer-command-status')).toBeNull();
  });
});
