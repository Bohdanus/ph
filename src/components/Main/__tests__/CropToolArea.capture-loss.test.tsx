import { act, fireEvent, render } from '@testing-library/react';
import { type RefObject, useLayoutEffect, useRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../../contexts/useLayer.ts';
import { useApp } from '../../../hooks/useApp.ts';
import { CropToolArea } from '../CropToolArea.tsx';

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 800, height: 600 };
const frame = { x1: 100, y1: 100, x2: 300, y2: 250 };

type Probe = {
  read: ReturnType<typeof useStore>[0]['getCurrentState'];
  createLayer: ReturnType<typeof useLayers>['createBlankLayer'];
  selectTool: ReturnType<typeof useApp>['goToTool'];
  cropArgs: ReturnType<typeof useCurrentTool>['toolArgs'];
  patchToolArgs: ReturnType<typeof useCurrentTool>['patchToolArgs'];
};

function Editor({ probeRef }: { probeRef: RefObject<Probe | null> }) {
  const [{ containerRef, toolOverlayRef, toolName, getCurrentState }] = useStore();
  const { toolArgs, patchToolArgs } = useCurrentTool();
  const { createBlankLayer } = useLayers();
  const { goToTool } = useApp();
  const overlayCtxRef = useRef<CanvasRenderingContext2D | null>(null);

  useLayoutEffect(() => {
    probeRef.current = {
      read: getCurrentState,
      createLayer: createBlankLayer,
      selectTool: goToTool,
      cropArgs: toolArgs,
      patchToolArgs,
    };
  });

  return (
    <div
      ref={(node) => {
        containerRef.current = node;
        if (node) {
          Object.defineProperties(node, {
            clientWidth: { configurable: true, value: size.width },
            clientHeight: { configurable: true, value: size.height },
            offsetWidth: { configurable: true, value: size.width },
            offsetHeight: { configurable: true, value: size.height },
          });
        }
      }}
    >
      <canvas
        ref={(node) => {
          toolOverlayRef.current = node;
          overlayCtxRef.current = node?.getContext('2d') ?? null;
        }}
        width={size.width}
        height={size.height}
      />
      {toolName === 'crop' && <CropToolArea className="crop-surface" overlayCtxRef={overlayCtxRef} />}
    </div>
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

it('restores a rotated crop on capture loss and keeps a normally released replacement at zero rotation', async () => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, size.width, size.height));
  const probeRef = { current: null as Probe | null };
  const { container } = render(
    <StoreProvider>
      <CurrentToolProvider>
        <Editor probeRef={probeRef} />
      </CurrentToolProvider>
    </StoreProvider>
  );
  const live = () => probeRef.current!;
  await act(async () => {
    live().createLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size }, true);
  });
  act(() => {
    expect(live().selectTool('crop')).toBe(true);
  });
  act(() => {
    live().patchToolArgs('crop', { rect: frame, angle: 30 });
  });
  const surface = container.querySelector<HTMLDivElement>('.crop-surface')!;
  const setCapture = vi.fn();
  const releaseCapture = vi.fn();
  Object.assign(surface, { setPointerCapture: setCapture, releasePointerCapture: releaseCapture });
  const history = live().read().history;
  expect(live().cropArgs).toMatchObject({ rect: frame, angle: 30 });

  fireEvent.pointerDown(surface, { pointerId: 7, button: 0, buttons: 1, clientX: 500, clientY: 450 });
  expect(setCapture).toHaveBeenLastCalledWith(7);
  expect(live().cropArgs).toMatchObject({ rect: frame, angle: 0 });
  fireEvent.pointerMove(surface, { pointerId: 7, buttons: 1, clientX: 550, clientY: 500 });
  fireEvent.lostPointerCapture(surface, { pointerId: 99, buttons: 1 });
  expect(live().cropArgs).toMatchObject({ angle: 0 });

  fireEvent.lostPointerCapture(surface, { pointerId: 7, buttons: 1 });
  expect(releaseCapture).toHaveBeenLastCalledWith(7);
  expect(live().cropArgs).toMatchObject({ rect: frame, angle: 30 });
  fireEvent.pointerUp(surface, { pointerId: 7, button: 0, clientX: 550, clientY: 500 });
  expect(live().cropArgs).toMatchObject({ rect: frame, angle: 30 });
  expect(live().read().history).toBe(history);

  fireEvent.pointerDown(surface, { pointerId: 8, button: 0, buttons: 1, clientX: 500, clientY: 450 });
  expect(setCapture).toHaveBeenLastCalledWith(8);
  fireEvent.pointerUp(surface, { pointerId: 8, button: 0, clientX: 570, clientY: 510 });
  fireEvent.lostPointerCapture(surface, { pointerId: 8, buttons: 0 });
  expect(live().cropArgs).toMatchObject({ rect: { x1: 500, y1: 450, x2: 570, y2: 510 }, angle: 0 });
  expect(live().read().history).toBe(history);
});
