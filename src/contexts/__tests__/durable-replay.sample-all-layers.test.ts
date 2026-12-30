import { describe, expect, it, vi } from 'vitest';

import { makeMockCtx } from '../../__tests__/canvas-mock.ts';
import { createDeferredPromise } from '../../__tests__/fixtures/asset-registry.ts';
import { composeDurableDocument } from '../durable-compositor.ts';
import { legacyHistoryToDurable } from '../history-adapter.ts';
import { replayDurableDocument } from '../durable-replay.ts';
import { AssetRegistry } from '../asset-registry.ts';
import { createMaterializationKey, type MaterializationRequest } from '../materialization.ts';
import type { HistoryItem } from '../history-types.ts';
import type { Layer } from '../layer-types.ts';
import type { SmudgeToolArgs } from '../../tools/smudge.ts';
import { toolProcessors } from '../../tools/toolProcessors.ts';
import { OPEN_DOCUMENT_ACTION, TOOL_ACTION } from '../../util/constants.ts';

const size = { width: 200, height: 100 };
const frame = { x: 0, y: 0, ...size };
const pos = { x: 0, y: 0, ...size };

const blankLayer = (id: string, order: number, color: string, layerPos = pos): Layer => ({
  id,
  name: id,
  isBedrock: false,
  tmpCanvas: null,
  bitmap: null,
  visible: true,
  opacity: 1,
  locked: false,
  blendMode: 'source-over',
  order,
  pos: { ...layerPos },
  presentationBounds: null,
  source: { kind: 'blank', color, opacity: 1, isBedrock: false, pos: { ...layerPos } },
  operations: [],
});

const smudge = (x: number, sampleAllLayers: boolean): SmudgeToolArgs => ({
  toolName: 'smudge',
  size: 10,
  hardness: 100,
  strength: 80,
  points: [
    { x, y: 50 },
    { x: x + 20, y: 50 },
  ],
  algorithm: 2,
  layerBounds: { ...pos },
  documentBounds: { ...frame },
  sampleAllLayers,
});

const stroke = (id: string, layerId: string, args: SmudgeToolArgs): HistoryItem => ({
  id,
  actionName: TOOL_ACTION,
  layerId,
  args,
});

const documentWithLayers = (layerPos: typeof pos, ...items: HistoryItem[]) =>
  legacyHistoryToDurable(
    [
      {
        id: 'baseline',
        actionName: OPEN_DOCUMENT_ACTION,
        layerId: 'bottom',
        documentSource: {
          layers: {
            bottom: blankLayer('bottom', 0, '#ff0000', layerPos),
            top: blankLayer('top', 1, '#00000000', layerPos),
          },
          size,
          frame,
        },
      },
      ...items,
    ],
    { documentId: 'sample-doc' }
  ).document;
const documentWith = (...items: HistoryItem[]) => documentWithLayers(pos, ...items);

const request = (registry: AssetRegistry): MaterializationRequest => ({
  documentId: 'sample-doc',
  baselineAssetGeneration: registry.getDocumentGeneration('sample-doc'),
  operationSetRevision: 0,
  assetRegistry: registry,
});

