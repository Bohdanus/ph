import type { BitmapSource } from './general-types.ts';
import type { DocumentFrame } from './document-frame.ts';
import {
  operationAt,
  placedAt,
  startPos,
  type DurableReplayLayer,
  type DurableReplayResult,
} from './durable-replay.ts';
import {
  materializeDocument,
  nestedMaterializationKeys,
  resolveLayerSourceBitmap,
  type MaterializationRequest,
  type MaterializedDocument,
  type MaterializedLayer,
} from './materialization.ts';

/** For the memory census, which may not import the materializer itself. */
export { nestedMaterializationKeys };
import { finishDisposals } from './disposal-errors.ts';
import { drawEvaluatedPresentation, evaluatePresentationForDraw } from './presentation-evaluator.ts';
import { releaseCanvas } from '../util/release-canvas.ts';
import { reserveCompositionBacking } from './physical-backing-custody.ts';
import { beginHeavyResource, pageView, type HeavyResource } from './open-physical-scope.ts';

export type DurableCompositorRequest = Omit<MaterializationRequest, 'frame'> &
  Readonly<{
    frame?: DocumentFrame;
  }>;

export type DurableCompositionRefusalCode = 'materialization-refused' | 'layer-coverage' | 'renderer-incompatible';

export class DurableCompositionRefusal extends Error {
  readonly code: DurableCompositionRefusalCode;
  readonly missingLayerIds: readonly string[];
  readonly unexpectedLayerIds: readonly string[];

  constructor(
    code: DurableCompositionRefusalCode,
    message: string,
    missingLayerIds: readonly string[] = [],
    unexpectedLayerIds: readonly string[] = []
  ) {
    super(message);
    this.name = 'DurableCompositionRefusal';
    this.code = code;
    this.missingLayerIds = Object.freeze([...missingLayerIds]);
    this.unexpectedLayerIds = Object.freeze([...unexpectedLayerIds]);
  }
}

export type DurableComposite = Readonly<{
  bitmap: BitmapSource;
  frame: DocumentFrame;
  layers: Readonly<Record<string, MaterializedLayer>>;
  takeLayers: () => Readonly<{
    layers: Readonly<Record<string, MaterializedLayer>>;
    release: () => void;
  }>;
  release: () => void;
  /** Physical frame and final result have both settled. */
  backingSettled?: () => boolean;
}>;

function createCanvas(
  width: number,
  height: number,
  bind: (canvas: OffscreenCanvas | HTMLCanvasElement) => void
): OffscreenCanvas | HTMLCanvasElement {
  const safeWidth = Math.max(1, Math.ceil(width));
  const safeHeight = Math.max(1, Math.ceil(height));
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(safeWidth, safeHeight);
    bind(canvas);
    return canvas;
  }
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    bind(canvas);
    canvas.width = 0;
    canvas.height = safeHeight;
    canvas.width = safeWidth;
    return canvas;
  }
  throw new Error('No canvas implementation is available for durable composition');
}

function context2d(
  canvas: OffscreenCanvas | HTMLCanvasElement
): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('A 2D canvas context is required for durable composition');
  return context as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
}

/** Retires a raster this composition owns: closes a bitmap, or gives a canvas's backing store back. */
function closeOwnedBitmap(bitmap: BitmapSource): void {
  if (typeof (bitmap as { close?: unknown }).close === 'function') {
    (bitmap as ImageBitmap).close();
  } else if ('getContext' in bitmap) {
    releaseCanvas(bitmap as HTMLCanvasElement);
  }
}

/**
 * Runs every cleanup step once. Failures from a successful composition are thrown
 * so the caller sees them. After a primary failure they are logged instead, because
 * callers identify aborts and refusals by the error that was thrown, so replacing
 * it with a cleanup error would turn a stale composition into an unrelated failure.
 */
function settleCleanup(steps: readonly (() => void)[], afterFailure: boolean): void {
  try {
    finishDisposals(steps);
  } catch (cleanupError) {
    if (!afterFailure) throw cleanupError;
    try {
      console.error('Durable composition: cleanup failed after the composition failed', cleanupError);
    } catch {
      // A console that throws must not replace the failure that ended the composition.
    }
  }
}

function orderedLayers(replay: DurableReplayResult): readonly string[] {
  return Object.values(replay.layers)
    .sort((left, right) => left.snapshot.order - right.snapshot.order)
    .map((layer) => layer.snapshot.id);
}

function hasOnlyAffineOperations(layer: DurableReplayLayer): boolean {
  return (
    layer.operations.length > 0 && layer.operations.every((operation) => operation.kind === 'apply-affine-transform')
  );
}

function assertCompositionCurrent(request: MaterializationRequest): void {
  if (request.operationCurrent && !request.operationCurrent())
    throw new DOMException('Durable composition operation revoked', 'AbortError');
  if (request.signal?.aborted) throw new DOMException('Durable composition aborted', 'AbortError');
  if (request.assetRegistry.getDocumentGeneration(request.documentId) !== request.baselineAssetGeneration) {
    throw new DOMException('Materialization invalidated by document disposal', 'AbortError');
  }
}

