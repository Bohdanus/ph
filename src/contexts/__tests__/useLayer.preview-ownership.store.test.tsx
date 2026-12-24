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

/**
 * PEWORK-1213: a refused edit clears the staged preview of its layer, but a writer captured before
 * the tool, the selection or the history moved on must leave a newer writer's preview alone. The
 * real store and `useLayers` run here; only the pixel processors and the painter are stubbed.
 */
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
const probe: { current: Probe | null } = { current: null };
const ProbeHost = () => {
  const [store, dispatch] = useStore();
  const layers = useLayers();
  useLayoutEffect(() => {
    probe.current = { store, dispatch, layers };
  });
  return null;
};

const live = () => probe.current!;
const staged = (id = 'target') => live().store.previewLayers.current[id];
/** The hook functions of the render that is on screen now; they go stale at the next store change. */
const writer = () => live().layers;

const args = (toolName: 'smudge' | 'sharpen'): ToolArgs =>
  ({ toolName, algorithm: 2, size: 5, hardness: 50, strength: 60, points: [{ x: 1, y: 1 }] }) as unknown as ToolArgs;
const preview = (by: Writer, toolName: 'smudge' | 'sharpen' = 'smudge', id = 'target') =>
  act(() => {
    expect(by.tempUpdateLayer({ id, toolArgs: args(toolName) })).toBe(true);
  });
const commit = async (by: Writer, toolName: 'smudge' | 'sharpen' = 'smudge', id = 'target') => {
  let accepted: boolean | undefined;
  await act(async () => {
    accepted = await by.updateLayerByTool({ id, toolArgs: args(toolName) });
  });
  return accepted;
};
const update = (payload: Record<string, unknown>) =>
  act(() => live().dispatch({ type: 'BATCH_UPDATES', payload } as Parameters<Probe['dispatch']>[0]));

const originals = { smudge: toolProcessors.smudge.imageProcessor, sharpen: toolProcessors.sharpen.imageProcessor };
let view: ReturnType<typeof render>;

beforeEach(() => {
  const output = () => () => [{ ...size } as unknown as OffscreenCanvas] as [OffscreenCanvas];
  toolProcessors.smudge.imageProcessor = output;
  toolProcessors.sharpen.imageProcessor = output;
  view = render(
    <StoreProvider>
      <ProbeHost />
    </StoreProvider>
  );
  act(() => {
    const layers: LayersRecord = {
      base: makeLayer('base', 0, { isBedrock: true }),
      target: makeLayer('target', 1),
      other: makeLayer('other', 2),
    };
    live().dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'D1',
        history: [
          {
            id: 'baseline-D1',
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
});
afterEach(() => {
  view.unmount();
  toolProcessors.smudge.imageProcessor = originals.smudge;
  toolProcessors.sharpen.imageProcessor = originals.sharpen;
});

const snapshot = () => ({
  history: live().store.history,
  historyIndex: live().store.historyIndex,
  revision: live().store.documentRevision,
  layers: live().store.layers,
});

describe('useLayers: a refused edit and the preview it may clear', () => {
  it.each<[string, () => void, 'smudge' | 'sharpen']>([
    ['the tool changed', () => update({ toolName: 'sharpen' }), 'sharpen'],
    [
      'another layer was selected and then this one again',
      () => {
        update({ activeLayerId: 'other' });
        update({ toolName: 'sharpen' });
        update({ activeLayerId: 'target' });
      },
      'sharpen',
    ],
  ])('leaves a newer preview in place when %s', async (_name, moveOn, tool) => {
    const stale = writer();
    preview(stale);
    moveOn();
    preview(writer(), tool);
    const newer = staged();
    const before = snapshot();

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(newer);
    expect(snapshot()).toEqual(before);
    // A second late refusal changes nothing either.
    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(newer);
  });

  it('leaves a newer preview in place after an edit to another layer was accepted', async () => {
    const stale = writer();
    preview(stale);
    expect(await commit(writer(), 'smudge', 'other')).toBe(true);
    preview(writer());
    const newer = staged();
    const before = snapshot();

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(newer);
    expect(snapshot()).toEqual(before);
  });

  it('still clears the preview the refused writer staged itself', async () => {
    const stale = writer();
    preview(stale);
    update({ toolName: 'sharpen' });
    const before = snapshot();

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBeUndefined();
    expect(snapshot()).toEqual(before);
  });

  it('clears an older preview even when the store is back where that preview was staged', async () => {
    preview(writer());
    update({ activeLayerId: 'other' });
    const later = writer();
    update({ activeLayerId: 'target' });

    expect(await commit(later)).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('leaves a newer preview in place when something unrelated changes after it was staged', async () => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    preview(writer(), 'sharpen');
    const newer = staged();
    update({ layers: { ...live().store.layers, other: { ...live().store.layers.other!, locked: true } } });

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(newer);
  });

  it('still clears the preview when a current writer is refused', async () => {
    preview(writer());
    update({ layers: { ...live().store.layers, target: { ...live().store.layers.target!, locked: true } } });

    expect(await commit(writer())).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('clears on refusal when the store has not moved past the writer, however late the preview', async () => {
    const current = writer();
    // Renders again without changing anything an edit depends on.
    update({ hasUnsavedChanges: true });
    preview(writer());
    let accepted: boolean | undefined;
    await act(async () => {
      // Crop is a document operation, which a layer edit refuses on any layer.
      const toolArgs = { toolName: 'crop' } as unknown as ToolArgs;
      accepted = await current.updateLayerByTool({ id: 'target', toolArgs });
    });
    expect(accepted).toBe(false);
    expect(staged()).toBeUndefined();
  });

  it('leaves a newer text edit preview in place', async () => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    act(() => writer().beginTextLayerEdit('target'));
    const newer = staged();
    expect(newer).toBeDefined();

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(newer);
  });

  it('leaves the hidden preview of a layer being text-edited in place', async () => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    act(() => {
      writer().clearSmallCapsTextDraftPreview('target', 'hide-committed');
    });
    const hidden = staged();
    expect(hidden?.layer.visible).toBe(false);

    expect(await commit(stale)).toBe(false);
    expect(staged()).toBe(hidden);
  });

  it('does not touch another layer', async () => {
    const stale = writer();
    update({ toolName: 'sharpen' });
    preview(writer(), 'sharpen', 'other');
    const elsewhere = staged('other');

    expect(await commit(stale)).toBe(false);
    expect(staged('other')).toBe(elsewhere);
    expect(staged('target')).toBeUndefined();
  });
});
