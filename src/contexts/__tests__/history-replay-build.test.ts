/**
 * The replay both navigations share (PEWORK-1672): the layers, frame, resolution and selections a row shows, and the active layer,
 * made from the accepted state and a timeline and from nothing else. Pure: these tests hold the inputs frozen, so a write to any of
 * them throws. The pixel behaviour of a replay (processors, growth, a switch under a later edit) is pinned where it always was, in
 * the suites of `useHistory`, which now run through this function.
 */
import { describe, expect, it, vi } from 'vitest';

import { createMockImageBitmap } from '../../__tests__/fixtures/canvas.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { buildHistoryReplay, type ReplayBasis } from '../history-replay-build.ts';
import * as historyReplay from '../history-replay.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer, LayersRecord } from '../layer-types.ts';

const recorded = vi.hoisted(() => ({ results: [] as unknown[] }));
vi.mock('../history-replay.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../history-replay.ts')>();
  return {
    ...actual,
    replayHistory: (...args: Parameters<typeof actual.replayHistory>) => {
      const result = actual.replayHistory(...args);
      recorded.results.push(result);
      return result;
    },
  };
});

const size = { width: 400, height: 300 };
const frame = { x: 0, y: 0, ...size };
const cropped = { x: 20, y: 10, width: 200, height: 150 };
const pos = { x: 0, y: 0, width: 100, height: 80 };

function layer(id: string, order: number): Layer {
  return {
    ...createMockLayer({ id, pos, order }),
    bitmap: createMockImageBitmap(pos.width, pos.height),
    source: { kind: 'blank', color: '#ffffff', opacity: 1, isBedrock: false, pos },
  };
}

function rows(layerIds: readonly string[]): readonly HistoryItem[] {
  const layers: LayersRecord = Object.fromEntries(layerIds.map((id, order) => [id, layer(id, order)]));
  return Object.freeze([
    Object.freeze({
      id: 'baseline',
      actionName: OPEN_DOCUMENT_ACTION,
      layerId: layerIds[0]!,
      documentSource: { layers, size, frame },
    }) as HistoryItem,
    Object.freeze({
      id: 'crop',
      actionName: SET_DOCUMENT_FRAME_ACTION,
      layerId: 'document',
      args: { previousFrame: frame, nextFrame: cropped },
    }) as HistoryItem,
  ]);
}

function basis(history: readonly HistoryItem[], extra: Partial<ReplayBasis> = {}): ReplayBasis {
  return Object.freeze({
    history,
    totalSize: { width: cropped.width, height: cropped.height },
    documentFrame: cropped,
    documentResolution: null,
    deletedLayers: {},
    activeLayerId: 'layer-1',
    ...extra,
  });
}

describe('buildHistoryReplay', () => {
  it('shows the row it is asked for: the crop at the tip, the uncropped document one row before', () => {
    const history = rows(['layer-1']);
    const tip = buildHistoryReplay({
      accepted: basis(history),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    expect(tip.updates.documentFrame).toEqual(cropped);
    expect(tip.updates.totalSize).toEqual({ width: cropped.width, height: cropped.height });
    const opening = buildHistoryReplay({
      accepted: basis(history),
      entries: history,
      targetIndex: 0,
      switched: false,
      dpr: 1,
    });
    expect(opening.updates.documentFrame).toEqual(frame);
    expect(opening.updates.totalSize).toEqual(size);
    expect(Object.keys(opening.updates.layers)).toEqual(['layer-1']);
  });

  it('carries exactly the eight fields of a navigation, and nothing else', () => {
    const history = rows(['layer-1']);
    const built = buildHistoryReplay({
      accepted: basis(history),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    expect(Object.keys(built.updates).sort()).toEqual(
      [
        'activeLayerId',
        'activeSelectionId',
        'deletedLayers',
        'documentFrame',
        'documentResolution',
        'layers',
        'selections',
        'totalSize',
      ].sort()
    );
  });

  it('keeps the active layer while the row still has it, and takes the top layer when it does not', () => {
    const history = rows(['layer-1', 'layer-2']);
    const kept = buildHistoryReplay({
      accepted: basis(history, { activeLayerId: 'layer-1' }),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    expect(kept.updates.activeLayerId).toBe('layer-1');
    const gone = buildHistoryReplay({
      accepted: basis(history, { activeLayerId: 'layer-not-there' }),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    expect(gone.updates.activeLayerId).toBe('layer-2');
    const none = buildHistoryReplay({
      accepted: basis(history, { activeLayerId: null }),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    expect(none.updates.activeLayerId).toBe('layer-2');
  });

  it('gives the deleted layers as a copy, never the accepted record', () => {
    const history = rows(['layer-1']);
    const deletedLayers: LayersRecord = { 'layer-gone': layer('layer-gone', 3) };
    const built = buildHistoryReplay({
      accepted: basis(history, { deletedLayers }),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    expect(built.updates.deletedLayers).not.toBe(deletedLayers);
    expect(built.updates.deletedLayers).toEqual(deletedLayers);
  });

  it('writes nothing it reads: the rows, the basis and the timeline are frozen and replay still succeeds', () => {
    const history = rows(['layer-1', 'layer-2']);
    expect(Object.isFrozen(history)).toBe(true);
    expect(() =>
      buildHistoryReplay({ accepted: basis(history), entries: history, targetIndex: 1, switched: true, dpr: 2 })
    ).not.toThrow();
  });

  it('passes the refusals of replay through as they were made, for the caller to report once the replay is accepted', () => {
    const history = rows(['layer-1']);
    recorded.results.length = 0;
    const built = buildHistoryReplay({
      accepted: basis(history),
      entries: history,
      targetIndex: 1,
      switched: false,
      dpr: 1,
    });
    const result = recorded.results.at(-1) as Awaited<ReturnType<typeof historyReplay.replayHistory>>;
    expect(built.diagnostics).toBe(result.diagnostics);
    expect(built.diagnostics).toEqual([]);
  });
});
