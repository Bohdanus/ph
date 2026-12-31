import {
  contentFrameAfterGrowth,
  contentFrameAfterScale,
  runInRecordedFrame,
  type ContentFrame,
} from './raster-frame.ts';
import { restoreToolRasterBacking } from './raster-processor-backing.ts';
import { assertBackingBudget, captureRasterBacking } from './raster-backing.ts';
import type { BitmapSource, Pos, Size } from './general-types.ts';
import type { DocumentFrame } from './document-frame.ts';
import type { DurableOperation } from './history-model.ts';
import { type RuntimeAssetRegistry, type MaterializationLease } from './asset-registry.ts';
import {
  operationAt,
  placedAt,
  startPos,
  type DurableReplayLayer,
  type DurableReplayResult,
} from './durable-replay.ts';
import { toolProcessors, type ToolProcessorDefinition } from '../tools/toolProcessors.ts';
import { ProcessorVersionError, resolveToolProcessorVersion } from '../tools/processorVersions.ts';
import { requireCanvasFilter } from '../util/canvas-filter.ts';
import type { ToolArgs } from './tool-types.ts';
import { MAX_AFFINE_PIXELS } from './affine-transform.ts';
import {
  assertProcessorStagingBudget,
  drawEvaluatedPresentation,
  evaluatePresentation,
  getProcessorRasterSize,
  renderRasterBacking,
  scaleTextArgs,
  scaleVectorArgs,
  type PresentationOperation,
} from './presentation-evaluator.ts';
import { toOwnedBitmap } from './materialization-bitmap.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { finishDisposals } from './disposal-errors.ts';
import { resampleRaster, scaleLayerPos } from './image-size.ts';
import { clipRaster, keptRasterRect } from './delete-cropped.ts';
// A cycle by design: a Sample All Layers stroke composites the document it was made over, and that
// composite materializes layers. Only called at run time, never during module evaluation.
import { composeDurableDocument } from './durable-compositor.ts';
import type { WorkspaceMemoryLedger } from '../engine/memory/architecture-workspace-memory-ledger.ts';
import type { HeavyRelease } from './open-physical-scope.ts';

export type MaterializationRequest = Readonly<{
  documentId: string;
  baselineAssetGeneration: number;
  operationSetRevision: number;
  frame?: DocumentFrame;
  pixelGridFrame?: DocumentFrame;
  assetRegistry: RuntimeAssetRegistry;
  /** Nested document samples share the caller's backing policy. Export can cover them in its job reservation. */
  memoryLedger?: WorkspaceMemoryLedger | null;
  /** Explicit same-owner delegation from the compositor, never an ambient heavy grant. */
  operationOwner?: HeavyRelease;
  /** Internal currentness check supplied by the owning compositor child. */
  operationCurrent?: () => boolean;
  signal?: AbortSignal;
}>;

type MaterializationCanvas = OffscreenCanvas | HTMLCanvasElement;

export type ResolvedLayerSourceBitmap = Readonly<{
  bitmap: BitmapSource;
  release: () => void;
  size: Size;
  borrowed: boolean;
  /** Where the source arrives, when only its pixels could say (`DurablePlacement.start` is `null`). */
  pos?: Pos;
  /** The content frame the source arrives with, when its earlier state's pixels say it (`raster-frame.ts`). */
  contentFrame?: ContentFrame;
}>;

export type MaterializedLayer = Readonly<{
  layerId: string;
  bitmap: BitmapSource;
  bounds: Pos;
  visible: boolean;
  opacity: number;
  blendMode: GlobalCompositeOperation;
  lease: MaterializationLease<PlacedRaster>;
}>;

/** Where a materialized raster stands, and where the layer's first raster lies in it (`raster-frame.ts`). */
type PlacedRaster = Pos & { contentFrame?: ContentFrame };

export type MaterializedDocument = Readonly<{
  replay: DurableReplayResult;
  layers: Readonly<Record<string, MaterializedLayer>>;
  release: () => void;
}>;

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.keys(value as object)
      .sort()
      .map((key) => [key, stableValue((value as Record<string, unknown>)[key])])
  );
}

function stableStringify(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function createCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  const safeWidth = Math.max(1, Math.ceil(width));
  const safeHeight = Math.max(1, Math.ceil(height));
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(safeWidth, safeHeight);
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    try {
      canvas.width = safeWidth;
      canvas.height = safeHeight;
      return canvas;
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  }
  throw new Error('No canvas implementation is available for materialization');
}

function alignBoundsToFrame(bounds: Pos, frame: DocumentFrame): Pos {
  const left = Math.floor(bounds.x - frame.x);
  const top = Math.floor(bounds.y - frame.y);
  const right = Math.ceil(bounds.x + bounds.width - frame.x);
  const bottom = Math.ceil(bounds.y + bounds.height - frame.y);
  return {
    x: frame.x + left,
    y: frame.y + top,
    width: right - left,
    height: bottom - top,
  };
}

function context2d(
  canvas: OffscreenCanvas | HTMLCanvasElement
): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('A 2D canvas context is required for materialization');
  return context as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
}

function layerSize(layer: DurableReplayLayer): Size {
  const { width, height } = startPos(layer);
  return { width, height };
}

function assertDocumentGeneration(request: MaterializationRequest): void {
  if (request.operationCurrent && !request.operationCurrent())
    throw new DOMException('Materialization operation revoked', 'AbortError');
  if (request.assetRegistry.getDocumentGeneration(request.documentId) !== request.baselineAssetGeneration) {
    throw new DOMException('Materialization invalidated by document disposal', 'AbortError');
  }
}

