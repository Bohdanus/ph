import { useRef, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { usePaintStroke } from '../../hooks/usePaintStroke.ts';
import { processorPresentationBounds } from '../../contexts/presentation-evaluator.ts';
import { documentPointsToLayerLocal } from '../../util/layer-space.ts';
import type { Pos } from '../../contexts/general-types.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { SmudgeToolArgs } from '../../tools/smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP } from '../../tools/smudgeV2.ts';

/**
 * The args one gesture records. Everything the renderer needs beyond the toolbar settings is
 * captured ONCE, at pointer-down, and stored with the stroke, so replay never consults the
 * current toolbar, foreground colour or layer geometry:
 *
 * - `algorithm: 2`: new strokes use the carried-pickup renderer; recorded strokes without the
 *   field keep the original one (`smudgeTool` in `src/tools/smudgeV2.ts`).
 * - `color`: the foreground at gesture start, which `Finger Painting` dips into.
 * - `fingerPainting`: the checkbox, REVERSED while Alt/Option is held at pointer-down, which is
 *   Photoshop's rule ("If the option is off, Alt-dragging dips the tool into the foreground
 *   color. If Finger Painting is turned on, Alt-dragging smudges normally").
 * - `layerBounds` / `documentBounds` (the document frame): let the stroke carry pixels past a
 *   small layer's edge into the document and grow the layer to hold them.
 * - `sampleAllLayers`: the checkbox, recorded as a plain boolean so replay reads the stroke's own
 *   choice, never the current toolbar.
 * - `clipToDocument: true`: the stroke writes only inside the canvas. A property of the record so
 *   strokes made before it keep replaying with their original, unclipped window.
 */
export const smudgeGestureArgs = (
  settings: SmudgeToolArgs,
  gesture: { foreground: string; altKey: boolean; layerBounds: Pos | null; documentBounds: Pos }
): SmudgeToolArgs => ({
  ...settings,
  algorithm: SMUDGE_ALGORITHM_PICKUP,
  color: gesture.foreground,
  fingerPainting: (settings.fingerPainting === true) !== gesture.altKey,
  sampleAllLayers: settings.sampleAllLayers === true,
  clipToDocument: true,
  ...(gesture.layerBounds ? { layerBounds: { ...gesture.layerBounds } } : {}),
  documentBounds: { ...gesture.documentBounds },
});

