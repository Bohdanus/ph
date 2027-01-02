import { type RefObject, useEffect, useMemo, useRef } from 'react';
import { flushSync } from 'react-dom';
import { lastSavedSettings } from '../../tools/settings.ts';
import {
  PLACEHOLDER_TEXT,
  NEUTRAL_TEXT_ANGLE,
  POINT_TYPE_MAX_DRAG_PX,
  drawOverflowIndicator,
  layoutText,
  renderText,
  resolveTextKind,
  resolveTextStyle,
  textWrapWidth,
  type TextKind,
  type TextToolArgs,
} from '../../tools/text.ts';
import { useRect } from '../../hooks/useRect.ts';
import { isTextOriginPinned } from '../../contexts/text-layer-edit.ts';
import { calculateNewRect } from '../../util/rect.ts';
import { useStore } from '../../contexts/StoreContext.tsx';
import { useCurrentTool } from '../../contexts/useCurrentTool.tsx';
import { useLayers } from '../../contexts/useLayer.ts';
import { canvasToDocumentPoint, documentFrameFromSize } from '../../contexts/document-frame.ts';
import { getTextLayerByPoint, textLayerEditRefusal, textLayerEditTarget } from '../../contexts/text-layer-edit.ts';
import { clearCommandStatus, commandStatusScope, reportCommandRefusal } from '../../hooks/command-status-store.ts';
import { useRectDragClaim } from '../../hooks/useRectDragClaim.ts';
import type { Ctx2D, RectXY, RectXYSorted } from '../../contexts/general-types.ts';

type TextToolAreaProps = {
  className?: string;
  overlayCtxRef: RefObject<CanvasRenderingContext2D | null>;
};

const SMALL_CAPS_DRAFT_RETRY_BASE_DELAY_MS = 250;
const SMALL_CAPS_DRAFT_RETRY_MAX_DELAY_MS = 2_000;

