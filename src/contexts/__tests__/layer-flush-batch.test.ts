import { describe, expect, it, vi } from 'vitest';

import { documentFrameFromSize } from '../document-frame.ts';
import type { HistoryItem } from '../history-types.ts';
import type { HistoryTimeline } from '../history-timeline.ts';
import { planHistoryAppend, type AppendBoundaryInput } from '../history-append.ts';
import {
  prepareLayerFlushBatch,
  type FlushBatchInput,
  type PreparedFlushBatch,
  type PreviewCandidate,
} from '../layer-flush-batch.ts';
import type { Layer, LayerPreviewRecord, LayersRecord } from '../layer-types.ts';
import type { ToolArgs } from '../tool-types.ts';
import { TOOL_ACTION } from '../../util/constants.ts';

const frame = documentFrameFromSize({ width: 800, height: 600 });
const bitmap = (tag: string) => ({ width: 40, height: 20, tag }) as unknown as ImageBitmap;

function layer(id: string, order: number, overrides: Partial<Layer> = {}): Layer {
  return {
    id,
    name: id,
    isBedrock: false,
    tmpCanvas: null,
    bitmap: bitmap(`live-${id}`),
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order,
    pos: { x: 0, y: 0, width: 40, height: 20 },
    presentationBounds: null,
    operations: [],
    ...overrides,
  } as Layer;
}

const brush = (lineWidth: number) => ({ toolName: 'brush', lineWidth }) as ToolArgs;

function stage(live: Layer, args: ToolArgs | undefined, overrides: Partial<LayerPreviewRecord> = {}): PreviewCandidate {
  return {
    layerId: live.id,
    preview: {
      layer: { ...live, bitmap: bitmap(`preview-${live.id}`), name: 'STALE-NAME', opacity: 0.1 },
      baseLayer: live,
      ...(args ? { toolArgs: args } : {}),
      ...overrides,
    },
  };
}

const emptyTimeline: HistoryTimeline = { entries: [], cursor: 0, branchRevision: 0 };

function input(
  layers: LayersRecord,
  candidates: PreviewCandidate[],
  overrides: Partial<FlushBatchInput> = {}
): FlushBatchInput {
  return {
    candidates,
    liveLayers: layers,
    timeline: emptyTimeline,
    currentFrame: frame,
    expected: { documentId: 'doc', documentRevision: 3 },
    live: { documentId: 'doc', documentRevision: 3 },
    normalizeArgs: (_layer, args) => args,
    ...overrides,
  };
}

const prepared = (outcome: ReturnType<typeof prepareLayerFlushBatch>): PreparedFlushBatch => {
  if (outcome.kind !== 'prepared') throw new Error(`expected prepared, got ${outcome.code}: ${outcome.message}`);
  return outcome;
};

const a = layer('a', 0);
const b = layer('b', 1);
const c = layer('c', 2);
const three: LayersRecord = { a, b, c };

