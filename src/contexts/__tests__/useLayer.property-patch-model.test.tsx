/**
 * The layer property writer against an independent model, through the real provider, the real history planner and a
 * planner that fails, refuses or answers nothing (PEWORK-1198).
 *
 * The model says what a patch has to be to be taken (own enumerable data properties only, the named one among them,
 * extras only on a rename and only as plain string-keyed data, the value valid for the action, the layer editable for
 * the action) and what a taken patch does: exactly the named property reaches the live layer, once, with the value the
 * patch was validated with, on every planner path, and Undo and Redo walk it back and forth. A refused patch changes
 * nothing at all.
 *
 * Set UPDATE_LAYER_MODEL_EXTRA to a number of extra random scenarios for a longer run.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreProvider, useStore } from '../StoreContext.tsx';
import { useLayers } from '../useLayer.ts';
import { useHistory } from '../useHistory.ts';
import { planHistoryAppend } from '../history-append.ts';
import { drawLayersToCanvas } from '../layer-renderer.ts';
import { LAYER_BLEND_MODES, type Layer, type LayersRecord } from '../layer-types.ts';
import { documentFrameFromSize } from '../document-frame.ts';
import { resetDocumentGestures } from '../../hooks/document-gesture.ts';
import {
  HIDE_LAYER_ACTION,
  LOCK_LAYER_ACTION,
  OPEN_DOCUMENT_ACTION,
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
vi.mock('../history-append.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-append.ts')>();
  return { ...actual, planHistoryAppend: vi.fn(actual.planHistoryAppend) };
});

const EXTRA_SCENARIOS = Number(process.env.UPDATE_LAYER_MODEL_EXTRA ?? '0');
const SIZE = { width: 800, height: 600 };
const MOVED = { x: 99, y: 99, width: 1, height: 1 };

type Variant = 'editable' | 'locked' | 'bedrock';
type Planner = 'real' | 'throws' | 'nothing';
type Property = 'opacity' | 'fillOpacity' | 'blendMode' | 'locked' | 'visible' | 'name';

const ACTIONS: ReadonlyArray<{ action: string; key: Property }> = [
  { action: SET_LAYER_OPACITY_ACTION, key: 'opacity' },
  { action: SET_LAYER_FILL_OPACITY_ACTION, key: 'fillOpacity' },
  { action: SET_LAYER_BLEND_MODE_ACTION, key: 'blendMode' },
  { action: LOCK_LAYER_ACTION, key: 'locked' },
  { action: UNLOCK_LAYER_ACTION, key: 'locked' },
  { action: HIDE_LAYER_ACTION, key: 'visible' },
  { action: SHOW_LAYER_ACTION, key: 'visible' },
  { action: RENAME_LAYER_ACTION, key: 'name' },
];

function seeded(seed: number) {
  let state = (seed * 2654435761 + 29) >>> 0 || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { pick: <T,>(items: readonly T[]): T => items[Math.floor(next() * items.length)]! };
}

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

function open(variant: Variant) {
  const layers = {
    base: documentLayer('base', 0, true),
    target: documentLayer('target', 1, variant === 'bedrock', variant === 'locked' ? { locked: true } : {}),
  } as LayersRecord;
  const { result } = renderHook(
    () => {
      const [store, dispatch] = useStore();
      return { store, dispatch, layers: useLayers(), history: useHistory() };
    },
    { wrapper: StoreProvider }
  );
  act(() => {
    result.current.store.canvasRef.current = document.createElement('canvas');
    result.current.store.toolOverlayRef.current = document.createElement('canvas');
    result.current.store.previewLayers.current = {};
    result.current.dispatch({
      type: 'REPLACE_DOCUMENT',
      payload: {
        documentId: 'doc-patch-model',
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

type Klass =
  | 'plain'
  | 'frozen'
  | 'bad value'
  | 'extra data'
  | 'extra symbol'
  | 'extra accessor'
  | 'extra hidden'
  | 'accessor'
  | 'accessor that lies'
  | 'proxy that lies'
  | 'inherited'
  | 'hidden'
  | 'other key'
  | 'null'
  | 'revoked';
const KLASSES: readonly Klass[] = [
  'plain',
  'plain',
  'frozen',
  'bad value',
  'extra data',
  'extra data',
  'extra symbol',
  'extra accessor',
  'extra hidden',
  'accessor',
  'accessor that lies',
  'proxy that lies',
  'inherited',
  'hidden',
  'other key',
  'null',
  'revoked',
];

const GOOD: Record<string, readonly unknown[]> = {
  [SET_LAYER_OPACITY_ACTION]: [0, 0.07, 0.5, 0.99, 1],
  [SET_LAYER_FILL_OPACITY_ACTION]: [0, 0.29, 0.57, 1],
  [SET_LAYER_BLEND_MODE_ACTION]: LAYER_BLEND_MODES.filter((mode) => mode.value !== 'source-over').map(
    (mode) => mode.value
  ),
  [LOCK_LAYER_ACTION]: [true],
  [UNLOCK_LAYER_ACTION]: [false],
  [HIDE_LAYER_ACTION]: [false],
  [SHOW_LAYER_ACTION]: [true],
  [RENAME_LAYER_ACTION]: ['Renamed', ' padded ', '', 'ünï ✓'],
};
const BAD: Record<string, readonly unknown[]> = {
  [SET_LAYER_OPACITY_ACTION]: [NaN, Infinity, -0.1, 1.5, '0.5', null, undefined, true],
  [SET_LAYER_FILL_OPACITY_ACTION]: [NaN, -Number.MIN_VALUE, 1.0000001, '1', null, undefined],
  [SET_LAYER_BLEND_MODE_ACTION]: ['bogus', 42, null, undefined],
  [LOCK_LAYER_ACTION]: [false, 1, 'true', null],
  [UNLOCK_LAYER_ACTION]: [true, 0, null],
  [HIDE_LAYER_ACTION]: [true, 0, null],
  [SHOW_LAYER_ACTION]: [false, 1, 'yes'],
  // A rename takes any value: the durable boundary cannot read a non-string and the live layer takes it as it always did.
  [RENAME_LAYER_ACTION]: [42, null, undefined, true],
};

const validFor = (action: string, value: unknown): boolean => {
  switch (action) {
    case SET_LAYER_OPACITY_ACTION:
    case SET_LAYER_FILL_OPACITY_ACTION:
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
    case SET_LAYER_BLEND_MODE_ACTION:
      return LAYER_BLEND_MODES.some((mode) => mode.value === value);
    case LOCK_LAYER_ACTION:
    case SHOW_LAYER_ACTION:
      return value === true;
    case UNLOCK_LAYER_ACTION:
    case HIDE_LAYER_ACTION:
      return value === false;
    default:
      return true;
  }
};

type Built = { patch: unknown; counters: { accessorCalls: number; lieReads: number } };

function build(klass: Klass, key: Property, good: unknown, bad: unknown): Built {
  const counters = { accessorCalls: 0, lieReads: 0 };
  const own = (extra: PropertyDescriptorMap) => Object.defineProperties({}, extra);
  switch (klass) {
    case 'plain':
      return { patch: { [key]: good }, counters };
    case 'frozen':
      return { patch: Object.freeze({ [key]: good }), counters };
    case 'bad value':
      return { patch: { [key]: bad }, counters };
    case 'extra data':
      return { patch: { [key]: good, pos: MOVED, order: 9, visible: false, opacity: 0.25 }, counters };
    case 'extra symbol':
      return { patch: { [key]: good, [Symbol('extra')]: 1 }, counters };
    case 'extra accessor':
      return {
        patch: Object.defineProperties(
          { [key]: good },
          { order: { get: () => ((counters.accessorCalls += 1), 99), enumerable: true } }
        ),
        counters,
      };
    case 'extra hidden':
      return { patch: Object.defineProperties({ [key]: good }, { order: { value: 99, enumerable: false } }), counters };
    case 'accessor':
      return {
        patch: own({ [key]: { get: () => ((counters.accessorCalls += 1), good), enumerable: true } }),
        counters,
      };
    case 'accessor that lies': {
      let reads = 0;
      return {
        patch: own({
          [key]: { get: () => ((counters.accessorCalls += 1), reads++ === 0 ? good : bad), enumerable: true },
        }),
        counters,
      };
    }
    case 'proxy that lies':
      return {
        patch: new Proxy({ [key]: good }, { get: () => ((counters.lieReads += 1), bad) }),
        counters,
      };
    case 'inherited':
      return { patch: Object.create({ [key]: good }), counters };
    case 'hidden':
      return { patch: own({ [key]: { value: good, enumerable: false } }), counters };
    case 'other key':
      return { patch: { zzz: good }, counters };
    case 'null':
      return { patch: null, counters };
    case 'revoked': {
      const { proxy, revoke } = Proxy.revocable({ [key]: good }, {});
      revoke();
      return { patch: proxy, counters };
    }
  }
}

/** Whether the writer has to take the patch, from the contract alone. */
function modelTakes(klass: Klass, action: string, value: unknown, variant: Variant): boolean {
  const rename = action === RENAME_LAYER_ACTION;
  if (['accessor', 'accessor that lies', 'inherited', 'hidden', 'other key', 'null', 'revoked'].includes(klass))
    return false;
  if (klass === 'extra symbol' && rename) return false;
  if (
    !rename &&
    (klass === 'extra data' || klass === 'extra symbol' || klass === 'extra accessor' || klass === 'extra hidden')
  )
    return false;
  if (!validFor(action, value)) return false;
  const locked = variant !== 'editable';
  if (locked && [SET_LAYER_OPACITY_ACTION, SET_LAYER_FILL_OPACITY_ACTION, SET_LAYER_BLEND_MODE_ACTION].includes(action))
    return false;
  if (variant === 'bedrock' && (action === LOCK_LAYER_ACTION || action === UNLOCK_LAYER_ACTION)) return false;
  return true;
}

