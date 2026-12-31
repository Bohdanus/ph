import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import LayersTab from '../LayersTab.tsx';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  NEW_LAYER_ACTION,
  REMOVE_ACTION,
  RENAME_LAYER_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SHOW_LAYER_ACTION,
} from '@/util/constants.ts';
import { createMockStoreState, type MockStoreState } from '@/__tests__/fixtures/store.ts';
import { createMockLayer, createMockLayers } from '@/__tests__/fixtures/layer.ts';
import { createMockCanvas } from '@/__tests__/fixtures/canvas.ts';
import { createMockHistory } from '@/__tests__/fixtures/history.ts';
import { DURABLE_SCHEMA_VERSION } from '@/contexts/history-model.ts';

/**
 * `LayersTab` owns no dispatch of its own: every mutation it performs is delegated to
 * `useLayers()`. These tests therefore keep the **real** `useLayer` hook and replace only
 * the store boundary, so each assertion names the exact action object that reaches the
 * reducer — action type, `updates` patch, the appended history entry, and the durable
 * entry `useLayer.updateLayer` plans alongside it for every layer-property action.
 *
 * The durable entry is the canonical `set-layer-properties` operation derived from the
 * action name, not the raw `Partial<Layer>` patch, so it is asserted in full here: an
 * inexact matcher would let a drifting `layerId`, `enabled` flag, or schema version pass.
 *
 * `createHistoryItem` mints a random uuid, so `uuid` is stubbed to keep the history
 * entries byte-for-byte comparable.
 */
type DispatchRecord = { type: string; payload: Record<string, unknown> };
type StoreWithDispatch = MockStoreState & {
  dispatch: ReturnType<typeof vi.fn>;
  getCurrentState: () => MockStoreState;
  isStoreMounted: () => boolean;
  isWorkspaceShell: () => boolean;
};

const { storeRef, uuidMock, wasDocumentEditAcceptedMock } = vi.hoisted(() => ({
  storeRef: { current: null as unknown },
  uuidMock: vi.fn((): string => 'history-id'),
  // This dispatch-only fixture does not install authoritative Store state or issue receipts.
  wasDocumentEditAcceptedMock: vi.fn((_action: object) => false),
}));

const currentToolState = vi.hoisted(() => ({ toolArgs: { toolName: 'move' }, setToolArgs: vi.fn() }));

vi.mock('uuid', () => ({ v4: uuidMock }));

vi.mock('@/contexts/StoreContext.tsx', async (importOriginal) => ({
  // The dispatch spy records intent only. Keep the real receipt reader
  // so recording an action never pretends that the Store installed it.
  ...(await importOriginal<typeof import('@/contexts/StoreContext.tsx')>()),
  useStore: () => [storeRef.current as StoreWithDispatch, (storeRef.current as StoreWithDispatch).dispatch],
  wasDocumentEditAccepted: wasDocumentEditAcceptedMock,
}));

vi.mock('@/contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => currentToolState,
}));

vi.mock('../../Icons/EyeIcon.tsx', () => ({
  EyeIcon: ({ open }: { open: boolean }) => <span data-testid="eye-icon" data-open={open} />,
}));
vi.mock('../../Icons/TrashIcon.tsx', () => ({ TrashIcon: () => <span data-testid="trash-icon" /> }));
vi.mock('../../Icons/DragHandleIcon.tsx', () => ({ DragHandleIcon: () => <span data-testid="drag-handle" /> }));

const PREVIEW_LAYERS_REF = { current: {} as Record<string, unknown> };

function seedStore(overrides: Partial<MockStoreState> = {}) {
  const state = {
    ...createMockStoreState({
      layers: createMockLayers(3),
      activeLayerId: 'layer-2',
      totalSize: { width: 200, height: 120 },
      history: createMockHistory(1),
      historyIndex: 0,
      // `removeLayer` clears the tool overlay, so a real (mocked) context is required.
      toolOverlayRef: { current: createMockCanvas() as unknown as HTMLCanvasElement },
      ...overrides,
    }),
    // the real store holds a ref here, not a plain record
    previewLayers: PREVIEW_LAYERS_REF as unknown as MockStoreState['previewLayers'],
    dispatch: vi.fn(),
    isStoreMounted: () => true,
    isWorkspaceShell: () => false,
  } as unknown as StoreWithDispatch;
  state.getCurrentState = () => state;
  storeRef.current = state;
  return state;
}

function dispatched(): DispatchRecord[] {
  return (storeRef.current as StoreWithDispatch).dispatch.mock.calls.map(
    ([action]) => action as unknown as DispatchRecord
  );
}

function onlyDispatched(): DispatchRecord {
  const actions = dispatched();
  expect(actions).toHaveLength(1);
  return actions[0];
}

