// Goes next to useLayer.convert-bedrock.test.tsx (src/contexts/__tests__/). PEWORK-1345 review additions.
//
// A seeded random walk over the real Layers/History store, checked after every step against a small independent model
// of the stack: a list of {id, bedrock} that Layer from Background replaces in place. The model replays its own list of
// operations (skipping disabled rows) to the cursor, so undo, redo, jumping to a row and switching a row off and on are
// all checked against the same rule. After every step the store is also compared, on exact order numbers and names,
// with a fresh legacy replay, a fresh durable replay and the durable shadow the store appended as it went.
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { replayHistory } from '../history-replay.ts';
import type { Layer } from '../layer-types.ts';
import { createLayerSource } from '../layer-utils.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { psdBackgroundMarker, psdLayerOrder } from '../psd-background.ts';

const mockStoreAdoptLayerBitmaps = vi.hoisted(() => vi.fn());
const mockDrawLayersToCanvas = vi.hoisted(() => vi.fn());

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: mockDrawLayersToCanvas };
});

vi.mock('../StoreContext.tsx', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../StoreContext.tsx')>();
  return {
    ...actual,
    useStore: () => {
      const [store, dispatch] = actual.useStore();
      return [{ ...store, adoptLayerBitmaps: mockStoreAdoptLayerBitmaps }, dispatch];
    },
  };
});

const size = { width: 800, height: 600 };
const frame = documentFrameFromSize(size);

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers(), history: useHistory() };
}
type Harness = ReturnType<typeof mount>['result'];

function mount() {
  const rendered = renderHook(useHarness, { wrapper: StoreProvider });
  const { result } = rendered;
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'BATCH_UPDATES',
      payload: { layers: {}, activeLayerId: null, totalSize: { ...size }, documentFrame: frame, hasImage: true },
    });
  });
  return rendered;
}

/** A small deterministic generator (mulberry32). */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- the model -------------------------------------------------------------------------------------------------

type Op =
  | { kind: 'open'; id: string }
  | { kind: 'add'; id: string; after?: string }
  | { kind: 'remove'; id: string }
  | { kind: 'reorder'; id: string; after: string | null }
  | { kind: 'convert'; id: string }
  | { kind: 'flatten'; id: string };
type Slot = { id: string; bedrock: boolean };

/** The stack bottom-first after the enabled operations up to `cursor`, or the reason the replay cannot run. */
function modelStack(ops: readonly Op[], disabled: ReadonlySet<number>, cursor: number): Slot[] | string {
  let stack: Slot[] = [];
  for (let row = 0; row <= cursor; row += 1) {
    if (disabled.has(row)) continue;
    const op = ops[row]!;
    if (op.kind === 'open') stack = [{ id: op.id, bedrock: true }];
    else if (op.kind === 'add') {
      const created = { id: op.id, bedrock: false };
      if (op.after === undefined) stack = [...stack, created];
      else {
        const at = stack.findIndex((slot) => slot.id === op.after);
        if (at < 0) return `row ${row} adds after a layer that is not there`;
        stack = [...stack.slice(0, at + 1), created, ...stack.slice(at + 1)];
      }
    } else if (op.kind === 'remove') stack = stack.filter((slot) => slot.id !== op.id);
    else if (op.kind === 'reorder') {
      const moving = stack.find((slot) => slot.id === op.id);
      if (!moving || (op.after !== null && !stack.some((slot) => slot.id === op.after))) continue;
      const rest = stack.filter((slot) => slot.id !== op.id);
      const at = op.after === null ? -1 : rest.findIndex((slot) => slot.id === op.after);
      stack = [...rest.slice(0, at + 1), moving, ...rest.slice(at + 1)];
    } else if (op.kind === 'flatten') stack = [{ id: op.id, bedrock: false }];
    else {
      // Layer from Background replaces it where it sits; with the Background switched off it still goes underneath.
      const at = stack.findIndex((slot) => slot.id === op.id);
      stack =
        at >= 0
          ? stack.map((slot, index) => (index === at ? { id: slot.id, bedrock: false } : slot))
          : [{ id: op.id, bedrock: false }, ...stack];
    }
  }
  return stack;
}