// The counts are ceilings: a replay that needs fewer frames stays green, one that needs more or retires a frame it is still
// converting does not (PEWORK-1795).
describe('frame backing lifetime during nested Sample All Layers replay', () => {
  it.each([
    { first: 'top', maxFrames: 3, maxBytes: 240_000, abort: false },
    { first: 'bottom', maxFrames: 2, maxBytes: 160_000, abort: false },
    { first: 'top', maxFrames: 3, maxBytes: 240_000, abort: true },
  ])(
    'stays within $maxFrames cold frames during a $first-first replay and drains them (abort: $abort)',
    async ({ first, maxFrames, maxBytes, abort }) => {
      // Layer dimensions are deliberately distinct from the composition frame dimensions.
      const layerPos = { x: 0, y: 0, width: 40, height: 30 };
      const sampled = {
        ...smudge(5, true),
        layerBounds: layerPos,
        points: [
          { x: 5, y: 5 },
          { x: 20, y: 5 },
        ],
      };
      const replay = replayDurableDocument(
        documentWithLayers(layerPos, stroke('s1', first, sampled), stroke('s2', 'top', sampled))
      );
      const registry = new AssetRegistry();
      const frameCanvases: RecordingCanvas[] = [];
      const allBitmaps: { width: number; height: number; close: ReturnType<typeof vi.fn> }[] = [];
      let peak = 0;
      const liveFrames = () =>
        frameCanvases.filter((canvas) => canvas.width === frame.width && canvas.height === frame.height);
      class RecordingCanvas {
        width: number;
        height: number;

        constructor(width: number, height: number) {
          this.width = width;
          this.height = height;
          if (width === frame.width && height === frame.height) {
            frameCanvases.push(this);
            peak = Math.max(peak, liveFrames().length);
          }
        }

        getContext() {
          return makeMockCtx({ canvas: this as unknown as HTMLCanvasElement });
        }
      }

      const paused = createDeferredPromise<RecordingCanvas>();
      const releaseConversion = createDeferredPromise<void>();
      let didPause = false;
      const convertedFrames = new Set<RecordingCanvas>();
      vi.stubGlobal('OffscreenCanvas', RecordingCanvas);
      vi.stubGlobal('createImageBitmap', async (canvas: RecordingCanvas) => {
        const isFrame = frameCanvases.includes(canvas);
        if (isFrame && !didPause) {
          didPause = true;
          paused.resolve(canvas);
          await releaseConversion.promise;
        }
        if (isFrame) convertedFrames.add(canvas);
        const bitmap = { width: canvas.width, height: canvas.height, close: vi.fn() };
        allBitmaps.push(bitmap);
        return bitmap;
      });
      const processor = vi.spyOn(toolProcessors.smudge, 'imageProcessor').mockImplementation((params) => {
        if (!('bitmap' in params)) throw new Error('Smudge requires a bitmap');
        return () => [params.bitmap];
      });
      const controller = new AbortController();
      const composition = composeDurableDocument(replay, { ...request(registry), signal: controller.signal });
      try {
        const heldFrame = await Promise.race([
          paused.promise,
          composition.then(() => {
            throw new Error('Expected to encounter a nested frame conversion');
          }),
        ]);
        // Held at the sample taken before the stroke, not at the final picture.
        expect(processor).not.toHaveBeenCalled();
        expect(liveFrames()).toContain(heldFrame);
        const heldCount = liveFrames().length;
        const framesBeforeAbort = frameCanvases.length;
        expect(heldCount).toBeLessThanOrEqual(maxFrames);
        expect(liveFrames().reduce((bytes, canvas) => bytes + canvas.width * canvas.height * 4, 0)).toBeLessThanOrEqual(
          maxBytes
        );
        expect(convertedFrames.has(heldFrame)).toBe(false);
        if (abort) {
          controller.abort();
          expect(liveFrames()).toContain(heldFrame);
          expect(liveFrames()).toHaveLength(heldCount);
        }
        releaseConversion.resolve();
        if (abort) {
          await expect(composition).rejects.toMatchObject({ name: 'AbortError' });
          expect(frameCanvases).toHaveLength(framesBeforeAbort);
          expect(liveFrames()).toHaveLength(0);
        } else {
          const cold = await composition;
          cold.release();
          expect(Object.keys(cold.layers).sort()).toEqual(['bottom', 'top']);
          expect(liveFrames()).toHaveLength(0);
          expect(peak).toBeLessThanOrEqual(maxFrames);
          expect(convertedFrames.size).toBe(frameCanvases.length);

          const coldStarts = frameCanvases.length;
          const coldProcessorCalls = processor.mock.calls.length;
          expect(coldProcessorCalls).toBeGreaterThanOrEqual(2);
          peak = 0;
          const warm = await composeDurableDocument(replay, request(registry));
          warm.release();
          expect(frameCanvases.length - coldStarts).toBe(1);
          expect(peak).toBe(1);
          expect(processor).toHaveBeenCalledTimes(coldProcessorCalls);
          expect(liveFrames()).toHaveLength(0);
        }
      } finally {
        releaseConversion.resolve();
        try {
          await composition.then(
            (result) => result.release(),
            () => {}
          );
          registry.shutdown();
        } finally {
          vi.restoreAllMocks();
          vi.unstubAllGlobals();
        }
      }
      // The root's exact compositor receipt now retires both dimensions to zero, not a 1px placeholder.
      for (const canvas of frameCanvases) expect([canvas.width, canvas.height]).toEqual([0, 0]);
      expect(allBitmaps.length).toBeGreaterThan(0);
      for (const bitmap of allBitmaps) expect(bitmap.close).toHaveBeenCalledTimes(1);
    }
  );
});