/**
 * Whether the producer may still publish: its request was not aborted and the document it works for is the generation it started
 * from. Asked after every await that hands the producer something new (a nested layer, a borrowed copy, a staged raster, a document
 * sample), so a result that was revoked while it was on its way is dropped by the one that acquired it, not started on (PEWORK-1744).
 */
function assertProducerAuthority(request: MaterializationRequest): void {
  if (request.signal?.aborted) throw new DOMException('Materialization aborted', 'AbortError');
  assertDocumentGeneration(request);
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const nameGetter = Object.getOwnPropertyDescriptor(DOMException.prototype, 'name')?.get;
  if (!nameGetter) return false;
  try {
    return Reflect.apply(nameGetter, error, []) === 'AbortError';
  } catch {
    return false;
  }
}

/**
 * The implementation a durable operation was recorded with: the registry's entry when the recorded
 * version is the registry's, a retired implementation otherwise. A version nobody implements is
 * refused, never answered with the newest algorithm. The messages are the long-standing ones; the
 * typed cause rides along on `cause`.
 */
function resolveRecordedProcessor(
  kind: 'filter' | 'raster processor',
  toolName: string,
  version: number
): ToolProcessorDefinition {
  try {
    return resolveToolProcessorVersion(toolName, version);
  } catch (error) {
    if (!(error instanceof ProcessorVersionError)) throw error;
    const unknown = kind === 'raster processor' && error.code === 'unknown-processor';
    throw new Error(`${unknown ? 'Unknown' : 'Unsupported'} ${kind} ${toolName} v${version}`, { cause: error });
  }
}

function presentationOperations(operations: readonly DurableOperation[]): PresentationOperation[] {
  const normalized: PresentationOperation[] = [];
  for (const operation of operations) {
    if (operation.kind === 'apply-affine-transform') {
      normalized.push({ kind: 'affine-transform', transform: operation.transform });
      continue;
    }
    if (operation.kind !== 'apply-filter') continue;

    const processor = resolveRecordedProcessor('filter', operation.filter.toolName, operation.filter.version);
    // Version gating remains durable-record-specific. The shared evaluator only
    // receives the normalized, versionless filter needed to render it.
    if (processor.requiresCanvasFilter) requireCanvasFilter(operation.filter.toolName);
    normalized.push({
      kind: 'filter',
      toolName: operation.filter.toolName,
      args: operation.filter.args,
    });
  }
  return normalized;
}

function isNoOpColorReplacement(operation: DurableOperation): boolean {
  if (operation.kind !== 'apply-raster-processor' || operation.processorId !== 'color-replacement') return false;
  const opacity = operation.args.alpha;
  return typeof opacity === 'number' && Number.isFinite(opacity) && opacity <= 0;
}

/** Refuse an over-budget first processor before resolving or creating its source raster. */
function preflightFirstRasterProcessor(layer: DurableReplayLayer): void {
  for (let processorIndex = 0; processorIndex < layer.operations.length; processorIndex++) {
    const operation = layer.operations[processorIndex];
    if (!operation || operation.kind !== 'apply-raster-processor') continue;

    const processor = resolveRecordedProcessor('raster processor', operation.processorId, operation.version);
    if (isNoOpColorReplacement(operation)) continue;
    if (processor.maxStagingPixelCount === undefined) return;

    const position = placedAt(startPos(layer), layer.placement, processorIndex);
    const evaluation = evaluatePresentation({
      position,
      sourceSize: { width: position.width, height: position.height },
      operations: presentationOperations(layer.operations.slice(0, processorIndex)),
      mode: 'layer-bounds',
    });
    const rasterSize = getProcessorRasterSize(evaluation.localBounds);
    assertProcessorStagingBudget(rasterSize.width, rasterSize.height, processor.maxStagingPixelCount);
    return;
  }
}

/**
 * Resolves the raster a layer starts from, and says whether the caller may
 * publish it as this layer's own result. `borrowed` is true for the registry's
 * asset, whose bitmap the registry — or the legacy runtime layer behind a
 * borrowed baseline — owns and may close, and for a text source, whose surface
 * the text creator keeps in its own cache and answers again to the next layer
 * that asks for the same text (PEWORK-1600). Every other source is created
 * here, so nothing outside this call can reach it.
 */