// ---- readers ---------------------------------------------------------------------------------------------------

function bottomFirst(layers: Readonly<Record<string, { order: number; isBedrock: boolean }>>): Slot[] {
  return Object.entries(layers)
    .map(([id, layer], position) => ({ id, bedrock: layer.isBedrock, order: layer.order, position }))
    .sort((left, right) => left.order - right.order || left.position - right.position)
    .map(({ id, bedrock }) => ({ id, bedrock }));
}

type Row = readonly [id: string, order: number, name: string];
const rows = (layers: Record<string, Layer>): Row[] =>
  Object.values(layers)
    .map((layer): Row => [layer.id, layer.order, layer.name])
    .sort((left, right) => left[1] - right[1]);

function legacyRows(result: Harness): Row[] {
  const { history, historyIndex, totalSize, documentFrame } = result.current.store;
  return rows(
    replayHistory(
      history,
      historyIndex,
      totalSize,
      { createLayer: createLayerSource, applyRasterTool: (layer) => layer },
      documentFrame
    ).layers
  );
}

function durableRows(result: Harness): Row[] | null {
  const { history, historyIndex, documentId, totalSize, documentFrame } = result.current.store;
  const converted = legacyHistoryToDurable(history.slice(0, historyIndex + 1), {
    documentId,
    initialSize: totalSize,
    initialFrame: documentFrame,
  });
  if (converted.diagnostics.length > 0) return null;
  return Object.values(replayDurableDocument(converted.document).layers)
    .map((layer): Row => [layer.snapshot.id, layer.snapshot.order, layer.snapshot.name])
    .sort((left, right) => left[1] - right[1]);
}

// ---- the walk --------------------------------------------------------------------------------------------------

type Tally = { converted: number; convertedUnder: number; jumps: number; toggles: number; row0Toggles: number };