describe('durable replay of Sample All Layers strokes', () => {
  it('captures the whole document as it was BEFORE the stroke, and only for strokes that need it', () => {
    const document = documentWith(
      stroke('b1', 'bottom', smudge(10, false)),
      stroke('t1', 'top', smudge(40, true)),
      stroke('b2', 'bottom', smudge(70, false))
    );
    const replay = replayDurableDocument(document);
    const top = replay.layers.top;
    const bottom = replay.layers.bottom;

    expect(bottom?.documentSamples).toBeUndefined();
    expect(Object.keys(top?.documentSamples ?? {})).toEqual(['0']);
    const captured = top?.documentSamples?.[0];
    // The bottom layer's first stroke is in the capture, its later one is not, and the top
    // layer is captured without the stroke being replayed.
    expect(captured?.layers.bottom?.operations).toHaveLength(1);
    expect(captured?.layers.top?.operations).toHaveLength(0);
    expect(captured?.frame).toEqual(replay.frame);
    // The capture shares the reducer's frozen records rather than copying pixels or args.
    expect(Object.isFrozen(captured?.layers.bottom)).toBe(true);
  });

  it('keys a stroke on the composite it read, not only on its own operations', () => {
    const registry = new AssetRegistry();
    const sampledOverOneStroke = replayDurableDocument(
      documentWith(stroke('b1', 'bottom', smudge(10, false)), stroke('t1', 'top', smudge(40, true)))
    );
    const sampledOverTwoStrokes = replayDurableDocument(
      documentWith(
        stroke('b1', 'bottom', smudge(10, false)),
        stroke('b2', 'bottom', smudge(70, false)),
        stroke('t1', 'top', smudge(40, true))
      )
    );
    const layerOnly = replayDurableDocument(
      documentWith(stroke('b1', 'bottom', smudge(10, false)), stroke('t1', 'top', smudge(40, false)))
    );
    const keyOf = (replay: typeof layerOnly) => createMaterializationKey(replay.layers.top!, request(registry));

    // The top layer's own operation list is identical in the first two documents; only what
    // lay underneath differs, and the cached raster must not be shared between them.
    expect(sampledOverOneStroke.layers.top?.operations).toEqual(sampledOverTwoStrokes.layers.top?.operations);
    expect(keyOf(sampledOverOneStroke)).not.toBe(keyOf(sampledOverTwoStrokes));
    // Stable for the same document.
    expect(keyOf(sampledOverOneStroke)).toBe(
      keyOf(
        replayDurableDocument(
          documentWith(stroke('b1', 'bottom', smudge(10, false)), stroke('t1', 'top', smudge(40, true)))
        )
      )
    );
    expect(keyOf(layerOnly)).not.toBe(keyOf(sampledOverOneStroke));
  });

  it('keeps keys small when strokes on two layers keep sampling each other', () => {
    const registry = new AssetRegistry();
    const items: HistoryItem[] = [];
    for (let index = 0; index < 40; index++) {
      items.push(stroke(`s${index}`, index % 2 === 0 ? 'top' : 'bottom', smudge(5 + (index % 7) * 10, true)));
    }
    const replay = replayDurableDocument(documentWith(...items));
    const key = createMaterializationKey(replay.layers.top!, request(registry));
    // Each capture names nested keys by id, so the key grows with this layer's own strokes,
    // not with the chain of captures (which doubles roughly every two strokes).
    expect(key.length).toBeLessThan(200_000);
    // Speed is bounded by counted work in durable-replay.sample-all-layers.work-bound.test.ts, not by wall time.
  });
});
