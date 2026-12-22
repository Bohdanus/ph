import { describe, expect, it } from 'vitest';
import { act, renderHook } from '@testing-library/react';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useHistory } from '../useHistory.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { replayHistory } from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayerSource } from '../layer-types.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const size = { width: 400, height: 300 };
const pos = { x: 0, y: 0, width: 100, height: 80 };
const source: LayerSource = { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos };
const layer: Layer = {
  id: 'layer',
  name: 'Layer',
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order: 0,
  pos,
  presentationBounds: null,
  source,
  operations: [],
};
const transform = { a: 100, b: 0, c: 0, d: 100, e: 0, f: 0 };
const baseline: HistoryItem = {
  id: 'open',
  actionName: OPEN_DOCUMENT_ACTION,
  layerId: 'layer',
  documentSource: { layers: { layer }, size },
};
const resize: HistoryItem = {
  id: 'resize',
  actionName: TOOL_ACTION,
  layerId: 'layer',
  args: { toolName: 'reposition', resize: { ...pos, width: 50, height: 40 } },
};
const affine: HistoryItem = {
  id: 'affine',
  actionName: TOOL_ACTION,
  layerId: 'layer',
  args: { toolName: 'transform', transform },
};
const dependencies = {
  createLayer: () => ({ ...layer }),
  applyRasterTool: (current: Layer) => current,
};

function replay(items: HistoryItem[], cursor = items.length - 1) {
  return replayHistory(items, cursor, size, dependencies);
}

describe('retained affine replay with historical geometry', () => {
  it('replays a disabled and re-enabled resize through the history provider', async () => {
    const { result } = renderHook(() => ({ store: useStore(), history: useHistory() }), { wrapper: StoreProvider });
    const smallAffine: HistoryItem = {
      ...affine,
      args: { toolName: 'transform', transform: { ...transform, a: 2, d: 2 } },
    };
    act(() => {
      result.current.store[1]({
        type: 'REPLACE_DOCUMENT',
        payload: {
          documentId: 'affine-provider-test',
          history: [baseline, resize, smallAffine],
          historyIndex: 2,
          updates: { layers: { layer }, totalSize: size, hasImage: true },
        },
      });
    });
    await act(async () => {
      await result.current.history.toggleDisabled('resize');
    });
    expect(result.current.store[0].history[1].disabled).toBe(true);
    expect(result.current.store[0].layers.layer.pos).toEqual(pos);
    expect(result.current.store[0].layers.layer.operations).toMatchObject([{ kind: 'affine-transform' }]);
    expect(result.current.store[0].durableStatus).toBe('current');
    expect(replayDurableDocument(result.current.store[0].durableDocument!).layers.layer.operations).toMatchObject([
      { kind: 'apply-affine-transform' },
    ]);
    await act(async () => {
      await result.current.history.toggleDisabled('resize');
    });
    expect(result.current.store[0].history[1].disabled).toBe(false);
    expect(result.current.store[0].layers.layer.pos.width).toBe(50);
    expect(result.current.store[0].layers.layer.operations).toMatchObject([{ kind: 'affine-transform' }]);
    expect(result.current.store[0].durableStatus).toBe('current');
    expect(replayDurableDocument(result.current.store[0].durableDocument!).layers.layer.snapshot.pos.width).toBe(50);
  });
  it('replays a valid resize and retained transform through undo and redo with durable parity', () => {
    const items = [baseline, resize, affine];
    const converted = legacyHistoryToDurable(items, { documentId: 'affine-geometry-test' });
    expect(converted.firstErrorIndex).toBeUndefined();
    const before = replay(items, 1);
    const after = replay(items, 2);
    expect(before.layers.layer.pos.width).toBe(50);
    expect(before.layers.layer.operations).toHaveLength(0);
    expect(after.diagnostics).toEqual([]);
    expect(after.layers.layer.operations).toMatchObject([{ kind: 'affine-transform', transform }]);
    const durable = replayDurableDocument(converted.document!);
    expect(durable.layers.layer?.snapshot.pos).toEqual(after.layers.layer.pos);
    expect(durable.layers.layer?.operations).toMatchObject([{ kind: 'apply-affine-transform', transform }]);
    expect(replay(items, 2).layers.layer.operations).toEqual(after.layers.layer.operations);
  });

  it('reports the retained transform when disabling the earlier resize makes its bounds exceed the limit', () => {
    const items = [baseline, { ...resize, disabled: true }, affine];
    const result = replay(items);
    expect(result.layers.layer.pos).toEqual(pos);
    expect(result.layers.layer.operations).toHaveLength(0);
    expect(result.diagnostics).toMatchObject([{ historyId: 'affine', code: 'invalid-affine-transform' }]);
    const converted = legacyHistoryToDurable(items, { documentId: 'affine-geometry-disabled-test' });
    expect(converted.firstErrorIndex).toBe(2);
    const restored = replay([baseline, resize, affine]);
    expect(restored.diagnostics).toEqual([]);
    expect(restored.layers.layer.operations).toMatchObject([{ kind: 'affine-transform', transform }]);
  });
});
