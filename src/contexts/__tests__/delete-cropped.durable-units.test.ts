/**
 * PLACE IN: src/contexts/__tests__/delete-cropped.durable-units.test.ts (no registration needed under src/).
 *
 * The durable half of Delete Cropped Pixels, one rule at a time, with hand-built layers (no live editor):
 *  - the cache key of a trimmed layer names the frame it was trimmed to and the layer it was cut from, so two layers
 *    that differ only there never share a materialized bitmap
 *  - the durable presentation path declines a trimmed layer, so the legacy renderer keeps drawing it
 *  - a repeated entry id on a crop that deletes is an edit that was lost, not a harmless repeat, even when its frame is the one
 *    the document already has
 *  - the append boundary refuses a deleting field that is not exactly `true`, and a frame-change entry that carries
 *    one converts to an operation that carries it
 */
import { beforeEach, describe, expect, it } from 'vitest';

import { AssetRegistry } from '../asset-registry.ts';
import type { DocumentFrame } from '../document-frame.ts';
import { durableLayerPresentationMismatch } from '../durable-render-projection.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { planHistoryAppend, validatePlannedDurableEntry } from '../history-append.ts';
import type { DurableLayerSnapshot } from '../history-model.ts';
import type { HistoryItem } from '../history-types.ts';
import { createMaterializationKey, type MaterializationRequest } from '../materialization.ts';
import { OPEN_DOCUMENT_ACTION, SET_DOCUMENT_FRAME_ACTION } from '../../util/constants.ts';
import { createMockLayer } from '../../__tests__/fixtures/layer.ts';
import { stubPixelOffscreenCanvas } from '../../__tests__/fixtures/pixelCanvas.ts';

beforeEach(() => {
  stubPixelOffscreenCanvas();
});

const POS = { x: 0, y: 0, width: 12, height: 10 };

function snapshot(color: string, pos = POS): DurableLayerSnapshot {
  return Object.freeze({
    id: 'layer',
    name: 'layer',
    isBedrock: false,
    visible: true,
    opacity: 1,
    fillOpacity: 1,
    locked: false,
    blendMode: 'source-over' as const,
    order: 1,
    pos,
    source: Object.freeze({
      kind: 'blank' as const,
      color,
      opacity: 1,
      size: { width: pos.width, height: pos.height },
    }),
  });
}

const plain = (color = '#ff0000', pos = POS): DurableReplayLayer =>
  Object.freeze({ snapshot: snapshot(color, pos), operations: Object.freeze([]) });

const trimmed = (from: DurableReplayLayer, frame: DocumentFrame): DurableReplayLayer =>
  Object.freeze({
    snapshot: from.snapshot,
    operations: Object.freeze([]),
    clippedFrom: Object.freeze({ layer: from, frame: Object.freeze({ ...frame }) }),
  });

const registry = new AssetRegistry();
const request = (extra: Partial<MaterializationRequest> = {}): MaterializationRequest => ({
  documentId: 'doc',
  baselineAssetGeneration: 1,
  operationSetRevision: 1,
  assetRegistry: registry,
  ...extra,
});

