// PEWORK-1882: New Layer records the layer it was added above (`insertAfterLayerId`). Switching off the History row
// that created that anchor takes the anchor's layer away, not the later one: the later layer goes above whatever the
// missing one sat on, in the legacy and the durable replay alike, and returns to its exact place when the row is switched
// on again. The recorded History keeps its anchor. Where the place cannot be told, the toggle is still refused.
import { act, render, screen } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore, type StoreData } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import Footer from '../../components/Footer/Footer.tsx';
import { replayDurableDocument } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayHistory } from '../history-replay.ts';
import { createInsertionAnchors, createLayerSource, getSortedLayersArray, issuedLayerNames } from '../layer-utils.ts';
import type { HistoryItem } from '../history-types.ts';
import type { LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { NEW_LAYER_ACTION, RENAME_LAYER_ACTION } from '../../util/constants.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../layer-renderer.ts')>()),
  drawLayersToCanvas: vi.fn(() => true),
}));

type ProbeValue = {
  getState: () => StoreData;
  layers: ReturnType<typeof useLayers>;
  toggle: (historyId: string) => Promise<void>;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  canvasRef: ReturnType<typeof useStore>[0]['canvasRef'];
};

const probeRef = { current: null as ProbeValue | null };

function Probe() {
  const [store] = useStore();
  const layers = useLayers();
  const { toggleDisabled, undo, redo } = useHistory();
  useLayoutEffect(() => {
    const { getCurrentState: getState, canvasRef } = store;
    probeRef.current = { getState, layers, toggle: toggleDisabled, undo, redo, canvasRef };
  });
  return null;
}

const SIZE = { width: 32, height: 24 };
const state = () => probeRef.current!.getState();
const activeId = () => state().activeLayerId!;
/** Bottom to top. */
const stack = () => getSortedLayersArray(state().layers).map((layer) => layer.id);
const places = () => getSortedLayersArray(state().layers).map((layer) => [layer.id, layer.name, layer.order]);

/** New Layer above `above`; without one the row records no anchor and the layer goes on top. */
function newLayer(above?: string) {
  act(() => {
    probeRef.current!.layers.createBlankLayer(
      { color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, ...SIZE } },
      false,
      above
    );
  });
  return activeId();
}

async function toggle(historyId: string) {
  await act(async () => {
    await probeRef.current!.toggle(historyId);
  });
}

const createRow = (layerId: string) =>
  state().history.find((entry) => entry.layerId === layerId && entry.actionName === NEW_LAYER_ACTION)!.id;

