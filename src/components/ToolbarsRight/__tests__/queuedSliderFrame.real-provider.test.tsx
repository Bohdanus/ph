// PEWORK-1503: a slider value waiting for its animation frame belongs to the photo and layer it was moved on.
// The real StoreProvider, CurrentToolProvider and useLayers, with a requestAnimationFrame the test steps by hand.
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

function makeLayer(id: string, order: number, locked: boolean): Layer {
  const pos = { x: 0, y: 0, width: 40, height: 20 };
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: new OffscreenCanvas(40, 20),
    bitmap: null,
    visible: true,
    opacity: 1,
    locked,
    blendMode: 'source-over',
    order,
    pos,
    presentationBounds: null,
    operations: [],
    source: { kind: 'blank', color: '#336699', opacity: 1, pos },
  };
}

/** Both photos use the same layer ids, so only the photo itself tells them apart. */
function openPhoto(documentId: string, locked = false) {
  const layers: LayersRecord = { A: makeLayer('A', 0, locked), B: makeLayer('B', 1, locked) };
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

const activate = (layerId: string) => act(() => live().dispatch({ type: 'SET_ACTIVE_LAYER', payload: layerId }));

function controlledFrames() {
  const queued = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    queued.set(++next, callback);
    return next;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => void queued.delete(id));
  return {
    due: () => queued.values(),
    pending: () => queued.size,
    run: () =>
      act(() => {
        const due = [...queued.values()];
        queued.clear();
        due.forEach((callback) => callback(0));
      }),
  };
}

let frames: ReturnType<typeof controlledFrames>;

beforeEach(() => {
  localStorage.clear();
  for (const tool of ['blur', 'color', 'levels', 'sharpen'] as const) {
    Object.assign(lastSavedSettings[tool], defaultSettings[tool]);
  }
  overrideCanvasFilterSupport(true);
  frames = controlledFrames();
});

afterEach(() => {
  overrideCanvasFilterSupport(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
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

describe.each(bars)('the $tool slider', ({ tool, Bar, slider, field }) => {
  function mount({ locked = false } = {}) {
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
    openPhoto('photo-one', locked);
    act(() => live().dispatch({ type: 'SET_TOOL_NAME', payload: tool }));
    frames.run();
    const input = () => view.container.querySelector<HTMLInputElement>(`#${slider}`)!;
    return {
      move: (value: number) => act(() => void fireEvent.change(input(), { target: { value: String(value) } })),
      value: () => (live().tool.toolArgs as unknown as Record<string, number>)[field],
      previews: () => Object.keys(live().store.previewLayers.current),
    };
  }

  it('publishes the last value of a frame once, to the active layer', () => {
    const bar = mount();
    bar.move(2);
    bar.move(3);
    expect(frames.pending()).toBe(1);

    frames.run();

    expect(bar.value()).toBe(3);
    expect(bar.previews()).toEqual(['B']);
  });

  it.each([
    ['another photo is opened', () => openPhoto('photo-two')],
    [
      'the photo is left and reopened',
      () => {
        openPhoto('photo-two');
        openPhoto('photo-one');
      },
    ],
    ['another layer is selected', () => activate('A')],
    [
      'the layer is left and selected again',
      () => {
        activate('A');
        activate('B');
      },
    ],
  ])('drops the waiting value when %s first', (_name, leave) => {
    const bar = mount();
    const before = bar.value();
    bar.move(3);

    leave();
    frames.run();

    expect(bar.value()).toBe(before);
    expect(bar.previews()).toEqual([]);
  });

  it('drops a value whose frame runs after a layer switch that has not rendered yet', () => {
    const bar = mount();
    const before = bar.value();
    bar.move(3);
    const due = [...frames.due()];

    act(() => {
      live().dispatch({ type: 'SET_ACTIVE_LAYER', payload: 'A' });
      due.forEach((callback) => callback(0));
    });

    expect(bar.value()).toBe(before);
    expect(bar.previews()).toEqual([]);
  });

  it('keeps a waiting value when the same layer changes before the frame', () => {
    const bar = mount();
    bar.move(3);

    const layers = live().store.getCurrentState().layers;
    act(() => live().dispatch({ type: 'SET_LAYERS', payload: { ...layers, B: { ...layers['B']!, opacity: 0.5 } } }));
    frames.run();

    expect(bar.value()).toBe(3);
    expect(bar.previews()).toEqual(['B']);
  });

  it('still works on the photo switched to', () => {
    const bar = mount();
    bar.move(3);
    openPhoto('photo-two');

    bar.move(4);
    frames.run();

    expect(bar.value()).toBe(4);
    expect(bar.previews()).toEqual(['B']);
  });

  it('does not publish a value whose preview was refused', () => {
    const bar = mount({ locked: true });
    const before = bar.value();
    bar.move(3);

    frames.run();

    expect(bar.value()).toBe(before);
    expect(bar.previews()).toEqual([]);
  });
});