function getRow(name: string): HTMLElement {
  const item = screen.getAllByRole('listitem').find((li) => li.textContent?.includes(name));
  if (!item) throw new Error(`no row for ${name}`);
  return item.querySelector('div[title="Drag to reorder"]') as HTMLElement;
}

function getNameSpan(row: HTMLElement): HTMLElement {
  return row.querySelector('span.truncate') as HTMLElement;
}

function getBottomDropZone(): HTMLElement {
  return document.querySelector('[class~="min-h-[20px]"]') as HTMLElement;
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

function commitRename(name: string, nextName: string) {
  const span = getNameSpan(getRow(name));
  act(() => {
    fireEvent.doubleClick(span);
  });
  act(() => {
    span.textContent = nextName;
    fireEvent.blur(span);
  });
}

describe('LayersTab actions reaching the store', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    PREVIEW_LAYERS_REF.current = {};
    uuidMock.mockReturnValue('history-id');
    seedStore();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches COMMIT_DOCUMENT_EDIT with HIDE_LAYER_ACTION when hiding a visible layer', () => {
    render(<LayersTab />);

    act(() => {
      fireEvent.click(getRow('Top Layer').querySelector('button[aria-label="Hide layer"]')!);
    });

    expect(onlyDispatched()).toEqual({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: expect.objectContaining({
            'layer-3': expect.objectContaining({ id: 'layer-3', visible: false }),
          }),
        },
        historyItem: {
          id: 'history-id',
          layerId: 'layer-3',
          actionName: HIDE_LAYER_ACTION,
          args: { visible: false },
        },
        durableDiagnostics: [],
        durableEntry: {
          id: 'history-id',
          schemaVersion: DURABLE_SCHEMA_VERSION,
          enabled: true,
          provenance: { actionName: HIDE_LAYER_ACTION },
          operation: {
            kind: 'set-layer-properties',
            layerId: 'layer-3',
            patch: { visible: false },
          },
        },
      },
    });
  });

  it('dispatches COMMIT_DOCUMENT_EDIT with SHOW_LAYER_ACTION when revealing a hidden layer', () => {
    seedStore({
      layers: {
        'only-layer': createMockLayer({ id: 'only-layer', name: 'Only Layer', order: 0, visible: false }),
      },
      activeLayerId: 'only-layer',
    });
    render(<LayersTab />);

    act(() => {
      fireEvent.click(getRow('Only Layer').querySelector('button[aria-label="Show layer"]')!);
    });

    expect(onlyDispatched()).toEqual({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: expect.objectContaining({
            'only-layer': expect.objectContaining({ id: 'only-layer', visible: true }),
          }),
        },
        historyItem: {
          id: 'history-id',
          layerId: 'only-layer',
          actionName: SHOW_LAYER_ACTION,
          args: { visible: true },
        },
        durableDiagnostics: [],
        durableEntry: {
          id: 'history-id',
          schemaVersion: DURABLE_SCHEMA_VERSION,
          enabled: true,
          provenance: { actionName: SHOW_LAYER_ACTION },
          operation: {
            kind: 'set-layer-properties',
            layerId: 'only-layer',
            patch: { visible: true },
          },
        },
      },
    });
  });

  it('commits the selected layer blend mode as one durable history action', () => {
    render(<LayersTab />);

    fireEvent.change(screen.getByRole('combobox', { name: 'Blend mode for Layer 2' }), {
      target: { value: 'multiply' },
    });

    expect(onlyDispatched()).toEqual({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: expect.objectContaining({
            'layer-2': expect.objectContaining({ id: 'layer-2', blendMode: 'multiply' }),
          }),
        },
        historyItem: {
          id: 'history-id',
          layerId: 'layer-2',
          actionName: SET_LAYER_BLEND_MODE_ACTION,
          args: { blendMode: 'multiply' },
        },
        durableDiagnostics: [],
        durableEntry: {
          id: 'history-id',
          schemaVersion: DURABLE_SCHEMA_VERSION,
          enabled: true,
          provenance: { actionName: SET_LAYER_BLEND_MODE_ACTION },
          operation: {
            kind: 'set-layer-properties',
            layerId: 'layer-2',
            patch: { blendMode: 'multiply' },
          },
        },
      },
    });
  });

  it('commits Fill opacity as its own durable history action', () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId('layer-fill-opacity-summary'));
    const slider = screen.getByRole('slider', { name: 'Layer fill opacity' });
    fireEvent.pointerDown(slider, { pointerId: 3 });
    fireEvent.change(slider, { target: { value: '42' } });
    fireEvent.pointerUp(slider, { pointerId: 3 });

    expect(onlyDispatched()).toEqual({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: expect.objectContaining({
            'layer-2': expect.objectContaining({ id: 'layer-2', fillOpacity: 0.42 }),
          }),
        },
        historyItem: {
          id: 'history-id',
          layerId: 'layer-2',
          actionName: SET_LAYER_FILL_OPACITY_ACTION,
          args: { fillOpacity: 0.42 },
        },
        durableDiagnostics: [],
        durableEntry: {
          id: 'history-id',
          schemaVersion: DURABLE_SCHEMA_VERSION,
          enabled: true,
          provenance: { actionName: SET_LAYER_FILL_OPACITY_ACTION },
          operation: {
            kind: 'set-layer-properties',
            layerId: 'layer-2',
            patch: { fillOpacity: 0.42 },
          },
        },
      },
    });
  });

  it('commits full lock as one durable history action', () => {
    render(<LayersTab />);

    fireEvent.click(screen.getByRole('button', { name: 'Lock Layer 2' }));

    expect(onlyDispatched()).toEqual({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: expect.objectContaining({
            'layer-2': expect.objectContaining({ id: 'layer-2', locked: true }),
          }),
        },
        historyItem: {
          id: 'history-id',
          layerId: 'layer-2',
          actionName: LOCK_LAYER_ACTION,
          args: { locked: true },
        },
        durableDiagnostics: [],
        durableEntry: {
          id: 'history-id',
          schemaVersion: DURABLE_SCHEMA_VERSION,
          enabled: true,
          provenance: { actionName: LOCK_LAYER_ACTION },
          operation: {
            kind: 'set-layer-properties',
            layerId: 'layer-2',
            patch: { locked: true },
          },
        },
      },
    });
  });

  it('dispatches a plain SET_ACTIVE_LAYER action when a row is selected', () => {
    render(<LayersTab />);

    act(() => {
      fireEvent.click(getRow('Top Layer'));
    });

    expect(onlyDispatched()).toEqual({ type: 'SET_ACTIVE_LAYER', payload: 'layer-3' });
  });

  it('dispatches RENAME_LAYER_ACTION with the trimmed name when a rename is committed', () => {
    render(<LayersTab />);

    commitRename('Top Layer', '  Sky  ');

    expect(onlyDispatched()).toEqual({
      type: 'COMMIT_DOCUMENT_EDIT',
      payload: {
        updates: {
          layers: expect.objectContaining({
            'layer-3': expect.objectContaining({ name: 'Sky' }),
          }),
        },
        historyItem: {
          id: 'history-id',
          layerId: 'layer-3',
          actionName: RENAME_LAYER_ACTION,
          args: { name: 'Sky' },
        },
        durableDiagnostics: [],
        durableEntry: {
          id: 'history-id',
          schemaVersion: DURABLE_SCHEMA_VERSION,
          enabled: true,
          provenance: { actionName: RENAME_LAYER_ACTION },
          operation: {
            kind: 'set-layer-properties',
            layerId: 'layer-3',
            patch: { name: 'Sky' },
          },
        },
      },
    });
  });

  it.each([
    ['an all-whitespace name', '   '],
    ['an empty name', ''],
    ['the name the layer already has', 'Top Layer'],
  ])('dispatches nothing for %s', (_label, nextName) => {
    render(<LayersTab />);

    commitRename('Top Layer', nextName);

    expect(dispatched()).toEqual([]);
  });

  it('dispatches REMOVE_ACTION when the action bar trash control is activated', () => {
    seedStore({
      layers: {
        'layer-1': createMockLayer({ id: 'layer-1', name: 'Background', order: 0, isBedrock: true }),
        'layer-2': createMockLayer({ id: 'layer-2', name: 'Layer 2', order: 1 }),
      },
      activeLayerId: 'layer-2',
    });
    render(<LayersTab />);

    act(() => {
      fireEvent.click(screen.getByTestId('layers-delete-active-button'));
    });
    expect(screen.getByTestId('confirm-dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));

    const action = onlyDispatched();
    expect(action.type).toBe('COMMIT_DOCUMENT_EDIT');
    expect(action.payload.historyItem).toEqual({
      id: 'history-id',
      layerId: 'layer-2',
      actionName: REMOVE_ACTION,
      args: {},
    });
    const updates = action.payload.updates as {
      layers: Record<string, unknown>;
      deletedLayers: Record<string, { bitmap: null; tmpCanvas: null }>;
      activeLayerId: string | null;
    };
    expect(Object.keys(updates.layers)).toEqual(['layer-1']);
    expect(updates.deletedLayers['layer-2']).toEqual(expect.objectContaining({ bitmap: null, tmpCanvas: null }));
    // removing the active layer falls back to the new topmost layer
    expect(updates.activeLayerId).toBe('layer-1');
  });

  it('disables New Layer when there is no document frame to cover', () => {
    render(<LayersTab />);

    expect(screen.getByRole('button', { name: 'New Layer' })).toBeDisabled();
  });

  it('dispatches the new layer above the selected layer from the action bar', () => {
    const state = seedStore({
      hasImage: true,
      documentFrame: { x: 10, y: 12, width: 40.5, height: 30.25 },
      totalSize: { width: 41, height: 31 },
    });
    render(<LayersTab />);

    fireEvent.click(screen.getByRole('button', { name: 'New Layer' }));

    const action = onlyDispatched();
    expect(action.type).toBe('COMMIT_DOCUMENT_EDIT');
    expect(action.payload.historyItem).toMatchObject({
      actionName: NEW_LAYER_ACTION,
      insertAfterLayerId: 'layer-2',
    });
    const updates = action.payload.updates as {
      layers: Record<string, { order: number; pos: { x: number; y: number; width: number; height: number } }>;
      activeLayerId: string;
    };
    expect(updates.layers['history-id']?.order).toBeGreaterThan(1);
    expect(updates.layers['history-id']?.order).toBeLessThan(2);
    expect(updates.layers['history-id']?.pos).toEqual({ x: 10, y: 12, width: 41, height: 31 });
    expect(updates.activeLayerId).toBe('history-id');
    // The test observes the request, not Store acceptance: no receipt or state is invented.
    expect(wasDocumentEditAcceptedMock).toHaveBeenCalledTimes(1);
    expect(wasDocumentEditAcceptedMock.mock.calls[0][0]).toBe(action);
    expect(state.layers).not.toHaveProperty('history-id');
    expect(state.activeLayerId).toBe('layer-2');
  });

  it('deletes a dragged layer when dropped on the action bar trash control', () => {
    render(<LayersTab />);
    const dataTransfer = createDataTransfer();

    fireEvent.dragStart(getRow('Top Layer'), { dataTransfer });
    fireEvent.drop(screen.getByTestId('layers-delete-active-button'), { dataTransfer });

    const action = onlyDispatched();
    expect(action.type).toBe('COMMIT_DOCUMENT_EDIT');
    expect(action.payload.historyItem).toEqual({
      id: 'history-id',
      layerId: 'layer-3',
      actionName: REMOVE_ACTION,
      args: {},
    });
  });

  it('deletes the active bedrock layer and activates the neighboring layer', () => {
    seedStore({
      layers: {
        'layer-1': createMockLayer({ id: 'layer-1', name: 'Background', order: 0, isBedrock: true }),
        'layer-2': createMockLayer({ id: 'layer-2', name: 'Layer 2', order: 1 }),
      },
      activeLayerId: 'layer-1',
    });
    render(<LayersTab />);

    fireEvent.click(screen.getByTestId('layers-delete-active-button'));
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));

    const updates = onlyDispatched().payload.updates as { activeLayerId: string | null };
    expect(updates.activeLayerId).toBe('layer-2');
  });

  it('dispatches a null active layer when the last remaining layer is removed', () => {
    seedStore({
      layers: { 'only-layer': createMockLayer({ id: 'only-layer', name: 'Only Layer', order: 0 }) },
      activeLayerId: 'only-layer',
    });
    render(<LayersTab />);

    fireEvent.click(screen.getByTestId('layers-delete-active-button'));
    fireEvent.click(screen.getByTestId('confirm-dialog-confirm-button'));

    const updates = onlyDispatched().payload.updates as { layers: Record<string, unknown>; activeLayerId: unknown };
    expect(updates.layers).toEqual({});
    expect(updates.activeLayerId).toBeNull();
  });

  it('dispatches reorder intent naming both layer ids when a row is dropped on another row', () => {
    vi.useFakeTimers();
    render(<LayersTab />);
    const dataTransfer = createDataTransfer();

    act(() => {
      fireEvent.dragStart(getRow('Top Layer'), { dataTransfer });
    });
    act(() => {
      fireEvent.dragOver(getRow('Background'), { dataTransfer });
    });
    act(() => {
      fireEvent.drop(getRow('Background'), { dataTransfer });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    // Intent only: the store owns the layer record and mints the history item,
    // so a component that dispatches after its 200 ms deferral cannot ship a
    // stale snapshot of the layers it rendered.
    expect(onlyDispatched()).toEqual({
      type: 'REORDER_LAYERS',
      payload: { layerToMoveId: 'layer-3', afterWhichLayerId: 'layer-1' },
    });
  });

  it('dispatches reorder intent without a placement id for a drop on the bottom zone', () => {
    vi.useFakeTimers();
    render(<LayersTab />);
    const dataTransfer = createDataTransfer();

    act(() => {
      fireEvent.dragStart(getRow('Top Layer'), { dataTransfer });
    });
    act(() => {
      fireEvent.drop(getBottomDropZone(), { dataTransfer });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(onlyDispatched()).toEqual({
      type: 'REORDER_LAYERS',
      payload: { layerToMoveId: 'layer-3', afterWhichLayerId: undefined },
    });
  });
});