const layerOf = (result: ReturnType<typeof open>) =>
  result.current.store.layers.target as unknown as Record<string, unknown>;

/** The fields of a layer a property edit must not move; replay rebuilds objects, so they are compared by value. */
const FIELDS = [
  'name',
  'opacity',
  'fillOpacity',
  'blendMode',
  'visible',
  'locked',
  'order',
  'isBedrock',
  'pos',
] as const;
const viewOf = (layer: Record<string, unknown>, leave: string) =>
  JSON.stringify(FIELDS.filter((field) => field !== leave).map((field) => [field, layer[field] ?? null]));

beforeEach(() => {
  resetDocumentGestures();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  resetDocumentGestures();
  vi.mocked(planHistoryAppend).mockReset();
  vi.restoreAllMocks();
});

type Scenario = {
  label: string;
  action: string;
  key: Property;
  variant: Variant;
  klass: Klass;
  planner: Planner;
  good: unknown;
  bad: unknown;
};

const tally = { taken: 0, refused: 0, fallbacks: 0 };

async function exercise(reports: string[], scenario: Scenario): Promise<void> {
  const { label, action, key, variant, klass, planner, good, bad } = scenario;
  const real = (await vi.importActual<typeof import('../history-append.ts')>('../history-append.ts')).planHistoryAppend;
  vi.mocked(planHistoryAppend).mockImplementation(
    planner === 'real'
      ? real
      : planner === 'throws'
        ? () => {
            throw new Error('planner unavailable');
          }
        : ((() => undefined) as never)
  );
  const result = open(variant);
  const before = result.current.store;
  const draws = vi.mocked(drawLayersToCanvas).mock.calls.length;
  const { patch, counters } = build(klass, key, good, bad);
  // What the contract says the writer takes: for a proxy that lies the value is the one the descriptor holds.
  const value = klass === 'bad value' ? bad : good;
  const takes = modelTakes(klass === 'proxy that lies' ? 'plain' : klass, action, value, variant);
  act(() => result.current.layers.updateLayer('target', patch as Partial<Layer>, action as never));
  const after = result.current.store;
  if (!takes) {
    tally.refused += 1;
    if (after.layers !== before.layers) reports.push(`${label}: layers changed`);
    if (after.history !== before.history) reports.push(`${label}: history changed`);
    if (after.durableDocument !== before.durableDocument) reports.push(`${label}: durable document changed`);
    if (after.documentRevision !== before.documentRevision) reports.push(`${label}: revision changed`);
    if (after.hasUnsavedChanges !== before.hasUnsavedChanges) reports.push(`${label}: dirty flag changed`);
    if (vi.mocked(drawLayersToCanvas).mock.calls.length !== draws) reports.push(`${label}: redrawn`);
    if (counters.accessorCalls > 0) reports.push(`${label}: an accessor of the caller was called`);
    return;
  }
  tally.taken += 1;
  if (planner !== 'real') tally.fallbacks += 1;
  const was = { ...(before.layers.target as unknown as Record<string, unknown>) };
  const rest = viewOf(was, key);
  const now = layerOf(result);
  if (!Object.is(now[key], value)) reports.push(`${label}: ${key} is ${String(now[key])}, not ${String(value)}`);
  if (viewOf(now, key) !== rest) reports.push(`${label}: another field changed on the live layer`);
  const fieldsOf = (layer: Record<string, unknown>) =>
    Object.keys(layer)
      .filter((field) => field !== key)
      .sort()
      .join();
  if (fieldsOf(now) !== fieldsOf(was)) reports.push(`${label}: the live layer's fields changed`);
  if (after.history.length !== before.history.length + 1) reports.push(`${label}: ${after.history.length} entries`);
  const entry = after.history.at(-1)!;
  if (entry.actionName !== action || entry.layerId !== 'target') reports.push(`${label}: wrong entry`);
  if (!Object.is((entry.args as Record<string, unknown>)[key], value))
    reports.push(`${label}: the entry holds another value`);
  if (after.hasUnsavedChanges !== true) reports.push(`${label}: not marked as changed`);
  if (counters.accessorCalls > 0) reports.push(`${label}: an accessor of the caller was called`);
  if (counters.lieReads > 0) reports.push(`${label}: the caller's object was read again (${counters.lieReads})`);
  await act(async () => {
    await result.current.history.undo();
  });
  if (!Object.is(layerOf(result)[key], was[key])) reports.push(`${label}: undo left ${String(layerOf(result)[key])}`);
  await act(async () => {
    await result.current.history.redo();
  });
  if (!Object.is(layerOf(result)[key], value)) reports.push(`${label}: redo left ${String(layerOf(result)[key])}`);
  if (viewOf(layerOf(result), key) !== rest) reports.push(`${label}: another field changed by Undo and Redo`);
}