/**
 * Draws pure-affine raster and vector-source layers into the final document
 * composite. Rasterizing each layer to tight bounds first adds an antialiasing
 * pass at transformed edges. The materialized layer remains available to
 * StoreContext and export consumers.
 */
async function drawDirectAffineSourceLayer(
  context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  layer: DurableReplayLayer,
  frame: DocumentFrame,
  request: MaterializationRequest
): Promise<boolean> {
  if (
    (layer.snapshot.source.kind !== 'raster' &&
      layer.snapshot.source.kind !== 'vector' &&
      layer.snapshot.source.kind !== 'blank') ||
    !hasOnlyAffineOperations(layer)
  ) {
    return false;
  }

  assertCompositionCurrent(request);
  const source = await resolveLayerSourceBitmap(layer, request);
  let failed = false;
  try {
    assertCompositionCurrent(request);
    const start = source.pos ?? startPos(layer);
    const operations = layer.operations.map((_, index) => {
      const operation = operationAt(layer, index, placedAt(start, layer.placement, index));
      if (operation.kind !== 'apply-affine-transform') {
        throw new Error(`Unexpected non-affine operation ${operation.kind} on layer ${layer.snapshot.id}`);
      }
      return { kind: 'affine-transform' as const, transform: operation.transform };
    });
    const position = placedAt(start, layer.placement);
    const evaluation = evaluatePresentationForDraw(
      {
        position,
        sourceSize: { width: position.width, height: position.height },
        operations,
        mode: 'layer-bounds',
      },
      { kind: 'document', frame }
    );

    context.save();
    try {
      context.globalAlpha = layer.snapshot.opacity * layer.snapshot.fillOpacity;
      context.globalCompositeOperation = layer.snapshot.blendMode;
      drawEvaluatedPresentation(context, source.bitmap, evaluation, { kind: 'document', frame });
    } finally {
      context.restore();
    }
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    settleCleanup(
      [
        () => source.release(),
        () => {
          if (!source.borrowed) closeOwnedBitmap(source.bitmap);
        },
      ],
      failed
    );
  }

  return true;
}

/**
 * A durable presentation is publishable only when every visible replay layer
 * materialized. Callers that adapt a composite into runtime records reuse this
 * check so a partial document can never be staged as durable.
 */
export function requireVisibleLayerCoverage(
  replay: DurableReplayResult,
  materialized: Readonly<Record<string, MaterializedLayer>>
): void {
  const expected = orderedLayers(replay).filter((layerId) => replay.layers[layerId]?.snapshot.visible);
  const actual = Object.keys(materialized);
  const missing = expected.filter((layerId) => !materialized[layerId]);
  const unexpected = actual.filter((layerId) => !replay.layers[layerId]?.snapshot.visible);
  if (missing.length === 0 && unexpected.length === 0 && actual.length === expected.length) return;

  const parts = [
    'Durable composition refused because visible materialization coverage is incomplete',
    missing.length > 0 ? `missing: ${missing.join(', ')}` : '',
    unexpected.length > 0 ? `unexpected: ${unexpected.join(', ')}` : '',
  ].filter(Boolean);
  throw new DurableCompositionRefusal(
    missing.length > 0 ? 'materialization-refused' : 'layer-coverage',
    parts.join('; '),
    missing,
    unexpected
  );
}

/**
 * Composes successful per-layer materializations into one document-frame bitmap.
 * `materializeDocument` deliberately returns only layers that could be rendered;
 * this compositor never substitutes an unfiltered source for a refused layer.
 */
export async function composeDurableDocument(
  replay: DurableReplayResult,
  request: DurableCompositorRequest
): Promise<DurableComposite> {
  // A standalone composition is a legitimate independent entry only when the
  // page grants it a real operation. A nested composition must carry the
  // exact parent owner; never borrow an ambient or unrelated heavy grant.
  assertCompositionCurrent(request);
  const own = request.operationOwner === undefined;
  const owner = request.operationOwner ?? pageView().holdHeavy('standalone durable composition');
  if (!owner) throw new DOMException('Durable composition refused: another operation owns the page', 'AbortError');
  const producer = beginHeavyResource(owner);
  if (!producer) {
    if (own) owner();
    throw new DOMException('Durable composition has no live operation authority', 'AbortError');
  }
  let handedOver = false;
  try {
    producer.start();
    const composite = await composeOwnedDocument(
      replay,
      {
        ...request,
        operationOwner: owner,
        operationCurrent: producer.current,
      },
      producer
    );
    try {
      if (!producer.current()) throw new DOMException('Durable composition operation revoked', 'AbortError');
    } catch (error) {
      settleCleanup([composite.release], true);
      throw error;
    }
    handedOver = true;
    return {
      ...composite,
      release() {
        try {
          composite.release();
        } finally {
          // Any unsettled fresh backing remains owned by its page retirement receipt after this child ends.
          producer.finish();
          if (own) owner();
        }
      },
    };
  } finally {
    if (!handedOver) {
      producer.finish();
      if (own) owner();
    }
  }
}

