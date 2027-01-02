import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  installPixelCanvasElement,
  ownedBitmapFrom,
  readPixelSource,
} from '../../../__tests__/fixtures/pixelCanvas.ts';
import { installTrackedCanvas, TrackedCanvas } from '../../../__tests__/fixtures/trackedCanvas.ts';
import { EraserToolArea } from '../EraserToolArea.tsx';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { useHistory } from '../../../contexts/useHistory.ts';
import { useLayers } from '../../../contexts/useLayer.ts';
import { openPhysicalScope } from '../../../contexts/open-physical-scope.ts';

const pointerState = vi.hoisted(() => ({ activePointer: null as number | null, down: false }));
const toolState = vi.hoisted(() => ({
  toolArgs: {
    toolName: 'eraser',
    mode: 'brush',
    lineWidth: 3,
    alpha: 1,
    hardness: 100,
    spacing: 10,
    flow: 100,
    color: '#000000',
    points: [],
  },
}));

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: toolState.toolArgs }),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== null) return false;
      pointerState.activePointer = event.pointerId;
      pointerState.down = true;
      return true;
    },
    isPointerMoveValid: (event: PointerEvent) => pointerState.activePointer === event.pointerId && pointerState.down,
    isPointerUpValid: (event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== event.pointerId) return false;
      pointerState.activePointer = null;
      pointerState.down = false;
      return true;
    },
    releasePointer: () => {
      pointerState.activePointer = null;
      pointerState.down = false;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: {
      get current() {
        return pointerState.down;
      },
    },
  }),
}));

type Handle = {
  store: ReturnType<typeof useStore>[0];
  layers: ReturnType<typeof useLayers>;
  history: ReturnType<typeof useHistory>;
};

let liveHandle: Handle | null = null;
const Probe = () => {
  const [store] = useStore();
  const layers = useLayers();
  const history = useHistory();
  useEffect(() => {
    liveHandle = { store, layers, history };
  }, [store, layers, history]);
  return <EraserToolArea className="test-eraser-area" />;
};

beforeEach(() => {
  installTrackedCanvas();
  vi.stubGlobal('OffscreenCanvas', TrackedCanvas as unknown as typeof OffscreenCanvas);
  installPixelCanvasElement();
  vi.stubGlobal(
    'createImageBitmap',
    vi.fn(async (source: unknown) => ownedBitmapFrom(readPixelSource(source) as unknown as ImageData))
  );
  pointerState.activePointer = null;
  pointerState.down = false;
  liveHandle = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  liveHandle = null;
});

const Providers = ({ children }: { children: ReactNode }) => <StoreProvider>{children}</StoreProvider>;

async function openOpaqueLayer() {
  const rendered = render(
    <Providers>
      <Probe />
    </Providers>
  );
  const handle = liveHandle!;
  act(() => {
    handle.store.canvasRef.current = document.createElement('canvas');
    handle.store.toolOverlayRef.current = document.createElement('canvas');
    handle.layers.createBlankLayer(
      { color: '#ffffff', opacity: 1, isBedrock: true, size: { width: 20, height: 20 } },
      true
    );
  });
  const bitmap = new OffscreenCanvas(20, 20) as unknown as TrackedCanvas;
  const context = bitmap.getContext()!;
  context.fillStyle = '#e83d29';
  context.fillRect(0, 0, 20, 20);
  await act(async () => {
    await liveHandle!.layers.createLayerFromBitmap({
      bitmap: bitmap as never,
      name: 'opaque target',
      pos: { x: 0, y: 0, width: 20, height: 20 },
    });
  });
  const currentHandle = liveHandle!;
  const targetId = Object.values(currentHandle.store.getCurrentState().layers).find((layer) =>
    layer.name.startsWith('opaque target')
  )?.id;
  if (!targetId) throw new Error('The opaque target layer was not created');
  act(() => {
    if (!liveHandle!.layers.setActiveLayer(targetId)) throw new Error('The opaque target layer was not selected');
  });
  return { ...liveHandle!, id: targetId, rendered };
}

const pixel = (handle: Awaited<ReturnType<typeof openOpaqueLayer>>, x: number, y: number) => {
  const layer = handle.store.getCurrentState().layers[handle.id]!;
  const source = layer.tmpCanvas ?? layer.bitmap;
  const image = readPixelSource(source);
  if (!image) throw new Error('Committed Eraser layer has no readable pixels');
  const offset = (y * image.width + x) * 4;
  return Array.from(image.data.slice(offset, offset + 4));
};

const click = async (area: HTMLElement, x: number, y: number, shiftKey = false) => {
  await act(async () => {
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: x, clientY: y, shiftKey });
    fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: x, clientY: y, shiftKey });
    await Promise.resolve();
  });
};

const refusedClick = async (
  area: HTMLElement,
  handle: Awaited<ReturnType<typeof openOpaqueLayer>>,
  x: number,
  y: number
) => {
  act(() => {
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: x, clientY: y });
  });
  expect(handle.store.previewLayers.current[handle.id]).toBeDefined();
  const operation = openPhysicalScope().holdOperation('force Eraser commit refusal');
  if (!('held' in operation)) throw new Error(`Could not hold the Store operation for refusal: ${operation.refused}`);
  await act(async () => {
    fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: x, clientY: y });
    await Promise.resolve();
  });
  operation.held.release();
  await waitFor(() => expect(handle.store.previewLayers.current[handle.id]).toBeUndefined());
};

describe('EraserToolArea accepted anchor with the real Store', () => {
  it('uses the last accepted click after a refused stroke and publishes one undoable exact line', async () => {
    const handle = await openOpaqueLayer();
    const area = handle.rendered.container.firstElementChild as HTMLDivElement;
    const baselineHistory = handle.store.getCurrentState().history.length;

    await click(area, 2, 2); // accepted A
    expect(pixel(handle, 2, 2)[3]).toBe(0);
    expect(handle.store.getCurrentState().history.length).toBe(baselineHistory + 1);

    await refusedClick(area, handle, 10, 12); // refused B, deliberately off the line from A to C
    expect(pixel(handle, 10, 12)[3]).toBe(255);
    expect(handle.store.previewLayers.current[handle.id]).toBeUndefined();
    expect(handle.store.getCurrentState().history.length).toBe(baselineHistory + 1);

    await click(area, 17, 2, true); // accepted C; the line must start at A
    expect(pixel(handle, 10, 2)[3]).toBe(0);
    expect(pixel(handle, 10, 12)[3]).toBe(255);
    expect(handle.store.getCurrentState().history.length).toBe(baselineHistory + 2);

    await act(async () => {
      await handle.history.undo();
    });
    expect(pixel(handle, 10, 2)[3]).toBe(255);
    expect(pixel(handle, 2, 2)[3]).toBe(0);
    await act(async () => {
      await handle.history.redo();
    });
    expect(pixel(handle, 10, 2)[3]).toBe(0);
    expect(handle.store.getCurrentState().history.length).toBe(baselineHistory + 2);
    handle.rendered.unmount();
  });
});