/** The same History read by the durable model, which must stack the layers as the store does. */
function durableStack() {
  const { history, historyIndex } = state();
  const converted = legacyHistoryToDurable(history, { documentId: 'anchor-parity' });
  expect(converted.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
  const replayed = replayDurableDocument(converted.document, converted.legacyCursorToDurableCursor[historyIndex]!);
  return Object.values(replayed.layers)
    .map(({ snapshot }) => snapshot)
    .sort((left, right) => left.order - right.order)
    .map((snapshot) => snapshot.id);
}

async function expectStackAfterToggling(target: string, expected: readonly string[]) {
  await toggle(createRow(target));
  expect(stack()).toEqual(expected);
  expect(durableStack()).toEqual(expected);
  expect(state().durableStatus).toBe('current');
}

const errors = vi.fn();
const replayFailures = () => errors.mock.calls.filter(([message]) => message === 'History replay is unavailable');
let base: string;
let a: string;
let b: string;

beforeEach(() => {
  errors.mockReset();
  vi.spyOn(console, 'error').mockImplementation(errors);
  render(
    <StoreProvider>
      <Probe />
      <Footer />
    </StoreProvider>
  );
  act(() => {
    probeRef.current!.layers.createBlankLayer({ color: '#ffffff', opacity: 1, isBedrock: true, size: SIZE }, true);
  });
  base = activeId();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('generated names when an independent creation is disabled', () => {
  beforeEach(() => {
    a = newLayer(base);
    b = newLayer(base);
  });

  it('keeps the surviving name, identity and history while its order adapts', async () => {
    const before = state();
    const name = before.layers[b]!.name;
    const oldOrder = before.layers[b]!.order;
    const historyIds = before.history.map((item) => item.id);
    const cursor = before.historyIndex;
    expect(name).not.toBe(before.layers[a]!.name);
    expect(before.history.find((item) => item.layerId === b)?.insertAfterLayerId).toBe(base);

    await toggle(createRow(a));

    expect(stack()).toEqual([base, b]);
    expect(activeId()).toBe(b);
    expect(state().history.map((item) => item.id)).toEqual(historyIds);
    expect(state().historyIndex).toBe(cursor);
    expect(state().history.find((item) => item.id === createRow(a))?.disabled).toBe(true);
    expect(state().layers[b]!.order).not.toBe(oldOrder);
    expect(state().layers[b]!.name).toBe(name);
  });

  it('keeps the accepted name in durable conversion of the filtered history', async () => {
    const acceptedName = state().layers[b]!.name;
    await toggle(createRow(a));
    const { history, historyIndex } = state();
    const converted = legacyHistoryToDurable(history, { documentId: 'generated-name-parity' });
    expect(converted.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
    const durable = replayDurableDocument(converted.document, converted.legacyCursorToDurableCursor[historyIndex]!);
    expect(durable.layers[b]?.snapshot.name).toBe(acceptedName);
  });

  it('restores both accepted names and places when the creation is switched on again', async () => {
    const before = places();
    const ids = state().history.map((item) => item.id);
    const cursor = state().historyIndex;
    await toggle(createRow(a));
    await toggle(createRow(a));
    expect(places()).toEqual(before);
    expect(state().history.map((item) => item.id)).toEqual(ids);
    expect(state().historyIndex).toBe(cursor);
    expect(state().history.find((item) => item.id === createRow(a))?.disabled).toBe(false);
  });

  it('preserves a user rename across the same toggle and repeated undo and redo', async () => {
    act(() => probeRef.current!.layers.updateLayer(b, { name: 'Portrait' }, RENAME_LAYER_ACTION));
    expect(state().layers[b]!.name).toBe('Portrait');
    await toggle(createRow(a));
    expect(state().layers[b]!.name).toBe('Portrait');
    for (let i = 0; i < 2; i += 1) {
      await act(async () => probeRef.current!.undo());
      expect(state().layers[b]!.name).not.toBe('Portrait');
      await act(async () => probeRef.current!.redo());
      expect(state().layers[b]!.name).toBe('Portrait');
    }
  });

  it('chooses a distinct generated name for a new layer after the toggle', async () => {
    await toggle(createRow(a));
    const survivor = state().layers[b]!.name;
    const next = newLayer(base);
    expect(next).not.toBe(b);
    expect(state().layers[next]!.name).not.toBe(survivor);
  });
});

describe('a new layer added while a creation is switched off', () => {
  const names = () => getSortedLayersArray(state().layers).map((layer) => layer.name);

  it.each([
    ['without an anchor', () => newLayer()],
    ['above the Background', () => newLayer(base)],
  ])('takes a name that creation never had, %s', async (_label, add) => {
    a = add();
    b = add();
    const issued = state().layers[b]!.name;
    await toggle(createRow(b));

    const c = add();
    const name = state().layers[c]!.name;
    expect(name).not.toBe(issued);
    expect(state().durableStatus).toBe('current');
    expect(state().durableDiagnostics.map((item) => item.code)).not.toContain('durable-append-mismatch');

    await toggle(createRow(b));

    expect(state().layers[b]!.name).toBe(issued);
    expect(state().layers[c]!.name).toBe(name);
    expect(new Set(names()).size).toBe(names().length);
  });

  it('may take the name of a creation that was undone, which History can no longer bring back', async () => {
    a = newLayer();
    const issued = state().layers[a]!.name;
    await act(async () => {
      await probeRef.current!.undo();
    });

    const next = newLayer();

    expect(state().layers[next]!.name).toBe(issued);
  });
});

describe('generated names from every creating command', () => {
  const raster = () => ({ ...SIZE, close: vi.fn() }) as unknown as ImageBitmap;
  const commands = () => probeRef.current!.layers;
  const durableName = (layerId: string) => {
    const { history, historyIndex } = state();
    const converted = legacyHistoryToDurable(history, { documentId: 'generated-name-commands' });
    expect(converted.diagnostics.filter((item) => item.severity === 'error')).toEqual([]);
    return replayDurableDocument(converted.document, converted.legacyCursorToDurableCursor[historyIndex]!).layers[
      layerId
    ]?.snapshot.name;
  };
  const shapeSource = (color: string) => ({
    args: { toolName: 'shape', figure: 'rectangle', alpha: 1, color, backgroundColor: null, lineWidth: 2 } as ToolArgs,
    pos: { x: 0, y: 0, ...SIZE },
  });

  const pasteRaster = async () => {
    await act(async () => {
      await commands().createLayerFromBitmap({ bitmap: raster(), name: 'Pasted.png', pos: { x: 0, y: 0, ...SIZE } });
    });
    return activeId();
  };
  const drawShape = async () => {
    act(() => {
      commands().createLayerFromTool(shapeSource('#000000'));
    });
    return activeId();
  };
  const fromBackground = async () => {
    await act(async () => {
      await commands().convertBedrockLayer(base);
    });
    return base;
  };
  const merge = async () => {
    probeRef.current!.canvasRef.current = document.createElement('canvas');
    await act(async () => {
      await commands().mergeAllLayers();
    });
    return activeId();
  };

  beforeEach(() => {
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async () => raster())
    );
    vi.spyOn(toolProcessors.shape, 'imageProcessor').mockReturnValue(() => [
      new OffscreenCanvas(SIZE.width, SIZE.height),
    ]);
    a = newLayer(base);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ['a pasted raster', pasteRaster],
    ['a shape', drawShape],
    ['Layer from Background', fromBackground],
    ['Merge', merge],
  ])('keeps the name of %s when an earlier creation is switched off', async (_label, make) => {
    const rows = state().history.length;
    const id = await make();
    expect(state().history).toHaveLength(rows + 1);
    const name = state().layers[id]!.name;

    await toggle(createRow(a));

    expect(state().layers[id]!.name).toBe(name);
    expect(durableName(id)).toBe(name);
  });

  const lastRow = () => state().history.at(-1)!.id;
  const durableAppendName = () => {
    const operation = state().durableDocument!.history.at(-1)!.operation;
    if (operation.kind === 'create-layer') return operation.layer.name;
    return operation.kind === 'merge-document' ? operation.result.name : undefined;
  };

  it.each([
    ['a pasted raster', pasteRaster],
    ['a shape', drawShape],
    ['Layer from Background', fromBackground],
    ['Merge', merge],
  ])('never gives %s the name of a switched-off creation', async (_label, make) => {
    const first = await make();
    const issued = state().layers[first]!.name;
    await toggle(lastRow());

    const second = await make();

    const name = state().layers[second]!.name;
    expect(name).not.toBe(issued);
    expect(durableAppendName()).toBe(name);
    expect(state().durableStatus).toBe('current');
    expect(state().durableDiagnostics.map((item) => item.code)).not.toContain('durable-append-mismatch');
  });

  it('never renames an edited shape to the name of a switched-off creation', async () => {
    const id = await drawShape();
    const other = await drawShape();
    const issued = state().layers[other]!.name;
    await toggle(lastRow());

    act(() => {
      commands().replaceLayerSource(id, { kind: 'tool', ...shapeSource('#ff0000') });
    });

    expect(state().layers[id]!.name).not.toBe(issued);
  });

  it('does not renumber a shape each time its source is edited', async () => {
    const id = await drawShape();
    const name = state().layers[id]!.name;

    for (const colour of ['#ff0000', '#00ff00', '#0000ff']) {
      act(() => {
        commands().replaceLayerSource(id, { kind: 'tool', ...shapeSource(colour) });
      });
    }

    expect(state().layers[id]!.name).toBe(name);
  });

  it('reserves the names an opened file came with', () => {
    const layers = { first: { name: 'Blank 2' }, second: { name: 'Sky' } } as unknown as LayersRecord;

    expect(issuedLayerNames([{ documentSource: { layers } }, { layerName: 'shape 3' }], 1)).toEqual([
      'Blank 2',
      'Sky',
      'shape 3',
    ]);
  });

  // The durable model's source edit carries no name, so only the store's replay is compared here.
  it('keeps the name a shape was given when its source was edited', async () => {
    // Two creations off: with one, the shape's own recorded name bumps a re-derived one to the same number.
    const second = newLayer();
    act(() => {
      commands().createLayerFromTool(shapeSource('#000000'));
    });
    const id = activeId();
    act(() => {
      commands().replaceLayerSource(id, { kind: 'tool', ...shapeSource('#ff0000') });
    });
    const name = state().layers[id]!.name;

    await toggle(createRow(a));
    await toggle(createRow(second));

    expect(state().layers[id]!.name).toBe(name);
  });
});

describe('switching off the creation a later layer was added above', () => {
  beforeEach(() => {
    a = newLayer(base);
    b = newLayer(a);
  });

  it('keeps the later layer, above what the missing one sat on', async () => {
    const recorded = state().history.map((entry) => entry.insertAfterLayerId);

    await expectStackAfterToggling(a, [base, b]);

    expect(replayFailures()).toEqual([]);
    expect(state().history.map((entry) => entry.insertAfterLayerId)).toEqual(recorded);
  });

  it('puts both back in their exact places when the row is switched on again', async () => {
    const before = places();
    await toggle(createRow(a));

    await toggle(createRow(a));

    expect(places()).toEqual(before);
    expect(durableStack()).toEqual([base, a, b]);
  });

  it('takes New Layer and Undo afterwards', async () => {
    await toggle(createRow(a));
    const next = newLayer(b);
    expect(stack()).toEqual([base, b, next]);
    expect(durableStack()).toEqual([base, b, next]);

    await act(async () => {
      await probeRef.current!.undo();
    });

    expect(stack()).toEqual([base, b]);
  });

  it('lets the later layer be switched off and on while the anchor stays off', async () => {
    await toggle(createRow(b));
    await expectStackAfterToggling(a, [base]);

    await expectStackAfterToggling(b, [base, b]);
  });
});

describe('a chain of three creations', () => {
  let c: string;

  beforeEach(() => {
    a = newLayer(base);
    b = newLayer(a);
    c = newLayer(b);
  });

  it('keeps the later layers in order without the first creation', async () => {
    await expectStackAfterToggling(a, [base, b, c]);
  });

  it('keeps the last layer above the first without the middle creation', async () => {
    await expectStackAfterToggling(b, [base, a, c]);
  });

  it('follows two switched-off creations down to the one that is there', async () => {
    const before = places();
    await toggle(createRow(a));
    await expectStackAfterToggling(b, [base, c]);

    await toggle(createRow(a));
    await toggle(createRow(b));

    expect(places()).toEqual(before);
  });
});

describe('two switched-off layers, each with a later one above it', () => {
  it.each([
    ['neither row records an anchor', false],
    ['only the first records one', true],
  ])('keeps the later layers in order when %s', async (_label, anchored) => {
    a = newLayer(anchored ? base : undefined);
    b = newLayer();
    const aboveA = newLayer(a);
    const aboveB = newLayer(b);
    expect(stack()).toEqual([base, a, aboveA, b, aboveB]);

    await toggle(createRow(a));
    await expectStackAfterToggling(b, [base, aboveA, aboveB]);
  });
});

describe('Layer from Background switched off along with the row that opened the Background', () => {
  const bitmap = Object.assign(document.createElement('canvas'), SIZE);
  const image = { kind: 'image' as const, bitmap, pos: { x: 0, y: 0, ...SIZE } };
  const blank = { kind: 'blank' as const, color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, ...SIZE } };
  const create = (id: string, layerId: string, extra: Partial<HistoryItem>): HistoryItem => ({
    id,
    layerId,
    actionName: NEW_LAYER_ACTION,
    ...extra,
  });
  const replay = (history: readonly HistoryItem[]) =>
    Object.values(
      replayHistory(history, history.length - 1, SIZE, {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      }).layers
    )
      .sort((left, right) => left.order - right.order)
      .map((layer) => layer.id);

  it('refuses a layer added above the Background instead of putting it on top', () => {
    expect(() =>
      replay([
        create('open', 'background', { disabled: true, layerSource: { ...image, isBedrock: true, size: SIZE } }),
        create('top', 'top', { layerSource: blank }),
        create('from', 'background', { disabled: true, layerSource: { ...image, fromBackground: true } }),
        create('later', 'later', { layerSource: blank, insertAfterLayerId: 'background' }),
      ])
    ).toThrow(/missing layer "background"/);
  });

  it('follows a switched-off layer down to the Background that Layer from Background brings back', () => {
    const history = [
      create('open', 'background', { disabled: true, layerSource: { ...image, isBedrock: true, size: SIZE } }),
      create('a', 'a', { disabled: true, layerSource: blank, insertAfterLayerId: 'background' }),
      create('from', 'background', { layerSource: { ...image, fromBackground: true } }),
      create('later', 'later', { layerSource: blank, insertAfterLayerId: 'a' }),
    ];
    const converted = legacyHistoryToDurable(history, { documentId: 'from-background' });

    expect(replay(history)).toEqual(['background', 'later']);
    expect(converted.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const durable = replayDurableDocument(converted.document, converted.document.history.length);
    expect(
      Object.values(durable.layers)
        .map(({ snapshot }) => snapshot)
        .sort((left, right) => left.order - right.order)
        .map((snapshot) => snapshot.id)
    ).toEqual(['background', 'later']);
  });
});

describe('what happened between the creation and the click', () => {
  it('keeps a layer inserted under the missing one underneath the later layer', async () => {
    a = newLayer(base);
    const inserted = newLayer(base);
    b = newLayer(a);
    expect(stack()).toEqual([base, inserted, a, b]);

    await expectStackAfterToggling(a, [base, inserted, b]);
  });

  it('leaves a moved later layer where it was moved', async () => {
    a = newLayer(base);
    b = newLayer(a);
    act(() => {
      probeRef.current!.layers.moveLayerAfter(b, base);
    });

    await expectStackAfterToggling(a, [base, b]);
  });

  it('keeps the later layer when its anchor was deleted afterwards', async () => {
    a = newLayer(base);
    b = newLayer(a);
    act(() => {
      probeRef.current!.layers.removeLayer(a);
    });

    await expectStackAfterToggling(a, [base, b]);
  });

  it('refuses, changing nothing, when the anchor was moved before the later layer was added above it', async () => {
    const c = newLayer(base);
    a = newLayer(c);
    act(() => {
      probeRef.current!.layers.moveLayerAfter(a, base);
    });
    b = newLayer(a);
    const { history, historyIndex } = state();
    const before = places();

    await toggle(createRow(a));

    expect(state().history).toBe(history);
    expect(places()).toEqual(before);
    expect(state().historyIndex).toBe(historyIndex);
    expect(replayFailures()).toHaveLength(1);
    expect(screen.getByTestId('footer-command-status')).toHaveTextContent(
      'History was not changed: a later layer would lose its place in the stack without that step.'
    );
  });

  it('drops that reason once something else is done', async () => {
    const c = newLayer(base);
    a = newLayer(c);
    act(() => {
      probeRef.current!.layers.moveLayerAfter(a, base);
    });
    b = newLayer(a);
    await toggle(createRow(a));

    newLayer(b);

    expect(screen.queryByTestId('footer-command-status')).not.toBeInTheDocument();
  });
});

describe('an anchor that no row created', () => {
  beforeEach(() => {
    a = newLayer(base);
    b = newLayer(a);
  });

  const orphaned = (): HistoryItem[] => [
    ...state().history.slice(0, 1),
    { ...state().history[2]!, insertAfterLayerId: 'never-created' },
  ];

  it('is refused by replay', () => {
    expect(() =>
      replayHistory(orphaned(), 1, SIZE, {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      })
    ).toThrow(/missing layer "never-created"/);
  });

  it('is reported as an error by the durable conversion', () => {
    const { diagnostics } = legacyHistoryToDurable(orphaned(), { documentId: 'orphaned-anchor' });

    expect(diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([
      expect.objectContaining({ message: expect.stringContaining('never-created') }),
    ]);
  });
});

// The rule in one line: switching creations off leaves the other layers in the order they had with every row on.
describe('every way of stacking four new layers, with every set of those rows switched off', () => {
  const blank = { kind: 'blank' as const, color: '#ffffff', opacity: 0, pos: { x: 0, y: 0, ...SIZE } };
  const row = (layerId: string, insertAfterLayerId?: string): HistoryItem => ({
    id: layerId,
    layerId,
    actionName: NEW_LAYER_ACTION,
    layerSource: blank,
    ...(insertAfterLayerId === undefined ? {} : { insertAfterLayerId }),
  });
  /** Each new layer records no anchor, or one of the layers already there. */
  const histories = ['a', 'b', 'c', 'd'].reduce<HistoryItem[][]>(
    (partial, layerId) =>
      partial.flatMap((history) =>
        [undefined, ...history.map((item) => item.layerId)].map((anchor) => [...history, row(layerId, anchor)])
      ),
    [[row('base')]]
  );
  const ordered = (layers: Record<string, { id: string; order: number }>) =>
    Object.values(layers)
      .sort((left, right) => left.order - right.order)
      .map((layer) => layer.id);
  const replay = (history: readonly HistoryItem[]) =>
    ordered(
      replayHistory(history, history.length - 1, SIZE, {
        createLayer: ({ layerId, layers, source, insertAfterLayerId }) =>
          createLayerSource({ layerId, layers, source, insertAfterLayerId }),
        applyRasterTool: (layer) => layer,
      }).layers
    );

  it('matches the all-on stack without them, in the legacy and the durable replay', () => {
    const wrong: string[] = [];
    let cases = 0;
    for (const history of histories) {
      const allOn = replay(history);
      for (let mask = 1; mask < 16; mask += 1) {
        const toggled = history.map((item, index) =>
          index > 0 && mask & (1 << (index - 1)) ? { ...item, disabled: true } : item
        );
        const expected = allOn.filter((id) => !toggled.find((item) => item.layerId === id)!.disabled).join();
        const converted = legacyHistoryToDurable(toggled, { documentId: 'exhaustive' });
        const durable = replayDurableDocument(converted.document, converted.document.history.length);
        const found = [
          replay(toggled).join(),
          ordered(
            Object.fromEntries(Object.values(durable.layers).map(({ snapshot }) => [snapshot.id, snapshot]))
          ).join(),
        ];
        cases += 1;
        if (found.some((value) => value !== expected)) {
          wrong.push(
            `${history.map((item) => item.insertAfterLayerId ?? '-').join(' ')} off ${mask}: ${found.join(' | ')}`
          );
        }
      }
    }

    expect(cases).toBe(1800);
    expect(wrong).toEqual([]);
  });
});

describe('createInsertionAnchors', () => {
  it('hands back an anchor whose switched-off creation had nothing under it', () => {
    const anchors = createInsertionAnchors();
    anchors.skip('first', undefined, []);

    expect(anchors.resolve('first', () => false)).toBe('first');
  });

  it('takes a creation without an anchor to have gone on top', () => {
    const anchors = createInsertionAnchors();
    anchors.skip('off', undefined, [
      ['high', 5],
      ['low', 1],
    ]);

    expect(anchors.resolve('off', (id) => id !== 'off')).toBe('high');
  });

  const has =
    (...present: string[]) =>
    (id: string) =>
      present.includes(id);
  const stackOf = (...present: string[]) => present.map((id, order) => [id, order] as const);

  it('keeps each link of a chain, so that a reorder of a lower one is still seen', () => {
    const anchors = createInsertionAnchors();
    anchors.skip('a', 'base', stackOf('base'));
    anchors.skip('b', 'a', stackOf('base'));
    expect(anchors.resolve('b', has('base'))).toBe('base');

    anchors.reordered('a', 'base');

    expect(anchors.resolve('b', has('base'))).toBe('b');
  });

  it('gives up a switched-off layer when the layer under it is moved', () => {
    const anchors = createInsertionAnchors();
    anchors.skip('a', 'base', stackOf('base', 'top'));

    anchors.reordered('base', 'top');

    expect(anchors.resolve('a', has('base', 'top'))).toBe('a');
  });

  it('forgets nothing when a create replaces a layer that stays', () => {
    const anchors = createInsertionAnchors();
    anchors.skip('background', undefined, [['background', 1]]);
    anchors.reordered('background');

    expect(anchors.resolve('background', (id) => id === 'background')).toBe('background');
  });
});
