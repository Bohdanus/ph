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
      layer: {
        ...live,
        bitmap: bitmap(`preview-${live.id}`),
        // Every field the flush rebases from the live layer is stale here, so each is discriminated.
        name: 'STALE-NAME',
        isBedrock: !live.isBedrock,
        visible: !live.visible,
        opacity: 0.1,
        fillOpacity: 0.2,
        locked: !live.locked,
        blendMode: 'screen',
        order: 99,
      } as Layer,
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

  it('a refused tool is excluded AND consumed; the tool-name guard is exercised', () => {
    const refusal = vi.fn((toolName: string) => (toolName === 'brush' ? new Error('no canvas filter') : null));
    const out = prepared(
      prepareLayerFlushBatch(
        input({ a, b }, [stage(a, brush(4)), stage(b, { toolName: 'fill' } as unknown as ToolArgs)], {
          filterRefusal: refusal,
        })
      )
    );
    expect(out.excluded).toEqual([{ layerId: 'a', reason: 'filter-refused' }]);
    expect(out.consumes).toEqual(['a', 'b']);
    expect(out.rows.map((r) => r.layerId)).toEqual(['b']);
    expect(refusal).toHaveBeenCalledTimes(2);
    const noName = prepared(
      prepareLayerFlushBatch(input({ a }, [stage(a, {} as ToolArgs)], { filterRefusal: () => new Error('x') }))
    );
    expect(noName.excluded).toEqual([]);
  });

  it('every independent live property wins over the stale preview value', () => {
    const live = layer('a', 7, {
      name: 'Renamed',
      opacity: 0.5,
      visible: false,
      blendMode: 'multiply',
      locked: false,
      isBedrock: false,
      fillOpacity: 0.75,
    } as Partial<Layer>);
    const out = prepared(prepareLayerFlushBatch(input({ a: live }, [stage(live, brush(4))])));
    expect(out.layers.a).toMatchObject({
      name: 'Renamed',
      opacity: 0.5,
      visible: false,
      blendMode: 'multiply',
      locked: false,
      isBedrock: false,
      fillOpacity: 0.75,
      order: 7,
    });
    const noFill = layer('b', 1);
    const out2 = prepared(prepareLayerFlushBatch(input({ b: noFill }, [stage(noFill, brush(4))])));
    expect(Object.hasOwn(out2.layers.b, 'fillOpacity') && out2.layers.b.fillOpacity === 0.2).toBe(true);
  });

  it('check order matches the original: gallery beats filter refusal; filter refusal beats removed layer', () => {
    const draft = stage(a, brush(4));
    const out = prepared(
      prepareLayerFlushBatch(
        input({ b }, [draft, stage(c, brush(5))], {
          galleryDrafts: new Set([draft.preview]),
          filterRefusal: () => new Error('x'),
        })
      )
    );
    expect(out.excluded).toEqual([
      { layerId: 'a', reason: 'gallery-draft' },
      { layerId: 'c', reason: 'filter-refused' },
    ]);
    expect(out.kept).toEqual(['a']);
    expect(out.consumes).toEqual(['c']);
  });

  it('a locked layer whose preview has no tool args is still flushed, with no row', () => {
    const locked = layer('a', 0, { locked: true });
    const out = prepared(prepareLayerFlushBatch(input({ a: locked }, [stage(locked, undefined)])));
    expect(out.excluded).toEqual([]);
    expect(out.rows).toEqual([]);
    expect(out.layers.a.bitmap).not.toBe(locked.bitmap);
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

  it('each row is planned against the rebased committed layer and the current frame, as commitDirtyTool plans it', () => {
    const seen: AppendBoundaryInput[] = [];
    const plan = (i: AppendBoundaryInput) => {
      seen.push(i);
      return planHistoryAppend(i);
    };
    const out = prepared(
      prepareLayerFlushBatch(input({ a, b }, [stage(a, brush(4)), stage(b, brush(6))], { plan, currentFrame: frame }))
    );
    expect(seen).toHaveLength(2);
    expect(seen.map((s) => s.item.layerId)).toEqual(['a', 'b']);
    // The committed (rebased) layer the batch publishes, never the stale live one or the raw preview.
    expect(seen[0].currentLayer).toBe(out.layers.a);
    expect(seen[1].currentLayer).toBe(out.layers.b);
    expect(seen[0].currentLayer).not.toBe(a);
    expect(seen[0].currentLayer?.bitmap).toBe(out.layers.a.bitmap);
    expect(seen[0].currentLayer?.bitmap).not.toBe(a.bitmap);
    expect(seen[0].currentLayer?.name).toBe('a'); // the live name won over the preview's stale one
    expect(seen[0].currentFrame).toBe(frame);
    expect(seen[1].currentFrame).toBe(frame);
    // A different frame is passed through, not replaced by a default.
    const other = documentFrameFromSize({ width: 10, height: 10 });
    const seenOther: AppendBoundaryInput[] = [];
    prepareLayerFlushBatch(
      input({ a }, [stage(a, brush(4))], {
        currentFrame: other,
        plan: (i) => {
          seenOther.push(i);
          return planHistoryAppend(i);
        },
      })
    );
    expect(seenOther[0].currentFrame).toBe(other);
  });

  it('a layer still holding tmpCanvas is planned as the detached copy that is published', () => {
    const seen: AppendBoundaryInput[] = [];
    const cand = stage(a, brush(4));
    const withCanvas: PreviewCandidate = {
      ...cand,
      preview: { ...cand.preview, layer: { ...cand.preview.layer, tmpCanvas: {} as OffscreenCanvas } },
    };
    const out = prepared(
      prepareLayerFlushBatch(
        input({ a }, [withCanvas], {
          plan: (i) => {
            seen.push(i);
            return planHistoryAppend(i);
          },
        })
      )
    );
    expect(seen[0].currentLayer).toBe(out.layers.a);
  });

  it('a malformed candidate or a missing piece of the input is invalid-input, not a callback failure with a TypeError', () => {
    const ok = stage(a, brush(1));
    const malformed: Array<[string, Partial<FlushBatchInput>]> = [
      ['null candidate', { candidates: [null as never] }],
      ['number candidate', { candidates: [5 as never] }],
      ['candidate without a preview', { candidates: [{ layerId: 'a' } as never] }],
      ['candidate with a null preview', { candidates: [{ layerId: 'a', preview: null } as never] }],
      ['candidate without a layer id', { candidates: [{ preview: ok.preview } as never] }],
      ['candidate with a numeric layer id', { candidates: [{ layerId: 1, preview: ok.preview } as never] }],
      ['preview without a layer', { candidates: [{ layerId: 'a', preview: { baseLayer: a } } as never] }],
      ['preview with a null layer', { candidates: [{ layerId: 'a', preview: { layer: null } } as never] }],
      ['one good and one bad candidate', { candidates: [ok, null as never] }],
      ['no timeline', { timeline: undefined as never }],
      ['no live stamp', { live: undefined as never }],
      ['no expected stamp', { expected: undefined as never }],
      ['null live layers', { liveLayers: null as never }],
      ['live layers that are not an object', { liveLayers: 5 as never }],
    ];
    for (const [name, patch] of malformed) {
      const result = prepareLayerFlushBatch(input({ a }, [ok], patch));
      expect(result, name).toMatchObject({ kind: 'refused', code: 'invalid-input' });
    }
    // Each of the three guards on its own, with nothing staged, so a later line cannot refuse it for another reason.
    for (const patch of [{ timeline: undefined }, { live: undefined }, { liveLayers: null }] as Array<
      Partial<FlushBatchInput>
    >) {
      expect(
        prepareLayerFlushBatch(input({ a }, [], patch as Partial<FlushBatchInput>)),
        JSON.stringify(patch)
      ).toMatchObject({
        kind: 'refused',
        code: 'invalid-input',
      });
    }
    expect(prepareLayerFlushBatch(null as never)).toMatchObject({ kind: 'refused', code: 'invalid-input' });
    expect(prepareLayerFlushBatch(undefined as never)).toMatchObject({ kind: 'refused', code: 'invalid-input' });
  });

  it('a throwing injected function is a typed refusal, and so are missing stamps', () => {
    const boom = () => {
      throw new Error('x');
    };
    for (const patch of [{ normalizeArgs: boom }, { filterRefusal: boom }, { retainsSourceRaster: boom }]) {
      expect(prepareLayerFlushBatch(input({ a }, [stage(a, brush(1))], patch as Partial<FlushBatchInput>))).toEqual({
        kind: 'refused',
        code: 'callback-failed',
        message: 'x',
      });
    }
    expect(prepareLayerFlushBatch({ ...input({ a }, []), expected: undefined as never })).toMatchObject({
      code: 'invalid-input',
    });
  });

  it('the dirty-layer pass detaches a layer still holding tmpCanvas and asks for its promotion', () => {
    const dirty = layer('x', 5, { tmpCanvas: {} as OffscreenCanvas });
    const out = prepared(prepareLayerFlushBatch(input({ a, x: dirty }, [])));
    expect(out.rows).toEqual([]);
    expect(out.layers.x).not.toBe(dirty);
    expect(out.layers.x.pos).not.toBe(dirty.pos);
    expect(out.presentations).toEqual(['x']);
    expect(out.publication).toBe('runtime-presentation');
    const scoped = prepared(prepareLayerFlushBatch(input({ a, x: dirty }, [], { ownedLayerId: 'a' })));
    expect(scoped.presentations).toEqual([]);
    expect(scoped.layers.x).toBe(dirty);
    expect(scoped.publication).toBe('none');
    const kept = prepared(prepareLayerFlushBatch(input({ x: dirty }, [], { preservePreviewState: true })));
    expect(kept.presentations).toEqual([]);
  });

  it('a flushed preview carrying tmpCanvas asks for promotion of the published record', () => {
    const canvas = {} as OffscreenCanvas;
    const cand = stage(a, brush(4));
    const withCanvas: PreviewCandidate = {
      ...cand,
      preview: { ...cand.preview, layer: { ...cand.preview.layer, tmpCanvas: canvas } },
    };
    const out = prepared(prepareLayerFlushBatch(input({ a }, [withCanvas])));
    expect(out.layers.a).not.toBe(withCanvas.preview.layer);
    expect(out.presentations).toEqual(['a']);
    expect(out.publication).toBe('rows');
  });

  it('publication: rows, runtime-presentation, none; deferDispatch plans no row but still consumes', () => {
    expect(prepared(prepareLayerFlushBatch(input({ a }, [stage(a, brush(1))]))).publication).toBe('rows');
    expect(
      prepared(prepareLayerFlushBatch(input({ a }, [stage(a, brush(1))], { normalizeArgs: () => null }))).publication
    ).toBe('runtime-presentation');
    expect(prepared(prepareLayerFlushBatch(input({ a }, []))).publication).toBe('none');
    const plan = vi.fn(planHistoryAppend);
    const deferred = prepared(
      prepareLayerFlushBatch(input({ a, b }, [stage(a, brush(1)), stage(b, brush(2))], { deferDispatch: true, plan }))
    );
    expect(plan).not.toHaveBeenCalled();
    expect(deferred.rows).toEqual([]);
    expect(deferred.publication).toBe('none');
    expect(deferred.consumes).toEqual(['a', 'b']);
    expect(deferred.layers.a.bitmap).not.toBe(a.bitmap);
    expect(deferred.finalTimeline).toBe(emptyTimeline);
  });

  it('is pure: deeply frozen inputs are accepted, outputs never alias preview arrays, and a second call differs only in the row ids it mints', () => {
    const deepFreeze = <T>(v: T): T => {
      if (v && typeof v === 'object' && !Object.isFrozen(v)) {
        Object.freeze(v);
        for (const k of Object.keys(v)) deepFreeze((v as Record<string, unknown>)[k]);
      }
      return v;
    };
    const cands = [stage(a, brush(4)), stage(b, brush(6))];
    const live = { a, b };
    const timeline = { entries: [], cursor: 0, branchRevision: 0 } as HistoryTimeline;
    deepFreeze(cands);
    deepFreeze(live);
    deepFreeze(timeline);
    const first = prepared(prepareLayerFlushBatch(input(live, cands, { timeline })));
    const second = prepared(prepareLayerFlushBatch(input(live, cands, { timeline })));
    expect(first.layers.a.pos).not.toBe(cands[0].preview.layer.pos);
    expect(first.layers.a.operations).not.toBe(cands[0].preview.layer.operations);
    expect(first.layers).not.toBe(live);
    expect(first.rows.map((r) => r.layerId)).toEqual(second.rows.map((r) => r.layerId));
    expect(first.rows.map((r) => r.historyItem.id)).not.toEqual(second.rows.map((r) => r.historyItem.id));
    expect(first.consumes).toEqual(second.consumes);
    expect(timeline.entries).toEqual([]);
  });
});