async function composeOwnedDocument(
  replay: DurableReplayResult,
  request: DurableCompositorRequest,
  producer: HeavyResource
): Promise<DurableComposite> {
  const { frame = replay.frame, ...materializationRequest } = request;
  // PEWORK-1739: a composition whose authority is already gone allocates nothing, not even the document-sized scratch.
  assertCompositionCurrent(materializationRequest);
  const convert: ((source: ImageBitmapSource) => Promise<ImageBitmap>) | undefined = globalThis.createImageBitmap;
  const custody = reserveCompositionBacking(
    request.memoryLedger ?? null,
    frame.width,
    frame.height,
    Boolean(convert),
    producer
  );
  let canvas: ReturnType<typeof createCanvas> | undefined;
  let materialized: MaterializedDocument | undefined;
  let bitmap: BitmapSource | undefined;

  try {
    assertCompositionCurrent(materializationRequest);
    canvas = createCanvas(frame.width, frame.height, (backing) => custody.frame.bind(backing));
    assertCompositionCurrent(materializationRequest);
    custody.frame.confirm();
    assertCompositionCurrent(materializationRequest);
    // Inside the try, so a surface that gives no context is still given back with the rest.
    const context = context2d(canvas);
    materialized = await materializeDocument(
      replay,
      {
        ...materializationRequest,
        pixelGridFrame: frame,
      },
      canvas
    );
    // The materialization awaited: nothing is drawn for authority that was revoked meanwhile.
    assertCompositionCurrent(materializationRequest);
    requireVisibleLayerCoverage(replay, materialized.layers);
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.globalAlpha = 1;
    context.globalCompositeOperation = 'source-over';
    context.filter = 'none';
    context.clearRect(0, 0, canvas.width, canvas.height);
    // Match the runtime and retained-presentation draws: fractional layer bounds
    // must not introduce a second filtered resampling pass during composition.
    context.imageSmoothingEnabled = false;
    for (const layerId of orderedLayers(replay)) {
      const replayLayer = replay.layers[layerId];
      const layer = materialized.layers[layerId];
      if (!replayLayer || !replayLayer.snapshot.visible) continue;
      if (!layer) {
        throw new Error(`Unable to compose durable layer ${layerId}: materialization was refused`);
      }
      if (!layer.visible) continue;

      // The direct draw asks before it starts and after its own awaits, which covers a layer it draws. A layer it declines is
      // drawn here instead, so ask once more: nothing is drawn for authority revoked while the direct draw awaited.
      if (await drawDirectAffineSourceLayer(context, replayLayer, frame, materializationRequest)) continue;
      assertCompositionCurrent(materializationRequest);

      context.save();
      try {
        context.globalAlpha = layer.opacity * replayLayer.snapshot.fillOpacity;
        context.globalCompositeOperation = layer.blendMode;
        context.drawImage(
          layer.bitmap as CanvasImageSource,
          layer.bounds.x - frame.x,
          layer.bounds.y - frame.y,
          layer.bounds.width,
          layer.bounds.height
        );
      } finally {
        context.restore();
      }
    }
    // The last point before the final native conversion starts: a producer that has started cannot be taken back.
    assertCompositionCurrent(materializationRequest);
    bitmap = convert ? await convert.call(globalThis, canvas) : canvas;
    if (custody.result) {
      // A native conversion must return a fresh result, not the frame or an existing registry/presentation bitmap.
      custody.result.bind(bitmap);
      custody.result.confirm();
    }
    assertCompositionCurrent(materializationRequest);
    if (bitmap !== canvas) custody.frame.release();
    else custody.result?.release();
  } catch (error) {
    settleCleanup(
      [() => custody.result?.release(), () => materialized?.release(), () => custody.frame.release()],
      true
    );
    throw error;
  }
  if (!materialized) throw new Error('Durable composition did not materialize visible layers');
  if (!bitmap) throw new Error('Durable composition did not produce a bitmap');

  let released = false;
  let layersDetached = false;
  let layersReleased = false;
  const releaseLayers = () => {
    if (layersReleased) return;
    layersReleased = true;
    materialized.release();
  };
  return {
    bitmap,
    frame,
    layers: materialized.layers,
    takeLayers: () => {
      layersDetached = true;
      return { layers: materialized.layers, release: releaseLayers };
    },
    backingSettled: () => custody.frame.settled && (custody.result?.settled ?? true),
    release: () => {
      if (released) return;
      released = true;
      settleCleanup(
        [
          // Without createImageBitmap the scratch canvas is the composite: it is reset, as it is on every other exit.
          () => (bitmap === canvas ? custody.frame.release() : custody.result?.release()),
          () => {
            if (!layersDetached) releaseLayers();
          },
        ],
        false
      );
    },
  };
}