const UNIQUE_KLASSES = [...new Set(KLASSES)];
const VARIANTS: readonly Variant[] = ['editable', 'locked', 'bedrock'];
const PLANNERS: readonly Planner[] = ['real', 'real', 'throws', 'nothing'];

describe('the layer property writer against its model', () => {
  beforeEach(() => {
    tally.taken = 0;
    tally.refused = 0;
    tally.fallbacks = 0;
  });

  it('takes what the model takes, writes only the named property with the value it checked, and walks it through Undo and Redo', async () => {
    const reports: string[] = [];
    let seed = 0;
    // Every action against every kind of patch on every kind of layer once, then random mixes for a longer run.
    for (const { action, key } of ACTIONS) {
      for (const klass of UNIQUE_KLASSES) {
        for (const variant of VARIANTS) {
          seed += 1;
          const r = seeded(seed);
          const planner = r.pick(PLANNERS);
          const good = r.pick(GOOD[action]!);
          const bad = r.pick(BAD[action]!);
          await exercise(reports, {
            label: `seed ${seed}: ${action} on ${variant} as ${klass}, planner ${planner}`,
            action,
            key,
            variant,
            klass,
            planner,
            good,
            bad,
          });
        }
      }
    }
    const crossProduct = seed;
    for (seed += 1; seed <= crossProduct + EXTRA_SCENARIOS; seed++) {
      const r = seeded(seed);
      const { action, key } = r.pick(ACTIONS);
      const variant = r.pick(['editable', 'editable', 'locked', 'bedrock'] as const);
      const klass = r.pick(KLASSES);
      const planner = r.pick(PLANNERS);
      const good = r.pick(GOOD[action]!);
      const bad = r.pick(BAD[action]!);
      await exercise(reports, {
        label: `seed ${seed}: ${action} on ${variant} as ${klass}, planner ${planner}`,
        action,
        key,
        variant,
        klass,
        planner,
        good,
        bad,
      });
    }
    expect(reports).toEqual([]);
    expect(crossProduct).toBe(ACTIONS.length * UNIQUE_KLASSES.length * VARIANTS.length);
    expect(tally.taken).toBeGreaterThan(crossProduct / 8);
    expect(tally.refused).toBeGreaterThan(crossProduct / 2);
    expect(tally.fallbacks).toBeGreaterThan(crossProduct / 40);
  }, 120000);

  it('takes every value at the edge of each action and refuses every value just past it', async () => {
    const reports: string[] = [];
    for (const { action, key } of ACTIONS) {
      const good = GOOD[action]!;
      const bad = BAD[action]!;
      for (const [index, value] of good.entries()) {
        await exercise(reports, {
          label: `${action} takes ${String(value)}`,
          action,
          key,
          variant: 'editable',
          klass: 'plain',
          planner: index % 2 === 0 ? 'real' : 'throws',
          good: value,
          bad,
        });
      }
      for (const value of bad) {
        await exercise(reports, {
          label: `${action} refuses ${String(value)}`,
          action,
          key,
          variant: 'editable',
          klass: 'bad value',
          planner: 'real',
          good: good[0],
          bad: value,
        });
      }
    }
    expect(reports).toEqual([]);
    // A rename takes any value, so its listed values are all taken.
    const listed = (table: Record<string, readonly unknown[]>, rename: boolean) =>
      ACTIONS.filter(({ action }) => (action === RENAME_LAYER_ACTION) === rename).reduce(
        (sum, { action }) => sum + table[action]!.length,
        0
      );
    expect(tally.taken).toBe(listed(GOOD, false) + listed(GOOD, true) + listed(BAD, true));
    expect(tally.refused).toBe(listed(BAD, false));
  }, 120000);
  it('refuses a layer id that is not an own string key of the document, and changes nothing', async () => {
    const real = (await vi.importActual<typeof import('../history-append.ts')>('../history-append.ts'))
      .planHistoryAppend;
    vi.mocked(planHistoryAppend).mockImplementation(real);
    const result = open('editable');
    const before = result.current.store;
    const ids = [
      'missing',
      'toString',
      '__proto__',
      'constructor',
      'hasOwnProperty',
      '',
      42,
      null,
      undefined,
      {},
      ['target'],
    ];
    for (const id of ids) {
      act(() => result.current.layers.updateLayer(id as never, { opacity: 0.5 }, SET_LAYER_OPACITY_ACTION));
      const after = result.current.store;
      expect(after.layers, String(id)).toBe(before.layers);
      expect(after.history, String(id)).toBe(before.history);
      expect(after.hasUnsavedChanges, String(id)).toBe(before.hasUnsavedChanges);
    }
    expect(Object.getPrototypeOf(before.layers)).toBe(Object.prototype);
  });
});
