/**
 * PEWORK-1198: updateLayer is the one writer of the five layer-property edits (opacity, fill opacity, blend mode,
 * lock, visibility) and of rename. This file drives it through the real provider and the real history planner, so what
 * is pinned is the observable result, not which helper made the decision:
 *
 *  - every patch shape the panels send is accepted, published once as the caller's own patch, applied to the live
 *    layer and replayed to the same value by the durable document (0 and 1 included: the slider ends);
 *  - every other shape is refused with no change at all: same layers object, same timeline, same durable document,
 *    same revision, no dirty flag, no redraw;
 *  - a patch is read once. An object whose reads disagree with each other publishes the value it was validated with;
 *  - a record that holds nothing, or an id that is not an own string key of the layers, is never written.
 *
 * Complements the writer tests in useLayer.history.test.tsx, which pin the same boundary through a mocked planner.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { LAYER_BLEND_MODES, type Layer, type LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  NEW_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
  REMOVE_ACTION,
  RENAME_LAYER_ACTION,
  SET_LAYER_BLEND_MODE_ACTION,
  SET_LAYER_FILL_OPACITY_ACTION,
  SET_LAYER_OPACITY_ACTION,
  SHOW_LAYER_ACTION,
  UNLOCK_LAYER_ACTION,
} from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';

vi.mock('../layer-renderer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../layer-renderer.ts')>();
  return { ...actual, drawLayersToCanvas: vi.fn(() => true) };
});

const SIZE = { width: 800, height: 600 };
type Variant = 'editable' | 'locked' | 'bedrock';
type Property = 'opacity' | 'fillOpacity' | 'blendMode' | 'locked' | 'visible' | 'name';

function documentLayer(id: string, order: number, isBedrock: boolean, extra: Partial<Layer> = {}): Layer {
  return {
    ...createMockLayer({ id, name: id, order, isBedrock, pos: { x: 0, y: 0, ...SIZE } }),
    source: {
      kind: 'blank',
      color: '#ffffff',
      opacity: 1,
      isBedrock,
      ...(isBedrock ? { size: { ...SIZE } } : { pos: { x: 0, y: 0, ...SIZE } }),
    },
    ...extra,
  } as Layer;
}

function useHarness() {
  const [store, dispatch] = useStore();
  return { store, dispatch, layers: useLayers() };
}

/** `target` is the layer under edit; `base` is the document's bedrock (or, for the bedrock variant, `target` is one too). */
function open(variant: Variant = 'editable') {
  const layers = {
    base: documentLayer('base', 0, true),
    target: documentLayer('target', 1, variant === 'bedrock', variant === 'locked' ? { locked: true } : {}),
  } as LayersRecord;
  const { result } = renderHook(useHarness, { wrapper: StoreProvider });
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-patch-boundary',
        history: [
          {
            id: 'baseline',
            actionName: OPEN_DOCUMENT_ACTION,
            layerId: 'base',
            documentSource: { layers, size: SIZE, frame: documentFrameFromSize(SIZE) },
          },
        ],
        historyIndex: 0,
        updates: { layers, totalSize: SIZE, documentFrame: documentFrameFromSize(SIZE), hasImage: true },
      },
    });
  });
  return result;
}

type Result = ReturnType<typeof open>;

function write(result: Result, id: unknown, patch: unknown, action: unknown) {
  act(() => result.current.layers.updateLayer(id as string, patch as Partial<Layer>, action as never));
}

function expectUntouched(result: Result, before: Result['current']['store'], draws: number) {
  const after = result.current.store;
  expect(after.layers).toBe(before.layers);
  expect(after.history).toBe(before.history);
  expect(after.historyIndex).toBe(before.historyIndex);
  expect(after.durableDocument).toBe(before.durableDocument);
  expect(after.documentRevision).toBe(before.documentRevision);
  expect(after.hasUnsavedChanges).toBe(before.hasUnsavedChanges);
  expect(vi.mocked(drawLayersToCanvas).mock.calls.length).toBe(draws);
}

function replayedProperty(result: Result, key: Property): unknown {
  const snapshot = replayDurableDocument(result.current.store.durableDocument!).layers.target?.snapshot;
  return (snapshot as Record<string, unknown> | undefined)?.[key];
}

beforeEach(() => {
  resetDocumentGestures();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  vi.restoreAllMocks();
});

