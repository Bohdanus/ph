import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import type { ComponentType, RefObject } from 'react';
import { DodgeToolArea } from '../DodgeToolArea.tsx';
import { BurnToolArea } from '../BurnToolArea.tsx';
import { SpongeToolArea } from '../SpongeToolArea.tsx';
import { GradientToolArea } from '../GradientToolArea.tsx';
import type { Layer, LayersRecord } from '../../../contexts/layer-types.ts';
import type { Selection } from '../../../contexts/general-types.ts';
import { resetDocumentGestures } from '../../../hooks/document-gesture.ts';

/**
 * PEWORK-78, the gesture half: each of the four tool areas must freeze the active selection at
 * stroke start, in the processor raster's own space, and hand the SAME snapshot to every
 * preview and to the one commit, so history retains the clip and replay reproduces it.
 */
const tempUpdateLayerMock = vi.hoisted(() => vi.fn());
const updateLayerByToolMock = vi.hoisted(() => vi.fn());
const cancelLayerPreviewMock = vi.hoisted(() => vi.fn());
const pointerState = vi.hoisted(() => ({ isMouseDown: { current: false }, activePointer: null as number | null }));
const storeState = vi.hoisted(
  (): {
    containerRef: { current: HTMLDivElement | null };
    layers: LayersRecord;
    activeLayerId: string | null;
    selections: Selection[];
    activeSelectionId: string | null;
  } => ({ containerRef: { current: null }, layers: {}, activeLayerId: null, selections: [], activeSelectionId: null })
);

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      previewLayers: { current: {} },
      containerRef: storeState.containerRef,
      totalSize: { width: 200, height: 120 },
      documentFrame: null,
      layers: storeState.layers,
      activeLayerId: storeState.activeLayerId,
      selections: storeState.selections,
      activeSelectionId: storeState.activeSelectionId,
    },
    vi.fn(),
  ],
}));

vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    tempUpdateLayer: tempUpdateLayerMock,
    updateLayerByTool: updateLayerByToolMock,
    cancelLayerPreview: cancelLayerPreviewMock,
  }),
}));

const toolArgsByName: Record<string, object> = {
  dodge: { toolName: 'dodge', exposure: 50, range: 'midtones', size: 20, hardness: 50, points: [] },
  burn: { toolName: 'burn', exposure: 50, range: 'midtones', size: 20, hardness: 50, points: [] },
  sponge: { toolName: 'sponge', mode: 'desaturate', flow: 50, vibrance: false, size: 20, hardness: 50, points: [] },
  gradient: {
    toolName: 'gradient',
    type: 'linear',
    from: { x: 0, y: 0 },
    to: { x: 0, y: 0 },
    colorA: '#000000',
    colorB: '#ffffff',
    alpha: 1,
  },
};

vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: (toolName: string) => toolArgsByName[toolName] ?? null }),
}));

vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== null) return false;
      pointerState.activePointer = event.pointerId;
      pointerState.isMouseDown.current = true;
      return true;
    }),
    isPointerMoveValid: vi.fn(() => pointerState.activePointer !== null && pointerState.isMouseDown.current),
    isPointerUpValid: vi.fn((event: PointerEvent) => {
      if (event.button !== 0 || pointerState.activePointer !== event.pointerId) return false;
      pointerState.activePointer = null;
      pointerState.isMouseDown.current = false;
      return true;
    }),
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    isMouseDown: pointerState.isMouseDown,
    releasePointer: vi.fn(),
  }),
}));

/** A layer whose raster origin is NOT the document origin, so a missing rebase shows. */
const layer: Layer = {
  id: 'paint',
  name: 'paint',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 1,
  pos: { x: 10, y: 5, width: 150, height: 100 },
  presentationBounds: null,
  operations: [],
} as Layer;

const selection: Selection = {
  id: 'sel-1',
  points: [
    [
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 40 },
      { x: 0, y: 40 },
    ],
  ],
  isActive: true,
  pos: { x: 40, y: 30, width: 50, height: 40 },
  lifecycle: 'committed',
  geometry: 'rectangle',
  sourceTool: 'rectangular-selection',
  metadata: { featherRadius: 3 },
};

/** The same rectangle in the layer's raster space: document minus the layer origin (10, 5). */
const expectedSnapshot = {
  points: [
    [
      { x: 30, y: 25 },
      { x: 80, y: 25 },
      { x: 80, y: 65 },
      { x: 30, y: 65 },
    ],
  ],
  featherRadius: 3,
  antiAlias: true,
};

type AreaProps = { className?: string; overlayCtxRef: RefObject<CanvasRenderingContext2D | null> };
const areas: [string, ComponentType<AreaProps>][] = [
  ['dodge', DodgeToolArea],
  ['burn', BurnToolArea],
  ['sponge', SpongeToolArea],
  ['gradient', GradientToolArea],
];

const mount = (Area: ComponentType<AreaProps>) => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  storeState.containerRef = { current: host };
  const { container, unmount } = render(<Area className="area" overlayCtxRef={{ current: null }} />, {
    container: host,
  });
  return { element: container.firstElementChild as HTMLDivElement, unmount: () => (unmount(), host.remove()) };
};

const stroke = (element: HTMLDivElement) => {
  fireEvent.pointerDown(element, { button: 0, pointerId: 1, clientX: 20, clientY: 20 });
  fireEvent.pointerMove(element, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
  fireEvent.pointerMove(element, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
  fireEvent.pointerUp(element, { button: 0, pointerId: 1, clientX: 100, clientY: 60 });
};

type Call = [{ id: string; toolArgs: { selection?: unknown } }];

describe.each(areas)('%s tool area carries the selection snapshot', (_name, Area) => {
  beforeEach(() => {
    resetDocumentGestures();
    tempUpdateLayerMock.mockClear();
    updateLayerByToolMock.mockClear();
    cancelLayerPreviewMock.mockClear();
    pointerState.isMouseDown.current = false;
    pointerState.activePointer = null;
    storeState.layers = { paint: layer };
    storeState.activeLayerId = 'paint';
    storeState.selections = [selection];
    storeState.activeSelectionId = 'sel-1';
  });

  it('hands one layer-local snapshot to every preview and to the commit', () => {
    const { element, unmount } = mount(Area);
    stroke(element);
    unmount();

    const previews = tempUpdateLayerMock.mock.calls as Call[];
    expect(previews.length).toBeGreaterThan(0);
    expect(updateLayerByToolMock).toHaveBeenCalledTimes(1);
    const [[commit]] = updateLayerByToolMock.mock.calls as Call[];

    expect(commit.toolArgs.selection).toEqual(expectedSnapshot);
    // The identical object, so the incremental preview path recognises one continuous clip.
    for (const [preview] of previews) expect(preview.toolArgs.selection).toBe(commit.toolArgs.selection);
  });

  it('carries no selection field when nothing is selected', () => {
    storeState.selections = [];
    storeState.activeSelectionId = null;
    const { element, unmount } = mount(Area);
    stroke(element);
    unmount();

    const [[commit]] = updateLayerByToolMock.mock.calls as Call[];
    expect('selection' in commit.toolArgs).toBe(false);
    for (const [preview] of tempUpdateLayerMock.mock.calls as Call[])
      expect('selection' in preview.toolArgs).toBe(false);
  });
});
