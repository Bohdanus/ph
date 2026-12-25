// Open defect tripwire.
// Part 1 passes at HEAD (the ordering is per store, so a second provider does not disturb it).
// Part 2 (it.fails) documents that the hidden-preview stamp reads the module-wide counter: another
// provider's render between a writer's render and its staging makes its own leftover look newer.
import { act, render } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION } from '../../util/constants.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const size = { width: 40, height: 30 };
const frame = documentFrameFromSize(size);
const makeLayer = (id: string, order: number, overrides: Partial<Layer> = {}): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: { ...size } as ImageBitmap,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { x: 0, y: 0, ...size },
  presentationBounds: null,
  operations: [],
  ...overrides,
});

type Store = ReturnType<typeof useStore>;
type Writer = ReturnType<typeof useLayers>;
type Probe = { store: Store[0]; dispatch: Store[1]; layers: Writer };
const probes: Record<'A' | 'B', Probe | null> = { A: null, B: null };
const Host = ({ name }: { name: 'A' | 'B' }) => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probes[name] = { store, dispatch, layers };
  });
  return null;
};
const live = (name: 'A' | 'B') => probes[name]!;
const staged = (name: 'A' | 'B', id = 'target') => live(name).store.previewLayers.current[id];
const smudge = {
  toolName: 'smudge',
  algorithm: 2,
  size: 5,
  hardness: 50,
  strength: 60,
  points: [{ x: 1, y: 1 }],
} as unknown as ToolArgs;
const update = (name: 'A' | 'B', payload: Record<string, unknown>) =>
  act(() => live(name).dispatch({ type: 'BATCH_UPDATES', payload } as Parameters<Probe['dispatch']>[0]));
const open = (name: 'A' | 'B') =>
  act(() => {
    const layers: LayersRecord = {
      base: makeLayer('base', 0, { isBedrock: true }),
      target: makeLayer('target', 1),
    };
    live(name).dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: `D-${name}`,
        history: [
          {
            id: `baseline-${name}`,
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'target',
            documentSource: { layers, size, frame },
          },
        ],
        historyIndex: 0,
        updates: {
          layers,
          activeLayerId: 'target',
          totalSize: size,
          documentFrame: frame,
          hasImage: true,
          toolName: 'smudge',
        },
      },
    });
  });
const commit = async (by: Writer) => {
  let accepted: boolean | undefined;
  await act(async () => {
    accepted = await by.updateLayerByTool({ id: 'target', toolArgs: smudge });
  });
  return accepted;
};

const original = toolProcessors.smudge.imageProcessor;
let view: ReturnType<typeof render>;
beforeEach(() => {
  toolProcessors.smudge.imageProcessor = () => () => [{ ...size } as unknown as OffscreenCanvas] as [OffscreenCanvas];
  view = render(
    <>
      <StoreProvider>
        <Host name="A" />
      </StoreProvider>
      <StoreProvider>
        <Host name="B" />
      </StoreProvider>
    </>
  );
  open('A');
  open('B');
});
afterEach(() => {
  view.unmount();
  toolProcessors.smudge.imageProcessor = original;
});

describe('two StoreProviders share the render counter', () => {
  it('orders each provider by its own renders, whatever the other one does in between', async () => {
    const stale = live('A').layers;
    update('A', { toolName: 'sharpen' });
    // The other provider renders a lot: its snapshot numbers fall between A's.
    for (let i = 0; i < 5; i++) update('B', { hasUnsavedChanges: i % 2 === 0 });
    act(() => {
      expect(live('A').layers.tempUpdateLayer({ id: 'target', toolArgs: smudge })).toBe(true);
    });
    const newer = staged('A');
    expect(newer).toBeDefined();
    expect(staged('B')).toBeUndefined();

    expect(await commit(stale)).toBe(false);
    expect(staged('A')).toBe(newer);
  });

  it('control: clears a leftover the refused writer staged when no other provider rendered in between', async () => {
    update('A', { hasUnsavedChanges: true }); // A rendered last
    const stale = live('A').layers;
    act(() => {
      stale.clearSmallCapsTextDraftPreview('target', 'hide-committed');
    });
    expect(staged('A')?.layer.visible).toBe(false);
    update('A', { toolName: 'sharpen' });

    expect(await commit(stale)).toBe(false);
    expect(staged('A')).toBeUndefined();
  });

  // Fails at HEAD on purpose: the hidden preview is numbered from the module-wide counter, so a render of
  // another provider between this writer's render and its staging makes the writer's own leftover look newer.
  it.fails('clears a leftover the refused writer staged, even if another provider rendered in between', async () => {
    const stale = live('A').layers;
    update('B', { hasUnsavedChanges: true }); // another provider renders after A's last render
    act(() => {
      stale.clearSmallCapsTextDraftPreview('target', 'hide-committed');
    });
    expect(staged('A')?.layer.visible).toBe(false);
    update('A', { toolName: 'sharpen' }); // now `stale` is behind the store

    expect(await commit(stale)).toBe(false);
    expect(staged('A')).toBeUndefined();
  });
});
