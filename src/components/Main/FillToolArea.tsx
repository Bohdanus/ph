import { type PointerEvent } from 'react';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { createFloodFillMask } from '../../util/floodFill.ts';
import { composeDocumentSample } from '../../contexts/layer-renderer.ts';
import { getSortedLayersArray } from '../../contexts/layer-utils.ts';
import { admitToolRead, owedReadRefusal } from './tool-read-admission.ts';
import { isRasterSelectionSizeWithinBudget, MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from '../../hooks/command-status-store.ts';
import {
  createAllLayersFillMask,
  magicEraseIfChanged,
  type FillToolArgs,
  type FillToolName,
} from '../../tools/fill.ts';
import { readBacking } from '../../contexts/background-layer.ts';
import { refuseWhileDocumentGestureOpen } from '../../hooks/document-gesture.ts';
import type { BitmapSource, Point, Pos, Size } from '../../contexts/general-types.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import {
  describeProcessorStaging,
  ProcessorStagingBudgetError,
  stageProcessorInput,
  type ProcessorStaging,
} from '../../contexts/presentation-evaluator.ts';
import { documentPointToLayerLocal } from '../../util/layer-space.ts';
import { getActiveSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
import { canvasToDocumentPoint, documentFrameFromSize, documentFrameSize } from '../../contexts/document-frame.ts';

type FillToolAreaProps = {
  className?: string;
};

/** The two names this area serves. Both are one-click, ACTIVE-LAYER, one-history-state tools. */
const FILL_TOOL_NAMES: readonly FillToolName[] = ['paint-bucket', 'magic-eraser'];

const isFillToolName = (toolName: string): toolName is FillToolName =>
  FILL_TOOL_NAMES.includes(toolName as FillToolName);

/**
 * Refusal reasons, named and exported so a test pins the exact string rather than "some console
 * error". The contract they protect is constraint 3 of `.kilo/plans/ps-research/RESEARCH-BRIEF.md`:
 * a tool that cannot read its own destination must fail LOUDLY and write NO history, because the
 * alternative — a commit that silently changed nothing — is a tool that looks alive and is not.
 *
 * The default test canvas mock deliberately omits `getImageData` from the
 * globally installed canvas context
 * precisely because production code branches on `typeof ctx.getImageData === 'function'`; that
 * guard is what these two names hang off.
 */
export const FILL_TOOL_READBACK_UNAVAILABLE = 'fill-tool-readback-unavailable';
export const FILL_TOOL_NO_LAYER_PIXELS = 'fill-tool-no-layer-pixels';
export const FILL_TOOL_PRESENTATION_UNAVAILABLE = 'fill-tool-presentation-unavailable';
/** All Layers is on and the visible layers cannot be composited, so there is nothing true to match. */
export const FILL_TOOL_ALL_LAYERS_UNAVAILABLE = 'fill-tool-all-layers-unavailable';
/** The Magic Eraser's conversion of the Background threw, so nothing was converted or erased. */
export const FILL_TOOL_BACKGROUND_FAILED = 'fill-tool-background-failed';

type PresentationFrame = ReturnType<typeof describeProcessorStaging>;

const logUnstaged = (layer: Layer, error: unknown): void => {
  console.error(FILL_TOOL_PRESENTATION_UNAVAILABLE, `the active layer ${layer.id} cannot be staged for a fill`, error);
};

/**
 * The frame and size of the PRESENTED raster the fill processor will be handed, without making it, or `null` when it
 * cannot be staged at all: a degenerate or over-cap presentation.
 *
 * `null` is a refusal rather than a throw because this runs inside a pointer handler, and it is
 * loud for the same reason the two names above are: the decision this gate protects is "does this
 * click replace anything", and a tool that cannot ask must not write a history row that changed
 * nothing. A layer over the cap is also reported to the user, through `onOverBudget`.
 */
const describeLayerPresentation = (
  layer: Layer,
  bitmap: NonNullable<Layer['bitmap']>,
  onOverBudget: () => void
): PresentationFrame | null => {
  try {
    return describeProcessorStaging(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
  } catch (error) {
    logUnstaged(layer, error);
    if (error instanceof ProcessorStagingBudgetError) onOverBudget();
    return null;
  }
};

/** Whether the seed falls on no pixel of the raster. An empty raster is left to the readback refusal. */
const isOutsideRaster = (seed: Point, size: Size): boolean =>
  size.width > 0 &&
  size.height > 0 &&
  !(
    Math.floor(seed.x) >= 0 &&
    Math.floor(seed.y) >= 0 &&
    Math.floor(seed.x) < size.width &&
    Math.floor(seed.y) < size.height
  );

/**
 * Reads the active layer back at its own size, the same `readSourcePixels()` operation as `fill`
 * inside the processor. Returns null when the environment cannot supply pixels, which is the
 * read-back refusal rather than an error: the caller turns null into a loud no-commit.
 */
type RetireReadRaster = (raster: { width: number; height: number }) => void;

const readLayerPixels = (
  bitmap: BitmapSource,
  size: Size,
  retire: RetireReadRaster,
  throwOnFailure = false
): ImageData | null => {
  if (size.width <= 0 || size.height <= 0) return null;

  let scratch: OffscreenCanvas | null = null;
  try {
    scratch = new OffscreenCanvas(size.width, size.height);
    const ctx = scratch.getContext('2d');
    if (!ctx || typeof ctx.getImageData !== 'function') {
      if (throwOnFailure) throw new Error('The composite could not be read');
      return null;
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);

    return ctx.getImageData(0, 0, size.width, size.height);
  } catch (error) {
    if (throwOnFailure) throw error;
    return null;
  } finally {
    // Scratch for this one read; the returned ImageData does not borrow it.
    if (scratch) retire(scratch);
  }
};

/**
 * The Paint Bucket and the Magic Eraser: one click, one atomic commit, on the ACTIVE layer. The
 * bucket's All Layers changes only where the region is FOUND (the visible composite), not where the
 * paint lands.
 *
 * The two differ only in what their processor writes into the flood-fill mask — the bucket writes
 * the foreground colour at the mask, the magic eraser subtracts alpha at it — and both scale the
 * per-pixel alpha by `Opacity`, so `alpha < 1` is a partial fill and a partial erase rather than an
 * all-or-nothing one. None of that is re-implemented here: `updateLayerByTool` routes to
 * the `'paint-bucket'` and `'magic-eraser'` processors, which read the same bitmap at
 * the same size and composite from the mask.
 *
 * What this area does own is the decision to commit at all, and that decision cannot be delegated:
 * `createFloodFillMask` returns null both for a seed outside the image and for a region that
 * matched nothing, and in the second case the processor redraws the layer unchanged. Committing it
 * anyway would write a `TOOL_ACTION` that changed nothing, so the mask is computed HERE first, on
 * the same bitmap, with the same `tolerance` and `contiguous`, and a null result ends the gesture
 * with no history entry whatsoever. The computation is pure, so the predicate and the commit's own
 * fill cannot disagree about whether a region exists.
 */
export const FillToolArea = ({ className }: FillToolAreaProps) => {
  // The state object is kept whole as well as destructured, because the foreground colour is read
  // off it INSIDE the click handler rather than captured here — see the commit below.
  const [store] = useStore();
  const {
    containerRef,
    layers,
    activeLayerId,
    totalSize,
    documentFrame: currentFrame,
    selections,
    activeSelectionId,
    documentId,
    documentRevision,
    branchRevision,
    historyIndex,
    history,
  } = store;
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);
  const { updateLayerByTool, convertBedrockLayer } = useLayers();
  const { toolArgs } = useCurrentTool();

  const args = toolArgs as FillToolArgs;

  const { getLocalCoords } = usePointerPosition({
    ref: containerRef,
    imageSize: totalSize,
  });

  function isPointInsideImage(point: Point): boolean {
    return point.x >= 0 && point.y >= 0 && point.x < totalSize.width && point.y < totalSize.height;
  }

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    if (!isFillToolName(args.toolName)) return;

    event.preventDefault();
    // At zero Opacity neither tool can change a byte, so the press asks no pixel question and leaves the notice and the
    // history as they were.
    if (Number.isFinite(args.alpha) && args.alpha <= 0) return;
    // Refused before any pixel work, and before the notice is cleared: a file being opened or a gesture holds the document.
    if (refuseWhileDocumentGestureOpen()) return;
    clearCommandStatus();

    const seed = getLocalCoords(event);
    if (!isPointInsideImage(seed)) return;

    const layer = activeLayerId ? layers[activeLayerId] : undefined;
    if (!layer) return;

    // The bucket keeps off the backing layer, as the other painting tools do. The Magic Eraser does what
    // Photoshop's does there: a Background becomes an ordinary layer in the same step that erases it.
    if (layer.isBedrock && args.toolName !== 'magic-eraser') return;
    const backing = args.toolName === 'magic-eraser' ? readBacking(layer, history) : 'ordinary';
    if (backing === 'unknown') return;
    const isBackground = backing === 'background';

    const bitmap = layer.tmpCanvas ?? layer.bitmap;
    if (!bitmap) {
      console.error(FILL_TOOL_NO_LAYER_PIXELS, `the active layer ${layer.id} has no bitmap to fill`);
      return;
    }

    // The PRESENTED raster, because that is what the processor is handed: a layer carrying a
    // transform or a filter is staged at its evaluated extent first, so a mask computed from the
    // raw pixels would be both the wrong pixels and the wrong size, and it would disagree with the
    // commit that follows it about whether the gesture replaced anything. Only the frame is asked
    // here: nothing is staged until a question needs the pixels.
    const presented = describeLayerPresentation(layer, bitmap, () =>
      reportOverLimit(`This layer is too large to ${args.toolName === 'magic-eraser' ? 'erase' : 'fill'}.`)
    );
    if (!presented) return;

    const size = presented.rasterSize;

    // The processor receives the layer's own local coordinates, so the click is converted out of
    // canvas space and into the raster it will write. `commit: 'raster'` replaces the layer's
    // pixels with a canvas of the size it was handed, drawn back at the origin, which is what makes
    // this the right space and not the document's.
    const documentSeed = canvasToDocumentPoint(seed, documentFrame);
    const layerSeed = documentPointToLayerLocal(documentSeed, presented.bounds);

    // All Layers is the bucket's alone, and is recorded only when it is on.
    const { sampleAllLayers, ...fillArgs } = args;
    const allLayers =
      args.toolName === 'paint-bucket' && sampleAllLayers === true
        ? { sampleAllLayers: true, layerBounds: { ...presented.bounds } }
        : null;

    // Nothing matched: a legitimate no-op. No `updateLayerByTool`, so no `TOOL_ACTION`, so the
    // gesture leaves no history entry that changed nothing. A refusal is logged where it is found.
    // All Layers asks the composite and needs only the layer's frame. A click beside the layer's own raster can fill
    // nothing, so it is refused before the raster is staged: the test is the one `createFloodFillMask` applies.
    let matched: boolean;
    if (allLayers) matched = matchesAllLayers(allLayers.layerBounds, size, layerSeed);
    else matched = !isOutsideRaster(layerSeed, size) && matchesLayer(layer, bitmap, presented, layerSeed);
    if (!matched) return;

    if (isBackground) {
      if (Number.isFinite(args.alpha) && args.alpha > 0) void eraseBackground(layer.id, documentSeed, fillArgs);
      return;
    }

    const selectionSnapshot = snapshotSelection(presented.bounds);

    // Photoshop's bucket fills the foreground colour AS IT IS AT THE MOMENT OF THE CLICK, so the
    // read belongs here and not in the options bar: the user can change the foreground while the
    // bucket stays selected, and a value mirrored into the tool args when a bar mounted would fill
    // the colour that was current when the tool was picked. It is read off the live store object
    // rather than off a destructured copy for the same reason.
    //
    // `paint-bucket` ONLY. `magicEraser` subtracts alpha and never reads `color`
    // in `magicEraser()`, so writing the foreground into its committed args would put a
    // fill colour into a history entry describing an erase — a value the pixels could never honour.
    // `FillToolArgs.color` is carried for both names only so the pair shares one type, and it
    // travels unchanged for the eraser.
    //
    // No `size` beside `pos`: both processors learn the geometry from the curried
    // `ProcessorToolParams`, so an args-level `size` was a second, unread source of it that the
    // durable replay path could not honour. `FillToolArgs` no longer declares the field.
    const commitArgs =
      args.toolName === 'paint-bucket'
        ? {
            ...fillArgs,
            color: store.color,
            pos: layerSeed,
            ...(selectionSnapshot ? { selection: selectionSnapshot } : {}),
            ...allLayers,
          }
        : { ...fillArgs, pos: layerSeed, ...(selectionSnapshot ? { selection: selectionSnapshot } : {}) };

    updateLayerByTool({ toolArgs: commitArgs });
  };

  const reportOverLimit = (message: string): void => {
    reportCommandRefusal(
      { code: 'over-pixel-limit', message },
      commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
    );
  };

  /** The conversion and the erase as one step; a refused conversion leaves the Background and the history alone. */
  const eraseBackground = async (layerId: string, documentSeed: Point, fillArgs: Omit<FillToolArgs, 'pos'>) => {
    try {
      await convertBedrockLayer(layerId, (raster, bounds) => {
        const selection = snapshotSelection(bounds);
        const commitArgs = {
          ...fillArgs,
          pos: documentPointToLayerLocal(documentSeed, bounds),
          ...(selection ? { selection } : {}),
        };
        const size = { width: bounds.width, height: bounds.height };
        const canvas = magicEraseIfChanged({ bitmap: raster, size }, commitArgs);

        return canvas ? { canvas, args: commitArgs } : null;
      });
    } catch (error) {
      console.error(FILL_TOOL_BACKGROUND_FAILED, `the Background ${layerId} could not be erased`, error);
    }
  };

  const say = (refusal: NonNullable<ReturnType<typeof owedReadRefusal>>) =>
    reportCommandRefusal(
      refusal,
      commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
    );

  /** The preflight releases its page owner before the separate layer edit starts, but its charge is
   * retained until all genuinely private scratch is physically settled. */
  const preflight = (peakBytes: number, ask: (retire: RetireReadRaster) => boolean): boolean => {
    const admission = admitToolRead('Fill', peakBytes);
    if (!admission.ok) {
      say(admission.refusal);
      return false;
    }
    try {
      const matched = ask(admission.retire);
      const owed = owedReadRefusal('Fill');
      if (owed) {
        say(owed);
        return false;
      }
      return matched;
    } finally {
      admission.release();
    }
  };

  /** Whether the click replaces anything when the bucket or eraser matches the layer's own pixels. */
  const matchesLayer = (
    layer: Layer,
    bitmap: NonNullable<Layer['bitmap']>,
    presented: PresentationFrame,
    layerSeed: Point
  ): boolean => {
    const pixels = presented.rasterSize.width * presented.rasterSize.height;
    // Per pixel: the staged raster when one is made (4), the pixels read back (4) and the flood's mask, visited marks and
    // stack with its growth (8). The read surface is given back before the flood.
    return preflight(pixels * (presented.makesSurface ? 16 : 12), (retire) => {
      let staged: ProcessorStaging;
      try {
        staged = stageProcessorInput(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
      } catch (error) {
        logUnstaged(layer, error);
        return false;
      }
      try {
        const size = staged.rasterSize;
        const imageData = readLayerPixels(staged.bitmap, size, retire);
        if (!imageData) {
          console.error(FILL_TOOL_READBACK_UNAVAILABLE, `${args.toolName} cannot read the active layer's pixels`);
          return false;
        }
        if (owedReadRefusal('Fill')) return false;
        const { tolerance, contiguous } = args;
        return createFloodFillMask(imageData, layerSeed, { tolerance, contiguous }) !== null;
      } finally {
        // A raster staged for this question alone; the commit stages its own. The layer's own is never touched.
        if (staged.bitmap !== bitmap) retire(staged.bitmap as OffscreenCanvas);
      }
    });
  };

  /**
   * Whether an All Layers click replaces anything. The seed may lie beside the layer: the region found
   * there in the composite can still reach the layer's raster.
   */
  const matchesAllLayers = (layerBounds: Pos, size: Size, layerSeed: Point): boolean => {
    // Asked before compositing: an over-budget document would allocate a full-size canvas only to refuse.
    const composite = documentFrameSize(documentFrame);
    if (!isRasterSelectionSizeWithinBudget(composite.width, composite.height)) {
      reportOverLimit(
        'This document is too large to fill from all layers. Turn All Layers off to fill the active layer.'
      );
      return false;
    }
    // Per composite pixel: the composite (4), the pixels read back (4) and the flood's working set (8). Then the mask over
    // the layer's raster, which is not built when the raster lies exactly on the composite: then this is an upper bound.
    return preflight(composite.width * composite.height * 16 + size.width * size.height, (retire) =>
      matchesComposite(layerBounds, size, layerSeed, retire)
    );
  };

  const matchesComposite = (layerBounds: Pos, size: Size, layerSeed: Point, retire: RetireReadRaster): boolean => {
    let sample: ReturnType<typeof composeDocumentSample> = null;
    try {
      sample = composeDocumentSample(getSortedLayersArray(layers), documentFrame);
      if (!sample) throw new Error('No 2D context for the document composite');
      const { tolerance, contiguous } = args;
      return (
        createAllLayersFillMask(
          sample,
          layerBounds,
          size,
          { pos: layerSeed, tolerance, contiguous },
          (bitmap, sampleSize) => {
            const image = readLayerPixels(bitmap, sampleSize, retire, true);
            if (owedReadRefusal('Fill')) return null;
            if (!image) throw new Error('The composite could not be read');
            return image;
          }
        ) !== null
      );
    } catch (error) {
      console.error(FILL_TOOL_ALL_LAYERS_UNAVAILABLE, 'the visible layers cannot be sampled for a fill', error);
      return false;
    } finally {
      // Only this question read the composite; the fill composes its own.
      if (sample) retire(sample.bitmap as OffscreenCanvas);
    }
  };

  /**
   * Snapshots the active selection into the same local-raster coordinate space as the staged fill
   * bitmap, following `EraserToolArea`'s `selectionSnapshotRef` pattern.
   *
   * The points are rebased by `presentationBounds` — the origin of the staged raster in document
   * space, exactly the same offset `documentPointToLayerLocal` applies to the click seed. This
   * makes the snapshot durable/replayable: the processor builds its mask from this snapshot and
   * never reads live store state. `featherRadius` and `antiAlias` ride along so fractional edge
   * alpha composes correctly under replay.
   */
  const snapshotSelection = (presentationBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }): FillToolArgs['selection'] => {
    const activeSelection = getActiveSelection(selections ?? [], activeSelectionId ?? null);
    if (!activeSelection) return undefined;

    return {
      ...getSelectionProcessorSnapshot(activeSelection, presentationBounds),
    };
  };

  // No drag and no preview overlay: Photoshop commits the fill on the click itself, so a
  // drag-to-adjust gesture would add a second history state the product does not have.
  return (
    <div className={`${className} cursor-crosshair`} onPointerDown={handlePointerDown} style={{ userSelect: 'none' }} />
  );
};