export async function resolveLayerSourceBitmap(
  layer: DurableReplayLayer,
  request: MaterializationRequest
): Promise<ResolvedLayerSourceBitmap> {
  assertProducerAuthority(request);
  if (layer.resampledFrom) {
    const { layer: before, size, method, frames } = layer.resampledFrom;
    const materialized = await materializeLayer(before, unframedRequest(request));
    try {
      assertProducerAuthority(request);
      const pos = frames && scaleLayerPos(materialized.bounds, frames.previous, frames.next);
      const target = pos ? { width: pos.width, height: pos.height } : size;
      const bitmap = resampleRaster(materialized.bitmap, target, method);
      const contentFrame = contentFrameAfterScale(
        materialized.lease.metadata.contentFrame,
        layer.resampledFrom.factor?.x ?? 1,
        layer.resampledFrom.factor?.y ?? 1
      );
      return {
        bitmap,
        release: () => undefined,
        size: target,
        borrowed: false,
        ...(pos ? { pos } : {}),
        ...(before.placement && contentFrame ? { contentFrame } : {}),
      };
    } finally {
      materialized.lease.release();
    }
  }
  if (layer.clippedFrom) {
    const { layer: before, frame } = layer.clippedFrom;
    const materialized = await materializeLayer(before, unframedRequest(request));
    try {
      assertProducerAuthority(request);
      const bitmap = clipRaster(materialized.bitmap, keptRasterRect(materialized.bounds, materialized.bitmap, frame));
      // `before`, not `layer`: an edit made after the trim adds a placement to `layer`, whose place is then its own.
      const pos = before.placement ? materialized.bounds : undefined;
      const size = pos ? { width: pos.width, height: pos.height } : layerSize(layer);
      const { contentFrame } = materialized.lease.metadata;
      return {
        bitmap,
        release: () => undefined,
        size,
        borrowed: false,
        ...(pos ? { pos } : {}),
        ...(before.placement && contentFrame ? { contentFrame } : {}),
      };
    } finally {
      materialized.lease.release();
    }
  }
  const { source } = layer.snapshot;
  if (source.kind === 'raster') {
    const lease = await request.assetRegistry.resolve(source.assetId, request.signal);
    return { bitmap: lease.bitmap, release: lease.release, size: layerSize(layer), borrowed: true };
  }
  if (source.kind === 'legacy-tool') throw new Error(`Legacy source ${source.toolName} requires an explicit adapter`);
  const renderSize = layerSize(layer);
  if (source.kind === 'blank') {
    const canvas = createCanvas(renderSize.width, renderSize.height);
    try {
      const ctx = context2d(canvas);
      ctx.fillStyle = source.color;
      ctx.globalAlpha = source.opacity;
      ctx.fillRect(0, 0, renderSize.width, renderSize.height);
      return {
        bitmap: canvas,
        release: () => undefined,
        size: renderSize,
        borrowed: false,
      };
    } catch (error) {
      releaseCanvas(canvas);
      throw error;
    }
  } else {
    const toolName = source.toolName;
    const processor = toolProcessors[toolName as keyof typeof toolProcessors];
    if (!processor?.creator) throw new Error(`Source tool ${toolName} is not a deterministic creator`);
    const sourceRenderSize = source.kind === 'vector' || source.kind === 'text' ? renderSize : source.size;
    const args =
      source.kind === 'vector' && source.sourcePos.width > 0 && source.sourcePos.height > 0
        ? (scaleVectorArgs(source.args as unknown as Record<string, unknown>, source.sourcePos, {
            x: 0,
            y: 0,
            ...renderSize,
          }) as unknown as ToolArgs)
        : source.kind === 'text' && source.sourcePos.width > 0 && source.sourcePos.height > 0
          ? (scaleTextArgs(source.args as unknown as Record<string, unknown>, source.sourcePos, {
              x: 0,
              y: 0,
              ...renderSize,
            }) as unknown as ToolArgs)
          : (source.args as ToolArgs);
    const backingScale = source.kind === 'paint' ? source.backingScale : undefined;
    if (backingScale !== undefined && (!Number.isFinite(backingScale) || backingScale <= 0)) {
      throw new Error('Invalid durable paint backing scale');
    }
    if (backingScale !== undefined && backingScale > 1) {
      assertBackingBudget(
        Math.floor(sourceRenderSize.width * backingScale),
        Math.floor(sourceRenderSize.height * backingScale)
      );
    }
    const [created] = processor.imageProcessor({ size: sourceRenderSize, backingScale })(args);
    if (!created) throw new Error(`Source tool ${toolName} produced no raster`);
    return {
      bitmap: created,
      release: () => undefined,
      size: { width: created.width, height: created.height },
      // The text creator's surface is the cache's, not this replay's: giving it back (as every owned raster is, once a
      // later step replaces it) would leave the next replay of the same text a surface with no pixels and no size.
      borrowed: source.kind === 'text',
    };
  }
}

/**
 * An unevaluated copy of `bitmap` at `size`, owned by the caller.
 *
 * Deliberately a plain blit rather than a retained-segment render: it must not
 * evaluate the presentation, because the one caller that needs it is the
 * presentation whose extent the affine raster caps refuse.
 */
function copyOwnedBitmap(bitmap: BitmapSource, size: Size): Promise<BitmapSource> {
  return ownedFromScratch(createCanvas(size.width, size.height), (ctx) =>
    ctx.drawImage(bitmap as CanvasImageSource, 0, 0, size.width, size.height)
  );
}

/**
 * Paint a canvas made here and hand its pixels over as an owned bitmap. The canvas is given back once the conversion
 * has settled, or as soon as a step fails; where the conversion answers the canvas itself (no `createImageBitmap`),
 * it is the result and its owner retires it.
 */
async function ownedFromScratch(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  paint: (context: ReturnType<typeof context2d>) => void
): Promise<BitmapSource> {
  let owned: BitmapSource | undefined;
  try {
    paint(context2d(canvas));
    owned = await toOwnedBitmap(canvas);
    return owned;
  } finally {
    if (owned !== canvas) releaseCanvas(canvas);
  }
}

/** Retires a raster this replay owns: closes a bitmap, or gives a canvas's backing store back. */
function closeOwnedBitmap(bitmap: BitmapSource) {
  if (typeof (bitmap as { close?: unknown }).close === 'function') {
    (bitmap as ImageBitmap).close();
  } else if ('getContext' in bitmap) {
    releaseCanvas(bitmap as HTMLCanvasElement);
  }
}

