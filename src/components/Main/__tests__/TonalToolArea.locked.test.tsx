import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  claimDocumentGesture,
  readDocumentGesture,
  releaseDocumentGesture,
  resetDocumentGestures,
} from '../../../hooks/document-gesture.ts';
import { DodgeToolArea } from '../DodgeToolArea.tsx';
import { BurnToolArea } from '../BurnToolArea.tsx';
import { SpongeToolArea } from '../SpongeToolArea.tsx';

const state = vi.hoisted(() => ({
  containerRef: { current: null as HTMLDivElement | null },
  activeLayerId: 'layer-1',
  layer: { id: 'layer-1', isBedrock: false, locked: false, pos: { x: 0, y: 0, width: 200, height: 120 } },
  pointer: null as number | null,
  preview: vi.fn(),
  commit: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('../../../contexts/StoreContext.tsx', () => ({
  useStore: () => [
    {
      previewLayers: { current: {} },
      containerRef: state.containerRef,
      activeLayerId: state.activeLayerId,
      layers: { 'layer-1': state.layer },
      totalSize: { width: 200, height: 120 },
      documentFrame: null,
    },
    vi.fn(),
  ],
}));
vi.mock('../../../contexts/useLayer.ts', () => ({
  useLayers: () => ({
    tempUpdateLayer: state.preview,
    updateLayerByTool: state.commit,
    cancelLayerPreview: state.cancel,
  }),
}));
vi.mock('../../../contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ getToolArgs: (name: string) => ({ toolName: name }) }),
}));
vi.mock('../../../contexts/presentation-evaluator.ts', () => ({
  processorPresentationBounds: (layer: typeof state.layer) => layer.pos,
}));
vi.mock('../../../hooks/usePointerPosition.ts', () => ({
  usePointerPosition: () => ({
    isPointerDownValid: (event: PointerEvent) => {
      if (event.button !== 0 || state.pointer !== null) return false;
      state.pointer = event.pointerId;
      return true;
    },
    isPointerMoveValid: (event: PointerEvent) => state.pointer === event.pointerId,
    isPointerUpValid: (event: PointerEvent) => {
      if (event.button !== 0 || state.pointer !== event.pointerId) return false;
      state.pointer = null;
      return true;
    },
    getLocalCoords: (event: PointerEvent) => ({ x: event.clientX, y: event.clientY }),
    releasePointer: () => {
      state.pointer = null;
    },
  }),
}));

describe.each([
  ['Dodge', DodgeToolArea],
  ['Burn', BurnToolArea],
  ['Sponge', SpongeToolArea],
])('%s locked-layer admission', (_name, Area) => {
  beforeEach(() => {
    resetDocumentGestures();
    state.layer = { ...state.layer, locked: false };
    state.pointer = null;
    vi.clearAllMocks();
  });

  function mount() {
    const container = document.createElement('div');
    state.containerRef.current = container;
    const element = () => <Area className="tonal" overlayCtxRef={{ current: null }} />;
    const view = render(element(), { container });
    return { area: container.firstElementChild as HTMLDivElement, rerender: () => view.rerender(element()) };
  }
  const down = (area: HTMLDivElement) =>
    fireEvent.pointerDown(area, { button: 0, pointerId: 1, clientX: 10, clientY: 20 });
  const move = (area: HTMLDivElement) => fireEvent.pointerMove(area, { pointerId: 1, clientX: 30, clientY: 40 });
  const up = (area: HTMLDivElement) => fireEvent.pointerUp(area, { button: 0, pointerId: 1, clientX: 30, clientY: 40 });

  it('refuses locked input before claiming or previewing, then accepts after unlock', () => {
    state.layer.locked = true;
    const { area, rerender } = mount();
    expect(area.classList.contains('cursor-not-allowed')).toBe(true);
    down(area);
    move(area);
    up(area);
    expect(readDocumentGesture()).toBeNull();
    expect(state.pointer).toBeNull();
    expect(state.preview).not.toHaveBeenCalled();
    expect(state.commit).not.toHaveBeenCalled();
    expect(state.cancel).not.toHaveBeenCalled();

    state.layer.locked = false;
    rerender();
    expect(area.classList.contains('cursor-crosshair')).toBe(true);
    down(area);
    move(area);
    up(area);
    expect(state.preview).toHaveBeenCalledOnce();
    expect(state.commit).toHaveBeenCalledOnce();
    expect(readDocumentGesture()).toBeNull();
  });

  it('leaves another operation alone while locked', () => {
    state.layer.locked = true;
    const { area, rerender } = mount();
    expect(claimDocumentGesture('paint-stroke', 99)).toBe(true);
    try {
      const owner = readDocumentGesture();
      down(area);
      move(area);
      up(area);
      state.layer.locked = false;
      rerender();
      expect(readDocumentGesture()).toEqual(owner);
      expect(state.cancel).not.toHaveBeenCalled();
      expect(state.preview).not.toHaveBeenCalled();
      expect(state.commit).not.toHaveBeenCalled();
    } finally {
      releaseDocumentGesture('paint-stroke', 99);
    }
  });

  it('cancels its own preview on lock and never commits the old gesture after unlock', () => {
    const { area, rerender } = mount();
    down(area);
    move(area);
    expect(readDocumentGesture()).not.toBeNull();
    state.layer.locked = true;
    rerender();
    expect(state.cancel).toHaveBeenCalledExactlyOnceWith('layer-1');
    expect(readDocumentGesture()).toBeNull();
    expect(state.pointer).toBeNull();
    state.layer.locked = false;
    rerender();
    up(area);
    expect(state.commit).not.toHaveBeenCalled();
    expect(state.cancel).toHaveBeenCalledOnce();
    down(area);
    move(area);
    up(area);
    expect(state.commit).toHaveBeenCalledOnce();
  });
});