const SLIDER_STEPS = [0, 0.01, 0.07, 0.29, 0.5, 0.57, 0.99, 1];

describe('the patches the panels send (PEWORK-1198)', () => {
  type Accepted = { label: string; action: string; key: Property; value: unknown; variant?: Variant };
  const accepted: Accepted[] = [
    ...SLIDER_STEPS.map((value) => ({
      label: `opacity ${value}`,
      action: SET_LAYER_OPACITY_ACTION,
      key: 'opacity' as const,
      value,
    })),
    ...SLIDER_STEPS.map((value) => ({
      label: `fill opacity ${value}`,
      action: SET_LAYER_FILL_OPACITY_ACTION,
      key: 'fillOpacity' as const,
      value,
    })),
    ...LAYER_BLEND_MODES.filter((mode) => mode.value !== 'source-over').map((mode) => ({
      label: `blend ${mode.value}`,
      action: SET_LAYER_BLEND_MODE_ACTION,
      key: 'blendMode' as const,
      value: mode.value,
    })),
    { label: 'lock', action: LOCK_LAYER_ACTION, key: 'locked', value: true },
    { label: 'unlock a locked layer', action: UNLOCK_LAYER_ACTION, key: 'locked', value: false, variant: 'locked' },
    { label: 'hide', action: HIDE_LAYER_ACTION, key: 'visible', value: false },
    { label: 'hide a locked layer', action: HIDE_LAYER_ACTION, key: 'visible', value: false, variant: 'locked' },
    { label: 'show', action: SHOW_LAYER_ACTION, key: 'visible', value: true },
    ...['Renamed', 'a', 'x'.repeat(300), 'ünï ✓', '__proto__', ' padded ', ''].map((name) => ({
      label: `rename ${JSON.stringify(name).slice(0, 16)}`,
      action: RENAME_LAYER_ACTION,
      key: 'name' as const,
      value: name,
    })),
    {
      label: 'rename a locked layer',
      action: RENAME_LAYER_ACTION,
      key: 'name',
      value: 'Still renamable',
      variant: 'locked',
    },
  ];

  it.each(accepted)(
    'publishes $label once, as the caller patch, and replays to the same value',
    ({ action, key, value, variant }) => {
      const result = open(variant ?? 'editable');
      const before = result.current.store;
      const patch = { [key]: value };
      write(result, 'target', patch, action);

      const after = result.current.store;
      expect(after.history).toHaveLength(before.history.length + 1);
      const entry = after.history.at(-1)!;
      expect(entry.actionName).toBe(action);
      expect(entry.layerId).toBe('target');
      expect(entry.args).toEqual(patch);
      expect(Object.keys(entry.args as object)).toEqual([key]);
      expect((after.layers.target as unknown as Record<string, unknown>)[key]).toBe(value);
      // Nothing else on the layer moved.
      const { [key]: _written, ...restBefore } = before.layers.target as unknown as Record<string, unknown>;
      const { [key]: _writtenAfter, ...restAfter } = after.layers.target as unknown as Record<string, unknown>;
      expect(restAfter).toEqual(restBefore);
      expect(after.layers.base).toBe(before.layers.base);
      expect(after.hasUnsavedChanges).toBe(true);
      expect(replayedProperty(result, key)).toBe(value);
      expect(after.durableDocument!.history).toHaveLength(1);
    }
  );
});