async function walk(seed: number, tally: Tally): Promise<string[]> {
  const next = random(seed);
  const pick = <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
  const { result, unmount } = mount();
  const failures: string[] = [];
  const ops: Op[] = [];
  const disabled = new Set<number>();
  let cursor = 0;
  let last = 'open';
  const fail = (what: string, detail: unknown) =>
    failures.push(`seed ${seed} after ${last}: ${what} ${JSON.stringify(detail)}`);

  await act(async () => {
    await result.current.layers.createLayerFromBitmap(
      { bitmap: new OffscreenCanvas(size.width, size.height), name: 'Background', isBedrock: true, size },
      true
    );
  });
  ops.push({ kind: 'open', id: Object.keys(result.current.store.layers)[0]! });

  const check = () => {
    const store = result.current.store;
    let model = modelStack(ops, disabled, cursor);
    // A replay the model cannot run (a layer is added after one that a switched-off row removed) is refused: the cursor stays.
    if (typeof model === 'string' && store.historyIndex !== cursor) {
      cursor = store.historyIndex;
      model = modelStack(ops, disabled, cursor);
    }
    if (typeof model === 'string') return fail('model cannot replay', model);
    const real = bottomFirst(store.layers);
    if (store.history.length !== ops.length || store.historyIndex !== cursor) {
      fail('timeline', { length: store.history.length, ops: ops.length, index: store.historyIndex, cursor });
    }
    if (JSON.stringify(real) !== JSON.stringify(model)) fail('stack', { real, model });
    const exported = psdLayerOrder(store.layers).map((layer) => layer.id);
    if (JSON.stringify(exported) !== JSON.stringify(model.map((slot) => slot.id))) fail('PSD order', { exported });
    const marker = psdBackgroundMarker(store.layers);
    const background = model.findIndex((slot) => slot.bedrock);
    if (background < 0 ? marker !== undefined : marker?.backgroundIndex !== background)
      fail('Background marker', marker);
    if (model.length > 0 && (store.activeLayerId === null || !store.layers[store.activeLayerId]))
      fail('active layer', store.activeLayerId);

    const live = rows(store.layers);
    if (JSON.stringify(legacyRows(result)) !== JSON.stringify(live)) fail('legacy replay differs', live);
    const durable = durableRows(result);
    if (durable && JSON.stringify(durable) !== JSON.stringify(live)) fail('durable replay differs', { live, durable });
    if (store.durableStatus === 'current' && store.durableDocument) {
      const shadow = Object.values(replayDurableDocument(store.durableDocument, store.durableDocument.cursor).layers)
        .map((layer): Row => [layer.snapshot.id, layer.snapshot.order, layer.snapshot.name])
        .sort((left, right) => left[1] - right[1]);
      if (JSON.stringify(shadow) !== JSON.stringify(live)) fail('durable shadow differs', { live, shadow });
    }
  };

  const commit = (op: Op) => {
    ops.length = cursor + 1;
    for (const row of [...disabled]) if (row > cursor) disabled.delete(row);
    ops.push(op);
    cursor += 1;
  };
  const created = (before: Set<string>) => Object.keys(result.current.store.layers).find((id) => !before.has(id));
  const blank = { color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, width: 10, height: 10 }, isBedrock: false as const };

  const steps = 5 + Math.floor(next() * 11);
  for (let step = 0; step < steps; step += 1) {
    const store = result.current.store;
    const stack = bottomFirst(store.layers);
    const roll = next();
    const timeline = store.history;
    if (roll < 0.14) {
      last = 'add layer';
      const before = new Set(Object.keys(store.layers));
      act(() => result.current.layers.createBlankLayer(blank));
      const id = created(before);
      if (!id) continue;
      commit({ kind: 'add', id });
    } else if (roll < 0.26 && stack.length > 0) {
      const anchor = pick(stack).id;
      last = 'add layer after anchor';
      const before = new Set(Object.keys(store.layers));
      act(() => result.current.layers.createBlankLayer(blank, false, anchor));
      const id = created(before);
      if (!id) continue;
      commit({ kind: 'add', id, after: anchor });
    } else if (roll < 0.34 && stack.length > 1) {
      const victim = pick(stack).id;
      last = 'delete';
      act(() => result.current.layers.removeLayer(victim));
      commit({ kind: 'remove', id: victim });
    } else if (roll < 0.44 && stack.some((slot) => !slot.bedrock) && stack.length > 1) {
      const moving = pick(stack.filter((slot) => !slot.bedrock)).id;
      const anchors: (string | null)[] = stack.filter((slot) => slot.id !== moving).map((slot) => slot.id);
      if (!stack.some((slot) => slot.bedrock)) anchors.push(null);
      const anchor = pick(anchors);
      last = 'move';
      act(() => result.current.layers.moveLayerAfter(moving, anchor));
      if (result.current.store.history === timeline) continue;
      commit({ kind: 'reorder', id: moving, after: anchor });
    } else if (roll < 0.5 && stack.length > 0) {
      const active = store.activeLayerId;
      const at = stack.findIndex((slot) => slot.id === active);
      if (at < 0 || stack[at]!.bedrock) continue;
      const lowest = stack[0]!.bedrock ? 1 : 0;
      const command = pick(['bring-to-front', 'bring-forward', 'send-backward', 'send-to-back'] as const);
      const target =
        command === 'bring-to-front'
          ? stack.length - 1
          : command === 'bring-forward'
            ? Math.min(stack.length - 1, at + 1)
            : command === 'send-backward'
              ? Math.max(lowest, at - 1)
              : lowest;
      last = command;
      act(() => result.current.layers.arrangeLayer(command));
      const moved = result.current.store.history !== timeline;
      if (moved !== (target !== at)) fail('arrange', { command, at, target, moved });
      if (!moved) continue;
      const others = stack.map((slot) => slot.id).filter((id) => id !== active);
      commit({ kind: 'reorder', id: active!, after: target === 0 ? null : others[target - 1]! });
    } else if (roll < 0.54 && stack.length > 0) {
      last = 'flatten';
      const merged = await act(async () => result.current.layers.mergeAllLayers());
      if (!merged) continue;
      commit({ kind: 'flatten', id: merged.id });
    } else if (roll < 0.7) {
      const background = stack.find((slot) => slot.bedrock);
      if (!background) continue;
      last = 'Layer from Background';
      const converted = await act(async () => result.current.layers.convertBedrockLayer(background.id));
      if (!converted) {
        fail('conversion refused', { layers: stack.length });
        continue;
      }
      if (converted.isBedrock || converted.locked || !converted.visible) fail('converted flags', converted);
      if (store.activeLayerId !== background.id && result.current.store.activeLayerId !== background.id)
        fail('active layer', null);
      tally.converted += 1;
      if (stack.length > 1) tally.convertedUnder += 1;
      commit({ kind: 'convert', id: background.id });
    } else if (roll < 0.78) {
      last = 'undo';
      if (cursor === 0) continue;
      await act(async () => result.current.history.undo());
      cursor -= 1;
    } else if (roll < 0.85) {
      last = 'redo';
      if (cursor >= ops.length - 1) continue;
      await act(async () => result.current.history.redo());
      cursor += 1;
    } else if (roll < 0.92) {
      const row = Math.floor(next() * ops.length);
      last = `jump to row ${row}`;
      await act(async () => result.current.history.resetHistoryTo(row));
      cursor = row;
      tally.jumps += 1;
    } else {
      const row = Math.floor(next() * ops.length);
      last = `switch row ${row} ${disabled.has(row) ? 'on' : 'off'}`;
      const wanted = new Set(disabled);
      if (!wanted.delete(row)) wanted.add(row);
      const refused = typeof modelStack(ops, wanted, cursor) === 'string';
      const before = result.current.store.history;
      await act(async () => result.current.history.toggleDisabled(store.history[row]!.id));
      tally.toggles += 1;
      if (row === 0) tally.row0Toggles += 1;
      if (refused) {
        if (result.current.store.history !== before) fail('a replay that cannot run changed the timeline', { row });
        continue;
      }
      disabled.clear();
      result.current.store.history.forEach((entry, index) => entry.disabled && disabled.add(index));
    }
    check();
  }

  // Undo all the way down, redo all the way up, then jump to every row.
  while (cursor > 0) {
    last = 'undo to the start';
    await act(async () => result.current.history.undo());
    cursor -= 1;
    check();
  }
  while (cursor < ops.length - 1) {
    last = 'redo to the end';
    await act(async () => result.current.history.redo());
    cursor += 1;
    check();
  }
  for (let row = 0; row < ops.length; row += 1) {
    if (disabled.has(0) && row === 0) continue;
    last = `jump to row ${row}`;
    await act(async () => result.current.history.resetHistoryTo(row));
    cursor = row;
    check();
  }
  unmount();
  return failures;
}

describe('Layer from Background against an independent stack model', () => {
  beforeEach(() => {
    mockDrawLayersToCanvas.mockReturnValue(true);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it(
    'keeps the stack, replays and exports in step with the model over 30 seeded sequences',
    { timeout: 60_000 },
    async () => {
      const tally: Tally = { converted: 0, convertedUnder: 0, jumps: 0, toggles: 0, row0Toggles: 0 };
      const failures: string[] = [];
      for (let seed = 1; seed <= 30; seed += 1) failures.push(...(await walk(seed, tally)));
      expect(failures.slice(0, 5)).toEqual([]);
      // The walk is not vacuous: it converted under other layers, jumped, and switched rows off, including the first.
      expect(tally.convertedUnder).toBeGreaterThan(10);
      expect(tally.jumps).toBeGreaterThan(5);
      expect(tally.toggles).toBeGreaterThan(5);
      expect(tally.row0Toggles).toBeGreaterThan(0);
    }
  );
});
