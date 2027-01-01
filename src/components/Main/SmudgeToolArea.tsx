import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { usePaintStroke } from '../../hooks/usePaintStroke.ts';
import { registerFilterGalleryDraftOwner } from '../../hooks/filter-gallery-draft.ts';
import { processorPresentationBounds } from '../../contexts/presentation-evaluator.ts';
import { documentPointsToLayerLocal } from '../../util/layer-space.ts';
import type { Pos } from '../../contexts/general-types.ts';
import { documentFrameFromSize } from '../../contexts/document-frame.ts';
import type { SmudgeToolArgs } from '../../tools/smudge.ts';
import { SMUDGE_ALGORITHM_PICKUP } from '../../tools/smudgeV2.ts';
import {
  SMUDGE_SLOW_STROKE_TEXELS,
  estimateSmudgeStrokeWork,
  smudgeStrokeExceedsWork,
  estimateSmudgeSeconds,
} from '../../tools/smudgePickup.ts';
import ConfirmDialog from '../ConfirmDialog/ConfirmDialog.tsx';
import { sameLayerExceptPresentation } from '../../contexts/layer-presentation.ts';
import type { Layer, LayerPreviewRecord } from '../../contexts/layer-types.ts';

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

/**
 * The canvas the slow-stroke check plans against. The estimate depends only on the dab count and the
 * tip, never on where the stroke lands, so the check is given room for any document point rather than
 * the layer, whose clipping could turn a stroke dragged past its edge into an apparent no-op.
 */
const SLOW_CHECK_CANVAS = { width: 1 << 20, height: 1 << 20 };

/** The estimated texel visits of the stroke in `args`, or 0 when the planner calls it the identity. */
const strokeWork = (args: SmudgeToolArgs): number => {
  return estimateSmudgeStrokeWork(args, SLOW_CHECK_CANVAS);
};

/** Resolves once the browser has had a chance to paint what the last state change rendered. */
const afterNextPaint = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(resolve, 0));
    else setTimeout(resolve, 0);
  });

/**
 * What a held stroke was drawn against, read from the LIVE store at pointer-up (PEWORK-1047). The dialog leaves the
 * document unowned (the gesture claim ends at pointer-up), and the component re-renders under any change, so the
 * `updateLayerByTool` that "Wait" reaches is a fresh closure whose render-snapshot check cannot see what changed
 * while the user was deciding. Every timeline change moves `historyIndex` (undo, redo) or `branchRevision` (any
 * append, a disabled-step toggle); a document replacement or switch moves `documentId`/`documentRevision`; the layer
 * record catches a change to the target made outside the timeline. `preview` is the frozen preview this stroke left,
 * so only that record, never another owner's, is dropped.
 */
type HeldScope = {
  documentId: string;
  documentRevision: number;
  branchRevision: number;
  historyIndex: number;
  layer: Layer | undefined;
  preview: LayerPreviewRecord | undefined;
};

/** A stroke held back at pointer-up until the user decides: captured copies, so nothing aliases a ref the hook resets. */
type HeldStroke = { id: string; toolArgs: SmudgeToolArgs; scope: HeldScope };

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
 *
 * A HUGE stroke is guarded at gesture time only, never in the renderer: once the estimated work
 * passes `SMUDGE_SLOW_STROKE_TEXELS` the live preview freezes (every further move would otherwise
 * re-run the whole stroke for seconds), and at pointer-up the stroke is held behind a dialog that
 * says how long the editor will be unresponsive. "Wait" commits exactly the stroke the user drew;
 * Cancel drops the preview and writes no history. Recorded args, the algorithm choice and replay
 * are untouched.
 */