describe('the cache key of a trimmed layer', () => {
  const FRAME = { x: 2, y: 2, width: 6, height: 5 };

  it('is stable for the same trim, and differs from the layer it was cut from', () => {
    const base = plain();
    const key = createMaterializationKey(trimmed(base, FRAME), request());
    expect(createMaterializationKey(trimmed(plain(), { ...FRAME }), request())).toBe(key);
    expect(key).not.toBe(createMaterializationKey(base, request()));
  });

  it.each<[string, DocumentFrame]>([
    ['x', { ...FRAME, x: 3 }],
    ['y', { ...FRAME, y: 3 }],
    ['width', { ...FRAME, width: 7 }],
    ['height', { ...FRAME, height: 4 }],
  ])('differs when only the frame %s differs', (_name, other) => {
    expect(createMaterializationKey(trimmed(plain(), other), request())).not.toBe(
      createMaterializationKey(trimmed(plain(), FRAME), request())
    );
  });

  it('differs when only the layer it was cut from differs, and in each of its fields', () => {
    const key = createMaterializationKey(trimmed(plain('#ff0000'), FRAME), request());
    expect(createMaterializationKey(trimmed(plain('#00ff00'), FRAME), request())).not.toBe(key);
    expect(createMaterializationKey(trimmed(plain('#ff0000', { ...POS, width: 13 }), FRAME), request())).not.toBe(key);
  });

  it('names a trim of a trim by both frames', () => {
    const first = trimmed(plain(), { x: 1, y: 1, width: 10, height: 8 });
    const nested = (inner: DocumentFrame, outer: DocumentFrame) =>
      createMaterializationKey(trimmed(trimmed(plain(), inner), outer), request());
    const base = nested({ x: 1, y: 1, width: 10, height: 8 }, FRAME);
    expect(nested({ x: 1, y: 1, width: 9, height: 8 }, FRAME)).not.toBe(base);
    expect(nested({ x: 1, y: 1, width: 10, height: 8 }, { ...FRAME, width: 5 })).not.toBe(base);
    expect(createMaterializationKey(trimmed(first, FRAME), request())).toBe(base);
  });

  it('does not depend on the document frame it is asked for beyond what an untrimmed layer does', () => {
    const asked = (frame: DocumentFrame) => createMaterializationKey(trimmed(plain(), FRAME), request({ frame }));
    // The cut-from layer is keyed without a frame: the same layer in two frames keeps one inner key, the outer one differs.
    expect(asked({ x: 0, y: 0, width: 20, height: 20 })).not.toBe(asked({ x: 1, y: 0, width: 20, height: 20 }));
  });
});

describe('the durable presentation path and a trimmed layer', () => {
  it('declines it by name, and does not decline the layer it was cut from for that reason', () => {
    const existing = createMockLayer({ id: 'layer', name: 'layer', pos: POS });
    const from = plain();
    const replayOf = (layer: DurableReplayLayer) =>
      durableLayerPresentationMismatch(layer as DurableReplayResult['layers'][string], existing, POS);
    expect(replayOf(trimmed(from, { x: 2, y: 2, width: 6, height: 5 }))).toBe(
      'a trimmed layer is not pixel-parity approved'
    );
    expect(replayOf(from)).not.toBe('a trimmed layer is not pixel-parity approved');
  });
});

const OPEN_FRAME = { x: 0, y: 0, width: 12, height: 10 };
const openOf = (frame: DocumentFrame): HistoryItem => ({
  id: 'open',
  actionName: OPEN_DOCUMENT_ACTION,
  layerId: 'layer',
  documentSource: {
    layers: {
      layer: createMockLayer({
        id: 'layer',
        name: 'a.png',
        order: 0,
        isBedrock: true,
        pos: { ...frame },
        bitmap: new OffscreenCanvas(frame.width, frame.height),
      }),
    },
    size: { width: frame.width, height: frame.height },
    frame,
  },
});
const openEntry = openOf(OPEN_FRAME);

