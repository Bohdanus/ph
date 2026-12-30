import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WorkspaceMemoryLedger } from '../../engine/memory/architecture-workspace-memory-ledger.ts';
import { makeMockCtx } from '../../__tests__/canvas-mock.ts';
import { AssetRegistry } from '../asset-registry.ts';
import type { DurableReplayLayer, DurableReplayResult } from '../durable-replay.ts';
import type { DurableLayerSnapshot, DurableOperation } from '../history-model.ts';
import { materializeLayer, type MaterializationRequest } from '../materialization.ts';
import { toolProcessors, type ProcessorToolParams } from '../../tools/toolProcessors.ts';

const composeDurableDocument = vi.hoisted(() => vi.fn());
vi.mock('../durable-compositor.ts', () => ({ composeDurableDocument }));

class StubOffscreenCanvas {
  width: number;
  height: number;
  private context: CanvasRenderingContext2D | null = null;
  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
  }
  getContext() {
    this.context ??= makeMockCtx({ canvas: this as unknown as HTMLCanvasElement });
    return this.context;
  }
  transferToImageBitmap() {
    return { width: this.width, height: this.height, close: vi.fn() };
  }
}

beforeEach(() => {
  vi.stubGlobal('OffscreenCanvas', StubOffscreenCanvas);
  composeDurableDocument.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pos = { x: 10, y: 20, width: 40, height: 30 };
const capturedFrame = { x: -5, y: 7, width: 200, height: 100 };

const snapshot = (id: string): DurableLayerSnapshot =>
  Object.freeze({
    id,
    name: id,
    isBedrock: false,
    visible: true,
    opacity: 1,
    locked: false,
    blendMode: 'source-over',
    order: 0,
    pos,
    source: Object.freeze({ kind: 'blank', color: '#00000000', opacity: 1, size: { width: 40, height: 30 } }),
  }) as unknown as DurableLayerSnapshot;

const smudgeOperation = (sampleAllLayers: boolean): DurableOperation =>
  Object.freeze({
    kind: 'apply-raster-processor',
    layerId: 'top',
    processorId: 'smudge',
    version: toolProcessors.smudge.replay.version,
    args: {
      toolName: 'smudge',
      size: 8,
      hardness: 100,
      strength: 80,
      points: [
        { x: 2, y: 2 },
        { x: 20, y: 2 },
      ],
      algorithm: 2,
      layerBounds: pos,
      sampleAllLayers,
    },
  }) as DurableOperation;

const captured = { frame: capturedFrame, layers: {} } as unknown as DurableReplayResult;

const layerWith = (operation: DurableOperation, documentSamples?: Record<number, DurableReplayResult>) =>
  Object.freeze({
    snapshot: snapshot('top'),
    operations: Object.freeze([operation]),
    ...(documentSamples ? { documentSamples } : {}),
  }) as DurableReplayLayer;

const request = (registry: AssetRegistry): MaterializationRequest => ({
  documentId: 'doc',
  baselineAssetGeneration: registry.getDocumentGeneration('doc'),
  operationSetRevision: 0,
  frame: { x: 0, y: 0, width: 300, height: 300 },
  pixelGridFrame: { x: 0, y: 0, width: 300, height: 300 },
  assetRegistry: registry,
});

describe('durable materialization of Sample All Layers strokes', () => {
  it('composites the captured document and hands it to the processor beside the layer', async () => {
    const compositeBitmap = { width: 200, height: 100, close: vi.fn() };
    const release = vi.fn();
    composeDurableDocument.mockResolvedValue({ bitmap: compositeBitmap, frame: capturedFrame, release });
    const seen: ProcessorToolParams[] = [];
    vi.spyOn(toolProcessors.smudge, 'imageProcessor').mockImplementation((params) => () => {
      seen.push(params as ProcessorToolParams);
      return [new StubOffscreenCanvas(40, 30) as unknown as OffscreenCanvas];
    });

    const registry = new AssetRegistry();
    const memoryLedger = new WorkspaceMemoryLedger(1_000_000);
    const result = await materializeLayer(layerWith(smudgeOperation(true), { 0: captured }), {
      ...request(registry),
      memoryLedger,
    });

    expect(composeDurableDocument).toHaveBeenCalledTimes(1);
    const [replayArgument, composeRequest] = composeDurableDocument.mock.calls[0] as [
      DurableReplayResult,
      Record<string, unknown>,
    ];
    expect(replayArgument).toBe(captured);
    // Composited on the CAPTURED frame, not on the frame of the document being materialized.
    expect(composeRequest.frame).toEqual(capturedFrame);
    expect(composeRequest.pixelGridFrame).toEqual(capturedFrame);
    expect(composeRequest.memoryLedger).toBe(memoryLedger);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.documentSample).toEqual({ bitmap: compositeBitmap, x: -5, y: 7 });
    // The composite lives only as long as the processor call.
    expect(release).toHaveBeenCalledTimes(1);
    result.lease.release();
  });

  it('does not composite anything for a stroke that reads its own layer', async () => {
    const seen: ProcessorToolParams[] = [];
    vi.spyOn(toolProcessors.smudge, 'imageProcessor').mockImplementation((params) => () => {
      seen.push(params as ProcessorToolParams);
      return [new StubOffscreenCanvas(40, 30) as unknown as OffscreenCanvas];
    });
    const registry = new AssetRegistry();
    const result = await materializeLayer(layerWith(smudgeOperation(false)), request(registry));
    expect(composeDurableDocument).not.toHaveBeenCalled();
    expect(seen[0]?.documentSample).toBeUndefined();
    result.lease.release();
  });

  it('releases the composite even when the processor throws', async () => {
    const release = vi.fn();
    composeDurableDocument.mockResolvedValue({
      bitmap: { width: 1, height: 1, close: vi.fn() },
      frame: capturedFrame,
      release,
    });
    vi.spyOn(toolProcessors.smudge, 'imageProcessor').mockImplementation(() => () => {
      throw new Error('processor failed');
    });
    const registry = new AssetRegistry();
    await expect(
      materializeLayer(layerWith(smudgeOperation(true), { 0: captured }), request(registry))
    ).rejects.toThrow('processor failed');
    expect(release).toHaveBeenCalledTimes(1);
  });
});
