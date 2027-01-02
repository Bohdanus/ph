import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LayersTab, { LAYER_REORDER_LONG_PRESS_MS } from '../LayersTab.tsx';
import type { Layer, LayerId, LayersRecord, ToolLayerSource } from '@/contexts/layer-types.ts';
import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import {
  claimDocumentGesture,
  resetDocumentGestures,
  transferDocumentGestureToOperation,
} from '@/hooks/document-gesture.ts';
import { RENAME_LAYER_ACTION, SET_LAYER_FILL_OPACITY_ACTION, SET_LAYER_OPACITY_ACTION } from '@/util/constants.ts';
import type { TextToolArgs } from '@/tools/text.ts';

vi.mock('../../Icons/EyeIcon.tsx', () => ({
  EyeIcon: ({ open }: { open: boolean }) => <span data-testid="eye-icon" data-open={open} />,
}));

vi.mock('../../Icons/TrashIcon.tsx', () => ({
  TrashIcon: () => <span data-testid="trash-icon" />,
}));

const mockLayers: LayersRecord = {
  'layer-1': createMockLayer({ id: 'layer-1', name: 'Background', order: 0, isBedrock: true }),
  'layer-2': createMockLayer({ id: 'layer-2', name: 'Layer 2', order: 1 }),
  'layer-3': createMockLayer({ id: 'layer-3', name: 'Top Layer', order: 2 }),
};

type StoreSnapshot = {
  layers: LayersRecord;
  activeLayerId: LayerId | null;
  documentFrame?: { x: number; y: number; width: number; height: number };
  totalSize?: { width: number; height: number };
};

/**
 * The action mocks are wired back into a real store snapshot, so a payload assertion
 * cannot pass unless the component actually reached the store through its own handler.
 */
const { useLayers, layerMocks, liveStore, subscribe, getSnapshot, noopDispatch } = vi.hoisted(() => {
  const store = {
    snapshot: { layers: {}, activeLayerId: null } as unknown as StoreSnapshot,
    listeners: new Set<() => void>(),
  };
  const mocks = {
    toggleVisibility: vi.fn(),
    removeLayer: vi.fn(),
    moveLayerAfter: vi.fn(),
    arrangeLayer: vi.fn(),
    setActiveLayer: vi.fn(),
    beginTextLayerEdit: vi.fn(),
    commitDirtyTool: vi.fn(),
    updateLayer: vi.fn(),
  };
  return {
    useLayers: vi.fn(() => mocks),
    layerMocks: mocks,
    liveStore: store,
    subscribe: (listener: () => void) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    getSnapshot: () => store.snapshot,
    noopDispatch: vi.fn(),
  };
});

const currentToolState = vi.hoisted(() => ({
  toolArgs: { toolName: 'move' } as {
    toolName: string;
    text?: string;
    rect?: { x1: number; y1: number; x2: number; y2: number } | null;
    editingLayerId?: string;
  },
  setToolArgs: vi.fn(),
  requestTextEditFocus: vi.fn(),
}));

vi.mock('@/contexts/StoreContext.tsx', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    useStore: () => [{ ...useSyncExternalStore(subscribe, getSnapshot), getCurrentState: getSnapshot }, noopDispatch],
  };
});

vi.mock('@/contexts/useLayer.ts', () => ({
  useLayers,
}));

vi.mock('@/contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => currentToolState,
}));

vi.mock('@/hooks/useApp.ts', () => ({
  useApp: () => ({ goToTool: vi.fn() }),
}));

function seed(layers: LayersRecord = mockLayers, activeLayerId: LayerId | null = 'layer-2') {
  liveStore.snapshot = {
    layers,
    activeLayerId,
    documentFrame: { x: 40, y: 20, width: 200, height: 120 },
    totalSize: { width: 200, height: 120 },
  };
}

function updateStore(mutate: (snapshot: StoreSnapshot) => StoreSnapshot) {
  liveStore.snapshot = mutate(liveStore.snapshot);
  for (const listener of liveStore.listeners) listener();
}

function reorderRecord(layers: LayersRecord, layerToMoveId: LayerId, afterWhichLayerId?: LayerId): LayersRecord {
  const next: LayersRecord = { ...layers, [layerToMoveId]: { ...layers[layerToMoveId] } };
  if (!afterWhichLayerId) {
    const minOrder = Math.min(...Object.values(next).map((layer) => layer.order));
    next[layerToMoveId].order = minOrder - 1;
    return next;
  }
  const targetOrder = next[afterWhichLayerId].order;
  for (const id of Object.keys(next)) {
    if (id !== layerToMoveId && next[id].order > targetOrder) {
      next[id] = { ...next[id], order: next[id].order + 2 };
    }
  }
  next[layerToMoveId] = { ...next[layerToMoveId], order: targetOrder + 1 };
  return next;
}

function wireActionsToStore() {
  layerMocks.toggleVisibility.mockImplementation((id: LayerId) =>
    updateStore((prev) => ({
      ...prev,
      layers: { ...prev.layers, [id]: { ...prev.layers[id], visible: !prev.layers[id].visible } },
    }))
  );
  layerMocks.removeLayer.mockImplementation((id: LayerId) =>
    updateStore((prev) => {
      const layers = { ...prev.layers };
      delete layers[id];
      return { ...prev, layers };
    })
  );
  layerMocks.moveLayerAfter.mockImplementation((id: LayerId, after?: LayerId) =>
    updateStore((prev) => ({ ...prev, layers: reorderRecord(prev.layers, id, after) }))
  );
  layerMocks.setActiveLayer.mockImplementation((id: LayerId) =>
    updateStore((prev) => ({ ...prev, activeLayerId: id }))
  );
  layerMocks.updateLayer.mockImplementation((id: LayerId, patch: Partial<Layer>) =>
    updateStore((prev) => ({ ...prev, layers: { ...prev.layers, [id]: { ...prev.layers[id], ...patch } } }))
  );
}

function getLayerDivs(): HTMLElement[] {
  const items = screen.getAllByRole('listitem');
  return items.map((item) => item.querySelector<HTMLElement>('div[title="Drag to reorder"]')!);
}

function mockPointerCapture(target: HTMLElement) {
  const setPointerCapture = vi.fn();
  const releasePointerCapture = vi.fn();
  Object.defineProperty(target, 'setPointerCapture', { configurable: true, value: setPointerCapture });
  Object.defineProperty(target, 'releasePointerCapture', { configurable: true, value: releasePointerCapture });
  return { setPointerCapture, releasePointerCapture };
}

function mockElementFromPoint(target: Element) {
  const original = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: vi.fn(() => target) });
  return () => {
    if (original) Object.defineProperty(document, 'elementFromPoint', original);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  };
}

function getListItemFor(name: string): HTMLElement {
  const item = screen.getAllByRole('listitem').find((li) => li.textContent?.includes(name));
  if (!item) throw new Error(`no list item for ${name}`);
  return item;
}

function getNameSpan(name: string): HTMLElement {
  return getLayerDivs()
    .find((div) => div.textContent?.includes(name))!
    .querySelector<HTMLElement>('span.truncate')!;
}

function getBottomDropZone(container: HTMLElement) {
  return container.querySelector('[class~="min-h-[20px]"]') as HTMLElement;
}

function getArrangeButtons() {
  return ['bring-to-front', 'bring-forward', 'send-backward', 'send-to-back'].map((command) =>
    screen.getByTestId(`layers-arrange-${command}`)
  );
}

function getRenderedNames(container: HTMLElement) {
  return Array.from(container.querySelectorAll('span.truncate')).map((span) => span.textContent);
}

function createDataTransfer() {
  return {
    effectAllowed: 'none',
    dropEffect: 'none',
    types: [] as string[],
    setData: vi.fn(),
    getData: vi.fn(),
    setDragImage: vi.fn(),
  };
}

