// The queued slider frame and a layer switch whose render is still pending when the frame fires (a non-discrete
// dispatch, for example from an async continuation). The frame must not preview its value on the layer that was left
// nor write it into the settings: it has to learn the live layer, not wait for the commit that shows the new one.
// A photo switch in the same gap is refused by the preview itself. Where the drop lives in a layout effect only, the
// frame fires first and publishes on the layer that was left.
import { act, fireEvent, render } from '@testing-library/react';
import { useLayoutEffect, type ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StoreProvider, useStore } from '../../../contexts/StoreContext.tsx';
import { CurrentToolProvider, useCurrentTool } from '../../../contexts/useCurrentTool.tsx';
import { documentFrameFromSize } from '../../../contexts/document-frame.ts';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import { overrideCanvasFilterSupport } from '../../../util/canvas-filter.ts';
import { OPEN_DOCUMENT_ACTION } from '../../../util/constants.ts';
import { defaultSettings, lastSavedSettings } from '../../../tools/settings.ts';
import Blur from '../Blur/Blur.tsx';
import Color from '../Colors/Color.tsx';
import Levels from '../Levels/Levels.tsx';
import Sharpen from '../Sharpen/Sharpen.tsx';

vi.mock('../../../contexts/layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../contexts/layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: () => true };
});

type Probe = {
  store: ReturnType<typeof useStore>[0];
  dispatch: ReturnType<typeof useStore>[1];
  tool: ReturnType<typeof useCurrentTool>;
};
const probe: { current: Probe | null } = { current: null };
const live = (): Probe => {
  if (!probe.current) throw new Error('probe not mounted');
  return probe.current;
};
function Probe() {
  const [store, dispatch] = useStore();
  const tool = useCurrentTool();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, tool };
  });
  return null;
}

const size = { width: 80, height: 60 };
function makeLayer(id: string, order: number): Layer {
  const pos = { x: 0, y: 0, width: 40, height: 20 };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: new OffscreenCanvas(40, 20),
    bitmap: null,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#336699', opacity: 1, pos },
  };
}
function openPhoto(documentId: string) {
  const layers: LayersRecord = { A: makeLayer('A', 0), B: makeLayer('B', 1) };
  const frame = documentFrameFromSize(size);
  act(() =>
    live().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId,
        history: [
          {
            id: `${documentId}-baseline`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'A',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: size, documentFrame: frame, hasImage: true, activeLayerId: 'B' },
      },
    })
  );
}

const queued = new Map<number, FrameRequestCallback>();
beforeEach(() => {
  localStorage.clear();
  queued.clear();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queued.delete(id));
  for (const tool of ['blur', 'color', 'levels', 'sharpen'] as const)
    Object.assign(lastSavedSettings[tool], defaultSettings[tool]);
  overrideCanvasFilterSupport(true);
});
afterEach(() => {
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
});

const bars: Array<{
  tool: 'blur' | 'color' | 'levels' | 'sharpen';
  Bar: ComponentType;
  slider: string;
  field: string;
}> = [
  { tool: 'blur', Bar: Blur, slider: 'blur-slider', field: 'radius' },
  { tool: 'levels', Bar: Levels, slider: 'brightness-slider', field: 'brightness' },
  { tool: 'sharpen', Bar: Sharpen, slider: 'sharpen-amount', field: 'amount' },
  { tool: 'color', Bar: Color, slider: 'grayscale-slider', field: 'grayscale' },
];

describe.each(bars)('the $tool frame that fires before a layer switch has rendered', ({ tool, Bar, slider }) => {
  it('previews nothing on the layer that was left and publishes nothing', async () => {
    const view = render(
      <StoreProvider>
        <CurrentToolProvider>
          <Probe />
          <Bar />
        </CurrentToolProvider>
      </StoreProvider>
    );
    act(() => {
      live().store.canvasRef.current = document.createElement('canvas');
      live().store.toolOverlayRef.current = document.createElement('canvas');
    });
    openPhoto('photo-one');
    act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
    const before = JSON.stringify(lastSavedSettings[tool]);
    act(
      () =>
        void fireEvent.change(view.container.querySelector<HTMLInputElement>(`#${slider}`)!, { target: { value: '7' } })
    );
    expect(queued.size).toBe(1);

    const environment = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean };
    const original = environment.IS_REACT_ACT_ENVIRONMENT;
    environment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      // Outside act the render is only scheduled: the store already says A, the bar has not rendered it yet.
      live().dispatch({ type: 'SET_ACTIVE_LAYER', payload: 'A' });
      for (const callback of [...queued.values()]) callback(0);
      queued.clear();
      expect(Object.keys(live().store.previewLayers.current)).toEqual([]);
      expect(JSON.stringify(lastSavedSettings[tool])).toBe(before);
    } finally {
      environment.IS_REACT_ACT_ENVIRONMENT = original;
      await act(async () => {});
    }
  });
});
