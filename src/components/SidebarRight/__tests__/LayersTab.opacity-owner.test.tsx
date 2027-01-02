import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import LayersTab from '../LayersTab.tsx';
import type { Layer, LayerId, LayersRecord } from '@/contexts/layer-types.ts';
import { createMockLayer } from '@/__tests__/fixtures/layer.ts';
import { SET_LAYER_FILL_OPACITY_ACTION, SET_LAYER_OPACITY_ACTION } from '@/util/constants.ts';

/**
 * PEWORK-2268: a native range input's change event names no pointer. The desktop Opacity and Fill controls accept one
 * only from the pointer that owns the gesture, for the exact layer it was pressed on.
 */

vi.mock('../../Icons/EyeIcon.tsx', () => ({ EyeIcon: () => <span /> }));
vi.mock('../../Icons/TrashIcon.tsx', () => ({ TrashIcon: () => <span /> }));

type Snapshot = { documentId: string; documentRevision: number; layers: LayersRecord; activeLayerId: LayerId | null };

const { layerMocks, live, subscribe, getSnapshot } = vi.hoisted(() => {
  const store = {
    snapshot: {} as unknown as Snapshot,
    // A write the Store has accepted and React has not drawn: only getCurrentState answers with it.
    ahead: null as Snapshot | null,
    listeners: new Set<() => void>(),
  };
  return {
    layerMocks: { updateLayer: vi.fn(), commitDirtyTool: vi.fn(), setActiveLayer: vi.fn() },
    live: store,
    subscribe: (listener: () => void) => {
      store.listeners.add(listener);
      return () => void store.listeners.delete(listener);
    },
    getSnapshot: () => store.snapshot,
  };
});

vi.mock('@/contexts/StoreContext.tsx', async () => {
  const { useSyncExternalStore } = await import('react');
  // The real Store computes its accepted state apart from the one React renders: equal layers, never the same objects.
  const copies = new WeakMap<Layer, Layer>();
  const accepted = (shown: Layer) => {
    const copy = copies.get(shown) ?? { ...shown };
    copies.set(shown, copy);
    return copy;
  };
  const getCurrentState = () => {
    const snapshot = live.ahead ?? getSnapshot();
    const layers = Object.entries(snapshot.layers).map(([id, shown]) => [id, accepted(shown as Layer)]);
    return { ...snapshot, layers: Object.fromEntries(layers) as LayersRecord };
  };
  return {
    useStore: () => [{ ...useSyncExternalStore(subscribe, getSnapshot), getCurrentState }, vi.fn()],
  };
});
vi.mock('@/contexts/useLayer.ts', () => ({ useLayers: () => layerMocks }));
vi.mock('@/contexts/useCurrentTool.tsx', () => ({
  useCurrentTool: () => ({ toolArgs: { toolName: 'move' }, setToolArgs: vi.fn(), requestTextEditFocus: vi.fn() }),
}));
vi.mock('@/hooks/useApp.ts', () => ({ useApp: () => ({ goToTool: vi.fn() }) }));

const layer = (changes: Partial<Layer> = {}) =>
  createMockLayer({ id: 'layer-2', name: 'Layer 2', order: 1, ...changes });

const show = (next: Partial<Snapshot>) => {
  act(() => {
    live.snapshot = { ...live.snapshot, ...next };
    for (const listener of live.listeners) listener();
  });
};

const press = (slider: HTMLElement, pointerId: number) => fireEvent.pointerDown(slider, { pointerId });
const move = (slider: HTMLElement, pointerId: number) => fireEvent.pointerMove(slider, { pointerId });
const release = (slider: HTMLElement, pointerId: number) => fireEvent.pointerUp(slider, { pointerId });
const slide = (slider: HTMLElement, percent: string) => fireEvent.change(slider, { target: { value: percent } });