describe('LayersTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    currentToolState.toolArgs = { toolName: 'move' };
    wireActionsToStore();
    seed();
  });

  afterEach(() => {
    document.body.classList.remove('cursor-grabbing');
    vi.useRealTimers();
  });

  it('renders "No layers yet" when layers is empty', () => {
    seed({}, null);
    render(<LayersTab />);
    expect(screen.getByText('No layers yet.')).toBeInTheDocument();
  });

  it('renders all layers in reverse order (top first)', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    expect(layerDivs).toHaveLength(3);
    expect(layerDivs[0]).toHaveTextContent('Top Layer');
    expect(layerDivs[1]).toHaveTextContent('Layer 2');
    expect(layerDivs[2]).toHaveTextContent('Background');
  });

  it('renders one preview thumbnail for every layer row', () => {
    render(<LayersTab />);

    expect(screen.getAllByTestId('layer-thumbnail')).toHaveLength(3);
    expect(screen.getByTestId('layers-list')).toContainElement(screen.getAllByTestId('layer-thumbnail')[0]);
  });

  it('highlights active layer', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    expect(layerDivs[1]).toHaveClass('bg-white');
  });

  it('shows eye icon open for visible layers', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    const eyeIcons = layerDivs.map((div) => div.querySelector('[data-testid="eye-icon"]'));
    expect(eyeIcons[0]).toBeInTheDocument();
    expect(eyeIcons[0]).toHaveAttribute('data-open', 'true');
    expect(eyeIcons[1]).toBeInTheDocument();
    expect(eyeIcons[1]).toHaveAttribute('data-open', 'true');
    expect(eyeIcons[2]).toBeInTheDocument();
    expect(eyeIcons[2]).toHaveAttribute('data-open', 'true');
  });

  it('shows eye icon closed for hidden layers', () => {
    const hiddenLayers = {
      ...mockLayers,
      'layer-2': createMockLayer({ id: 'layer-2', name: 'Layer 2', visible: false }),
    };
    seed(hiddenLayers);
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    const eyeIcon = layerDivs[1].querySelector('[data-testid="eye-icon"]');
    expect(eyeIcon).toBeInTheDocument();
    expect(eyeIcon).toHaveAttribute('data-open', 'false');
  });

  it('commits one opacity history entry when a slider gesture ends', () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-opacity-summary'));
    const slider = screen.getByRole('slider', { name: 'Layer opacity' });
    const setPointerCapture = vi.fn();
    Object.defineProperty(slider, 'setPointerCapture', { configurable: true, value: setPointerCapture });

    fireEvent.pointerDown(slider, { pointerId: 1 });
    expect(setPointerCapture).toHaveBeenCalledWith(1);
    fireEvent.change(slider, { target: { value: '50' } });
    fireEvent.change(slider, { target: { value: '42' } });
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();

    fireEvent.pointerUp(slider, { pointerId: 1 });

    expect(layerMocks.updateLayer).toHaveBeenCalledTimes(1);
    expect(layerMocks.updateLayer).toHaveBeenCalledWith('layer-2', { opacity: 0.42 }, SET_LAYER_OPACITY_ACTION);
    expect(liveStore.snapshot.layers['layer-2'].opacity).toBe(0.42);
    expect(screen.getByText('42%', { selector: 'summary' })).toBeInTheDocument();
  });

  it('keeps an opacity draft owned by its pointer through foreign pointer endings', () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-opacity-summary'));
    const slider = screen.getByRole('slider', { name: 'Layer opacity' });

    fireEvent.pointerDown(slider, { pointerId: 1 });
    fireEvent.change(slider, { target: { value: '42' } });
    fireEvent.pointerUp(slider, { pointerId: 2 });
    fireEvent.pointerCancel(slider, { pointerId: 2 });

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(screen.getByText('42%', { selector: 'output' })).toBeInTheDocument();

    fireEvent.pointerUp(slider, { pointerId: 1 });

    expect(layerMocks.updateLayer).toHaveBeenCalledWith('layer-2', { opacity: 0.42 }, SET_LAYER_OPACITY_ACTION);
  });

  it('keeps a pointer-owned opacity draft through blur until that pointer ends', () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-opacity-summary'));
    const slider = screen.getByRole('slider', { name: 'Layer opacity' });

    fireEvent.pointerDown(slider, { pointerId: 1 });
    fireEvent.change(slider, { target: { value: '42' } });
    fireEvent.blur(slider);
    fireEvent.change(slider, { target: { value: '55' } });

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(screen.getByText('55%', { selector: 'output' })).toBeInTheDocument();

    fireEvent.pointerUp(slider, { pointerId: 1 });

    expect(layerMocks.updateLayer).toHaveBeenCalledTimes(1);
    expect(layerMocks.updateLayer).toHaveBeenCalledWith('layer-2', { opacity: 0.55 }, SET_LAYER_OPACITY_ACTION);
  });

  it('discards a pointer-owned opacity draft if pointer capture is lost', () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-opacity-summary'));
    const slider = screen.getByRole('slider', { name: 'Layer opacity' });

    fireEvent.pointerDown(slider, { pointerId: 1 });
    fireEvent.change(slider, { target: { value: '55' } });
    const lostCapture = new Event('lostpointercapture', { bubbles: true });
    Object.defineProperty(lostCapture, 'pointerId', { value: 1 });
    fireEvent(slider, lostCapture);

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(slider.closest('details')?.querySelector('output')).toHaveTextContent('100%');
    fireEvent.pointerUp(slider, { pointerId: 1 });
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('disables opacity changes for a locked layer', () => {
    seed({ ...mockLayers, 'layer-2': { ...mockLayers['layer-2'], locked: true } });
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-opacity-summary'));

    expect(screen.getByRole('slider', { name: 'Layer opacity' })).toBeDisabled();
    expect(screen.getByRole('slider', { name: 'Layer fill opacity' })).toBeDisabled();
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('commits one Fill history entry when its slider gesture ends', () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-fill-opacity-summary'));
    const slider = screen.getByRole('slider', { name: 'Layer fill opacity' });
    const setPointerCapture = vi.fn();
    Object.defineProperty(slider, 'setPointerCapture', { configurable: true, value: setPointerCapture });

    fireEvent.pointerDown(slider, { pointerId: 7 });
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    fireEvent.change(slider, { target: { value: '42' } });
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider, { pointerId: 7 });

    expect(layerMocks.updateLayer).toHaveBeenCalledTimes(1);
    expect(layerMocks.updateLayer).toHaveBeenCalledWith(
      'layer-2',
      { fillOpacity: 0.42 },
      SET_LAYER_FILL_OPACITY_ACTION
    );
    expect(liveStore.snapshot.layers['layer-2'].fillOpacity).toBe(0.42);
  });

  it('shows all four Photoshop lock slots and disables unsupported partial locks', () => {
    render(<LayersTab />);

    const protectionControls = screen.getByRole('group', { name: 'Layer protection controls' });
    const lockButton = screen.getByRole('button', { name: 'Lock Layer 2' });

    expect(protectionControls).toHaveClass('grid', 'w-[7.5rem]', 'grid-cols-4');
    expect(protectionControls.querySelectorAll('button')).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Lock Transparent Pixels (unavailable)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Lock Image Pixels (unavailable)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Lock Position (unavailable)' })).toBeDisabled();
    expect(lockButton).toBeEnabled();
    expect(lockButton).toHaveClass('col-start-4');
  });

  it('disables Lock All while a text edit is active', () => {
    currentToolState.toolArgs = {
      toolName: 'text',
      rect: { x1: 10, y1: 10, x2: 80, y2: 40 },
    };
    render(<LayersTab />);

    const lockButton = screen.getByRole('button', { name: 'Lock Layer 2' });
    expect(lockButton).toBeDisabled();
    expect(lockButton).toHaveAttribute('title', 'Finish text editing before locking layers');
    fireEvent.click(lockButton);

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('disables removal of the text layer while that layer is being edited', () => {
    currentToolState.toolArgs = {
      toolName: 'text',
      rect: { x1: 10, y1: 10, x2: 80, y2: 40 },
      editingLayerId: 'layer-2',
    };
    render(<LayersTab />);

    const removeButton = screen.getByTestId('layers-delete-active-button');
    expect(removeButton).toBeDisabled();
    expect(removeButton).toHaveAttribute('title', 'Finish text editing before deleting this layer');
    fireEvent.click(removeButton);

    expect(layerMocks.removeLayer).not.toHaveBeenCalled();
  });

  it('keeps layer selection when the active text edit cannot be committed', () => {
    currentToolState.toolArgs = {
      toolName: 'text',
      rect: { x1: 10, y1: 10, x2: 80, y2: 40 },
    };
    layerMocks.commitDirtyTool.mockReturnValueOnce(null);
    render(<LayersTab />);

    const row = getListItemFor('Top Layer').querySelector<HTMLElement>('div[title="Drag to reorder"]');
    if (!row) throw new Error('no row for Top Layer');
    fireEvent.click(row);

    expect(layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();
  });

  it('refuses a layer choice while an accepted edit is pending, before the text draft is committed or the editor retargeted (PEWORK-1633)', () => {
    currentToolState.toolArgs = {
      toolName: 'text',
      rect: { x1: 10, y1: 10, x2: 80, y2: 40 },
    };
    claimDocumentGesture('paint-stroke', 1);
    expect(transferDocumentGestureToOperation('paint-stroke', 1, { abort: vi.fn() })).not.toBeNull();
    try {
      render(<LayersTab />);
      const row = getListItemFor('Top Layer').querySelector<HTMLElement>('div[title="Drag to reorder"]');
      if (!row) throw new Error('no row for Top Layer');
      fireEvent.click(row);

      expect(layerMocks.commitDirtyTool).not.toHaveBeenCalled();
      expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();
      expect(layerMocks.beginTextLayerEdit).not.toHaveBeenCalled();
      expect(currentToolState.setToolArgs).not.toHaveBeenCalled();
    } finally {
      resetDocumentGestures();
    }
  });

  it.each([
    { chosen: true, followed: 1 },
    { chosen: false, followed: 0 },
  ])(
    'follows a chosen layer with its tool arguments only when the choice was made ($chosen)',
    ({ chosen, followed }) => {
      const args = { toolName: 'move' } as unknown as ToolLayerSource['args'];
      seed(
        { moved: createMockLayer({ id: 'moved', name: 'Moved', source: { kind: 'tool', args } as ToolLayerSource }) },
        'moved'
      );
      currentToolState.toolArgs = { toolName: 'move' };
      layerMocks.setActiveLayer.mockReturnValueOnce(chosen);
      render(<LayersTab />);
      const row = getListItemFor('Moved').querySelector<HTMLElement>('div[title="Drag to reorder"]');
      if (!row) throw new Error('no row for Moved');
      fireEvent.click(row);

      expect(layerMocks.setActiveLayer).toHaveBeenCalledTimes(1);
      expect(currentToolState.setToolArgs).toHaveBeenCalledTimes(followed);
    }
  );

  it('toggles visibility on eye button click', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    const eyeButton = layerDivs[0].querySelector('button');
    act(() => {
      fireEvent.click(eyeButton!);
    });
    expect(layerMocks.toggleVisibility).toHaveBeenCalledTimes(1);
    expect(layerMocks.toggleVisibility).toHaveBeenCalledWith('layer-3');

    const toggled = getLayerDivs()[0];
    expect(toggled.querySelector('[data-testid="eye-icon"]')).toHaveAttribute('data-open', 'false');
    expect(toggled.querySelector('button')).toHaveAttribute('aria-label', 'Show layer');
    expect(liveStore.snapshot.layers['layer-3'].visible).toBe(false);
  });

  it('calls setActiveLayer on layer click', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    act(() => {
      fireEvent.click(layerDivs[0]);
    });
    expect(layerMocks.setActiveLayer).toHaveBeenCalledTimes(1);
    expect(layerMocks.setActiveLayer).toHaveBeenCalledWith('layer-3');

    const reordered = getLayerDivs();
    expect(reordered[0]).toHaveTextContent('Top Layer');
    expect(reordered[0]).toHaveClass('bg-white');
    expect(reordered[1]).toHaveTextContent('Layer 2');
    expect(reordered[1]).toHaveClass('bg-transparent');
  });

  it.each(['Enter', ' '])('selects a focused layer name with %s', (key) => {
    render(<LayersTab />);
    const name = getNameSpan('Top Layer');

    expect(name).toHaveAttribute('role', 'button');
    expect(name).toHaveAttribute('tabindex', '0');
    expect(name).toHaveClass('focus-visible:outline-2');
    expect(name).toHaveClass('focus-visible:outline-blue-500');
    name.focus();
    fireEvent.keyDown(name, { key });

    expect(layerMocks.setActiveLayer).toHaveBeenCalledWith('layer-3');
  });

  it('hydrates a selected text layer into canvas space for re-entry', () => {
    currentToolState.toolArgs = { toolName: 'text' };
    const args: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'hello',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
    };
    seed(
      {
        text: createMockLayer({
          id: 'text',
          name: 'Text layer',
          pos: { x: 120, y: 80, width: 100, height: 60 },
          source: { kind: 'tool', args } as ToolLayerSource,
        }),
      },
      null
    );
    render(<LayersTab />);

    act(() => {
      fireEvent.click(getLayerDivs()[0]);
    });

    expect(currentToolState.setToolArgs).toHaveBeenCalledWith({
      ...args,
      editingLayerId: 'text',
      rect: { x1: 80, y1: 60, x2: 180, y2: 120 },
    });
    expect(layerMocks.beginTextLayerEdit).toHaveBeenCalledWith('text');
    expect(currentToolState.requestTextEditFocus).toHaveBeenCalledWith({ kind: 'select-all', layerId: 'text' });
  });

  it('shows the Type badge on its thumbnail and opens that text layer on double-click', () => {
    const args: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'Type badge',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
    };
    seed(
      {
        text: createMockLayer({
          id: 'text',
          name: 'Text layer',
          pos: { x: 120, y: 80, width: 100, height: 60 },
          source: { kind: 'tool', args } as ToolLayerSource,
        }),
      },
      null
    );
    currentToolState.toolArgs = { toolName: 'move' };
    render(<LayersTab />);

    const badge = screen.getByRole('img', { name: 'Type layer' });
    const thumbnail = screen.getByTestId('layer-thumbnail');
    expect(badge).toHaveTextContent('T');
    expect(badge.parentElement).toBe(thumbnail.parentElement);

    fireEvent.doubleClick(thumbnail);

    expect(layerMocks.beginTextLayerEdit).toHaveBeenCalledWith('text');
  });

  it('refocuses an already editing text layer when its thumbnail is double-clicked', () => {
    const args: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'Editable text',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
      editingLayerId: 'text',
    };
    seed(
      {
        text: createMockLayer({
          id: 'text',
          name: 'Text layer',
          source: { kind: 'tool', args } as ToolLayerSource,
        }),
      },
      'text'
    );
    currentToolState.toolArgs = args;
    render(<LayersTab />);

    fireEvent.doubleClick(screen.getByTestId('layer-thumbnail'));

    expect(layerMocks.beginTextLayerEdit).not.toHaveBeenCalled();
    expect(currentToolState.setToolArgs).not.toHaveBeenCalled();
    expect(currentToolState.requestTextEditFocus).toHaveBeenCalledExactlyOnceWith({
      kind: 'select-all',
      layerId: 'text',
    });
  });

  it('renames a text layer from its name without entering text editing', () => {
    const args: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'Editable text',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
    };
    seed(
      {
        text: createMockLayer({
          id: 'text',
          name: 'Text layer',
          source: { kind: 'tool', args } as ToolLayerSource,
        }),
      },
      null
    );
    currentToolState.toolArgs = { toolName: 'text' };
    render(<LayersTab />);
    const name = getNameSpan('Text layer');

    act(() => {
      fireEvent.click(name);
      fireEvent.click(name);
      fireEvent.doubleClick(name);
    });

    expect(name).toHaveAttribute('contenteditable', 'true');
    expect(layerMocks.beginTextLayerEdit).not.toHaveBeenCalled();
    expect(currentToolState.setToolArgs).not.toHaveBeenCalled();
  });

  it('commits and keeps focus through the thumbnail double-click sequence when text is unchanged', () => {
    const args: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'same text',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
    };
    const currentLayer = createMockLayer({
      id: 'current',
      name: 'Current text',
      order: 0,
      source: { kind: 'tool', args } as ToolLayerSource,
    });
    const targetLayer = createMockLayer({
      id: 'target',
      name: 'Target text',
      order: 1,
      pos: { x: 120, y: 80, width: 100, height: 60 },
      source: { kind: 'tool', args: { ...args, text: 'old target text' } } as ToolLayerSource,
    });
    const layers = { current: currentLayer, target: targetLayer };
    const committedLayers = {
      ...layers,
      target: { ...targetLayer, source: { kind: 'tool', args } as ToolLayerSource },
    };
    const order: string[] = [];
    currentToolState.toolArgs = { ...args, editingLayerId: 'current' };
    seed(layers, 'target');
    layerMocks.commitDirtyTool.mockImplementationOnce(() => {
      order.push('commit');
      // The real commit publishes the record it returns.
      updateStore((prev) => ({ ...prev, layers: committedLayers }));
      return committedLayers;
    });
    layerMocks.setActiveLayer.mockImplementationOnce((id) => {
      order.push('active');
      updateStore((prev) => ({ ...prev, activeLayerId: id }));
    });
    layerMocks.beginTextLayerEdit.mockImplementationOnce(() => {
      order.push('begin-edit');
    });
    currentToolState.setToolArgs.mockImplementationOnce((nextArgs) => {
      order.push('hydrate');
      Object.assign(currentToolState.toolArgs, nextArgs);
    });
    currentToolState.requestTextEditFocus.mockImplementationOnce(() => {
      order.push('focus');
    });

    render(<LayersTab />);
    const row = getListItemFor('Target text').querySelector<HTMLElement>('div[title="Drag to reorder"]');
    const thumbnail = getListItemFor('Target text').querySelector<HTMLElement>('[data-testid="layer-thumbnail"]');
    if (!row || !thumbnail) throw new Error('no row or thumbnail for Target text');
    act(() => {
      fireEvent.click(row);
      fireEvent.click(row);
      fireEvent.doubleClick(thumbnail);
    });

    expect(order).toEqual(['commit', 'active', 'begin-edit', 'hydrate', 'focus']);
    expect(layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(currentToolState.requestTextEditFocus).toHaveBeenCalledTimes(2);
    expect(currentToolState.requestTextEditFocus).toHaveBeenLastCalledWith({
      kind: 'select-all',
      layerId: 'target',
    });
    expect(currentToolState.toolArgs).toMatchObject({ editingLayerId: 'target', text: 'same text' });
  });

  it('uses the committed record when the direct text-layer entry handler switches layers', () => {
    const currentArgs: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'current draft',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
    };
    const committedArgs: TextToolArgs = { ...currentArgs, text: 'committed target text' };
    const currentLayer = createMockLayer({
      id: 'current',
      name: 'Current text',
      order: 0,
      source: { kind: 'tool', args: currentArgs } as ToolLayerSource,
    });
    const targetLayer = createMockLayer({
      id: 'target',
      name: 'Target text',
      order: 1,
      pos: { x: 120, y: 80, width: 100, height: 60 },
      source: { kind: 'tool', args: { ...committedArgs, text: 'stale target text' } } as ToolLayerSource,
    });
    const layers = { current: currentLayer, target: targetLayer };
    const committedLayers = {
      ...layers,
      target: { ...targetLayer, source: { kind: 'tool', args: committedArgs } as ToolLayerSource },
    };
    const order: string[] = [];
    currentToolState.toolArgs = { ...currentArgs, editingLayerId: 'current' };
    seed(layers, 'current');
    layerMocks.commitDirtyTool.mockImplementationOnce(() => {
      order.push('commit');
      // The real commit publishes the record it returns.
      updateStore((prev) => ({ ...prev, layers: committedLayers }));
      return committedLayers;
    });
    layerMocks.setActiveLayer.mockImplementationOnce((id) => {
      order.push('active');
      updateStore((prev) => ({ ...prev, activeLayerId: id }));
    });
    layerMocks.beginTextLayerEdit.mockImplementationOnce(() => {
      order.push('begin-edit');
    });
    currentToolState.setToolArgs.mockImplementationOnce((nextArgs) => {
      order.push('hydrate');
      Object.assign(currentToolState.toolArgs, nextArgs);
    });
    currentToolState.requestTextEditFocus.mockImplementationOnce(() => {
      order.push('focus');
    });

    render(<LayersTab />);
    const thumbnail = getListItemFor('Target text').querySelector<HTMLElement>('[data-testid="layer-thumbnail"]');
    if (!thumbnail) throw new Error('no thumbnail for Target text');
    act(() => {
      fireEvent.doubleClick(thumbnail);
    });

    expect(order).toEqual(['commit', 'active', 'begin-edit', 'hydrate', 'focus']);
    expect(layerMocks.commitDirtyTool).toHaveBeenCalledOnce();
    expect(currentToolState.setToolArgs).toHaveBeenCalledWith(
      expect.objectContaining({ editingLayerId: 'target', text: 'committed target text' })
    );
    expect(currentToolState.requestTextEditFocus).toHaveBeenCalledExactlyOnceWith({
      kind: 'select-all',
      layerId: 'target',
    });
  });

  it('preserves the current edit when commit fails during a thumbnail double-click', () => {
    const args: TextToolArgs = {
      toolName: 'text',
      align: 'left',
      bold: false,
      color: '#000000',
      fontFamily: 'Arial',
      fontSize: 16,
      italic: false,
      lineHeight: 1.2,
      text: 'current draft',
      rect: { x1: 0, y1: 0, x2: 100, y2: 60 },
    };
    seed(
      {
        current: createMockLayer({
          id: 'current',
          name: 'Current text',
          order: 0,
          source: { kind: 'tool', args } as ToolLayerSource,
        }),
        target: createMockLayer({
          id: 'target',
          name: 'Target text',
          order: 1,
          pos: { x: 120, y: 80, width: 100, height: 60 },
          source: { kind: 'tool', args: { ...args, text: 'target text' } } as ToolLayerSource,
        }),
      },
      'current'
    );
    currentToolState.toolArgs = { ...args, editingLayerId: 'current' };
    layerMocks.commitDirtyTool.mockReturnValueOnce(null).mockReturnValueOnce(null).mockReturnValueOnce(null);
    render(<LayersTab />);

    const row = getListItemFor('Target text').querySelector<HTMLElement>('div[title="Drag to reorder"]');
    const thumbnail = getListItemFor('Target text').querySelector<HTMLElement>('[data-testid="layer-thumbnail"]');
    if (!row || !thumbnail) throw new Error('no row or thumbnail for Target text');
    act(() => {
      fireEvent.click(row);
      fireEvent.click(row);
      fireEvent.doubleClick(thumbnail);
    });

    expect(layerMocks.commitDirtyTool).toHaveBeenCalled();
    expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();
    expect(layerMocks.beginTextLayerEdit).not.toHaveBeenCalled();
    expect(currentToolState.setToolArgs).not.toHaveBeenCalled();
    expect(currentToolState.requestTextEditFocus).not.toHaveBeenCalled();
    expect(currentToolState.toolArgs).toMatchObject({ editingLayerId: 'current', text: 'current draft' });
  });

  it('confirms before removing the selected layer from the action bar', async () => {
    render(<LayersTab />);
    const row = getListItemFor('Top Layer').querySelector<HTMLElement>('[data-testid="layer-row-content"]');
    if (!row) throw new Error('no row for Top Layer');
    fireEvent.click(row);
    const removeButton = screen.getByTestId('layers-delete-active-button');
    removeButton.focus();
    act(() => {
      fireEvent.click(removeButton);
    });

    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument();
    expect(layerMocks.removeLayer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));
    await Promise.resolve();
    expect(document.activeElement).toBe(removeButton);

    expect(layerMocks.removeLayer).toHaveBeenCalledTimes(1);
    expect(layerMocks.removeLayer).toHaveBeenCalledWith('layer-3');

    expect(screen.queryByText('Top Layer')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    expect('layer-3' in liveStore.snapshot.layers).toBe(false);
  });

  it('disables removal of a full-locked active layer in the action bar', () => {
    const lockedLayers = {
      ...mockLayers,
      'layer-2': createMockLayer({ id: 'layer-2', name: 'Layer 2', order: 1, locked: true }),
    };
    seed(lockedLayers, 'layer-2');
    render(<LayersTab />);

    const activeDelete = screen.getByTestId('layers-delete-active-button');

    expect(activeDelete).toBeDisabled();
    expect(activeDelete).toHaveAttribute('title', 'Unlock layer before deleting it');
    fireEvent.click(activeDelete);

    expect(layerMocks.removeLayer).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('closes deletion confirmation if the layer disappears externally', async () => {
    render(<LayersTab />);
    fireEvent.click(getListItemFor('Top Layer').querySelector<HTMLElement>('[data-testid="layer-row-content"]')!);
    fireEvent.click(screen.getByTestId('layers-delete-active-button'));
    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument();

    act(() => {
      updateStore((snapshot) => {
        const layers = { ...snapshot.layers };
        delete layers['layer-3'];
        return { ...snapshot, layers };
      });
    });

    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('leaves a layer unchanged when deletion is cancelled', () => {
    render(<LayersTab />);
    fireEvent.click(getListItemFor('Top Layer').querySelector<HTMLElement>('[data-testid="layer-row-content"]')!);
    fireEvent.click(screen.getByTestId('layers-delete-active-button'));

    fireEvent.click(screen.getByTestId('confirm-dialog-cancel-button'));

    expect(layerMocks.removeLayer).not.toHaveBeenCalled();
    expect(screen.getByText('Top Layer')).toBeInTheDocument();
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('deletes immediately on Alt/Option-click', () => {
    render(<LayersTab />);

    fireEvent.click(screen.getByTestId('layers-delete-active-button'), { altKey: true });

    expect(layerMocks.removeLayer).toHaveBeenCalledWith('layer-2');
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
  });

  it('keeps delete in the action bar instead of individual rows', () => {
    render(<LayersTab />);
    for (const row of getLayerDivs()) {
      expect(row.querySelector('button[aria-label="Remove layer"]')).toBeNull();
    }
    expect(screen.getByTestId('layers-delete-active-button')).toBeInTheDocument();
  });

  it('dispatches an Arrange command, closes the disclosure, and restores focus', () => {
    render(<LayersTab />);
    const disclosure = screen.getByTestId('layers-arrange-disclosure') as HTMLDetailsElement;
    const summary = screen.getByTestId('layers-arrange-summary');
    const command = screen.getByTestId('layers-arrange-bring-forward');
    fireEvent.click(summary);
    expect(disclosure.open).toBe(true);
    command.focus();

    fireEvent.click(command);

    expect(layerMocks.arrangeLayer).toHaveBeenCalledExactlyOnceWith('bring-forward');
    expect(disclosure.open).toBe(false);
    expect(document.activeElement).toBe(summary);
  });

  it('disables only the commands that cannot move the active layer', () => {
    seed(mockLayers, 'layer-3');
    render(<LayersTab />);

    expect(screen.getByTestId('layers-arrange-bring-to-front')).toBeDisabled();
    expect(screen.getByTestId('layers-arrange-bring-forward')).toBeDisabled();
    expect(screen.getByTestId('layers-arrange-send-backward')).toBeEnabled();
    expect(screen.getByTestId('layers-arrange-send-to-back')).toBeEnabled();
  });

  it('disables send commands for the bottom movable layer', () => {
    seed(mockLayers, 'layer-2');
    render(<LayersTab />);

    expect(screen.getByTestId('layers-arrange-bring-to-front')).toBeEnabled();
    expect(screen.getByTestId('layers-arrange-bring-forward')).toBeEnabled();
    expect(screen.getByTestId('layers-arrange-send-backward')).toBeDisabled();
    expect(screen.getByTestId('layers-arrange-send-to-back')).toBeDisabled();
  });

  it('enables all commands for a layer between movable stack boundaries', () => {
    const layers = {
      ...mockLayers,
      'layer-4': createMockLayer({ id: 'layer-4', name: 'Upper Layer', order: 3 }),
    };
    seed(layers, 'layer-3');
    render(<LayersTab />);

    for (const button of getArrangeButtons()) expect(button).toBeEnabled();
  });

  it.each([
    ['the bedrock layer', mockLayers, 'layer-1'],
    [
      'a locked layer',
      {
        ...mockLayers,
        'layer-2': createMockLayer({ id: 'layer-2', name: 'Layer 2', order: 1, locked: true }),
      },
      'layer-2',
    ],
    ['a missing active layer', mockLayers, null],
    ['an empty document', {}, null],
  ] as const)('disables all commands for %s', (_label, layers, activeLayerId) => {
    seed(layers, activeLayerId);
    render(<LayersTab />);

    for (const button of getArrangeButtons()) expect(button).toBeDisabled();
    expect(layerMocks.arrangeLayer).not.toHaveBeenCalled();
  });

  it('disables Arrange while the active layer is in text editing or rename mode', () => {
    let unmount: (() => void) | undefined;
    try {
      currentToolState.toolArgs = {
        toolName: 'text',
        editingLayerId: 'layer-2',
        rect: { x1: 0, y1: 0, x2: 20, y2: 20 },
      };
      unmount = render(<LayersTab />).unmount;
      for (const button of getArrangeButtons()) expect(button).toBeDisabled();
      unmount();
      unmount = undefined;

      currentToolState.toolArgs = { toolName: 'move' };
      unmount = render(<LayersTab />).unmount;
      fireEvent.doubleClick(getNameSpan('Layer 2'));
      for (const button of getArrangeButtons()) expect(button).toBeDisabled();
    } finally {
      unmount?.();
      currentToolState.toolArgs = { toolName: 'move' };
    }
  });

  it('closes Arrange on Escape and when focus leaves the disclosure', () => {
    render(<LayersTab />);
    const disclosure = screen.getByTestId('layers-arrange-disclosure') as HTMLDetailsElement;
    const summary = screen.getByTestId('layers-arrange-summary');
    const outside = screen.getByTestId('layers-delete-active-button');
    fireEvent.click(summary);
    expect(disclosure.open).toBe(true);

    fireEvent.keyDown(summary, { key: 'Escape' });

    expect(disclosure.open).toBe(false);
    expect(document.activeElement).toBe(summary);

    fireEvent.click(summary);
    expect(disclosure.open).toBe(true);
    const command = screen.getByTestId('layers-arrange-bring-forward');
    command.focus();
    fireEvent.blur(command, { relatedTarget: outside });

    expect(disclosure.open).toBe(false);
  });

  it('stops propagation on eye button click', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    const eyeButton = layerDivs[0].querySelector('button');
    act(() => {
      fireEvent.click(eyeButton!);
    });
    expect(layerMocks.toggleVisibility).toHaveBeenCalledWith('layer-3');
    expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();

    expect(getLayerDivs()[0]).toHaveTextContent('Top Layer');
    expect(getLayerDivs()[0]).toHaveClass('bg-transparent');
    expect(getLayerDivs()[1]).toHaveTextContent('Layer 2');
    expect(getLayerDivs()[1]).toHaveClass('bg-white');
  });

  it('shows layer name in span', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    const nameSpan = layerDivs[0].querySelector('span.truncate');
    expect(nameSpan).toBeInTheDocument();
    expect(nameSpan).toHaveTextContent('Top Layer');
  });

  it('applies correct container classes', () => {
    render(<LayersTab />);
    const list = screen.getByRole('list');
    const container = list.parentElement!;
    expect(container.classList.contains('flex')).toBe(true);
    expect(container.classList.contains('flex-col')).toBe(true);
    expect(container.classList.contains('gap-2')).toBe(true);
    expect(container.classList.contains('h-full')).toBe(true);
  });

  it('keeps the action-bar delete control available for a selected bedrock layer', () => {
    seed({ bedrock: createMockLayer({ id: 'bedrock', name: 'Background', isBedrock: true }) }, 'bedrock');
    render(<LayersTab />);
    const [bedrockRow] = getLayerDivs();
    expect(bedrockRow).toHaveTextContent('Background');
    expect(screen.getByTestId('layers-delete-active-button')).toBeEnabled();
  });

  it('hides Layer from Background when the sole backing layer is hidden', () => {
    const hiddenBackground = createMockLayer({
      id: 'hidden-background',
      name: 'Background',
      order: 0,
      isBedrock: true,
      visible: false,
    });
    seed({ [hiddenBackground.id]: hiddenBackground }, hiddenBackground.id);

    render(<LayersTab />);

    expect(screen.queryByTestId('layers-convert-background-button')).not.toBeInTheDocument();
  });

  it('offers Layer from Background under other layers only while the backing layer is active', () => {
    seed(mockLayers, 'layer-1');
    const { unmount } = render(<LayersTab />);
    expect(screen.getByTestId('layers-convert-background-button')).toBeInTheDocument();
    unmount();

    seed(mockLayers, 'layer-2');
    render(<LayersTab />);
    expect(screen.queryByTestId('layers-convert-background-button')).not.toBeInTheDocument();
  });

  it('uses the row itself as the drag target without an extra handle glyph', () => {
    render(<LayersTab />);
    const layerDivs = getLayerDivs();
    expect(layerDivs.map((div) => div.getAttribute('draggable'))).toEqual(['true', 'true', 'false']);
    expect(layerDivs.every((div) => !div.querySelector('[data-testid="drag-handle"]'))).toBe(true);
  });
});

describe('LayersTab inline rename', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    wireActionsToStore();
    seed();
  });

  afterEach(() => {
    document.body.classList.remove('cursor-grabbing');
    vi.useRealTimers();
  });

  it('starts out with the name span read-only and the row draggable', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    expect(span).toHaveAttribute('contenteditable', 'false');
    expect(getLayerDivs()[0]).toHaveAttribute('draggable', 'true');
  });

  it('selects a layer on a single click without entering rename mode', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    act(() => {
      fireEvent.click(span);
    });

    expect(layerMocks.setActiveLayer).toHaveBeenCalledWith('layer-3');
    expect(span).toHaveAttribute('contenteditable', 'false');
  });

  it('does not enter rename mode on a single mouse press', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    act(() => {
      fireEvent.mouseDown(span);
    });

    expect(span).toHaveAttribute('contenteditable', 'false');
  });

  it('turns the name span into an editable region on double-click and selects its text', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    act(() => {
      fireEvent.doubleClick(span);
    });

    expect(span).toHaveAttribute('contenteditable', 'true');
    expect(span).toHaveStyle({ background: '#fff' });
    expect(span).toHaveFocus();
    expect(span.ownerDocument.getSelection()?.toString()).toBe('Top Layer');
  });

  it('requires a double-click on the name to enter rename mode on touch', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    act(() => {
      fireEvent.pointerDown(span, { pointerId: 9, pointerType: 'touch' });
    });

    expect(span).toHaveAttribute('contenteditable', 'false');
    expect(span).not.toHaveFocus();

    act(() => {
      fireEvent.click(span);
    });
    expect(liveStore.snapshot.activeLayerId).toBe('layer-3');
    expect(span).toHaveAttribute('contenteditable', 'false');

    act(() => {
      fireEvent.doubleClick(span);
    });
    expect(span).toHaveAttribute('contenteditable', 'true');
    expect(span).toHaveFocus();
  });

  it('suspends dragging for the layer that is being renamed', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    act(() => {
      fireEvent.doubleClick(span);
    });

    expect(getLayerDivs()[0]).toHaveAttribute('draggable', 'false');
  });

  it('cancels a drag gesture started on the layer that is being renamed', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });

    const row = getLayerDivs()[0];
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(row, event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(document.body).not.toHaveClass('cursor-grabbing');
  });

  it('stays in rename mode when the name is double-clicked again', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');

    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      fireEvent.doubleClick(span);
    });

    expect(span).toHaveAttribute('contenteditable', 'true');
  });

  it('does not select the row or commit the edit when the name area is clicked while editing', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      span.textContent = '  Sky  ';
    });

    // the wrapper stops the click so an in-progress rename is not committed by accident
    const wrapper = span.parentElement!;
    act(() => {
      fireEvent.click(wrapper);
    });

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();
    expect(span).toHaveAttribute('contenteditable', 'true');
    expect(liveStore.snapshot.layers['layer-3'].name).toBe('Top Layer');
    expect(liveStore.snapshot.activeLayerId).toBe('layer-2');
  });

  it('keeps the rename edit open when the span itself is clicked', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });

    act(() => {
      fireEvent.click(span);
    });

    expect(span).toHaveAttribute('contenteditable', 'true');
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();
    expect(liveStore.snapshot.layers['layer-3'].name).toBe('Top Layer');
    expect(liveStore.snapshot.activeLayerId).toBe('layer-2');
  });

  it('leaves rename mode and commits the typed name when Enter is pressed', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      span.textContent = 'Sky';
    });
    act(() => {
      span.focus();
    });
    expect(span).toHaveFocus();

    const blurSpy = vi.spyOn(span, 'blur');
    const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    act(() => {
      fireEvent(span, event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(blurSpy).toHaveBeenCalled();
    expect(layerMocks.updateLayer).toHaveBeenCalledWith('layer-3', { name: 'Sky' }, RENAME_LAYER_ACTION);
    expect(screen.queryByText('Top Layer')).toBeNull();
    expect(screen.getByText('Sky')).toBeInTheDocument();
    expect(liveStore.snapshot.layers['layer-3'].name).toBe('Sky');
    blurSpy.mockRestore();
  });

  it('restores the original name and dispatches nothing when Escape is pressed', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      span.textContent = 'Discarded';
    });

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      fireEvent(span, event);
    });

    expect(span.textContent).toBe('Top Layer');
    expect(span).toHaveAttribute('contenteditable', 'false');
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(liveStore.snapshot.layers['layer-3'].name).toBe('Top Layer');
  });

  it('ignores unrelated keys while renaming', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      span.textContent = 'Sky';
    });

    act(() => {
      fireEvent.keyDown(span, { key: 'a' });
    });

    expect(span).toHaveAttribute('contenteditable', 'true');
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(liveStore.snapshot.layers['layer-3'].name).toBe('Top Layer');
  });

  it.each([
    ['a whitespace-only name', '   '],
    ['an empty name', ''],
  ])('rejects %s and leaves the layer name untouched', (_label, nextName) => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      span.textContent = nextName;
      fireEvent.blur(span);
    });

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(span).toHaveAttribute('contenteditable', 'false');
    expect(liveStore.snapshot.layers['layer-3'].name).toBe('Top Layer');
  });

  // Regression — `handleNameChange` must write the stored label back when it refuses a blank rename.
  // `handleNameChange` refuses to commit a blank name, and because the span is no longer
  // editable the DOM text is no longer owned by React, so the refused path has to write the
  // stored name back itself — exactly as the Escape handler does. Without
  // that write React re-renders with the same text child, changes nothing, and the row keeps
  // showing the blank label: a nameless layer that still exists.
  it('restores the previous label in the row when a blank rename is rejected', () => {
    render(<LayersTab />);
    const span = getNameSpan('Top Layer');
    act(() => {
      fireEvent.doubleClick(span);
    });
    act(() => {
      span.textContent = '   ';
      fireEvent.blur(span);
    });

    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    expect(span).toHaveTextContent('Top Layer');
  });
});