/** Cleanup after a failure: every step runs, and a refusal is reported so it never replaces that failure. */
function disposeAfterFailure(steps: Iterable<() => void>) {
  try {
    finishDisposals(steps);
  } catch (error) {
    console.error('Unable to release every materialization resource', error);
  }
}

/** The request a resampled layer's earlier state is materialized under: its own bounds, on no frame's grid. */
function unframedRequest(request: MaterializationRequest): MaterializationRequest {
  const { frame: _frame, pixelGridFrame: _pixelGridFrame, ...rest } = request;
  void [_frame, _pixelGridFrame];
  return rest;
}

/**
 * The request a Sample All Layers composite is materialized under: the durable compositor's
 * (`composeDurableDocument` drops `frame` and grids every layer on the captured document frame).
 */
function documentSampleRequest(request: MaterializationRequest, sample: DurableReplayResult): MaterializationRequest {
  const { frame: _frame, ...rest } = request;
  void _frame;
  return { ...rest, pixelGridFrame: sample.frame };
}

/**
 * Small ids for nested materialization keys. A Sample All Layers stroke's key names the keys of
 * every layer it composited, and those can name earlier composites in turn; embedding them as text
 * would grow keys geometrically when strokes on two layers sample each other. An id stands for
 * exactly one key string for as long as it is in this table and is never reissued, so equal ids
 * always mean equal keys. An evicted key gets a fresh id, which costs a cache miss, never a
 * wrong hit.
 */
const nestedKeyIds = new Map<string, number>();
let nextNestedKeyId = 0;
const MAX_NESTED_KEY_IDS = 1024;

/** Read-only view of the interned keys, for a memory census. */
export function nestedMaterializationKeys(): readonly string[] {
  return [...nestedKeyIds.keys()];
}

function internNestedKey(key: string): number {
  const existing = nestedKeyIds.get(key);
  if (existing !== undefined) {
    nestedKeyIds.delete(key);
    nestedKeyIds.set(key, existing);
    return existing;
  }
  const id = nextNestedKeyId++;
  nestedKeyIds.set(key, id);
  if (nestedKeyIds.size > MAX_NESTED_KEY_IDS) {
    const oldest = nestedKeyIds.keys().next();
    if (!oldest.done) nestedKeyIds.delete(oldest.value);
  }
  return id;
}

/** What each captured composite of `layer` depends on: frame, and every visible layer's look and key. */
function documentSampleKeys(
  layer: DurableReplayLayer,
  request: MaterializationRequest,
  memo: Map<DurableReplayLayer, Map<string, string>>
): unknown[] | undefined {
  if (!layer.documentSamples) return undefined;
  return Object.entries(layer.documentSamples)
    .sort(([left], [right]) => Number(left) - Number(right))
    .map(([index, sample]) => {
      const nestedRequest = documentSampleRequest(request, sample);
      const layers = Object.values(sample.layers)
        .filter((captured) => captured.snapshot.visible)
        .sort((left, right) => left.snapshot.order - right.snapshot.order)
        .map((captured) => [
          stableValue(captured.snapshot),
          internNestedKey(materializationKeyWithMemo(captured, nestedRequest, memo)),
        ]);
      return [Number(index), sample.frame, layers];
    });
}

export function createMaterializationKey(layer: DurableReplayLayer, request: MaterializationRequest): string {
  return materializationKeyWithMemo(layer, request, new Map());
}

/**
 * `createMaterializationKey`, visiting each captured layer record once per call: captures share
 * their frozen records, so without the memo a chain of mutual Sample All Layers strokes would be
 * walked once per path rather than once per record.
 */
function materializationKeyWithMemo(
  layer: DurableReplayLayer,
  request: MaterializationRequest,
  memo: Map<DurableReplayLayer, Map<string, string>>
): string {
  const requestSignature = stableStringify([request.pixelGridFrame ?? null, request.frame ?? null]);
  const memoized = memo.get(layer)?.get(requestSignature);
  if (memoized !== undefined) return memoized;
  const key = computeMaterializationKey(layer, request, memo);
  const byRequest = memo.get(layer) ?? new Map<string, string>();
  byRequest.set(requestSignature, key);
  memo.set(layer, byRequest);
  return key;
}

function computeMaterializationKey(
  layer: DurableReplayLayer,
  request: MaterializationRequest,
  memo: Map<DurableReplayLayer, Map<string, string>>
): string {
  const operations = layer.operations.map((operation) => stableValue(operation));
  const documentSamples = documentSampleKeys(layer, request, memo);
  const sourceGeneration =
    layer.snapshot.source.kind === 'raster'
      ? (request.assetRegistry.getRecord(layer.snapshot.source.assetId)?.generation ?? -1)
      : 0;
  return stableStringify({
    documentId: request.documentId,
    baselineAssetGeneration: request.baselineAssetGeneration,
    source: stableValue(layer.snapshot.source),
    sourceGeneration,
    operationSetRevision: request.operationSetRevision,
    operations,
    pos: layer.snapshot.pos,
    ...(layer.placement ? { placement: layer.placement } : {}),
    ...(layer.contentFrame ? { contentFrame: layer.contentFrame } : {}),
    affineRevision: operations.filter(
      (operation) => (operation as { kind?: string }).kind === 'apply-affine-transform'
    ),
    ...(request.frame ? { frame: request.frame } : {}),
    ...(request.pixelGridFrame ? { pixelGridFrame: request.pixelGridFrame } : {}),
    ...(documentSamples ? { documentSamples } : {}),
    ...(layer.resampledFrom
      ? {
          resampledFrom: [
            internNestedKey(materializationKeyWithMemo(layer.resampledFrom.layer, unframedRequest(request), memo)),
            layer.resampledFrom.size,
            layer.resampledFrom.method,
            ...(layer.resampledFrom.frames ? [layer.resampledFrom.frames] : []),
          ],
        }
      : {}),
    ...(layer.clippedFrom
      ? {
          clippedFrom: [
            internNestedKey(materializationKeyWithMemo(layer.clippedFrom.layer, unframedRequest(request), memo)),
            layer.clippedFrom.frame,
          ],
        }
      : {}),
  });
}

