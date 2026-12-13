import { describe, expect, it } from 'vitest';

import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import type { Layer, LayerPreviewRecord } from '../../contexts/layer-types.ts';
import type { FilterStackV2 } from '../../filters/filter-contract.ts';
import type { FilterStack } from '../../filters/filter-stack.ts';
import type { FilterToolArgs } from '../../tools/filter.ts';
import {
  ownsPreviewSlot,
  reusableDraftPreview,
  type DraftReuseScope,
  type FilterPreviewDraft,
} from '../filter-gallery-draft.ts';

/**
 * PEWORK-265: `reusableDraftPreview` is the whole decision of whether Apply may publish the preview
 * record a draft installed instead of computing it again. Every case changes ONE thing a record's
 * pixels depend on, or one thing that makes the record not the draft's own, and expects `null`; the
 * control changes nothing and expects the very record. The same inputs reach the function through the
 * hook in `useFilterGallery.apply-reuse.test.tsx`.
 */

const invertStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: true }] };
const hiddenStack: FilterStack = { version: 1, filters: [{ id: 'f1', type: 'adjustment.invert', enabled: false }] };
const invertV2: FilterStackV2 = {
  version: 2,
  edge: 'clamp',
  filters: [{ id: 'f1', type: 'adjustment.invert', algo: 1, enabled: true, params: {} }],
};
const selection = (x: number): NonNullable<FilterToolArgs['selection']> => ({
  points: [
    [
      { x, y: 0 },
      { x: x + 4, y: 0 },
      { x: x + 4, y: 4 },
    ],
  ],
  featherRadius: 0,
  antiAlias: true,
});
const argsOf = (stack: FilterToolArgs['stack'], withSelection?: FilterToolArgs['selection']): FilterToolArgs => ({
  toolName: 'filter',
  stack,
  ...(withSelection ? { selection: withSelection } : {}),
});

const SIZE = { width: 8, height: 6 };
const raster = (width = SIZE.width, height = SIZE.height) => ({ width, height }) as unknown as OffscreenCanvas;
const layerA = (): Layer =>
  createMockLayer({
    id: 'a',
    pos: { x: 0, y: 0, ...SIZE },
    source: { kind: 'blank', color: '#000000', opacity: 1, pos: { x: 0, y: 0, ...SIZE }, isBedrock: false },
  });

/** The scope a test moves one field of, as the store would between a preview and an Apply. */
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type World = {
  draft: FilterPreviewDraft & { branchRevision: number; historyIndex: number };
  current: Mutable<DraftReuseScope>;
  previews: Record<string, LayerPreviewRecord | undefined>;
  args: FilterToolArgs;
  entry: LayerPreviewRecord;
};

/** A draft that installed `entry` on layer `a`, with the store exactly as the draft left it. */
function world(args: FilterToolArgs = argsOf(invertStack, selection(1))): World {
  const base = layerA();
  const entry: LayerPreviewRecord = {
    layer: { ...base, source: undefined, tmpCanvas: raster() },
    baseLayer: base,
    toolArgs: args,
  };
  return {
    draft: {
      documentId: 'doc',
      documentRevision: 4,
      layerId: 'a',
      baseLayer: base,
      entry,
      branchRevision: 2,
      historyIndex: 7,
    },
    current: {
      documentId: 'doc',
      documentRevision: 4,
      layers: { a: { ...base } },
      activeLayerId: 'a',
      branchRevision: 2,
      historyIndex: 7,
    },
    previews: { a: entry },
    args: argsOf(structuredClone(args.stack), args.selection ? structuredClone(args.selection) : undefined),
    entry,
  };
}

const reusable = (w: World) => reusableDraftPreview(w.draft, w.current, w.previews, w.args);