describe('PEWORK-2043 a held selection move and the staged raster frame', () => {
  const rasterFrame = { x: 6, y: 1, width: 40, height: 20, baseWidth: 34, baseHeight: 19 };
  const move = {
    toolName: 'reposition',
    selectionMove: {
      selectionId: 's',
      selection: { points: [], featherRadius: 0, antiAlias: false },
      delta: { x: 1, y: 0 },
      layerBounds: a.pos,
      outlineOrigin: { x: 1, y: 0 },
    },
  } as unknown as ToolArgs;

  it.each(['planned', 'legacy fallback'] as const)('a %s row keeps the frame its preview was staged with', (how) => {
    const seen: unknown[] = [];
    const plan = (i: AppendBoundaryInput) => {
      seen.push(i.item.rasterFrame);
      if (how === 'legacy fallback') throw new Error('planner failure');
      return planHistoryAppend(i);
    };
    const staged = stage(a, brush(4), { rasterFrame });
    const out = prepared(prepareLayerFlushBatch(input({ a }, [staged], { plan, planFailure: 'legacy-fallback' })));
    expect(seen).toEqual([rasterFrame]);
    // The planner gets a copy, never the preview record's own frame.
    expect(seen[0]).not.toBe(rasterFrame);
    expect(out.rows[0].historyItem.rasterFrame).toEqual(rasterFrame);
    expect(Boolean(out.rows[0].durableEntry)).toBe(how === 'planned');
  });

  it('a preview staged without a frame records none', () => {
    const out = prepared(prepareLayerFlushBatch(input({ a }, [stage(a, brush(4))])));
    expect(out.rows[0].historyItem).not.toHaveProperty('rasterFrame');
  });

  it('an unscoped flush keeps a held selection move: not flushed, not consumed, not published', () => {
    const out = prepared(prepareLayerFlushBatch(input({ a, b }, [stage(a, move), stage(b, brush(6))])));
    expect(out.rows.map((r) => r.layerId)).toEqual(['b']);
    expect(out.kept).toEqual(['a']);
    expect(out.consumes).toEqual(['b']);
    expect(out.excluded).toEqual([{ layerId: 'a', reason: 'selection-move-draft' }]);
    expect(out.layers.a).toBe(a);
  });

  it('a flush scoped to the moved layer records the move', () => {
    const out = prepared(
      prepareLayerFlushBatch(input({ a, b }, [stage(a, move), stage(b, brush(6))], { ownedLayerId: 'a' }))
    );
    expect(out.rows.map((r) => [r.layerId, (r.historyItem.args as ToolArgs).toolName])).toEqual([['a', 'reposition']]);
    expect(out.consumes).toEqual(['a']);
    expect(out.kept).toEqual([]);
  });

  it('a preserving flush publishes the other previews, consumes nothing and still keeps the held move', () => {
    // Dirty, so a flush that did not preserve would ask for its promotion.
    const dirty = layer('b', 1, { tmpCanvas: {} as Layer['tmpCanvas'] });
    const out = prepared(
      prepareLayerFlushBatch(
        input({ a, b: dirty }, [stage(a, move), stage(dirty, brush(6))], {
          preservePreviewState: true,
          deferDispatch: true,
        })
      )
    );
    expect([out.rows, out.consumes, out.presentations]).toEqual([[], [], []]);
    expect(out.kept).toEqual(['a']);
    expect(out.layers.a).toBe(a);
    expect(out.layers.b.bitmap).not.toBe(dirty.bitmap);
  });

  it('the adapters receive what the live flush gives them: the tool args, and the live layer', () => {
    const refusal = vi.fn(() => null);
    const normalizeArgs = vi.fn<FlushBatchInput['normalizeArgs']>((_layer, args) => args);
    const staged = stage(a, brush(4));
    prepared(prepareLayerFlushBatch(input({ a }, [staged], { filterRefusal: refusal, normalizeArgs })));
    expect(refusal).toHaveBeenCalledWith('brush', staged.preview.toolArgs);
    expect(normalizeArgs.mock.calls[0]).toHaveLength(3);
    expect(normalizeArgs.mock.calls[0][2]).toBe(a);
  });
});
