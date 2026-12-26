import { type PointerEvent } from 'react';
import { usePointerPosition } from '../../hooks/usePointerPosition.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { createFloodFillMask } from '../../util/floodFill.ts';
import { composeDocumentSample } from '../../contexts/layer-renderer.ts';
import { retireCanvas } from '../../contexts/retire-canvas.ts';
import { getSortedLayersArray } from '../../contexts/layer-utils.ts';
import { isRasterSelectionSizeWithinBudget, MAX_RASTER_SELECTION_PIXELS } from '../../util/selection-mask.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from '../../hooks/command-status-store.ts';
import { createAllLayersFillMask, magicEraser, type FillToolArgs, type FillToolName } from '../../tools/fill.ts';
import { isBackgroundLayer } from '../../contexts/background-layer.ts';
import type { BitmapSource, Point, Pos, Size } from '../../contexts/general-types.ts';
import type { Layer } from '../../contexts/layer-types.ts';
import {
  ProcessorStagingBudgetError,
  stageProcessorInput,
  type ProcessorStaging,
} from '../../contexts/presentation-evaluator.ts';
import { documentPointToLayerLocal } from '../../util/layer-space.ts';
import { createSelectionAlphaMask, getActiveSelection, getSelectionProcessorSnapshot } from '../../util/selection.ts';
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

/**
 * Stages the PRESENTED raster the fill processor will be handed, or `null` when it cannot be
 * staged at all — a degenerate or over-cap presentation, or no 2D context.
 *
 * `null` is a refusal rather than a throw because this runs inside a pointer handler, and it is
 * loud for the same reason the two names above are: the decision this gate protects is "does this
 * click replace anything", and a tool that cannot ask must not write a history row that changed
 * nothing. A layer over the cap is also reported to the user, through `onOverBudget`.
 */