describe.each([
  ['Layer opacity', 'layer-opacity-summary', SET_LAYER_OPACITY_ACTION, 'opacity'],
  ['Layer fill opacity', 'layer-fill-opacity-summary', SET_LAYER_FILL_OPACITY_ACTION, 'fillOpacity'],
] as const)('the desktop %s control', (label, summary, action, property) => {
  beforeEach(() => {
    vi.clearAllMocks();
    live.ahead = null;
    live.snapshot = {
      documentId: 'first',
      documentRevision: 1,
      layers: { 'layer-2': layer() },
      activeLayerId: 'layer-2',
    };
  });

  const open = () => {
    render(<LayersTab />);
    fireEvent.click(screen.getByTestId(summary));
    return screen.getByRole('slider', { name: label });
  };
  const current = () => screen.getByRole('slider', { name: label });

  const expectOneCommit = (percent: number) => {
    expect(layerMocks.updateLayer).toHaveBeenCalledTimes(1);
    expect(layerMocks.updateLayer).toHaveBeenCalledWith('layer-2', { [property]: percent / 100 }, action);
  };

  it('ignores a change that follows a refused second press', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '40');
    press(slider, 2);
    slide(slider, '90');

    expect(slider).toHaveValue('40');
    release(slider, 2);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    release(slider, 1);
    expectOneCommit(40);
  });

  it('takes the owner input again once the owner moves', () => {
    const slider = open();
    press(slider, 1);
    press(slider, 2);
    slide(slider, '90');
    move(slider, 1);
    slide(slider, '55');
    move(slider, 2);
    slide(slider, '91');
    release(slider, 1);

    expectOneCommit(55);
  });

  it('ignores a change that a key makes during a drag', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '40');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    slide(slider, '41');
    release(slider, 1);

    expectOneCommit(40);
  });

  it('commits nothing to a layer that replaced the dragged one, from the same press', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '40');
    show({ layers: { 'layer-2': layer({ name: 'Replaced' }) } });

    expect(slider).toHaveValue('100');
    slide(slider, '55');
    expect(slider).toHaveValue('100');
    release(slider, 1);
    fireEvent.blur(slider);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('does not tie a press to a layer that replaced the pressed one before its first change', () => {
    const slider = open();
    press(slider, 1);
    show({ layers: { 'layer-2': layer({ name: 'Renamed' }) } });
    move(current(), 1);
    slide(current(), '55');
    release(current(), 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();

    press(current(), 2);
    slide(current(), '30');
    release(current(), 2);
    expectOneCommit(30);
  });

  it('commits nothing when the layer was replaced and the panel has not drawn that yet', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '55');
    live.snapshot = { ...live.snapshot, layers: { 'layer-2': layer({ name: 'Renamed' }) } };
    release(slider, 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('edits nothing with a press on a control that still shows a layer the Store has replaced', () => {
    const slider = open();
    live.snapshot = { ...live.snapshot, layers: { 'layer-2': layer({ name: 'Renamed' }) } };
    press(slider, 1);
    show({});
    move(current(), 1);
    slide(current(), '55');
    release(current(), 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();

    press(current(), 2);
    slide(current(), '30');
    release(current(), 2);
    expectOneCommit(30);
  });

  it('edits nothing when the panel draws a layer the Store has already moved past', () => {
    const slider = open();
    live.ahead = { ...live.snapshot, layers: { 'layer-2': layer({ name: 'Renamed' }) } };
    show({});
    press(slider, 1);
    slide(slider, '55');
    release(slider, 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();

    const drawn = live.ahead;
    live.ahead = null;
    show(drawn);
    press(current(), 2);
    slide(current(), '30');
    release(current(), 2);
    expectOneCommit(30);
  });

  it.each([
    ['the document is replaced under the same id', { documentRevision: 2 }],
    ['another layer becomes active', { activeLayerId: 'layer-1' as LayerId }],
  ])('commits nothing when %s before the release', (_, change) => {
    const slider = open();
    press(slider, 1);
    slide(slider, '55');
    live.snapshot = { ...live.snapshot, ...change };
    release(slider, 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('gives the replacing layer a fresh gesture at once', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '40');
    show({ layers: { 'layer-2': layer({ name: 'Replaced' }) } });
    press(slider, 2);
    slide(slider, '30');
    release(slider, 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
    release(slider, 2);

    expectOneCommit(30);
  });

  it('does not bring the draft back when the first layer returns', () => {
    const first = live.snapshot.layers['layer-2']!;
    const slider = open();
    press(slider, 1);
    slide(slider, '40');
    show({ layers: { 'layer-2': layer({ name: 'Replaced' }) } });
    show({ layers: { 'layer-2': first } });

    expect(slider).toHaveValue('100');
    release(slider, 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('drops the draft when another document takes the screen, even with the same layer', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '40');
    show({ documentId: 'second' });

    expect(current()).toHaveValue('100');
    release(current(), 1);
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('edits nothing with a press whose capture failed, and works on the next', () => {
    const slider = open();
    const capture = vi.fn().mockImplementationOnce(() => {
      throw new DOMException('no such pointer', 'NotFoundError');
    });
    Object.defineProperty(slider, 'setPointerCapture', { configurable: true, value: capture });
    press(slider, 1);
    slide(slider, '40');
    expect(slider).toHaveValue('100');
    press(slider, 1);
    slide(slider, '35');
    release(slider, 1);

    expectOneCommit(35);
  });

  it('does not let a key revive a replaced drag while the pointer is still held', () => {
    const slider = open();
    Object.defineProperty(slider, 'hasPointerCapture', { configurable: true, value: () => true });
    press(slider, 1);
    slide(slider, '40');
    show({ layers: { 'layer-2': layer({ name: 'Replaced' }) } });
    fireEvent.keyDown(slider, { key: 'z' });
    slide(slider, '55');
    fireEvent.keyUp(slider, { key: 'z' });

    expect(slider).toHaveValue('100');
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('hears the value Escape puts back during a drag', () => {
    const slider = open();
    press(slider, 1);
    slide(slider, '20');
    // Firefox answers Escape by restoring the starting value and firing a change for it.
    fireEvent.keyDown(slider, { key: 'Escape' });
    slide(slider, '100');
    release(slider, 1);

    expect(slider).toHaveValue('100');
    expect(layerMocks.updateLayer).not.toHaveBeenCalled();
  });

  it('lets a field that commits on blur do so before the press is tied to a layer', () => {
    const slider = open();
    const field = document.createElement('input');
    field.addEventListener('blur', () => show({ layers: { 'layer-2': layer({ name: 'Renamed' }) } }));
    document.body.append(field);
    field.focus();

    press(slider, 1);
    // A synthetic press moves no focus; a browser moves it here.
    act(() => slider.focus());
    slide(slider, '30');
    release(slider, 1);
    field.remove();

    expectOneCommit(30);
  });

  it('still takes a keyboard edit after a replaced drag whose release never came', () => {
    const slider = open();
    press(slider, 1);
    show({ layers: { 'layer-2': layer({ name: 'Replaced' }) } });
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    slide(slider, '99');
    fireEvent.keyUp(slider, { key: 'ArrowLeft' });

    expectOneCommit(99);
  });
});