type smudgeToolAreaProps = {
  className?: string;
  /**
   * Accepted for the mount contract and deliberately not read. The Smudge edits the active
   * layer's own raster through `tempUpdateLayer` / `updateLayerByTool`, which republish the
   * layer and redraw the document canvas themselves; unlike the Move tool there is no drag
   * geometry drawn straight onto a context here, so a tool painting into either context by
   * hand is the un-undoable defect `usePaintStroke`'s JSDoc warns about.
   */
  /**
   * Optional: accepted so every tool area in the union can be rendered with one prop set, and
   * read from the store rather than the prop when it is needed. `Main` passes only
   * `overlayCtxRef`, so a required declaration here is a type error at the call site and a
   * `undefined` at runtime. `EllipticalSelectionToolArea` and `QuickSelectionToolArea` already
   * declare it this way.
   */
  canvasCtxRef?: RefObject<CanvasRenderingContext2D | null>;
  /** The sibling of `canvasCtxRef`, unused for the same reason. */
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

/**
 * The Smudge's gesture surface: one undoable edit per press/move/release on the active
 * layer.
 *
 * The two callbacks are the whole contract, and the split between them is the part that is
 * easy to get silently wrong:
 *
 * - `onMove` goes to `tempUpdateLayer()`, the only writer of
 *   `previewLayersRef`. A tool that painted anywhere else would produce pixels with no history
 *   entry, and `commitDirtyTool()` would then take its `PUBLISH_RUNTIME_PRESENTATION`
 *   branch and never warn — the strokes would be un-undoable forever, with no error and no
 *   visible sign of it.
 * - `onCommit` goes to `updateLayerByTool()`, which writes the single `TOOL_ACTION`
 *   history item that makes the stroke undoable. It fires exactly once, on pointer-up, so
 *   calling it from a move handler would put one history entry per pointer event on the
 *   timeline.
 *
 * Neither callback is a no-op for a Smudge specifically: the processor re-runs its whole drag
 * from the SOURCE raster on every call, so a preview is the full stroke as it stands rather
 * than an incremental patch. That is why `onMove` is a preview and `onCommit` is a replay of
 * the same args and not an accumulation of them.
 *
 * `points` arrives in DOCUMENT space (`usePaintStroke` converts through the document frame,
 * which is the crop origin), and the processor does not speak that space: it is handed
 * the PRESENTED layer's own raster in that presentation's space, so
 * the frame it addresses is layer-local and carries no document origin. Every stroke is
 * therefore rebased onto the active layer at the callback boundary, which is the last point
 * where this component still knows which layer it is editing; `src/util/layer-space.ts`
 * states the two spaces and why the conversion is made here rather than in the hook or in
 * the processor. No `onPreview` is passed: the live pixels come from `tempUpdateLayer`, so a
 * second repaint path would only add a re-render per pointer move for the same result.
 */
export const SmudgeToolArea = ({ className }: smudgeToolAreaProps) => {
  const [{ containerRef, activeLayerId, layers, totalSize, documentFrame, color: foreground }] = useStore();
  const documentBounds: Pos = { ...(documentFrame ?? documentFrameFromSize(totalSize)) };
  const { tempUpdateLayer, updateLayerByTool, cancelLayerPreview } = useLayers();
  const { toolArgs } = useCurrentTool();

  const args = toolArgs as SmudgeToolArgs;
  const activeLayer = activeLayerId ? layers[activeLayerId] : undefined;

  /**
   * A raster edit to the BEDROCK layer is wrong, not merely surprising: bedrock is the
   * document's own backing image — the floor every other layer composites over — and the
   * Smudge drags pixels out of the document, so there would be no layer left to drag them
   * from. `MoveToolArea` reads the same flag for the same reason.
   *
   * `usePaintStroke` reads `enabled` at gesture boundaries only, so a layer that disappears
   * under the pointer abandons the gesture rather than half-committing it.
   */
  const isEnabled = Boolean(activeLayerId && activeLayer && !activeLayer.isBedrock);

  /**
   * The origin of the raster the processor is handed: `pos` for a layer that presents nothing,
   * its EVALUATED extent for one carrying a transform or a filter, because a Smudge reads and
   * writes that presentation rather than the raw layer.
   */
  const rasterBounds = activeLayer ? processorPresentationBounds(activeLayer) : null;
  const previewLayerIdRef = useRef<typeof activeLayerId>(null);
  const altKeyRef = useRef(false);
  const gestureArgsRef = useRef<SmudgeToolArgs | null>(null);
  /**
   * The toolbar, foreground and Alt choice are frozen at pointer-down; the GEOMETRY is stamped from
   * the same `rasterBounds` that rebases this call's points, so the recorded layer bounds always
   * describe the raster the points address, even if the layer moved under the gesture.
   */
  const currentGestureArgs = (): SmudgeToolArgs => ({
    ...(gestureArgsRef.current ??
      smudgeGestureArgs(args, { foreground, altKey: altKeyRef.current, layerBounds: null, documentBounds })),
    ...(rasterBounds ? { layerBounds: { ...rasterBounds } } : {}),
    documentBounds: { ...documentBounds },
  });

  const {
    onPointerDown: startStroke,
    onPointerMove,
    onPointerUp,
    onPointerLeave,
  } = usePaintStroke(
    { imageSize: totalSize, containerRef, enabled: isEnabled, gestureKey: activeLayerId },
    {
      onStart: () => {
        previewLayerIdRef.current = activeLayerId;
        gestureArgsRef.current = smudgeGestureArgs(args, {
          foreground,
          altKey: altKeyRef.current,
          layerBounds: rasterBounds,
          documentBounds,
        });
      },
      onMove: (points) => {
        /**
         * The invariant this establishes: the processor addresses the LAYER's own raster,
         * whose pixel (0, 0) is `rasterBounds`, so a document point becomes
         * `point - rasterBounds` and a layer at the origin passes through unchanged. A
         * Smudge reads and writes the same buffer, so an un-rebased point smudged the wrong
         * pixels entirely rather than merely offsetting the stroke. `onMove` gets the LIVE
         * accumulating array, which the rebase copies rather than writes into;
         * `tempUpdateLayer` runs the processor synchronously over the copy, so nothing here
         * retains it.
         */
        tempUpdateLayer({
          id: activeLayerId!,
          toolArgs: { ...currentGestureArgs(), points: documentPointsToLayerLocal(points, rasterBounds) },
        });
      },
      onCommit: async (points) => {
        // A fresh copy from the hook, so the history item this reaches does not alias a ref
        // the hook is about to reset, and the same rebase as the preview, so what history
        // retains is what the processor addresses on replay
        // (`src/contexts/useHistory.ts` — `applyRasterTool`).
        await updateLayerByTool({
          id: activeLayerId!,
          toolArgs: { ...currentGestureArgs(), points: documentPointsToLayerLocal(points, rasterBounds) },
        });
        previewLayerIdRef.current = null;
        gestureArgsRef.current = null;
      },
      onCancel: () => {
        const layerId = previewLayerIdRef.current;
        previewLayerIdRef.current = null;
        gestureArgsRef.current = null;
        if (layerId) cancelLayerPreview(layerId);
      },
    }
  );

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    altKeyRef.current = event.altKey;
    startStroke(event);
  };

  return (
    <div
      className={`${className} cursor-crosshair`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
    />
  );
};