const stageLayerPresentation = (
  layer: Layer,
  bitmap: NonNullable<Layer['bitmap']>,
  onOverBudget: () => void
): ProcessorStaging | null => {
  try {
    return stageProcessorInput(layer, bitmap, { maxPixelCount: MAX_RASTER_SELECTION_PIXELS });
  } catch (error) {
    console.error(
      FILL_TOOL_PRESENTATION_UNAVAILABLE,
      `the active layer ${layer.id} cannot be staged for a fill`,
      error
    );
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
const readLayerPixels = (bitmap: BitmapSource, size: Size): ImageData | null => {
  if (size.width <= 0 || size.height <= 0) return null;

  let scratch: OffscreenCanvas | null = null;
  try {
    scratch = new OffscreenCanvas(size.width, size.height);
    const ctx = scratch.getContext('2d');
    if (!ctx || typeof ctx.getImageData !== 'function') return null;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, size.width, size.height);

    return ctx.getImageData(0, 0, size.width, size.height);
  } catch {
    return null;
  } finally {
    // Scratch for this one read; the returned ImageData does not borrow it.
    if (scratch) retireCanvas(scratch);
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
    clearCommandStatus();

    const seed = getLocalCoords(event);
    if (!isPointInsideImage(seed)) return;

    const layer = activeLayerId ? layers[activeLayerId] : undefined;
    if (!layer) return;

    // The bucket keeps off the backing layer, as the other painting tools do. The Magic Eraser does what
    // Photoshop's does there: a Background becomes an ordinary layer in the same step that erases it.
    if (layer.isBedrock && args.toolName !== 'magic-eraser') return;
    const isBackground = args.toolName === 'magic-eraser' && isBackgroundLayer(layer, history);

    const bitmap = layer.tmpCanvas ?? layer.bitmap;
    if (!bitmap) {
      console.error(FILL_TOOL_NO_LAYER_PIXELS, `the active layer ${layer.id} has no bitmap to fill`);
      return;
    }

    // The PRESENTED raster, because that is what the processor is handed: a layer carrying a
    // transform or a filter is staged at its evaluated extent first, so a mask computed from the
    // raw pixels would be both the wrong pixels and the wrong size, and it would disagree with the
    // commit that follows it about whether the gesture replaced anything.
    const staged = stageLayerPresentation(layer, bitmap, () =>
      reportOverLimit(`This layer is too large to ${args.toolName === 'magic-eraser' ? 'erase' : 'fill'}.`)
    );
    if (!staged) return;

    const size = staged.rasterSize;

    // The processor receives the layer's own local coordinates, so the click is converted out of
    // canvas space and into the raster it will write. `commit: 'raster'` replaces the layer's
    // pixels with a canvas of the size it was handed, drawn back at the origin, which is what makes
    // this the right space and not the document's.
    const documentSeed = canvasToDocumentPoint(seed, documentFrame);
    const layerSeed = documentPointToLayerLocal(documentSeed, staged.bounds);

    // All Layers is the bucket's alone, and is recorded only when it is on.
    const { sampleAllLayers, ...fillArgs } = args;
    const allLayers =
      args.toolName === 'paint-bucket' && sampleAllLayers === true
        ? { sampleAllLayers: true, layerBounds: { ...staged.bounds } }
        : null;

    // Nothing matched: a legitimate no-op. No `updateLayerByTool`, so no `TOOL_ACTION`, so the
    // gesture leaves no history entry that changed nothing. A refusal is logged where it is found.
    const matched = allLayers
      ? matchesAllLayers(allLayers.layerBounds, size, layerSeed)
      : // A click that would erase nothing must not convert the Background either.
        matchesLayer(staged, layerSeed, isBackground ? snapshotSelection(staged.bounds) : undefined);
    if (!matched) return;

    if (isBackground) {
      if (args.alpha > 0) void eraseBackground(layer.id, documentSeed, fillArgs);
      return;
    }

    const selectionSnapshot = snapshotSelection(staged.bounds);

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
        // A retained filter can make this raster larger than the one the click was matched on. The flood
        // fill refuses past its budget and would hand back the pixels unchanged, so convert nothing.
        if (!isRasterSelectionSizeWithinBudget(size.width, size.height)) return null;
        const [canvas] = magicEraser({ bitmap: raster, size })(commitArgs);

        return { canvas: canvas as OffscreenCanvas, args: commitArgs };
      });
    } catch (error) {
      console.error(FILL_TOOL_BACKGROUND_FAILED, `the Background ${layerId} could not be erased`, error);
    }
  };

  /** Whether the click replaces anything when the bucket or eraser matches the layer's own pixels. */
  const matchesLayer = (staged: ProcessorStaging, layerSeed: Point, within?: FillToolArgs['selection']): boolean => {
    const size = staged.rasterSize;

    // A click beside the layer can fill nothing: refuse it before reading the whole raster back.
    // The test is the one `createFloodFillMask` applies to its seed.
    if (isOutsideRaster(layerSeed, size)) return false;

    const imageData = readLayerPixels(staged.bitmap, size);
    if (!imageData) {
      console.error(FILL_TOOL_READBACK_UNAVAILABLE, `${args.toolName} cannot read the active layer's pixels`);
      return false;
    }

    const region = createFloodFillMask(imageData, layerSeed, {
      tolerance: args.tolerance,
      contiguous: args.contiguous,
    });
    if (!region || !within) return region !== null;
    const selected = createSelectionAlphaMask(within, size, within);

    return region.mask.some((matches, index) => Boolean(matches) && selected[index]! > 0);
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
    let sample: ReturnType<typeof composeDocumentSample> = null;
    try {
      sample = composeDocumentSample(getSortedLayersArray(layers), documentFrame);
      if (!sample) throw new Error('No 2D context for the document composite');
      const { tolerance, contiguous } = args;
      return createAllLayersFillMask(sample, layerBounds, size, { pos: layerSeed, tolerance, contiguous }) !== null;
    } catch (error) {
      console.error(FILL_TOOL_ALL_LAYERS_UNAVAILABLE, 'the visible layers cannot be sampled for a fill', error);
      return false;
    } finally {
      // Only this question read the composite; the fill composes its own.
      if (sample) retireCanvas(sample.bitmap as OffscreenCanvas);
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