export async function materializeLayer(
  layer: DurableReplayLayer,
  request: MaterializationRequest,
  sharedFrameSurface?: MaterializationCanvas
): Promise<MaterializedLayer> {
  assertProducerAuthority(request);
  const key = createMaterializationKey(layer, request);
  const lease = await request.assetRegistry.materialize<PlacedRaster>({
    key,
    documentId: request.documentId,
    expectedDocumentGeneration: request.baselineAssetGeneration,
    producer: async () => {
      assertProducerAuthority(request);
      // The first processor's presented extent can be computed from the immutable record alone.
      // Check it before sourceBitmap creates a blank/creator raster or resolves a borrowed asset.
      preflightFirstRasterProcessor(layer);
      const source = await resolveLayerSourceBitmap(layer, request);
      let bitmap = source.bitmap;
      // The logical geometry the operations are walked from. The source size remains intrinsic, while
      // processors and final placement use the geometry of their point in the timeline, as the runtime
      // layer renderer does: a later move or resize applies only where `settle` reaches it.
      const start = source.pos ?? startPos(layer);
      let size: Size = { width: start.width, height: start.height };
      let origin = { x: start.x, y: start.y };
      let contentFrame = source.contentFrame ?? layer.contentFrame;
      const settle = (index: number) => {
        const move = layer.placement?.moves[index];
        if (!move) return;
        origin = { x: move.x ?? origin.x, y: move.y ?? origin.y };
        const next = { width: move.width ?? size.width, height: move.height ?? size.height };
        contentFrame = contentFrameAfterScale(contentFrame, next.width / size.width, next.height / size.height);
        size = next;
      };
      let ownsBitmap = !source.borrowed;
      let frameSurface = sharedFrameSurface;
      let ownedFrameSurface: MaterializationCanvas | undefined;

      const replaceOwnedBitmap = (next: BitmapSource) => {
        const previous = bitmap;
        const previousWasOwned = ownsBitmap;
        bitmap = next;
        // A processor may return its input unchanged. Preserve the input's
        // ownership in that case rather than claiming a borrowed source.
        ownsBitmap = previous === next ? previousWasOwned : true;
        // Adopt first: if closing the previous raster throws, the cleanup below still owns the next one.
        if (previousWasOwned && previous !== next) closeOwnedBitmap(previous);
      };

      const getFrameSurface = (frame: DocumentFrame): MaterializationCanvas => {
        if (!frameSurface) {
          // Preserve the exported materializeLayer() contract for direct callers.
          // materializeDocument() supplies a shared surface so document passes
          // reuse one allocation; a standalone layer owns its local scratch.
          frameSurface = createCanvas(frame.width, frame.height);
          ownedFrameSurface = frameSurface;
        }
        if (
          frameSurface.width !== Math.max(1, Math.ceil(frame.width)) ||
          frameSurface.height !== Math.max(1, Math.ceil(frame.height))
        ) {
          throw new Error('The shared materialization frame surface must match the requested document frame');
        }
        return frameSurface;
      };

      const renderRetainedSegment = async (
        operations: readonly DurableOperation[],
        force = false,
        pixelGridFrame?: MaterializationRequest['pixelGridFrame'],
        maxPixelCount?: number
      ) => {
        if (!force && operations.length === 0) return;
        const evaluation = evaluatePresentation({
          position: { x: origin.x, y: origin.y, width: size.width, height: size.height },
          sourceSize: size,
          operations: presentationOperations(operations),
          mode: 'layer-bounds',
        });
        const pixelGridBounds = pixelGridFrame ? alignBoundsToFrame(evaluation.bounds, pixelGridFrame) : undefined;
        const outputWidth = Math.max(1, Math.ceil(pixelGridBounds?.width ?? evaluation.localBounds.width));
        const outputHeight = Math.max(1, Math.ceil(pixelGridBounds?.height ?? evaluation.localBounds.height));
        assertProcessorStagingBudget(outputWidth, outputHeight, maxPixelCount);
        const output = pixelGridBounds
          ? createCanvas(pixelGridBounds.width, pixelGridBounds.height)
          : createCanvas(evaluation.localBounds.width, evaluation.localBounds.height);
        const paint = (ctx: ReturnType<typeof context2d>) => {
          ctx.save();
          try {
            if (pixelGridBounds) {
              ctx.translate(evaluation.bounds.x - pixelGridBounds.x, evaluation.bounds.y - pixelGridBounds.y);
            }
            // The evaluator composes affine operations first, then applies the
            // joined filter string to that presentation.
            drawEvaluatedPresentation(ctx, bitmap, evaluation, { kind: 'bounds' });
          } finally {
            ctx.restore();
          }
          if (pixelGridFrame && pixelGridBounds) {
            // Rasterize visible pixels in document coordinates so this tight
            // per-layer bitmap uses the same pixel phase as the legacy renderer.
            // Preserve any off-frame portion from the bounded pass above.
            const rasterizationSurface = getFrameSurface(pixelGridFrame);
            const frameContext = context2d(rasterizationSurface);
            frameContext.save();
            try {
              frameContext.globalAlpha = 1;
              frameContext.globalCompositeOperation = 'source-over';
              frameContext.filter = 'none';
              frameContext.clearRect(0, 0, rasterizationSurface.width, rasterizationSurface.height);
              drawEvaluatedPresentation(frameContext, bitmap, evaluation, {
                kind: 'document',
                frame: pixelGridFrame,
              });
            } finally {
              frameContext.restore();
            }

            const left = Math.max(pixelGridBounds.x, pixelGridFrame.x);
            const top = Math.max(pixelGridBounds.y, pixelGridFrame.y);
            const right = Math.min(pixelGridBounds.x + pixelGridBounds.width, pixelGridFrame.x + pixelGridFrame.width);
            const bottom = Math.min(
              pixelGridBounds.y + pixelGridBounds.height,
              pixelGridFrame.y + pixelGridFrame.height
            );
            if (right > left && bottom > top) {
              const sourceX = left - pixelGridFrame.x;
              const sourceY = top - pixelGridFrame.y;
              const destinationX = left - pixelGridBounds.x;
              const destinationY = top - pixelGridBounds.y;
              // Both bounds share the frame origin, so these offsets stay integral on its pixel grid.
              const width = Math.min(rasterizationSurface.width - sourceX, output.width - destinationX);
              const height = Math.min(rasterizationSurface.height - sourceY, output.height - destinationY);
              if (width > 0 && height > 0) {
                // Replace the overlap exactly; drawImage can resample at fractional frame transitions.
                const framePixels = frameContext.getImageData(sourceX, sourceY, width, height);
                ctx.putImageData(framePixels, destinationX, destinationY);
              }
            }
          }
        };
        replaceOwnedBitmap(await ownedFromScratch(output, paint));
        // Adopted first, so the cleanup that follows a refusal retires the raster this step just made.
        assertProducerAuthority(request);
        origin = pixelGridBounds
          ? { x: pixelGridBounds.x, y: pixelGridBounds.y }
          : { x: evaluation.bounds.x, y: evaluation.bounds.y };
        size = pixelGridBounds
          ? { width: pixelGridBounds.width, height: pixelGridBounds.height }
          : { width: evaluation.bounds.width, height: evaluation.bounds.height };
      };

      // Whatever this producer still owns when it ends, one independent step each.
      const releaseInputs = [
        () => source.release(),
        () => {
          if (ownsBitmap) closeOwnedBitmap(bitmap);
        },
        () => {
          if (ownedFrameSurface) {
            ownedFrameSurface.width = 1;
            ownedFrameSurface.height = 1;
          }
        },
      ];
      let result: { bitmap: BitmapSource; metadata: PlacedRaster };
      try {
        let retainedOperations: DurableOperation[] = [];
        for (let operationIndex = 0; operationIndex < layer.operations.length; operationIndex++) {
          assertProducerAuthority(request);
          settle(operationIndex);
          const operation = operationAt(layer, operationIndex, { ...origin, ...size });

          if (operation.kind === 'apply-affine-transform' || operation.kind === 'apply-filter') {
            retainedOperations.push(operation);
            continue;
          }
          if (operation.kind !== 'apply-raster-processor') continue;

          // A raster processor consumes the exact presentation produced by all
          // preceding retained operations. It cannot be moved before them.
          const processor = resolveRecordedProcessor('raster processor', operation.processorId, operation.version);
          // A zero-opacity Color Replacement is an identity operation. Validate
          // its durable processor/version first, then skip full-frame staging.
          if (isNoOpColorReplacement(operation)) continue;
          const logicalRasterSize = getProcessorRasterSize(size);
          // Only an oversampled source needs a backing presentation. Matching
          // rasters can be reused without imposing the affine allocation cap.
          const needsBacking =
            operation.processorId !== 'transform' &&
            (bitmap.width > logicalRasterSize.width || bitmap.height > logicalRasterSize.height);
          const physicalBacking = needsBacking
            ? renderRasterBacking(
                bitmap,
                size,
                evaluatePresentation({
                  position: { x: origin.x, y: origin.y, ...size },
                  sourceSize: size,
                  operations: presentationOperations(retainedOperations),
                  mode: 'layer-bounds',
                }),
                processor.maxStagingPixelCount
              )
            : undefined;
          // The backing grid is this step's own: given back when the step ends, unless it became the layer's raster.
          try {
            const bitmapMatchesLogicalRaster =
              bitmap.width === logicalRasterSize.width && bitmap.height === logicalRasterSize.height;
            // A borrowed source can be reused without resampling only when its pixel
            // grid already matches the logical layer bounds. Copy it first so a
            // processor that mutates its input cannot change the registry asset or the text creator's cached surface.
            if (retainedOperations.length === 0 && !ownsBitmap && source.borrowed && bitmapMatchesLogicalRaster) {
              const rasterSize = { width: bitmap.width, height: bitmap.height };
              assertProcessorStagingBudget(rasterSize.width, rasterSize.height, processor.maxStagingPixelCount);
              replaceOwnedBitmap(await copyOwnedBitmap(bitmap, rasterSize));
            } else if (retainedOperations.length > 0 || !bitmapMatchesLogicalRaster || !ownsBitmap) {
              // Bake retained operations and align resized sources or prior processor
              // outputs to the current logical pixel grid before this processor.
              await renderRetainedSegment(retainedOperations, true, undefined, processor.maxStagingPixelCount);
            } else {
              // A matching owned raster can be reused without allocation, but every
              // processor still gets its own staging-budget check below.
            }
            retainedOperations = [];
            const rasterSize = { width: bitmap.width, height: bitmap.height };
            const backing = physicalBacking
              ? captureRasterBacking(physicalBacking, bitmap, rasterSize, processor.maxStagingPixelCount, true)
              : undefined;
            // Check every processor against the raster it actually receives. An
            // empty retained segment can reuse an owned bitmap without allocating,
            // so the pre-allocation check above alone cannot cover that path.
            assertProcessorStagingBudget(rasterSize.width, rasterSize.height, processor.maxStagingPixelCount);
            // Sample All Layers: composite the document as it was at this operation with the same
            // compositor the publication uses, and hand it to the processor beside this layer.
            const capturedDocument = layer.documentSamples?.[operationIndex];
            const composite = capturedDocument
              ? await composeDurableDocument(capturedDocument, {
                  ...documentSampleRequest(request, capturedDocument),
                  frame: capturedDocument.frame,
                })
              : undefined;
            // The last await before the processor: a borrowed copy, a staged raster or a document sample may have come back stale.
            try {
              assertProducerAuthority(request);
            } catch (error) {
              // The sample was acquired for a processor that will not run: it is given back here and not by a step that never starts.
              disposeAfterFailure([() => composite?.release()]);
              throw error;
            }
            let processed: BitmapSource | undefined;
            let patch: Partial<Pos> | undefined;
            try {
              [processed, patch] = runInRecordedFrame(
                operation.rasterFrame,
                contentFrame,
                {
                  bitmap,
                  size: rasterSize,
                  ...(backing ? { backing: backing.canvas } : {}),
                  ...(composite
                    ? { documentSample: { bitmap: composite.bitmap, x: composite.frame.x, y: composite.frame.y } }
                    : {}),
                  layerOrigin: { x: origin.x, y: origin.y },
                  layerExtent: { width: size.width, height: size.height },
                },
                operation.args,
                (params) => processor.imageProcessor(params)(operation.args as ToolArgs)
              );
            } catch (error) {
              disposeAfterFailure([() => composite?.release()]);
              throw error;
            }
            try {
              composite?.release();
            } catch (error) {
              const stranded = processed;
              if (stranded && stranded !== bitmap) disposeAfterFailure([() => closeOwnedBitmap(stranded)]);
              throw error;
            }
            if (!processed) throw new Error(`Raster processor ${operation.processorId} produced no raster`);
            let restored: BitmapSource;
            try {
              restored = restoreToolRasterBacking(
                backing,
                processed,
                { ...origin, ...size },
                patch,
                processor,
                operation.args as ToolArgs,
                rasterSize
              );
            } catch (error) {
              // The processor can return a distinct owned bitmap. Restoration has
              // not adopted it yet, so the outer bitmap cleanup cannot retire it.
              const refused = processed;
              if (refused !== bitmap) disposeAfterFailure([() => closeOwnedBitmap(refused)]);
              throw error;
            }
            // An output that aliases the input is retired by the replacement, so compare against the input.
            const input = bitmap;
            const output = processed;
            finishDisposals([
              () => replaceOwnedBitmap(restored),
              () => {
                if (restored !== output && output !== input) closeOwnedBitmap(output);
              },
            ]);
            contentFrame = contentFrameAfterGrowth(contentFrame, { ...origin, ...size }, patch);
            origin = {
              x: patch?.x ?? origin.x,
              y: patch?.y ?? origin.y,
            };
            // Keep logical document bounds fractional while the processor works on
            // the integer-sized bitmap. A processor can explicitly return new
            // document bounds through its patch.
            size = {
              width: patch?.width ?? size.width,
              height: patch?.height ?? size.height,
            };
          } finally {
            if (physicalBacking && physicalBacking !== bitmap) releaseCanvas(physicalBacking);
          }
        }
        settle(layer.operations.length);
        const area = size.width * size.height;
        const requiresSurface =
          retainedOperations.length > 0 ||
          !Number.isFinite(area) ||
          size.width <= 0 ||
          size.height <= 0 ||
          // A borrowed registry raster is drawn once at its logical size so the cache owns the result. A text source is
          // borrowed too, but it is published as before, unredrawn, through the one-to-one copy below.
          (!ownsBitmap && layer.snapshot.source.kind !== 'text' && area <= MAX_AFFINE_PIXELS);
        const hasRetainedAffine = retainedOperations.some((operation) => operation.kind === 'apply-affine-transform');
        await renderRetainedSegment(
          retainedOperations,
          requiresSurface,
          hasRetainedAffine ? request.pixelGridFrame : undefined
        );
        const bounds: Pos = { x: origin.x, y: origin.y, width: size.width, height: size.height };
        // The materialization cache owns every bitmap it publishes, and it
        // outlives this producer's lease on the source. Skipping the final
        // surface — which a presentation too large for the affine budget MUST
        // skip, because evaluating it would refuse the layer — otherwise leaves
        // the registry's borrowed bitmap as the result, and either the registry
        // or the legacy runtime layer behind a borrowed baseline may close that
        // bitmap while this entry is still live. So an unrendered borrowed
        // source (a registry raster, or the text creator's cached surface) is
        // copied into one the cache owns; a bitmap created here (a blank or
        // other creator source) and anything an operation already replaced
        // are published as they are.
        if (!ownsBitmap && source.borrowed) {
          replaceOwnedBitmap(await copyOwnedBitmap(bitmap, { width: bitmap.width, height: bitmap.height }));
        }
        const presentation = bitmap;
        if (!request.frame) {
          // Handed to the cache, so the cleanup below must leave it alone.
          ownsBitmap = false;
          result = { bitmap: presentation, metadata: contentFrame ? { ...bounds, contentFrame } : bounds };
        } else {
          const documentFrame = request.frame;
          const paint = (frameContext: ReturnType<typeof context2d>) => {
            const pixelGridFrame = request.pixelGridFrame;
            const frameAlreadyRasterized = Boolean(
              hasRetainedAffine &&
              pixelGridFrame &&
              pixelGridFrame.x === documentFrame.x &&
              pixelGridFrame.y === documentFrame.y &&
              pixelGridFrame.width === documentFrame.width &&
              pixelGridFrame.height === documentFrame.height &&
              frameSurface
            );
            if (frameAlreadyRasterized && frameSurface) {
              // renderRetainedSegment already drew the affine presentation in this
              // exact frame's pixel grid. Copy those pixels without shifting them
              // through a second fractional frame transform.
              frameContext.imageSmoothingEnabled = false;
              frameContext.drawImage(frameSurface as CanvasImageSource, 0, 0);
            } else {
              const frameEvaluation = evaluatePresentation({
                position: bounds,
                sourceSize: { width: bounds.width, height: bounds.height },
                operations: [],
                frame: documentFrame,
                mode: 'frame-bounds',
              });
              drawEvaluatedPresentation(frameContext, presentation, frameEvaluation, {
                kind: 'document',
                frame: documentFrame,
              });
            }
          };
          result = {
            bitmap: await ownedFromScratch(createCanvas(documentFrame.width, documentFrame.height), paint),
            metadata: {
              x: request.frame.x,
              y: request.frame.y,
              width: request.frame.width,
              height: request.frame.height,
            },
          };
        }
      } catch (error) {
        disposeAfterFailure(releaseInputs);
        throw error;
      }
      try {
        finishDisposals(releaseInputs);
      } catch (error) {
        // The producer is about to reject, so nothing will ever adopt the result.
        disposeAfterFailure([() => closeOwnedBitmap(result.bitmap)]);
        throw error;
      }
      return result;
    },
  });
  try {
    assertProducerAuthority(request);
  } catch (error) {
    lease.release();
    throw error;
  }
  const { x, y, width, height } = lease.metadata;
  return {
    layerId: layer.snapshot.id,
    bitmap: lease.bitmap,
    bounds: lease.metadata.contentFrame ? { x, y, width, height } : lease.metadata,
    visible: layer.snapshot.visible,
    opacity: layer.snapshot.opacity,
    blendMode: layer.snapshot.blendMode,
    lease,
  };
}