describe('a repeated crop entry and a crop to the frame the document already has', () => {
  const FRAME = OPEN_FRAME;
  const open = openOf;
  const crop = (args: Record<string, unknown>) => ({
    id: 'crop',
    actionName: SET_DOCUMENT_FRAME_ACTION,
    layerId: 'document',
    args,
  });

  const convert = (args: Record<string, unknown>) =>
    legacyHistoryToDurable([open(FRAME), crop({ previousFrame: FRAME, nextFrame: { ...FRAME }, ...args })] as never, {
      documentId: 'doc',
      registry: new AssetRegistry(),
    });

  it('is an edit when it deletes: a repeated id on it is an error, and only a warning when it deletes nothing', () => {
    const NEXT = { x: 2, y: 2, width: 6, height: 5 };
    // Both entries are named "crop": the second is a repeat, and whether it matters depends on what it would have done.
    const withRepeat = (again: Record<string, unknown>) =>
      legacyHistoryToDurable(
        [
          openEntry,
          crop({ previousFrame: FRAME, nextFrame: NEXT }),
          crop({ previousFrame: NEXT, nextFrame: { ...NEXT }, ...again }),
        ] as never,
        { documentId: 'doc', registry: new AssetRegistry() }
      );
    const deleting = withRepeat({ deleteCropped: true });
    const nothingDeleted = withRepeat({});
    expect(deleting.diagnostics.map(({ severity }) => severity)).toContain('error');
    expect(deleting.firstErrorIndex).toBe(2);
    expect(nothingDeleted.diagnostics.map(({ severity }) => severity)).not.toContain('error');
    expect(nothingDeleted.firstErrorIndex).toBeUndefined();
  });

  it('carries the deleting field from the entry into the operation, and nothing else it was not given', () => {
    const { document } = convert({ deleteCropped: true });
    const operation = document.history.at(-1)!.operation as unknown as Record<string, unknown>;
    expect(operation.kind).toBe('set-document-frame');
    expect(Object.keys(operation).sort()).toEqual(['deleteCropped', 'kind', 'next', 'previous']);
    expect(operation.deleteCropped).toBe(true);
  });
});

describe('the append boundary reads the deleting field strictly', () => {
  const FRAME = { x: 0, y: 0, width: 12, height: 10 };
  const NEXT = { x: 2, y: 2, width: 6, height: 5 };
  const planOf = (extra: Record<string, unknown>) =>
    planHistoryAppend({
      item: {
        id: 'crop',
        actionName: SET_DOCUMENT_FRAME_ACTION,
        layerId: 'document',
        args: { previousFrame: FRAME, nextFrame: NEXT, ...extra },
      } as never,
      timeline: { entries: [openEntry], cursor: 0, branchRevision: 0 },
      currentFrame: FRAME,
    });
  /** The entry as the legacy history holds it, and the durable entry planned for it, with the operation edited. */
  const withOperation = (
    args: Record<string, unknown>,
    edit: (operation: Record<string, unknown>) => Record<string, unknown>
  ) => {
    const planned = planOf({ deleteCropped: true });
    const durable = planned.durableEntry!;
    const entry = { ...planned.entry, args: { previousFrame: FRAME, nextFrame: NEXT, ...args } };
    return {
      entry,
      durable: { ...durable, operation: edit({ ...(durable.operation as unknown as Record<string, unknown>) }) },
    };
  };
  const reasonFor = (entry: unknown, durable: unknown) => validatePlannedDurableEntry(entry as never, durable as never);

  it('plans an entry that deletes, carrying the field to the operation, and accepts it as written', () => {
    const planned = planOf({ deleteCropped: true });
    expect(planned.diagnostics).toEqual([]);
    expect(planned.durableEntry?.operation).toMatchObject({ kind: 'set-document-frame', deleteCropped: true });
    expect(reasonFor(planned.entry, planned.durableEntry)).toBeNull();
  });

  it('plans an entry that does not delete with no deleting field at all', () => {
    const planned = planOf({});
    expect(planned.durableEntry?.operation).not.toHaveProperty('deleteCropped');
    expect(reasonFor(planned.entry, planned.durableEntry)).toBeNull();
  });

  it('refuses a plan whose operation does not delete for an entry that does, and the other way round', () => {
    const dropped = withOperation({ deleteCropped: true }, ({ deleteCropped: _gone, ...rest }) => rest);
    expect(reasonFor(dropped.entry, dropped.durable)).toMatch(/pixel deletion/);
    const invented = withOperation({}, (operation) => operation);
    expect(reasonFor(invented.entry, invented.durable)).toMatch(/pixel deletion/);
  });

  it.each([
    ['false', false],
    ['a string', 'yes'],
    ['a number', 1],
  ])('refuses an operation whose deleting field is %s even when the entry says the same', (_name, value) => {
    const { entry, durable } = withOperation({ deleteCropped: value }, (operation) => ({
      ...operation,
      deleteCropped: value,
    }));
    expect(reasonFor(entry, durable)).not.toBeNull();
  });
});