export const SmudgeToolArea = ({ className }: smudgeToolAreaProps) => {
  const [
    {
      containerRef,
      activeLayerId,
      layers,
      totalSize,
      documentFrame,
      color: foreground,
      getCurrentState,
      previewLayers,
    },
  ] = useStore();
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
  /** Set once the stroke so far is slow: the preview is frozen at its last cheap state. */
  const slowStrokeRef = useRef(false);
  /** The slow stroke awaiting the user's answer; non-null exactly while the dialog is open. */
  const heldStrokeRef = useRef<HeldStroke | null>(null);
  /** The stroke from the answer "Wait" until its commit has run, so no gesture can start in between. */
  const committingStrokeRef = useRef<HeldStroke | null>(null);
  /** Ends the held stroke's ownership of its frozen preview; null while no stroke is held or committing. */
  const releaseHeldPreviewRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const [heldSeconds, setHeldSeconds] = useState<number | null>(null);
  const [committingHeld, setCommittingHeld] = useState(false);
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
        slowStrokeRef.current = false;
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
        // Once the stroke is slow the preview stays where it was: each further move would re-run
        // the whole stroke from the source raster for seconds, and the dialog at pointer-up is
        // where the user decides. Planning is cheap (dabs only, no pixels).
        if (
          !slowStrokeRef.current &&
          smudgeStrokeExceedsWork({ ...currentGestureArgs(), points }, SLOW_CHECK_CANVAS, SMUDGE_SLOW_STROKE_TEXELS)
        ) {
          slowStrokeRef.current = true;
        }
        if (slowStrokeRef.current) return;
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
        const commitArgs = { ...currentGestureArgs(), points: documentPointsToLayerLocal(points, rasterBounds) };
        // The release point can itself tip a stroke over the threshold, so ask again.
        const work = strokeWork({ ...commitArgs, points });
        if (slowStrokeRef.current || work > SMUDGE_SLOW_STROKE_TEXELS) {
          // Hold the stroke, not the gesture: the hook has already ended the gesture, and the
          // modal covers the surface until the user answers.
          slowStrokeRef.current = false;
          const current = getCurrentState();
          const held: HeldStroke = {
            id: activeLayerId!,
            toolArgs: commitArgs,
            scope: {
              documentId: current.documentId,
              documentRevision: current.documentRevision,
              branchRevision: current.branchRevision ?? 0,
              historyIndex: current.historyIndex,
              layer: current.layers[activeLayerId!],
              preview: previewLayers.current[activeLayerId!],
            },
          };
          heldStrokeRef.current = held;
          ownHeldPreview(held);
          setHeldSeconds(estimateSmudgeSeconds(work));
          return;
        }
        // Clear before the await: a later stroke owns these refs from here on.
        previewLayerIdRef.current = null;
        gestureArgsRef.current = null;
        await updateLayerByTool({ id: activeLayerId!, toolArgs: commitArgs });
      },
      onCancel: () => {
        const layerId = previewLayerIdRef.current;
        previewLayerIdRef.current = null;
        gestureArgsRef.current = null;
        slowStrokeRef.current = false;
        if (layerId) cancelLayerPreview(layerId);
      },
    }
  );

  const settleHeldStroke = (): HeldStroke | null => {
    const held = heldStrokeRef.current;
    heldStrokeRef.current = null;
    previewLayerIdRef.current = null;
    gestureArgsRef.current = null;
    setHeldSeconds(null);
    return held;
  };

  /**
   * True while the document, its timeline and the target layer are still the ones the stroke was drawn against.
   * The ACTIVE layer is deliberately not part of it: selecting another layer is not an edit, so while the dialog is
   * open the stroke still commits to the layer it was drawn on. During the one-frame paint yield the same change is
   * refused instead, by `updateLayerByTool`'s render-snapshot check; nothing selects a layer in that frame in practice.
   */
  const heldScopeIsCurrent = ({ id, scope }: HeldStroke): boolean => {
    const current = getCurrentState();
    return (
      current.documentId === scope.documentId &&
      current.documentRevision === scope.documentRevision &&
      (current.branchRevision ?? 0) === scope.branchRevision &&
      current.historyIndex === scope.historyIndex &&
      sameLayerExceptPresentation(scope.layer, current.layers[id])
    );
  };

  /** Drops this stroke's own frozen preview, and nothing that another owner (or another document) put in its slot. */
  const dropHeldPreview = ({ id, scope }: HeldStroke) => {
    if (previewLayers.current[id] === scope.preview) cancelLayerPreview(id);
  };

  const releaseHeldPreview = () => {
    releaseHeldPreviewRef.current?.();
    releaseHeldPreviewRef.current = null;
  };

  /**
   * The frozen preview shows only part of the stroke, so it is a draft and not an edit (PEWORK-1375). Until the stroke
   * is committed or dropped, an unscoped `commitDirtyTool()` (tool switch, export, autosave) leaves out exactly this
   * record. A layer command that discards drafts means Cancel while the dialog is open; after "Wait" it removes only
   * the partial pixels, and the accepted stroke still commits if `heldScopeIsCurrent` allows it.
   */
  const ownHeldPreview = (held: HeldStroke) => {
    releaseHeldPreview();
    releaseHeldPreviewRef.current = registerFilterGalleryDraftOwner({
      discard: () => {
        if (heldStrokeRef.current === held) {
          settleHeldStroke();
          releaseHeldPreview();
        }
        dropHeldPreviewRef.current(held);
      },
      preview: () => {
        const { preview } = held.scope;
        return preview && previewLayers.current[held.id] === preview ? preview : null;
      },
    });
  };

  /** Cancel, Escape, the close button and the backdrop: drop the preview and write nothing. */
  const cancelHeldStroke = () => {
    const held = settleHeldStroke();
    if (held) dropHeldPreview(held);
    releaseHeldPreview();
  };

  /** "Wait": let the page repaint without the dialog, then run the normal commit once. */
  const commitHeldStroke = async () => {
    const held = settleHeldStroke();
    if (!held) return;
    committingStrokeRef.current = held;
    setCommittingHeld(true);
    try {
      await afterNextPaint();
      // Unmounted, or the document or target changed while the dialog was open or during the yield: write nothing.
      if (!mountedRef.current || !heldScopeIsCurrent(held)) {
        dropHeldPreview(held);
        return;
      }
      await updateLayerByTool({ id: held.id, toolArgs: held.toolArgs });
    } finally {
      committingStrokeRef.current = null;
      releaseHeldPreview();
      if (mountedRef.current) setCommittingHeld(false);
    }
  };

  // A tool switch can unmount the surface while the dialog is up or during the paint yield: the stroke dies with it.
  // The latest `dropHeldPreview` is read through a ref so the cleanup runs on unmount only.
  const dropHeldPreviewRef = useRef(dropHeldPreview);
  useEffect(() => {
    dropHeldPreviewRef.current = dropHeldPreview;
  });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const held = heldStrokeRef.current ?? committingStrokeRef.current;
      heldStrokeRef.current = null;
      if (held) dropHeldPreviewRef.current(held);
      releaseHeldPreviewRef.current?.();
      releaseHeldPreviewRef.current = null;
    };
  }, []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // The dialog covers the page, but a press that still reached the surface must not start a
    // second gesture on top of a stroke that has not been answered or committed yet.
    if (heldStrokeRef.current || committingStrokeRef.current) return;
    // 0% Strength changes no pixels, so start nothing. Checked only here: a running or held stroke keeps its own.
    if (args.strength === 0) return;
    altKeyRef.current = event.altKey;
    startStroke(event);
  };

  return (
    <>
      <div
        className={`${className} ${committingHeld ? 'cursor-wait' : 'cursor-crosshair'}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerLeave={onPointerLeave}
      />
      {heldSeconds !== null && (
        <ConfirmDialog
          title="Large smudge"
          message={`This smudge is very large and may take about ${heldSeconds} seconds, during which the editor will not respond. Wait for it to finish, or cancel the smudge.`}
          confirmLabel="Wait"
          cancelLabel="Cancel smudge"
          onConfirm={() => void commitHeldStroke()}
          onCancel={cancelHeldStroke}
        />
      )}
    </>
  );
};