function leaseReleases(layers: Readonly<Record<string, MaterializedLayer>>): Array<() => void> {
  return Object.values(layers).map((layer) => () => layer.lease.release());
}

export async function materializeDocument(
  replay: DurableReplayResult,
  request: MaterializationRequest,
  sharedFrameSurface?: MaterializationCanvas
): Promise<MaterializedDocument> {
  const materialized: Record<string, MaterializedLayer> = {};
  const needsFrameSurface = Boolean(
    request.pixelGridFrame &&
    Object.values(replay.layers).some(
      (layer) =>
        layer.snapshot.visible && layer.operations.some((operation) => operation.kind === 'apply-affine-transform')
    )
  );
  const ownsFrameSurface = !sharedFrameSurface && needsFrameSurface;
  let frameSurface = sharedFrameSurface;
  try {
    if (request.signal?.aborted) throw new DOMException('Materialization aborted', 'AbortError');
    assertDocumentGeneration(request);
    if (ownsFrameSurface && request.pixelGridFrame) {
      // The layer loop below is serial, so one scratch serves every affine pass.
      frameSurface = createCanvas(request.pixelGridFrame.width, request.pixelGridFrame.height);
    }
    for (const layer of Object.values(replay.layers)) {
      assertProducerAuthority(request);
      if (!layer.snapshot.visible) continue;
      try {
        materialized[layer.snapshot.id] = await materializeLayer(layer, request, frameSurface);
      } catch (error) {
        // A refused layer must not be published unfiltered: doing so would make
        // the visible document look successful while durable replay cannot
        // reproduce its pixels. Keep the failure local, report it, and let the
        // compositor continue with the layers that did materialize.
        if (isAbortError(error)) throw error;
        console.error(`Unable to materialize durable layer ${layer.snapshot.id}; skipping layer`, error);
      }
      // Keep replay cooperative even when every operation is synchronous.
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
      });
      if (request.signal?.aborted) throw new DOMException('Materialization aborted', 'AbortError');
      assertDocumentGeneration(request);
    }
  } catch (error) {
    disposeAfterFailure(leaseReleases(materialized));
    throw error;
  } finally {
    if (ownsFrameSurface && frameSurface) {
      frameSurface.width = 1;
      frameSurface.height = 1;
    }
  }
  let released = false;
  return {
    replay,
    layers: Object.freeze(materialized),
    release: () => {
      if (released) return;
      released = true;
      finishDisposals(leaseReleases(materialized));
    },
  };
}