describe('reusableDraftPreview', () => {
  it('control: the draft owns its slot, nothing it depends on moved and the args are equal: the very record', () => {
    const w = world();
    expect(reusable(w)).toBe(w.entry);
  });

  it('compares args by value, not identity: an equal copy matches', () => {
    const w = world();
    expect(w.args).not.toBe(w.entry.toolArgs);
    expect(reusable(w)).toBe(w.entry);
  });

  it('a draft that installed nothing owns nothing', () => {
    const w = world();
    expect(reusableDraftPreview({ ...w.draft, entry: null }, w.current, w.previews, w.args)).toBeNull();
  });

  it.each<[string, (w: World) => void]>([
    ['another document', (w) => void (w.current.documentId = 'other')],
    ['the same document at a new revision', (w) => void (w.current.documentRevision = 5)],
    ['an empty slot', (w) => void (w.previews.a = undefined)],
    [
      'a newer record in the slot, equal in everything but identity',
      (w) => void (w.previews.a = { ...w.entry, layer: { ...w.entry.layer } }),
    ],
    [
      'a foreign record in the slot',
      (w) => void (w.previews.a = { layer: layerA(), toolArgs: { toolName: 'curves' } as never }),
    ],
    ['the layer deleted', (w) => void (w.current.layers = {})],
    [
      'a same-id layer at another position',
      (w) => void (w.current.layers = { a: { ...layerA(), pos: { x: 1, y: 0, ...SIZE } } }),
    ],
    [
      'a same-id layer with other retained operations',
      (w) =>
        void (w.current.layers = {
          a: { ...layerA(), operations: [{ kind: 'noop' } as unknown as Layer['operations'][number]] },
        }),
    ],
    [
      'a same-id layer from another source',
      (w) =>
        void (w.current.layers = {
          a: {
            ...layerA(),
            source: { kind: 'blank', color: '#ffffff', opacity: 1, pos: { x: 0, y: 0, ...SIZE }, isBedrock: false },
          },
        }),
    ],
    [
      'a same-id source-less layer over another bitmap',
      (w) => {
        const sourceless = { ...layerA(), source: undefined, bitmap: { width: 8, height: 6 } as ImageBitmap };
        w.draft = { ...w.draft, baseLayer: sourceless };
        w.current.layers = { a: { ...sourceless, bitmap: { width: 8, height: 6 } as ImageBitmap } };
      },
    ],
    ['the Background flag flipped', (w) => void (w.current.layers = { a: { ...layerA(), isBedrock: true } })],
    ['another layer active', (w) => void (w.current.activeLayerId = 'b')],
    ['no layer active', (w) => void (w.current.activeLayerId = null)],
    ['another history branch', (w) => void (w.current.branchRevision = 3)],
    ['another history cursor', (w) => void (w.current.historyIndex = 8)],
    ['another history cursor, below', (w) => void (w.current.historyIndex = 6)],
    ['a hidden filter', (w) => void (w.args = argsOf(hiddenStack, selection(1)))],
    ['a selection that moved', (w) => void (w.args = argsOf(invertStack, selection(2)))],
    ['a selection added', (w) => void (w.args = argsOf(invertStack))],
    ['a different feather radius', (w) => void (w.args = argsOf(invertStack, { ...selection(1), featherRadius: 2 }))],
    ['a different anti-alias flag', (w) => void (w.args = argsOf(invertStack, { ...selection(1), antiAlias: false }))],
    ['another stack version', (w) => void (w.args = argsOf(invertV2, selection(1)))],
    ['no raster', (w) => void (w.entry.layer.tmpCanvas = null)],
    ['a zero-width raster', (w) => void (w.entry.layer.tmpCanvas = raster(0, SIZE.height))],
    ['a zero-height raster', (w) => void (w.entry.layer.tmpCanvas = raster(SIZE.width, 0))],
  ])('is null after %s', (_label, change) => {
    const w = world();
    change(w);
    expect(reusable(w)).toBeNull();
  });

  it('treats a missing branch revision as 0 on both sides, so a store that omits it still matches', () => {
    const w = world();
    w.draft = { ...w.draft, branchRevision: 0 };
    const { branchRevision: _omitted, ...rest } = w.current;
    expect(reusableDraftPreview(w.draft, rest, w.previews, w.args)).toBe(w.entry);
    expect(reusableDraftPreview({ ...w.draft, branchRevision: 1 }, rest, w.previews, w.args)).toBeNull();
  });

  it('keeps the edge rule of a stored stack in the comparison', () => {
    const w = world(argsOf(invertV2));
    expect(reusable(w)).toBe(w.entry);
    // No second edge rule exists yet; a future one must still make a record built for `clamp` ineligible.
    w.args = argsOf({ ...invertV2, edge: 'mirror' as never });
    expect(reusable(w)).toBeNull();
  });

  it('reads params of a stored stack, down to one value', () => {
    const blur = (radius: number): FilterStackV2 => ({
      version: 2,
      edge: 'clamp',
      filters: [{ id: 'f1', type: 'blur.gaussian', algo: 1, enabled: true, params: { radius } }] as never,
    });
    const w = world(argsOf(blur(4)));
    expect(reusable(w)).toBe(w.entry);
    w.args = argsOf(blur(5));
    expect(reusable(w)).toBeNull();
  });

  it('never reads the slot of another layer', () => {
    const w = world();
    w.previews = { b: w.entry };
    expect(reusable(w)).toBeNull();
  });

  it('a draft that installed nothing owns nothing, even over a corrupt null slot', () => {
    const w = world();
    const nothing = { ...w.draft, entry: null };
    const corrupt = { a: null } as unknown as typeof w.previews;
    expect(ownsPreviewSlot(nothing, w.current, corrupt)).toBe(false);
    expect(reusableDraftPreview(nothing, w.current, corrupt, w.args)).toBeNull();
  });

  it('a layer that is gone is not owned, even when the draft’s own base layer is corrupt', () => {
    const w = world();
    w.current.layers = {};
    const corrupt = { ...w.draft, baseLayer: undefined as unknown as Layer };
    expect(ownsPreviewSlot(corrupt, w.current, w.previews)).toBe(false);
    expect(reusableDraftPreview(corrupt, w.current, w.previews, w.args)).toBeNull();
  });

  it('is exactly `ownsPreviewSlot` plus the scope, args and raster: owning is necessary', () => {
    const w = world();
    w.previews.a = undefined;
    expect(ownsPreviewSlot(w.draft, w.current, w.previews)).toBe(false);
    expect(reusable(w)).toBeNull();
  });
});
