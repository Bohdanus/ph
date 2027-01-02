import { useRef, type RefObject } from 'react';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useGesturePreview } from '../../hooks/useGesturePreview.ts';
import { usePaintStroke } from '../../hooks/usePaintStroke.ts';
import { processorPresentationBounds } from '../../contexts/presentation-evaluator.ts';
import { documentPointToLayerLocal } from '../../util/layer-space.ts';
import { snapshotActiveSelectionForProcessor, type SelectionProcessorSnapshot } from '../../util/selection.ts';
import type { Point } from '../../contexts/general-types.ts';
import type { GradientToolArgs } from '../../tools/gradient.ts';

type gradientToolAreaProps = {
  className?: string;
  /**
   * Optional: accepted so every tool area in the union can be rendered with one prop set, and
   * read from the store rather than the prop when it is needed. `Main` passes only
   * `overlayCtxRef`, so a required declaration here is a type error at the call site and an
   * `undefined` at runtime. `EllipticalSelectionToolArea` and `QuickSelectionToolArea` already
   * declare it this way.
   */
  canvasCtxRef?: RefObject<CanvasRenderingContext2D | null>;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

/** Layer-local endpoints for a drag that began and ended at these DOCUMENT-space points. */
type GradientEndpoints = { from: Point; to: Point };

/**
 * The Gradient tool area: one drag, one gradient, one undo entry.
 *
 * ## The preview is `tempUpdateLayer`'s, not the tool overlay
 *
 * `usePaintStroke` offers two ways to show a live preview — an `onPreview` callback that repaints
 * `overlayCtxRef`, or `onMove` -> `tempUpdateLayer` — and this tool takes the second. The reason
 * is that the two are not equivalent for a full-layer raster: the gradient's preview IS the
 * finished layer, pixel for pixel, so drawing it a second time on the overlay composites the
 * same gradient twice and then has to be cleared again on commit and on cancel. `tempUpdateLayer`
 * is also the only writer of `previewLayersRef`, which is what lets `commitDirtyTool` promote the
 * preview into a real layer with a history entry; a preview that only ever touched the overlay
 * would be an un-undoable fill. `usePaintStroke()` documents that contract.
 *
 * `overlayCtxRef` is therefore accepted and unused: the mount signature in
 * `src/components/Main/Main.tsx` passes both contexts to every tool area, and declining one is
 * not a reason to change that.
 *
 * ## No local `documentFrame`
 *
 * Every other tool area in this directory spells out
 * `documentFrame ?? documentFrameFromSize(totalSize)`, and this one deliberately does not:
 * `usePaintStroke()` resolves the frame itself and
 * converts every pointer sample through it before any callback here runs. A second resolution
 * would be a second place for the crop offset to be got wrong, and it would be dead — the value
 * would never be read.
 *
 * ## `from`/`to` are stored layer-local
 *
 * The args are documented as a document-space drag, and they are: `usePaintStroke` converts every
 * pointer sample through `canvasToDocumentPoint` before any callback sees it. They are then
 * rebased onto the active layer's own raster before they reach the processor, because the
 * processor is handed a buffer with no document origin in it. A layer at a non-zero document
 * origin would otherwise have its gradient shifted off the layer by that origin. Rebasing happens
 * here rather than in the processor because this is the only place that knows the layer's `pos`,
 * and it is deterministic: the rebased numbers are what the history entry retains, and replay
 * feeds them back to this processor over the same layer-local buffer
 * (`resetHistoryTo()`), so a replay reproduces the same fill.
 * `src/util/layer-space.ts` states the two spaces; the stroke tools
 * that were missing this rebase are `EraserToolArea`, `SmudgeToolArea`, `DodgeToolArea` and
 * `BurnToolArea`.
 *
 * ## One full-layer rasterization per pointer move
 *
 * `tempUpdateLayer` re-runs the processor over the whole layer, so the preview costs one
 * `getImageData`/`putImageData` round trip plus a per-pixel walk per move. That is deliberately
 * NOT coalesced behind a `requestAnimationFrame` here: a preview frame still pending when the
 * pointer comes up would fire after `updateLayerByTool` had already committed, re-writing
 * `previewLayersRef` with the pre-release args and leaving a stale raster for the NEXT
 * `commitDirtyTool` to promote. That failure is worse than the cost it hides, and the five
 * existing paint tools share the same per-move shape.
 */
export const GradientToolArea = ({ className }: gradientToolAreaProps) => {
  const [{ containerRef, activeLayerId, layers, totalSize, selections, activeSelectionId }] = useStore();
  const { tempUpdateLayer, updateLayerByTool, cancelLayerPreview } = useLayers();
  const { getToolArgs } = useCurrentTool();

  const args = getToolArgs('gradient');
  const activeLayer = activeLayerId ? layers[activeLayerId] : null;
  const isEnabled = !!activeLayer && !activeLayer.isBedrock;
  const rasterBounds = activeLayer ? processorPresentationBounds(activeLayer) : null;
  const previewLayerIdRef = useRef<typeof activeLayerId>(null);
  const gesturePreview = useGesturePreview();
  // The selection the drag started under, frozen in the processor raster's space so every
  // preview, the commit and its history replay all clip against the same geometry.
  const selectionRef = useRef<SelectionProcessorSnapshot | undefined>(undefined);

  /**
   * The processor's own raster is the PRESENTED layer's, addressed from the origin of
   * that presentation — `pos` when the layer presents nothing, its evaluated extent when
   * it carries a transform — so a document point becomes `point - rasterBounds` and a
   * layer at the origin passes through unchanged. `from` and `to` are the SAME drag as the gesture the hook reports —
   * the first and last of it — so they take the identical rebase; there is no `points`
   * field on `GradientToolArgs`, and these two points are the whole of the stroke geometry
   * the processor sees.
   */
  const buildArgs = (points: Point[]): GradientToolArgs | null => {
    if (!args || !activeLayer) return null;

    const first = points[0];
    if (!first) return null;
    const last = points[points.length - 1] ?? first;
    // Reverse is recorded only when on: unchecking the box leaves an `undefined` key in the tool args.
    const { reverse, ...settings } = args;

    return {
      ...settings,
      ...(reverse ? { reverse } : {}),
      from: documentPointToLayerLocal(first, rasterBounds),
      to: documentPointToLayerLocal(last, rasterBounds),
      ...(selectionRef.current ? { selection: selectionRef.current } : {}),
    };
  };

  /**
   * A click with no drag produces a zero-length axis, which the processor treats as a no-op.
   * Committing it would still write a `TOOL_ACTION` history entry for a fill that changed
   * nothing, so an undo would appear to do nothing either. The drag is therefore refused at
   * both ends rather than only at the commit, which also keeps the preview from flashing a
   * no-op raster on every stray click.
   */
  const isZeroLength = (endpoints: GradientEndpoints): boolean =>
    endpoints.from.x === endpoints.to.x && endpoints.from.y === endpoints.to.y;

  /**
   * At opacity 0, which the toolbar offers, `blendPixel` skips every pixel. Previewing or committing
   * such a drag would read and rewrite the whole layer and add a History entry for no change.
   */
  const writesNothing = (toolArgs: GradientToolArgs): boolean => !(toolArgs.alpha > 0) || isZeroLength(toolArgs);

  /** Drops only what this drag put on the layer: a refused draft stages nothing, and a newer preview is not ours. */
  const cancelPreview = () => {
    const layerId = previewLayerIdRef.current;
    if (layerId && gesturePreview.own()()) cancelLayerPreview(layerId);
  };

  const resetPreview = () => {
    cancelPreview();
    previewLayerIdRef.current = null;
    selectionRef.current = undefined;
  };

  const { onPointerDown, onPointerMove, onPointerUp, onPointerLeave } = usePaintStroke(
    { imageSize: totalSize, containerRef, enabled: isEnabled, gestureKey: activeLayerId },
    {
      onStart: () => {
        previewLayerIdRef.current = activeLayerId;
        gesturePreview.forget();
        selectionRef.current = snapshotActiveSelectionForProcessor(selections, activeSelectionId, rasterBounds);
      },
      onMove: (points) => {
        if (!activeLayerId) {
          resetPreview();
          return;
        }

        const toolArgs = buildArgs(points);
        if (!toolArgs || writesNothing(toolArgs)) {
          // A prior nonzero preview must not survive when the drag comes back
          // to its origin, or the opacity to 0. The hook can still receive another move and preview
          // again if the user continues the drag.
          cancelPreview();
          return;
        }

        gesturePreview.write(() => tempUpdateLayer({ id: activeLayerId, toolArgs }));
      },
      onCommit: (points) => {
        if (!activeLayerId) {
          resetPreview();
          return;
        }

        // `onCommit` gets a copy, so these args are the ones the history entry keeps.
        const toolArgs = buildArgs(points);
        if (!toolArgs || writesNothing(toolArgs)) {
          resetPreview();
          return;
        }

        // A refused commit drops its own leftovers in the writer.
        void updateLayerByTool({ id: activeLayerId, toolArgs });
        previewLayerIdRef.current = null;
        selectionRef.current = undefined;
      },
      onCancel: resetPreview,
    }
  );

  // A locked layer or zero opacity starts no gesture. Opacity reaching 0 during a drag is handled by the callbacks,
  // so it is checked at the press rather than disabling a stroke already in flight.
  const refusesPress = Boolean(activeLayer?.locked) || Boolean(args && !(args.alpha > 0));

  return (
    <div
      className={`${className} cursor-crosshair`}
      onPointerDown={(event) => {
        if (!refusesPress) onPointerDown(event);
      }}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
      style={{ userSelect: 'none' }}
    />
  );
};