describe('LayersTab drag and drop guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    wireActionsToStore();
    seed();
  });

  afterEach(() => {
    document.body.classList.remove('cursor-grabbing');
    vi.useRealTimers();
  });

  it('marks the document as grabbing while a layer drag is in flight', () => {
    render(<LayersTab />);

    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer: createDataTransfer() });
    });

    expect(document.body).toHaveClass('cursor-grabbing');
  });

  it('starts touch reorder only after a thumbnail hold and the movement threshold', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const target = getListItemFor('Background');
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const capture = mockPointerCapture(source);
    const elementFromPoint = vi.fn(() => target);
    const originalElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: elementFromPoint });

    try {
      act(() => {
        fireEvent.pointerDown(thumbnail, {
          pointerId: 7,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
        });
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS - 1);
        fireEvent.pointerMove(source, {
          pointerId: 7,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        fireEvent.pointerUp(source, {
          pointerId: 7,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        vi.advanceTimersByTime(200);
      });

      expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
      expect(capture.releasePointerCapture).toHaveBeenCalledWith(7);

      act(() => {
        fireEvent.pointerDown(thumbnail, {
          pointerId: 8,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
        });
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS);
        fireEvent.pointerMove(source, {
          pointerId: 8,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        fireEvent.pointerUp(source, {
          pointerId: 8,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        vi.advanceTimersByTime(200);
      });

      expect(elementFromPoint).toHaveBeenCalledWith(20, 20);
      expect(layerMocks.moveLayerAfter).toHaveBeenCalledTimes(1);
      expect(layerMocks.moveLayerAfter).toHaveBeenCalledWith('layer-3', 'layer-1');
    } finally {
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: originalElementFromPoint });
    }
  });

  it('does not start touch reorder from the rest of a row or a secondary pointer', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const capture = mockPointerCapture(source);

    act(() => {
      fireEvent.pointerDown(source, {
        pointerId: 10,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
      });
      fireEvent.pointerMove(source, {
        pointerId: 10,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 20,
        clientY: 20,
      });
      fireEvent.pointerDown(screen.getAllByTestId('layer-thumbnail')[0], {
        pointerId: 11,
        pointerType: 'touch',
        isPrimary: false,
        clientX: 10,
        clientY: 10,
      });
      vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS + 1);
    });

    expect(capture.setPointerCapture).not.toHaveBeenCalled();
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    expect(screen.getAllByTestId('layer-thumbnail')[0]).toHaveClass('touch-none');
    expect(screen.getByTestId('layers-list')).not.toHaveClass('touch-none');
  });

  it('keeps native list panning enabled over locked, bedrock, and edited thumbnails', () => {
    seed({ ...mockLayers, 'layer-3': { ...mockLayers['layer-3'], locked: true } });
    render(<LayersTab />);

    const lockedRow = getListItemFor('Top Layer');
    const lockedContent = lockedRow.querySelector<HTMLElement>('[data-testid="layer-row-content"]')!;
    const lockedThumbnail = lockedRow.querySelector<HTMLCanvasElement>('[data-testid="layer-thumbnail"]')!;
    const bedrockThumbnail = getListItemFor('Background').querySelector<HTMLCanvasElement>(
      '[data-testid="layer-thumbnail"]'
    )!;
    const editingRow = getListItemFor('Layer 2');
    const editingThumbnail = editingRow.querySelector<HTMLCanvasElement>('[data-testid="layer-thumbnail"]')!;

    expect(lockedThumbnail).not.toHaveClass('touch-none');
    expect(bedrockThumbnail).not.toHaveClass('touch-none');
    expect(editingThumbnail).toHaveClass('touch-none');
    fireEvent.doubleClick(getNameSpan('Layer 2'));
    expect(editingThumbnail).not.toHaveClass('touch-none');

    const layersList = screen.getByTestId('layers-list');
    expect(layersList).toHaveClass('overflow-y-auto');
    expect(layersList).not.toHaveClass('touch-none');

    const capture = mockPointerCapture(lockedContent);
    fireEvent.pointerDown(lockedThumbnail, {
      pointerId: 19,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 10,
      clientY: 10,
    });
    expect(capture.setPointerCapture).not.toHaveBeenCalled();
  });

  it('keeps pen double-click rename available on a layer name', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[2]!;
    const name = getNameSpan('Top Layer');
    const capture = mockPointerCapture(source);

    act(() => {
      fireEvent.pointerDown(name, {
        pointerId: 12,
        pointerType: 'pen',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
      });
    });

    expect(capture.setPointerCapture).not.toHaveBeenCalled();
    act(() => {
      fireEvent.doubleClick(name);
    });
    expect(name).toHaveAttribute('contenteditable', 'true');
  });

  it('uses the exact 250ms thumbnail hold contract', () => {
    expect(LAYER_REORDER_LONG_PRESS_MS).toBe(250);
  });

  it('supports dropping a touch drag after the last layer', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const target = screen.getByTestId('layers-bottom-drop-target');
    mockPointerCapture(source);
    const elementFromPoint = vi.fn(() => target);
    const originalElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: elementFromPoint });

    try {
      act(() => {
        fireEvent.pointerDown(thumbnail, {
          pointerId: 12,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
        });
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS);
        fireEvent.pointerMove(source, {
          pointerId: 12,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        fireEvent.pointerUp(source, {
          pointerId: 12,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        vi.advanceTimersByTime(200);
      });

      expect(layerMocks.moveLayerAfter).toHaveBeenCalledWith('layer-3', undefined);
      layerMocks.setActiveLayer.mockClear();
      fireEvent.click(source, { detail: 1 });
      expect(layerMocks.setActiveLayer).not.toHaveBeenCalled();

      const nextTap = getLayerDivs()[0]!;
      fireEvent.pointerDown(nextTap, {
        pointerId: 17,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
      });
      fireEvent.pointerUp(nextTap, { pointerId: 17, pointerType: 'touch', isPrimary: true });
      fireEvent.click(nextTap, { detail: 1 });
      expect(layerMocks.setActiveLayer).toHaveBeenCalledWith('layer-2');
    } finally {
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: originalElementFromPoint });
    }
  });

  it('supports dropping a touch drag on the trash action', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const target = screen.getByTestId('layers-delete-active-button');
    mockPointerCapture(source);
    const elementFromPoint = vi.fn(() => target);
    const originalElementFromPoint = document.elementFromPoint;
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: elementFromPoint });

    try {
      act(() => {
        fireEvent.pointerDown(thumbnail, {
          pointerId: 21,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
        });
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS);
        fireEvent.pointerMove(source, {
          pointerId: 21,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
        fireEvent.pointerUp(source, {
          pointerId: 21,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
      });

      expect(elementFromPoint).toHaveBeenCalledWith(20, 20);
      expect(layerMocks.removeLayer).toHaveBeenCalledWith('layer-3');
      expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: originalElementFromPoint });
    }
  });

  it('cancels the hold timer and releases capture on pointercancel', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const capture = mockPointerCapture(source);

    act(() => {
      fireEvent.pointerDown(thumbnail, {
        pointerId: 13,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
      });
      fireEvent.pointerCancel(source, { pointerId: 13, pointerType: 'touch', isPrimary: true });
      vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS + 1);
    });

    expect(capture.releasePointerCapture).toHaveBeenCalledWith(13);
    expect(vi.getTimerCount()).toBe(0);
    expect(document.body).not.toHaveClass('cursor-grabbing');
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
  });

  it('releases an active drag when pointer capture is lost', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const capture = mockPointerCapture(source);
    const restoreElementFromPoint = mockElementFromPoint(source.closest('[data-testid="layer-row"]')!);

    try {
      act(() => {
        fireEvent.pointerDown(thumbnail, {
          pointerId: 14,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
        });
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS);
        fireEvent.pointerMove(source, {
          pointerId: 14,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
      });
      expect(document.body).toHaveClass('cursor-grabbing');

      act(() => {
        fireEvent.lostPointerCapture(source, { pointerId: 14, pointerType: 'touch', isPrimary: true });
        vi.advanceTimersByTime(200);
      });

      expect(capture.releasePointerCapture).toHaveBeenCalledWith(14);
      expect(document.body).not.toHaveClass('cursor-grabbing');
      expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    } finally {
      restoreElementFromPoint();
    }
  });

  it('releases an active drag and clears its hold timer when the window loses focus', () => {
    render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const capture = mockPointerCapture(source);
    const restoreElementFromPoint = mockElementFromPoint(source.closest('[data-testid="layer-row"]')!);

    try {
      act(() => {
        fireEvent.pointerDown(thumbnail, {
          pointerId: 18,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 10,
          clientY: 10,
        });
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS);
        fireEvent.pointerMove(source, {
          pointerId: 18,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 20,
          clientY: 20,
        });
      });
      expect(document.body).toHaveClass('cursor-grabbing');

      act(() => {
        fireEvent.blur(window);
        vi.advanceTimersByTime(LAYER_REORDER_LONG_PRESS_MS);
      });

      expect(capture.releasePointerCapture).toHaveBeenCalledWith(18);
      expect(vi.getTimerCount()).toBe(0);
      expect(document.body).not.toHaveClass('cursor-grabbing');
      expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    } finally {
      restoreElementFromPoint();
    }
  });

  it('cleans a pending hold and pointer capture if capture setup throws or the tab unmounts', () => {
    const { unmount } = render(<LayersTab />);
    const source = getLayerDivs()[0]!;
    const thumbnail = screen.getAllByTestId('layer-thumbnail')[0]!;
    const capture = mockPointerCapture(source);
    capture.setPointerCapture.mockImplementationOnce(() => {
      throw new Error('pointer capture is unavailable');
    });

    act(() => {
      fireEvent.pointerDown(thumbnail, {
        pointerId: 15,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
      });
    });
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      fireEvent.pointerDown(thumbnail, {
        pointerId: 16,
        pointerType: 'touch',
        isPrimary: true,
        clientX: 10,
        clientY: 10,
      });
    });
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    unmount();

    expect(vi.getTimerCount()).toBe(0);
    expect(capture.releasePointerCapture).toHaveBeenCalledWith(16);
  });

  it('publishes the dragged layer id and drag image through the data transfer', () => {
    render(<LayersTab />);
    const dataTransfer = createDataTransfer();

    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });

    expect(dataTransfer.effectAllowed).toBe('move');
    expect(dataTransfer.setData).toHaveBeenCalledWith('application/x-layer-id', 'layer-3');
    expect(dataTransfer.setDragImage).toHaveBeenCalled();
  });

  it('prevents the backing layer from being dragged or reordered', () => {
    render(<LayersTab />);
    const backingRow = getListItemFor('Background').querySelector<HTMLElement>('[data-testid="layer-row-content"]')!;
    const dataTransfer = createDataTransfer();
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });

    expect(backingRow).toHaveAttribute('draggable', 'false');
    expect(backingRow.querySelector('[data-testid="drag-handle"]')).toBeNull();

    act(() => {
      fireEvent(backingRow, event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(dataTransfer.setData).not.toHaveBeenCalled();
    expect(dataTransfer.setDragImage).not.toHaveBeenCalled();
    expect(document.body).not.toHaveClass('cursor-grabbing');
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
  });

  it('prevents a locked layer from being dragged or reordered', () => {
    seed({
      ...mockLayers,
      'layer-3': { ...mockLayers['layer-3'], locked: true },
    });
    render(<LayersTab />);

    const lockedRow = getListItemFor('Top Layer').querySelector<HTMLElement>('[data-testid="layer-row-content"]')!;
    const dataTransfer = createDataTransfer();
    const event = new Event('dragstart', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });

    expect(lockedRow).toHaveAttribute('draggable', 'false');
    expect(lockedRow.querySelector('[data-testid="drag-handle"]')).toBeNull();

    act(() => {
      fireEvent(lockedRow, event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(dataTransfer.setData).not.toHaveBeenCalled();
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
  });

  it('resets the drag state and the grabbing cursor on drag end', () => {
    const { container } = render(<LayersTab />);
    const dataTransfer = createDataTransfer();

    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getLayerDivs()[2], { dataTransfer });
    });
    expect(getListItemFor('Background').querySelector('div.bg-blue-500')).toBeInTheDocument();

    act(() => {
      fireEvent.dragEnd(getLayerDivs()[0], { dataTransfer });
    });

    expect(document.body).not.toHaveClass('cursor-grabbing');
    expect(getListItemFor('Background').querySelector('div.bg-blue-500')).toBeNull();
    expect(getBottomDropZone(container).previousSibling).not.toHaveClass('bg-blue-500');
  });

  it('arms a row as a drop target and cancels the dragover default from the next hover on', () => {
    render(<LayersTab />);
    const dataTransfer = createDataTransfer();
    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });

    // the target is armed by the state update, so the hover that arms it is not cancelled yet
    const armingEvent = new Event('dragover', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(getLayerDivs()[2], armingEvent);
    });
    expect(armingEvent.defaultPrevented).toBe(false);
    expect(getListItemFor('Background').querySelector('div.bg-blue-500')).toBeInTheDocument();

    const armedEvent = new Event('dragover', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(getLayerDivs()[2], armedEvent);
    });
    expect(armedEvent.defaultPrevented).toBe(true);
  });

  it('shows the insertion indicator on a valid row hover and clears it again', () => {
    render(<LayersTab />);
    const dataTransfer = createDataTransfer();

    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getLayerDivs()[2], { dataTransfer });
    });
    expect(getListItemFor('Background').querySelector('div.bg-blue-500')).toBeInTheDocument();

    act(() => {
      fireEvent.dragOver(getLayerDivs()[0], { dataTransfer });
    });
    expect(getListItemFor('Top Layer').querySelector('div.bg-blue-500')).toBeNull();
  });

  it('refuses a drop on the row directly above the dragged layer', () => {
    vi.useFakeTimers();
    const { container } = render(<LayersTab />);
    const dataTransfer = createDataTransfer();
    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getLayerDivs()[1], { dataTransfer });
    });

    const event = new Event('drop', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(getLayerDivs()[1], event);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    expect(getRenderedNames(container)).toEqual(['Top Layer', 'Layer 2', 'Background']);
  });

  it('refuses a drop on a row when no drag is in flight', () => {
    vi.useFakeTimers();
    const { container } = render(<LayersTab />);

    const event = new Event('drop', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(getLayerDivs()[2], event);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(event.defaultPrevented).toBe(false);
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    expect(getRenderedNames(container)).toEqual(['Top Layer', 'Layer 2', 'Background']);
  });

  it('ignores bottom-zone hover and drop when no drag is in flight', () => {
    vi.useFakeTimers();
    const { container } = render(<LayersTab />);
    const bottomZone = getBottomDropZone(container);

    const overEvent = new Event('dragover', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(bottomZone, overEvent);
    });
    expect(overEvent.defaultPrevented).toBe(false);
    expect(getBottomDropZone(container).previousSibling).not.toHaveClass('bg-blue-500');

    const dropEvent = new Event('drop', { bubbles: true, cancelable: true });
    act(() => {
      fireEvent(bottomZone, dropEvent);
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(dropEvent.defaultPrevented).toBe(false);
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    expect(getRenderedNames(container)).toEqual(['Top Layer', 'Layer 2', 'Background']);
  });

  it('shows the trailing insertion marker while hovering the bottom zone', () => {
    const { container } = render(<LayersTab />);
    const bottomZone = getBottomDropZone(container);

    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer: createDataTransfer() });
    });
    act(() => {
      fireEvent.dragOver(bottomZone, { dataTransfer: createDataTransfer() });
    });

    const marker = container.querySelector('div.bg-blue-500.h-2');
    expect(marker).toBeInTheDocument();
    expect(marker).toHaveClass('-top-1');

    act(() => {
      fireEvent.dragEnd(getLayerDivs()[0], { dataTransfer: createDataTransfer() });
    });
    expect(container.querySelector('div.bg-blue-500.h-2')).toBeNull();
  });

  it('animates the moved row through its shrink phase before the reorder lands', () => {
    const { container } = render(<LayersTab />);
    const dataTransfer = createDataTransfer();
    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getLayerDivs()[2], { dataTransfer });
    });
    act(() => {
      fireEvent.drop(getLayerDivs()[2], { dataTransfer });
    });

    // shrink phase: the row collapses before `moveLayerAfter` is invoked
    expect(getListItemFor('Top Layer')).toHaveClass('h-0', 'opacity-0');
    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    expect(getRenderedNames(container)).toEqual(['Top Layer', 'Layer 2', 'Background']);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(layerMocks.moveLayerAfter).toHaveBeenCalledWith('layer-3', 'layer-1');
    expect(getListItemFor('Top Layer')).toHaveClass('h-10', 'opacity-100', 'animate-height-increase');
    expect(getRenderedNames(container)).toEqual(['Layer 2', 'Top Layer', 'Background']);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(getListItemFor('Top Layer')).toHaveClass('h-10', 'opacity-100');
    expect(getListItemFor('Top Layer')).not.toHaveClass('animate-height-increase');
  });

  function dropTopOnBackground() {
    const dataTransfer = createDataTransfer();
    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getLayerDivs()[2], { dataTransfer });
    });
    act(() => {
      fireEvent.drop(getLayerDivs()[2], { dataTransfer });
    });
  }

  it.each<[string, (layers: LayersRecord) => LayersRecord]>([
    ['the dragged layer is replaced', (layers) => ({ ...layers, 'layer-3': { ...layers['layer-3'] } })],
    ['the target layer is replaced', (layers) => ({ ...layers, 'layer-1': { ...layers['layer-1'] } })],
    [
      'the target layer is removed',
      (layers) => ({ 'layer-2': layers['layer-2'], 'layer-3': layers['layer-3'] }) as LayersRecord,
    ],
    [
      'a layer is added above',
      (layers) => ({ ...layers, 'layer-4': createMockLayer({ id: 'layer-4', name: 'Pasted', order: 3 }) }),
    ],
  ])('moves nothing when %s before the move lands', (_, change) => {
    render(<LayersTab />);
    dropTopOnBackground();

    act(() => {
      updateStore((prev) => ({ ...prev, layers: change(prev.layers) }));
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
    expect(getListItemFor('Top Layer')).toHaveClass('h-10', 'opacity-100');
  });

  it('control: still moves when a layer the drop did not name changes meanwhile', () => {
    render(<LayersTab />);
    dropTopOnBackground();

    act(() => {
      updateStore((prev) => ({
        ...prev,
        layers: { ...prev.layers, 'layer-2': { ...prev.layers['layer-2'], visible: false } },
      }));
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });

    expect(layerMocks.moveLayerAfter).toHaveBeenCalledWith('layer-3', 'layer-1');
  });

  it('makes only the first of two drops aimed at the same order, then takes the next', () => {
    const { container } = render(<LayersTab />);
    dropTopOnBackground();
    dropTopOnBackground();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(layerMocks.moveLayerAfter).toHaveBeenCalledTimes(1);

    dropTopOnBackground();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(layerMocks.moveLayerAfter).toHaveBeenCalledTimes(2);
    expect(getRenderedNames(container)).toEqual(['Top Layer', 'Layer 2', 'Background']);
  });

  const fourLayers: LayersRecord = {
    ...mockLayers,
    'layer-4': createMockLayer({ id: 'layer-4', name: 'Pasted', order: 3 }),
  };

  /** Drags the row that far from the top onto the bottom row. */
  function dropOnBottomRow(fromTop: number) {
    const dataTransfer = createDataTransfer();
    act(() => {
      fireEvent.dragStart(getLayerDivs()[fromTop]!, { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getLayerDivs().at(-1)!, { dataTransfer });
    });
    act(() => {
      fireEvent.drop(getLayerDivs().at(-1)!, { dataTransfer });
    });
  }

  it.each<[string, number, (layers: LayersRecord) => LayersRecord]>([
    [
      'two layers it did not name swap places',
      0,
      (layers) => ({
        ...layers,
        'layer-2': { ...layers['layer-2'], order: 2 },
        'layer-3': { ...layers['layer-3'], order: 1 },
      }),
    ],
    [
      'the layer on top is removed',
      1,
      (layers) =>
        ({ 'layer-1': layers['layer-1'], 'layer-2': layers['layer-2'], 'layer-3': layers['layer-3'] }) as LayersRecord,
    ],
  ])('moves nothing when %s before the move lands', (_, fromTop, change) => {
    seed(fourLayers);
    render(<LayersTab />);
    dropOnBottomRow(fromTop);

    act(() => {
      updateStore((prev) => ({ ...prev, layers: change(prev.layers) }));
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(layerMocks.moveLayerAfter).not.toHaveBeenCalled();
  });

  it('control: moves the second of four layers when nothing changes meanwhile', () => {
    seed(fourLayers);
    render(<LayersTab />);
    dropOnBottomRow(1);

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(layerMocks.moveLayerAfter).toHaveBeenCalledWith('layer-3', 'layer-1');
  });

  it('clears the grabbing cursor when the panel unmounts mid-drag', () => {
    const { unmount } = render(<LayersTab />);
    act(() => {
      fireEvent.dragStart(getLayerDivs()[0], { dataTransfer: createDataTransfer() });
    });
    expect(document.body).toHaveClass('cursor-grabbing');

    unmount();

    expect(document.body).not.toHaveClass('cursor-grabbing');
  });
});