describe('PEWORK-304 prepared flush batch', () => {
  it('two edits: one row per edit in preview order, layers ride the first row, timeline chained', () => {
    const out = prepared(prepareLayerFlushBatch(input({ a, b }, [stage(a, brush(4)), stage(b, brush(6))])));
    expect(out.rows.map((r) => [r.index, r.layerId, r.historyItem.actionName])).toEqual([
      [0, 'a', TOOL_ACTION],
      [1, 'b', TOOL_ACTION],
    ]);
    expect(out.layersRiddenBy).toBe(0);
    expect(out.rows[0].timelineBefore).toBe(emptyTimeline);
    expect(out.rows[1].timelineBefore).toBe(out.rows[0].timelineAfter);
    expect(out.finalTimeline).toBe(out.rows[1].timelineAfter);
    expect(out.finalTimeline.entries.map((e: HistoryItem) => e.layerId)).toEqual(['a', 'b']);
    expect(out.finalTimeline.cursor).toBe(1);
    expect(out.finalTimeline.branchRevision).toBe(2);
    expect(out.consumes).toEqual(['a', 'b']);
    expect(out.layers.a.bitmap).not.toBe(a.bitmap);
    expect(out.layers.b.bitmap).not.toBe(b.bitmap);
  });

  it('three edits keep order and each is planned against the timeline the previous one left', () => {
    const seen: number[][] = [];
    const plan = (i: AppendBoundaryInput) => {
      seen.push([i.timeline.entries.length, i.timeline.cursor, i.timeline.branchRevision]);
      return planHistoryAppend(i);
    };
    const out = prepared(
      prepareLayerFlushBatch(input(three, [stage(a, brush(1)), stage(b, brush(2)), stage(c, brush(3))], { plan }))
    );
    expect(seen).toEqual([
      [0, 0, 0],
      [1, 0, 1],
      [2, 1, 2],
    ]);
    expect(out.rows.map((r) => r.layerId)).toEqual(['a', 'b', 'c']);
  });

  it('redo truncation: a cursor in the middle drops the tail exactly as the reducer does', () => {
    const base = prepared(prepareLayerFlushBatch(input(three, [stage(a, brush(1)), stage(b, brush(2))])));
    const middle: HistoryTimeline = { ...base.finalTimeline, cursor: 0 };
    const out = prepared(prepareLayerFlushBatch(input(three, [stage(c, brush(3))], { timeline: middle })));
    expect(out.finalTimeline.entries).toHaveLength(2);
    expect(out.finalTimeline.entries[1].layerId).toBe('c');
    expect(out.finalTimeline.cursor).toBe(1);
  });

  it('failure at the second target refuses the whole batch with no rows, layers or consumption', () => {
    let calls = 0;
    const plan = (i: AppendBoundaryInput) => {
      calls += 1;
      if (calls === 2) throw new Error('boom');
      return planHistoryAppend(i);
    };
    const out = prepareLayerFlushBatch(input({ a, b }, [stage(a, brush(4)), stage(b, brush(6))], { plan }));
    expect(out).toEqual({ kind: 'refused', code: 'plan-failed', message: 'boom', index: 1, layerId: 'b' });
    expect('rows' in out).toBe(false);
    expect('layers' in out).toBe(false);
    expect('consumes' in out).toBe(false);
  });

  it("legacy-fallback reproduces today's behaviour: a failed plan still yields a row with no durable entry", () => {
    const plan = vi.fn((i: AppendBoundaryInput) => {
      if (i.item.layerId === 'b') throw new Error('boom');
      return planHistoryAppend(i);
    });
    const out = prepared(
      prepareLayerFlushBatch(
        input({ a, b }, [stage(a, brush(4)), stage(b, brush(6))], { plan, planFailure: 'legacy-fallback' })
      )
    );
    expect(out.rows).toHaveLength(2);
    expect(out.rows[1].durableEntry).toBeUndefined();
    expect(out.rows[1].historyItem.layerId).toBe('b');
  });

  it('a stale revision refuses before any planning', () => {
    const plan = vi.fn(planHistoryAppend);
    const out = prepareLayerFlushBatch(
      input({ a }, [stage(a, brush(4))], { plan, live: { documentId: 'doc', documentRevision: 4 } })
    );
    expect(out).toMatchObject({ kind: 'refused', code: 'stale-revision' });
    expect(plan).not.toHaveBeenCalled();
    const other = prepareLayerFlushBatch(
      input({ a }, [stage(a, brush(4))], { live: { documentId: 'other', documentRevision: 3 } })
    );
    expect(other).toMatchObject({ kind: 'refused', code: 'stale-revision' });
  });

  it('a removed layer is excluded and consumed, the rest still flush', () => {
    const out = prepared(prepareLayerFlushBatch(input({ b }, [stage(a, brush(4)), stage(b, brush(6))])));
    expect(out.excluded).toEqual([{ layerId: 'a', reason: 'removed-layer' }]);
    expect(out.rows.map((r) => r.layerId)).toEqual(['b']);
    expect(out.consumes).toEqual(['a', 'b']);
    expect(out.layers.a).toBeUndefined();
  });

  it('a locked target is excluded with no row and its pixels do not reach the published layers', () => {
    const locked = layer('a', 0, { locked: true });
    const out = prepared(
      prepareLayerFlushBatch(input({ a: locked, b }, [stage(locked, brush(4)), stage(b, brush(6))]))
    );
    expect(out.excluded).toEqual([{ layerId: 'a', reason: 'locked-layer' }]);
    expect(out.rows.map((r) => r.layerId)).toEqual(['b']);
    expect(out.layers.a).toBe(locked);
  });

  it('inputs that changed since the preview, and a missing base layer, are excluded', () => {
    const moved = layer('a', 0, { pos: { x: 5, y: 5, width: 40, height: 20 } });
    const out = prepared(
      prepareLayerFlushBatch(input({ a: moved, b }, [stage(a, brush(4)), stage(b, brush(6), { baseLayer: undefined })]))
    );
    expect(out.excluded).toEqual([
      { layerId: 'a', reason: 'inputs-changed' },
      { layerId: 'b', reason: 'no-base-layer' },
    ]);
    expect(out.rows).toEqual([]);
    expect(out.layersRiddenBy).toBeNull();
  });

  it('a Filter Gallery draft is kept, neither flushed nor consumed, on an unscoped flush only', () => {
    const draft = stage(a, brush(4));
    const normal = stage(b, brush(6));
    const unscoped = prepared(
      prepareLayerFlushBatch(input({ a, b }, [draft, normal], { galleryDrafts: new Set([draft.preview]) }))
    );
    expect(unscoped.kept).toEqual(['a']);
    expect(unscoped.consumes).toEqual(['b']);
    expect(unscoped.rows.map((r) => r.layerId)).toEqual(['b']);
    expect(unscoped.layers.a).toBe(a);
    const scoped = prepared(
      prepareLayerFlushBatch(
        input({ a, b }, [draft, normal], { galleryDrafts: new Set([draft.preview]), ownedLayerId: 'a' })
      )
    );
    expect(scoped.kept).toEqual([]);
    expect(scoped.consumes).toEqual(['a']);
    expect(scoped.rows.map((r) => r.layerId)).toEqual(['a']);
  });

  it('a scoped flush ignores other layers entirely (not flushed, not consumed, not excluded)', () => {
    const out = prepared(
      prepareLayerFlushBatch(input({ a, b }, [stage(a, brush(4)), stage(b, brush(6))], { ownedLayerId: 'b' }))
    );
    expect(out.rows.map((r) => r.layerId)).toEqual(['b']);
    expect(out.consumes).toEqual(['b']);
    expect(out.excluded).toEqual([]);
    expect(out.layers.a).toBe(a);
  });

  it('a refused tool is excluded; independent live properties win over the preview', () => {
    const live = layer('a', 0, { name: 'Renamed', opacity: 0.5, visible: false, blendMode: 'multiply', order: 7 });
    const refused = prepared(
      prepareLayerFlushBatch(input({ a }, [stage(a, brush(4))], { filterRefusal: () => new Error('no canvas filter') }))
    );
    expect(refused.excluded).toEqual([{ layerId: 'a', reason: 'filter-refused' }]);
    const out = prepared(prepareLayerFlushBatch(input({ a: live }, [stage(live, brush(4))])));
    expect(out.layers.a).toMatchObject({
      name: 'Renamed',
      opacity: 0.5,
      visible: false,
      blendMode: 'multiply',
      order: 7,
    });
  });

  it('retainsSourceRaster keeps the live bitmap; otherwise the preview bitmap is published', () => {
    const keep = prepared(
      prepareLayerFlushBatch(input({ a }, [stage(a, brush(4))], { retainsSourceRaster: () => true }))
    );
    expect(keep.layers.a.bitmap).toBe(a.bitmap);
    const replace = prepared(prepareLayerFlushBatch(input({ a }, [stage(a, brush(4))])));
    expect(replace.layers.a.bitmap).not.toBe(a.bitmap);
  });

  it('a preview without tool args publishes its layer with no row; a null normalization records no row', () => {
    const plain = prepared(prepareLayerFlushBatch(input({ a }, [stage(a, undefined)])));
    expect(plain.rows).toEqual([]);
    expect(plain.layersRiddenBy).toBeNull();
    expect(plain.layers.a.bitmap).not.toBe(a.bitmap);
    const identity = prepared(
      prepareLayerFlushBatch(input({ a }, [stage(a, brush(4))], { normalizeArgs: () => null }))
    );
    expect(identity.rows).toEqual([]);
    expect(identity.layers.a.bitmap).not.toBe(a.bitmap);
  });

  it('preservePreviewState (autosave) consumes nothing', () => {
    const out = prepared(prepareLayerFlushBatch(input({ a }, [stage(a, brush(4))], { preservePreviewState: true })));
    expect(out.consumes).toEqual([]);
    expect(out.rows).toHaveLength(1);
  });

  it('duplicate staging and malformed input are typed refusals, never exceptions', () => {
    expect(prepareLayerFlushBatch(input({ a }, [stage(a, brush(1)), stage(a, brush(2))]))).toMatchObject({
      kind: 'refused',
      code: 'duplicate-layer',
      layerId: 'a',
    });
    expect(prepareLayerFlushBatch({ ...input({ a }, []), candidates: null as never })).toMatchObject({
      kind: 'refused',
      code: 'invalid-input',
    });
  });

  it('is pure: inputs are not mutated and the same input gives the same plan', () => {
    const cands = [stage(a, brush(4)), stage(b, brush(6))];
    const live = { a, b };
    const before = JSON.stringify([Object.keys(live), cands.map((x) => x.layerId)]);
    const first = prepared(prepareLayerFlushBatch(input(live, cands)));
    const second = prepared(prepareLayerFlushBatch(input(live, cands)));
    expect(JSON.stringify([Object.keys(live), cands.map((x) => x.layerId)])).toBe(before);
    expect(live.a).toBe(a);
    expect(first.rows.map((r) => r.layerId)).toEqual(second.rows.map((r) => r.layerId));
    expect(first.consumes).toEqual(second.consumes);
    expect(emptyTimeline.entries).toEqual([]);
  });
});