export const TextToolArea = ({ className, overlayCtxRef }: TextToolAreaProps) => {
  const [
    {
      containerRef,
      toolOverlayRef,
      totalSize,
      layers,
      activeLayerId,
      documentFrame: currentFrame,
      documentId,
      documentRevision,
      branchRevision,
      historyIndex,
    },
  ] = useStore();
  const { toolArgs, setToolArgs, requestTextEditFocus, isDocumentBacked } = useCurrentTool();
  const {
    commitDirtyTool,
    setActiveLayer,
    beginTextLayerEdit,
    publishSmallCapsTextDraftPreview,
    clearSmallCapsTextDraftPreview,
  } = useLayers();
  const documentFrame = currentFrame ?? documentFrameFromSize(totalSize);

  const args = toolArgs as TextToolArgs;
  const argsRef = useRef(args);
  /**
   * The angle `useRect` has published through `onRotationChange` that no render has caught up with yet.
   *
   * `useRect` applies pointer moves in an animation frame, and its release publishes the final angle and then
   * calls `onChangeEnd` in the same event turn, before React has rendered that angle. `onChangeEnd` builds its
   * args from the ones it rendered with, so without this it wrote the previous angle back over the one just
   * published and a release in the frame of the last move kept the rotation of the move before it (the e2e
   * rotation tests read 84.80453716911904, which is 90 - atan(1/11): the last of 12 steps lost). Cleared by
   * every render of new args, because from then on the rendered args hold the truth.
   */
  const publishedAngleRef = useRef<number | null>(null);
  const smallCapsDraftRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const smallCapsDraftRetryAttemptRef = useRef(0);
  const smallCapsDraftRetryRectRef = useRef<RectXY | null>(null);
  const smallCapsDraftRetryCallbackRef = useRef<((rect: RectXY) => void) | null>(null);
  useEffect(() => {
    argsRef.current = args;
    publishedAngleRef.current = null;
    if (!args.text || !args.rect || !args.smallCaps || args.allCaps) {
      if (smallCapsDraftRetryTimerRef.current !== null) clearTimeout(smallCapsDraftRetryTimerRef.current);
      smallCapsDraftRetryTimerRef.current = null;
      smallCapsDraftRetryAttemptRef.current = 0;
      smallCapsDraftRetryRectRef.current = null;
      clearSmallCapsTextDraftPreview(args.editingLayerId, args.editingLayerId ? 'hide-committed' : 'preserve');
    }
  }, [args, clearSmallCapsTextDraftPreview]);

  useEffect(
    () => () => {
      if (smallCapsDraftRetryTimerRef.current !== null) clearTimeout(smallCapsDraftRetryTimerRef.current);
      smallCapsDraftRetryTimerRef.current = null;
      smallCapsDraftRetryAttemptRef.current = 0;
      smallCapsDraftRetryRectRef.current = null;
      smallCapsDraftRetryCallbackRef.current = null;
    },
    []
  );

  const cancelSmallCapsDraftRetry = () => {
    if (smallCapsDraftRetryTimerRef.current !== null) clearTimeout(smallCapsDraftRetryTimerRef.current);
    smallCapsDraftRetryTimerRef.current = null;
    smallCapsDraftRetryAttemptRef.current = 0;
    smallCapsDraftRetryRectRef.current = null;
  };

  const scheduleSmallCapsDraftRetry = (rect: RectXY) => {
    smallCapsDraftRetryRectRef.current = rect;
    if (smallCapsDraftRetryTimerRef.current !== null) return;
    const delay = Math.min(
      SMALL_CAPS_DRAFT_RETRY_BASE_DELAY_MS * 2 ** smallCapsDraftRetryAttemptRef.current,
      SMALL_CAPS_DRAFT_RETRY_MAX_DELAY_MS
    );
    smallCapsDraftRetryAttemptRef.current += 1;
    smallCapsDraftRetryTimerRef.current = setTimeout(() => {
      smallCapsDraftRetryTimerRef.current = null;
      const retryRect = smallCapsDraftRetryRectRef.current;
      if (retryRect) smallCapsDraftRetryCallbackRef.current?.(retryRect);
    }, delay);
  };

  // The press and the release in CLIENT pixels, which is the space `POINT_TYPE_MAX_DRAG_PX` is
  // defined in — CSS px, unscaled by the contain fit. `useRect` reports document px, which
  // `getLocalCoords` has already divided by that fit, so a threshold compared against a rect's
  // extent in document px was in the wrong units by the fit scale: the same 3 travelled 2.92 screen
  // px on an 800x600 document and 0.58 screen px on a 4000x3000 one, where a single pixel of
  // pointer jitter placed paragraph type.
  const pressRef = useRef<{ x: number; y: number } | null>(null);
  const releaseRef = useRef<{ x: number; y: number } | null>(null);

  // A press is claimed before `useRect` sees it, so a command that holds the page refuses it and a drag in flight refuses a command.
  const rectClaim = useRectDragClaim('text-box');

  const originPinned = isTextOriginPinned(args.editingLayerId ? layers[args.editingLayerId] : undefined);
  const { rectHandles, pointerHandlers, pointerState } = useRect({
    imageSize: totalSize,
    initialRect: args.rect,
    containerRef,
    overlayRef: toolOverlayRef,
    /**
     * `hideBlend`, and it is the difference between a text box and a crop frame.
     *
     * `drawMask` lays `rgba(0, 0, 0, 0.7)` over the whole document and then cuts the frame out of
     * it — that dim is the crop tool's "everything outside the crop is not part of the result", and
     * it is the DEFAULT because most of `useRect`'s consumers are crop-shaped. Left on for the Type
     * tool it dims every committed layer to 30% for as long as a draft is open, which was nearly
     * invisible while a draft began EMPTY and only fired once the user had typed into the options
     * bar; seeding the placeholder made it fire on the very click that places the box.
     *
     * MEASURED, headless Chromium: a committed red glyph reads `maxRed` 76 with a draft open and
     * 255 with none. 255 × (1 − 0.7) = 76.5, which is the arithmetic of that fill and nothing else.
     */
    hideBlend: true,
    /**
     * The one consumer `handlesOutside` exists for: the contenteditable overlay below occupies the
     * whole box, so a handle straddling a corner puts its inner half under the editor and a press
     * there places a caret instead of resizing. The crop, the marquee and the Move tool have no
     * overlay over their box and keep the straddling grip this repository documents for them.
     */
    handlesOutside: true,
    rotationEnabled: true,
    rotation: args.angle ?? 0,
    holdTurnedSides: !originPinned,
    onRotationChange: (angle: number) => {
      publishedAngleRef.current = angle;
      setToolArgs({ ...argsRef.current, angle });
    },
    onRepaint: redrawDraftChrome,
    onChangeEnd: (rect: RectXYSorted) => {
      // First: the implicit commit below refuses while a gesture is open, and this drag's own claim is no reason to refuse it.
      rectClaim.release();
      // Whether this press PLACED a box or merely acted on one that was already there. A press that
      // began inside an existing draft, or on one of its handles, is a move or a resize — and it must
      // not change what kind of box the draft is. Only `useRect` can answer it, because only
      // `useRect` ran `getEdgeAtPoint`.
      const placing = pointerState.currentEdgeRef.current === null;

      // Adobe distinguishes the two gestures by intent and documents no threshold, no minimum box
      // size and nothing about which way a box grows, so this is the app's own: a press that
      // travelled no more than `POINT_TYPE_MAX_DRAG_PX` on either axis is a click and places point
      // type, and anything further is a drag and places paragraph type.
      //
      // The travel is the POINTER'S, not the box's extent. It used to be the extent, and that was
      // wrong in a way no threshold fixes: a press on an existing draft handed back that draft, so a
      // box holding any text always measured greater than the threshold and was silently
      // RECLASSIFIED — a point draft turned into a paragraph one on the first click inside it, and
      // `calculateNewRect` then re-wrapped the text at the new width inside an unchanged frame.
      const press = pressRef.current;
      const release = releaseRef.current;
      const travelled = press && release ? Math.max(Math.abs(release.x - press.x), Math.abs(release.y - press.y)) : 0;

      const kind: TextKind = placing
        ? travelled <= POINT_TYPE_MAX_DRAG_PX
          ? 'point'
          : 'paragraph'
        : resolveTextKind(args);
      // The click's rect is collapsed onto the press point, which is what `adjustFreePoint` already
      // produces for a press with no movement, so the point-type box is grown from the click by the
      // same code path that always grew it. A press that was NOT a placement passes its rect
      // through untouched: collapsing it would throw away the move or the resize.
      const placed: RectXYSorted =
        kind === 'point' && placing ? { ...rect, x1: rect.x1, x2: rect.x1, y1: rect.y1, y2: rect.y1 } : rect;

      /**
       * A placement while a draft is already open COMMITS that draft, and only then places the new
       * one. It did not commit, it did not prompt, and it did not merge: a second click on the
       * canvas silently overwrote `args` with a fresh box and the typed text was gone, with no
       * history entry, because a draft is not yet a layer and nothing had recorded it.
       *
       * The order is the whole thing. `commitDirtyTool` creates the layer and clears `text`/`rect` by
       * writing the tool args back, so publishing the new placement first would commit the NEW box
       * with the OLD text — a text layer, at the second click's coordinates, holding the first
       * click's words.
       *
       * **`flushSync` around the commit, and it is load-bearing.** Without it both writes land in one
       * batched render, `hasPendingText` never goes false, and the in-place editor is never
       * unmounted between the two drafts — so `TextEditOverlay`'s entry effect, whose whole trigger
       * is that its element's text no longer matches the model, has nothing to fire on when the
       * first draft was still holding the untouched placeholder. MEASURED, headless Chromium: place,
       * do not type, click elsewhere, type — the second box came up unfocused and unselected and
       * swallowed every keystroke. Synchronously rendering the commit in between unmounts the editor,
       * so the next draft is a genuinely new element and cannot inherit a stale selection.
       *
       * Adobe commits on far less: "select any tool in the toolbox; click in the Layers, Channels,
       * Paths, Actions, History, or Styles panel; or select any available menu command"
       * (https://helpx.adobe.com/photoshop/using/creating-type.html).
       */
      if (placing && args.rect && (args.text || args.editingLayerId)) {
        let committed = false;
        flushSync(() => {
          committed = commitDirtyTool() !== null;
        });
        // The open draft stays, so its box must too (PEWORK-1878).
        if (!committed) return false;
      }

      // Adobe's placeholder, born with the box rather than typed into it: "A layer is created
      // immediately, containing placeholder text that previews font, size and colour, and that is
      // pre-selected so typing replaces it". The SELECTION is the overlay's half
      // (`TextEditOverlay` — `selectAllIn` on entry); this is the text half, and the two are one
      // behaviour split across the gesture that places the box and the element that receives keys.
      //
      // **Only a PLACEMENT seeds it, and the alternative is a data-loss bug.** A press inside an
      // existing draft is a move or a resize of a box the user is typing into, and seeding there
      // published 'Lorem ipsum' over the text and threw away everything typed into the layer — the
      // same shape of loss this commit removes for the second-click case, reached by the opposite
      // gesture.
      const { editingLayerId, ...persistedArgs } = args;
      const liveAngle = publishedAngleRef.current ?? persistedArgs.angle;
      publishedAngleRef.current = null;
      const placementBaseArgs =
        placing && (isDocumentBacked || Boolean(editingLayerId)) ? lastSavedSettings.text : persistedArgs;
      const seeded: TextToolArgs = {
        ...placementBaseArgs,
        ...(!placing && editingLayerId ? { editingLayerId } : {}),
        text: placing ? PLACEHOLDER_TEXT : args.text,
        placeholderUntouched: placing ? true : args.placeholderUntouched,
        // A placement can follow an implicit commit in the same pointer event. That commit clears
        // the tool state, but this callback still holds the pre-commit args; never let the old
        // layer's per-layer rotation leak into the new draft's placeholder.
        angle: placing ? NEUTRAL_TEXT_ANGLE : liveAngle,
      };

      /**
       * A paragraph box is at least one pixel wide, whatever the drag.
       *
       * Dragging straight DOWN classifies as paragraph (one axis over the threshold is enough) and
       * arrives with a zero-width rect, and the paragraph arm keeps the width it was handed rather
       * than growing it. `createLayerSource` then throws "Layer width and height must be greater
       * than 0" — from the Commit button, from Escape, and from `goToTool`, which means the tool
       * switch itself throws before dispatching, so the app is stuck on the Type tool with every
       * later switch throwing too. Only Cancel escapes. None of that is new, but the placeholder made
       * a zero-width box trivially reachable: a click used to produce an EMPTY point box that grew,
       * and a click cannot be both zero-width and paragraph.
       */
      const widthable = kind === 'paragraph' && placed.x2 - placed.x1 < 1 ? { ...placed, x2: placed.x1 + 1 } : placed;

      // A placement starts another text, whose origin nothing is measured from yet.
      const newRect = calculateNewRect(
        { ...seeded, rect: widthable, kind },
        toolOverlayRef,
        totalSize,
        originPinned && !placing
      );
      if (!newRect) return false;

      const documentBacked = !placing && (isDocumentBacked || Boolean(editingLayerId));
      const nextArgs = { ...seeded, rect: newRect, kind };
      if (documentBacked) {
        setToolArgs(nextArgs, {
          persistSettings: false,
          isDocumentBacked: true,
          ...(editingLayerId ? { documentBackedLayerId: editingLayerId } : {}),
        });
      } else if (placing && (isDocumentBacked || Boolean(editingLayerId))) {
        setToolArgs(nextArgs, { persistSettings: false, isDocumentBacked: false });
      } else {
        setToolArgs(nextArgs);
      }
    },
  });
  const getLocalCoords = pointerState.getLocalCoords;
  const isMouseDownRef = pointerState.isMouseDown;
  const redrawRect = rectHandles.redraw;
  const edgeAtPoint = rectHandles.edgeAtPoint;

  // The two pointer positions the classification needs, captured around `useRect`'s own handlers.
  // `onChangeEnd` is called synchronously from inside `handlePointerUp`, so the release is recorded
  // before it is read.
  const trackedPointerHandlers = useMemo(() => {
    /**
     * The existing text a press here would act on, or null when it is not about one: Shift asks for
     * new text over whatever is there, and a press on the open draft's box or handles belongs to
     * that box.
     */
    const textLayerUnder = (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.shiftKey) return null;
      const canvasPoint = getLocalCoords?.(event);
      if (!canvasPoint || (args.rect && edgeAtPoint(canvasPoint) !== null)) return null;
      const documentPoint = canvasToDocumentPoint(canvasPoint, documentFrame);
      // The layer being edited is hidden behind its draft, so it is not what is on screen there.
      return getTextLayerByPoint(layers, documentPoint, args.rect ? args.editingLayerId : undefined);
    };

    const handlers = {
      onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => {
        // Only the press that starts a gesture counts. A second finger or button must not move the point the release is
        // measured from, or act on other text; it goes straight to the box hook, which refuses it (PEWORK-2234).
        if (event.button !== 0 || isMouseDownRef.current) {
          pointerHandlers.onPointerDown(event);
          return;
        }
        pressRef.current = { x: event.clientX, y: event.clientY };
        const layer = textLayerUnder(event);
        const target = layer && textLayerEditTarget(layer, documentFrame);
        // Text that cannot be edited refuses the press. Falling through would place new text the
        // user did not ask for, and commit any open draft on the way.
        if (layer && !target) {
          // Keeps the focus, and so the caret, in an open draft's editor.
          event.preventDefault();
          event.currentTarget.style.cursor = 'not-allowed';
          reportCommandRefusal(
            textLayerEditRefusal(layer),
            commandStatusScope({ documentId, documentRevision, branchRevision, historyIndex, activeLayerId })
          );
          return;
        }
        clearCommandStatus();
        event.currentTarget.style.cursor = '';
        // A committed text layer is an entry point, not a fresh placement. Hydrate its source into
        // canvas space before the rect hook sees this press so the overlay can select the existing
        // characters and the next commit carries the original layer's position.
        if (target && !args.rect) {
          // The pointer began on the canvas before the contenteditable existed. Suppress the
          // browser's default focus/selection from that same mouse or touch press; the one-shot
          // focus request below places the caret after the overlay mounts.
          event.preventDefault();
          if (setActiveLayer(target.layerId) === false) return;
          beginTextLayerEdit(target.layerId);
          setToolArgs(target.args, {
            persistSettings: false,
            isDocumentBacked: true,
            documentBackedLayerId: target.layerId,
          });
          requestTextEditFocus({
            kind: 'point',
            layerId: target.layerId,
            clientX: event.clientX,
            clientY: event.clientY,
          });
          return;
        }
        pointerHandlers.onPointerDown(event);
      },
      onPointerMove: (event: React.PointerEvent<HTMLDivElement>) => {
        const isOnBox = pointerHandlers.onPointerMove(event);
        if (isOnBox || isMouseDownRef.current) return;
        const layer = textLayerUnder(event);
        event.currentTarget.style.cursor = layer && !textLayerEditTarget(layer, documentFrame) ? 'not-allowed' : '';
      },
      onPointerUp: (event: React.PointerEvent<HTMLDivElement>) => {
        releaseRef.current = { x: event.clientX, y: event.clientY };
        pointerHandlers.onPointerUp(event);
      },
    };
    const isPressed = () => isMouseDownRef.current;
    const cancelled = (event: React.PointerEvent<HTMLDivElement>) =>
      rectClaim.settle(event, pointerHandlers.onPointerCancel, isPressed);
    return {
      ...handlers,
      onPointerDown: (event: React.PointerEvent<HTMLDivElement>) =>
        void rectClaim.press(event, handlers.onPointerDown, isPressed),
      onPointerMove: (event: React.PointerEvent<HTMLDivElement>) =>
        void rectClaim.unlessRevoked(event, handlers.onPointerMove, pointerHandlers.onPointerCancel),
      onPointerUp: (event: React.PointerEvent<HTMLDivElement>) =>
        void rectClaim.unlessRevoked(
          event,
          (release) => rectClaim.settle(release, handlers.onPointerUp, isPressed),
          pointerHandlers.onPointerCancel
        ),
      onPointerCancel: cancelled,
      onLostPointerCapture: cancelled,
    };
  }, [
    activeLayerId,
    args.editingLayerId,
    args.rect,
    beginTextLayerEdit,
    branchRevision,
    documentFrame,
    documentId,
    documentRevision,
    edgeAtPoint,
    getLocalCoords,
    historyIndex,
    isMouseDownRef,
    layers,
    pointerHandlers,
    rectClaim,
    requestTextEditFocus,
    setActiveLayer,
    setToolArgs,
  ]);

  /**
   * Repaint the boundary whenever the box moves, which is on every keystroke.
   *
   * `useRect` strokes the box from its own pointer handlers, and the box is recomputed from the
   * text on every keystroke — point type grows and shrinks with its content — so the boundary would
   * otherwise stay at the size the click gave it while the DOM ink inside it moved. The DOM overlay
   * positions itself from the same rect, and the two have to move together or the ink leaves the box.
   */
  useEffect(() => {
    if (args.text && args.rect) redrawRect();
  }, [args, redrawRect]);

  /**
   * Repaint the draft's box chrome and Small Caps preview.
   *
   * The editor remains the DOM contenteditable for typing, selection and caret behavior. Small
   * Caps ink is painted into the document layer compositor with the same Canvas renderer and
   * source bounds used at commit time, so the browser does not composite a second transparent
   * overlay differently from committed text. `renderText` also paints the paragraph overflow
   * indicator when requested; other styles keep their DOM preview and ask `layoutText` only for
   * the overflow state.
   */
  function redrawDraftChrome(rect: RectXY) {
    const currentArgs = argsRef.current;
    const text = currentArgs.text;
    if (!text) return;

    const ctx = overlayCtxRef.current;
    if (!ctx) return;

    if (currentArgs.smallCaps && !currentArgs.allCaps) {
      const publication = publishSmallCapsTextDraftPreview(currentArgs, rect);
      if (publication === 'overlay-deferred' && !currentArgs.editingLayerId) {
        scheduleSmallCapsDraftRetry(rect);
        return;
      }
      if (publication === 'failed' && currentArgs.editingLayerId) {
        scheduleSmallCapsDraftRetry(rect);
        return;
      }
      cancelSmallCapsDraftRetry();
      if (publication !== 'rendered') {
        // The overlay is above the full document canvas, so it cannot faithfully replace an
        // existing layer when opacity, blend mode, filters, or higher layers affect its pixels.
        // If the shared renderer cannot publish, keep the committed source visible and avoid
        // displaying draft ink in the wrong composite. A new layer has no existing compositing
        // properties to preserve, so it can still use the direct overlay fallback.
        if (!currentArgs.editingLayerId && publication !== 'deferred') {
          renderText(ctx as Ctx2D, { ...currentArgs, rect: rect as RectXYSorted }, { overflowIndicator: true });
        }
        return;
      }
    } else {
      cancelSmallCapsDraftRetry();
      clearSmallCapsTextDraftPreview(
        currentArgs.editingLayerId,
        currentArgs.editingLayerId ? 'hide-committed' : 'preserve'
      );
    }

    const style = resolveTextStyle(currentArgs);
    const wrapWidth = resolveTextKind(currentArgs) === 'paragraph' ? textWrapWidth(rect as RectXYSorted) : Infinity;
    const { overflow } = layoutText(ctx as Ctx2D, style, text, wrapWidth, rect.y2 - rect.y1);
    if (overflow) drawOverflowIndicator(ctx as Ctx2D, rect as RectXYSorted, style.color);
  }

  useEffect(() => {
    smallCapsDraftRetryCallbackRef.current = redrawDraftChrome;
  });

  return (
    <div
      className={`${className} cursor-text`}
      data-rotation={args.angle ?? 0}
      {...trackedPointerHandlers}
      // A drag here is a gesture of the tool. The browser's own drag of a selection left on the page (a press refused while a
      // command held the editor leaves one) would cancel the pointer and the box would not move, as it did on Linux and
      // Windows (PEWORK-2096). The Crop surface does the same.
      onDragStart={(event) => event.preventDefault()}
    />
  );
};