describe('everything else is refused without a trace (PEWORK-1198)', () => {
  type Refused = { label: string; action: string; patch: () => unknown; variant?: Variant };
  const own = (descriptor: PropertyDescriptor, key: string, extra: Record<string, unknown> = {}) =>
    Object.defineProperties({ ...extra }, { [key]: descriptor });
  const refused: Refused[] = [
    // Out-of-range and non-numeric opacity, both properties, both ends of the range.
    ...(['opacity', 'fillOpacity'] as const).flatMap((key) => {
      const action = key === 'opacity' ? SET_LAYER_OPACITY_ACTION : SET_LAYER_FILL_OPACITY_ACTION;
      return [
        ['NaN', NaN],
        ['Infinity', Infinity],
        ['-Infinity', -Infinity],
        ['-0.1', -0.1],
        ['-Number.MIN_VALUE', -Number.MIN_VALUE],
        ['1.0000001', 1.0000001],
        ['2', 2],
        ['"0.5"', '0.5'],
        ['null', null],
        ['undefined', undefined],
        ['true', true],
        ['{}', {}],
      ].map(([name, value]) => ({ label: `${key} ${name as string}`, action, patch: () => ({ [key]: value }) }));
    }),
    {
      label: 'blend mode outside the list',
      action: SET_LAYER_BLEND_MODE_ACTION,
      patch: () => ({ blendMode: 'bogus' }),
    },
    { label: 'blend mode 42', action: SET_LAYER_BLEND_MODE_ACTION, patch: () => ({ blendMode: 42 }) },
    { label: 'blend mode null', action: SET_LAYER_BLEND_MODE_ACTION, patch: () => ({ blendMode: null }) },
    { label: 'lock with false', action: LOCK_LAYER_ACTION, patch: () => ({ locked: false }) },
    { label: 'lock with 1', action: LOCK_LAYER_ACTION, patch: () => ({ locked: 1 }) },
    { label: 'unlock with true', action: UNLOCK_LAYER_ACTION, patch: () => ({ locked: true }), variant: 'locked' },
    { label: 'hide with true', action: HIDE_LAYER_ACTION, patch: () => ({ visible: true }) },
    { label: 'show with false', action: SHOW_LAYER_ACTION, patch: () => ({ visible: false }) },
    // A patch that is not one own, enumerable data property under the action's key.
    {
      label: 'opacity plus an unknown field',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => ({ opacity: 0.5, zzz: 1 }),
    },
    { label: 'opacity plus an id', action: SET_LAYER_OPACITY_ACTION, patch: () => ({ opacity: 0.5, id: 'other' }) },
    {
      label: 'opacity plus a position',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => ({ opacity: 0.5, pos: { x: 5, y: 5, width: 1, height: 1 } }),
    },
    {
      label: 'opacity plus a symbol key',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => ({ opacity: 0.5, [Symbol('extra')]: 1 }),
    },
    { label: 'a name under the opacity action', action: SET_LAYER_OPACITY_ACTION, patch: () => ({ name: 'x' }) },
    { label: 'an opacity under the rename action', action: RENAME_LAYER_ACTION, patch: () => ({ opacity: 0.5 }) },
    { label: 'inherited opacity', action: SET_LAYER_OPACITY_ACTION, patch: () => Object.create({ opacity: 0.5 }) },
    {
      label: 'non-enumerable opacity',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => own({ value: 0.5, enumerable: false }, 'opacity'),
    },
    {
      label: 'opacity behind a getter',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => own({ get: () => 0.5, enumerable: true }, 'opacity'),
    },
    {
      label: 'getter that agrees once and then lies',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => {
        let reads = 0;
        return own({ get: () => (reads++ === 0 ? 0.5 : 2), enumerable: true }, 'opacity');
      },
    },
    // Rename without a readable name of its own.
    { label: 'rename with an empty patch', action: RENAME_LAYER_ACTION, patch: () => ({}) },
    { label: 'rename with only another property', action: RENAME_LAYER_ACTION, patch: () => ({ visible: false }) },
    { label: 'rename with only a symbol key', action: RENAME_LAYER_ACTION, patch: () => ({ [Symbol('name')]: 'x' }) },
    {
      label: 'rename with a symbol key next to the name',
      action: RENAME_LAYER_ACTION,
      patch: () => ({ name: 'R', [Symbol('extra')]: 1 }),
    },
    {
      label: 'rename with the name behind a getter',
      action: RENAME_LAYER_ACTION,
      patch: () => own({ get: () => 'R', enumerable: true }, 'name'),
    },
    {
      label: 'rename with the name non-enumerable',
      action: RENAME_LAYER_ACTION,
      patch: () => own({ value: 'R', enumerable: false }, 'name'),
    },
    { label: 'rename with an inherited name', action: RENAME_LAYER_ACTION, patch: () => Object.create({ name: 'R' }) },
    // Not a patch at all.
    ...(
      [
        ['null', null],
        ['undefined', undefined],
        ['an array', ['opacity', 0.5]],
        ['a string', 'opacity'],
        ['a number', 0.5],
        ['a function', () => ({ opacity: 0.5 })],
      ] as const
    ).flatMap(([name, value]) => [
      { label: `${name} as an opacity patch`, action: SET_LAYER_OPACITY_ACTION, patch: () => value },
      { label: `${name} as a rename patch`, action: RENAME_LAYER_ACTION, patch: () => value },
    ]),
    {
      label: 'a revoked proxy',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => {
        const { proxy, revoke } = Proxy.revocable({ opacity: 0.5 }, {});
        revoke();
        return proxy;
      },
    },
    {
      label: 'a revoked proxy as a rename patch',
      action: RENAME_LAYER_ACTION,
      patch: () => {
        const { proxy, revoke } = Proxy.revocable({ name: 'R' }, {});
        revoke();
        return proxy;
      },
    },
    // Actions that are not layer-property edits, with a patch that would be a fine rename.
    { label: 'the new-layer action', action: NEW_LAYER_ACTION, patch: () => ({ name: 'x' }) },
    { label: 'the remove action', action: REMOVE_ACTION, patch: () => ({ name: 'x' }) },
    { label: 'an unknown action', action: 'Bogus Action', patch: () => ({ name: 'x' }) },
    { label: 'no action', action: undefined as unknown as string, patch: () => ({ name: 'x' }) },
    // Layers that may not take the edit.
    ...[0.5, 0].map((value) => ({
      label: `opacity ${value} on a locked layer`,
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => ({ opacity: value }),
      variant: 'locked' as const,
    })),
    {
      label: 'fill opacity on a locked layer',
      action: SET_LAYER_FILL_OPACITY_ACTION,
      patch: () => ({ fillOpacity: 0.5 }),
      variant: 'locked',
    },
    {
      label: 'blend mode on a locked layer',
      action: SET_LAYER_BLEND_MODE_ACTION,
      patch: () => ({ blendMode: 'multiply' }),
      variant: 'locked',
    },
    {
      label: 'opacity on the bedrock',
      action: SET_LAYER_OPACITY_ACTION,
      patch: () => ({ opacity: 0.5 }),
      variant: 'bedrock',
    },
    {
      label: 'fill opacity on the bedrock',
      action: SET_LAYER_FILL_OPACITY_ACTION,
      patch: () => ({ fillOpacity: 0.5 }),
      variant: 'bedrock',
    },
    {
      label: 'blend mode on the bedrock',
      action: SET_LAYER_BLEND_MODE_ACTION,
      patch: () => ({ blendMode: 'multiply' }),
      variant: 'bedrock',
    },
    { label: 'lock on the bedrock', action: LOCK_LAYER_ACTION, patch: () => ({ locked: true }), variant: 'bedrock' },
    {
      label: 'unlock on the bedrock',
      action: UNLOCK_LAYER_ACTION,
      patch: () => ({ locked: false }),
      variant: 'bedrock',
    },
  ];

  it.each(refused)('refuses $label', ({ action, patch, variant }) => {
    const result = open(variant ?? 'editable');
    const before = result.current.store;
    const draws = vi.mocked(drawLayersToCanvas).mock.calls.length;
    write(result, 'target', patch(), action);
    expectUntouched(result, before, draws);
  });

  it('refuses ids that are not an own string key of the layers', () => {
    const result = open();
    const before = result.current.store;
    const draws = vi.mocked(drawLayersToCanvas).mock.calls.length;
    for (const id of [
      'constructor',
      '__proto__',
      'toString',
      'hasOwnProperty',
      'missing',
      '',
      'Target',
      1,
      null,
      undefined,
      {},
      ['target'],
      new String('target'),
      Symbol('target'),
    ]) {
      write(result, id, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION);
      write(result, id, { name: 'Renamed' }, RENAME_LAYER_ACTION);
    }
    expectUntouched(result, before, draws);
  });

  it('refuses a key whose record holds nothing, for a rename as for an opacity', () => {
    const result = open();
    act(() => {
      result.current.dispatch({
        type: 'BATCH_UPDATES',
        payload: { layers: { ...result.current.store.layers, ghost: undefined as unknown as Layer } },
      });
    });
    const before = result.current.store;
    const draws = vi.mocked(drawLayersToCanvas).mock.calls.length;
    write(result, 'ghost', { name: 'Renamed' }, RENAME_LAYER_ACTION);
    write(result, 'ghost', { visible: false }, HIDE_LAYER_ACTION);
    write(result, 'ghost', { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION);
    expectUntouched(result, before, draws);
    expect(Object.keys(result.current.store.layers)).toEqual(['base', 'target', 'ghost']);
    expect(result.current.store.layers.ghost).toBeUndefined();
  });
});

describe('a patch is read once (PEWORK-1198)', () => {
  // A proxy whose own property reads as `valid` through the descriptor and as `lie` through every later read.
  const liar = (key: string, valid: unknown, lie: unknown) => new Proxy({ [key]: valid }, { get: () => lie });

  const cases: Array<{
    label: string;
    action: string;
    key: Property;
    valid: unknown;
    lie: unknown;
    variant?: Variant;
  }> = [
    { label: 'opacity', action: SET_LAYER_OPACITY_ACTION, key: 'opacity', valid: 0.5, lie: 2 },
    { label: 'fill opacity', action: SET_LAYER_FILL_OPACITY_ACTION, key: 'fillOpacity', valid: 0.5, lie: 7 },
    { label: 'blend mode', action: SET_LAYER_BLEND_MODE_ACTION, key: 'blendMode', valid: 'multiply', lie: 'bogus' },
    { label: 'visibility', action: HIDE_LAYER_ACTION, key: 'visible', valid: false, lie: true },
    { label: 'lock', action: LOCK_LAYER_ACTION, key: 'locked', valid: true, lie: false },
    { label: 'rename', action: RENAME_LAYER_ACTION, key: 'name', valid: 'Renamed', lie: 'Evil' },
  ];

  it.each(cases)(
    'publishes the validated $label value when the get trap disagrees with the descriptor',
    ({ action, key, valid, lie, variant }) => {
      const result = open(variant ?? 'editable');
      write(result, 'target', liar(key, valid, lie), action);
      const after = result.current.store;
      expect(after.history.at(-1)?.actionName).toBe(action);
      expect(after.history.at(-1)?.args).toEqual({ [key]: valid });
      expect((after.layers.target as unknown as Record<string, unknown>)[key]).toBe(valid);
      expect(replayedProperty(result, key)).toBe(valid);
    }
  );

  it('reads the descriptor and the key list a bounded number of times', () => {
    const result = open();
    const reads = { descriptor: 0, keys: 0, get: 0 };
    const patch = new Proxy(
      { opacity: 0.5 },
      {
        getOwnPropertyDescriptor: (target, key) => {
          reads.descriptor += 1;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        ownKeys: (target) => {
          reads.keys += 1;
          return Reflect.ownKeys(target);
        },
        get: (target, key) => {
          reads.get += 1;
          return Reflect.get(target, key);
        },
      }
    );
    write(result, 'target', patch, SET_LAYER_OPACITY_ACTION);
    expect(result.current.store.layers.target!.opacity).toBe(0.5);
    // The snapshot is taken once; nothing downstream goes back to the caller's object.
    expect(reads.keys).toBe(1);
    expect(reads.descriptor).toBe(1);
    expect(reads.get).toBe(0);
  });

  it('renames past an accessor next to the name without calling it, and keeps only readable fields', () => {
    const result = open();
    const getter = vi.fn(() => 99);
    const patch = Object.defineProperty({ name: 'Renamed' }, 'order', { get: getter, enumerable: true });
    write(result, 'target', patch, RENAME_LAYER_ACTION);
    const after = result.current.store;
    expect(getter).not.toHaveBeenCalled();
    expect(after.layers.target!.name).toBe('Renamed');
    expect(after.layers.target!.order).toBe(1);
    expect(Object.keys(after.history.at(-1)!.args as object)).toEqual(['name']);
    expect(replayedProperty(result, 'name')).toBe('Renamed');
  });

  it('copies an own "__proto__" key as data and does not let it become a prototype', () => {
    const result = open();
    const patch = JSON.parse('{"name":"Renamed","__proto__":{"opacity":0.1}}');
    expect(Object.keys(patch)).toEqual(['name', '__proto__']);
    write(result, 'target', patch, RENAME_LAYER_ACTION);
    const after = result.current.store;
    expect(after.layers.target!.name).toBe('Renamed');
    expect(after.layers.target!.opacity).toBe(1);
    const args = after.history.at(-1)!.args as object;
    expect(Object.getPrototypeOf(args)).toBe(Object.prototype);
    expect(Object.keys(args)).toEqual(['name', '__proto__']);
    expect(({} as { opacity?: number }).opacity).toBeUndefined();
  });
});
